import asyncio
import hashlib
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from storage import AudioStore
from sync import ReleaseLedger, generation_binding


class ControlledClient:
    def __init__(self, device, **kwargs):
        self.address = device.address
        self.is_connected = False
        self.writes = []
        chars = [SimpleNamespace(uuid=main.TX_UUID, properties=['write']),
                 SimpleNamespace(uuid=main.RX_UUID, properties=['notify'])]
        service = SimpleNamespace(characteristics=chars)
        self.services = SimpleNamespace(get_service=lambda _: service)

    async def connect(self):
        self.is_connected = True

    async def disconnect(self):
        self.is_connected = False

    async def start_notify(self, char, callback):
        self.callback = callback

    async def stop_notify(self, char):
        pass

    async def write_gatt_char(self, char, data, **kwargs):
        self.writes.append(bytes(data))


def status_packet():
    state = b''.join(p.int_field(n, v) for n, v in enumerate((10, 11, 7, 10, 100), 1))
    return p.ble_wrapper(100, p.bytes_field(5, p.bytes_field(5, state)))


class ConnectionFencingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.worker = main.Worker(lambda _: None)
        self.worker.store = AudioStore(self.temp.name, bytes(range(32)))
        self.worker.initialized = True
        self.worker.devices = {a: (SimpleNamespace(address=a), True, 'Limitless fixture') for a in ('A', 'B')}
        self.client_patch = patch('bleak.BleakClient', ControlledClient)
        self.client_patch.start()
        self.worker.consumer = asyncio.create_task(self.worker.consume())

    async def asyncTearDown(self):
        self.client_patch.stop()
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        if self.worker.control_future is not None:
            self.worker.control_future.cancel()
        self.temp.cleanup()

    async def switch_device(self):
        await self.worker.connect({'address': 'A'})
        old = self.worker.client
        old_epoch = self.worker.connection_epoch
        await self.worker.disconnect()
        await self.worker.connect({'address': 'B'})
        return old, old_epoch

    async def test_old_notification_callback_cannot_fulfill_new_connection_query(self):
        old, _ = await self.switch_device()
        self.worker.control_future = asyncio.get_running_loop().create_future()
        future = self.worker.control_future
        old.callback(None, status_packet())
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        self.assertFalse(future.done())
        self.worker.client.callback(None, status_packet())
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        self.assertEqual(future.result()['total'], 100)

    async def test_scheduled_old_enqueue_and_reconnect_request_reuse_are_fenced(self):
        old, epoch = await self.switch_device()
        self.worker.control_future = asyncio.get_running_loop().create_future()
        self.worker.enqueue(None, status_packet(), old, epoch)
        self.assertTrue(self.worker.queue.empty())
        self.worker.request_id = 123
        await self.worker.disconnect()
        await self.worker.connect({'address': 'A'})
        self.assertEqual(self.worker.request_id, 123)

    async def test_queued_control_receipt_cannot_enter_a_different_request(self):
        await self.worker.connect({'address': 'A'})
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        old = asyncio.get_running_loop().create_future()
        self.worker.control_future = old
        self.worker.enqueue(None, status_packet())
        fresh = asyncio.get_running_loop().create_future()
        self.worker.control_future = fresh
        self.worker.consumer = asyncio.create_task(self.worker.consume())
        await self.worker.queue.join()
        self.assertFalse(fresh.done())
        old.cancel()

    async def test_another_connected_address_cannot_release_an_old_device_candidate(self):
        await self.worker.connect({'address': 'B'})
        generation = {'deviceId': 901, 'storageInstance': 902, 'storageRun': 3, 'factoryResetId': 4}
        binding = generation_binding(generation)
        old_address_hash = hashlib.sha256(b'A').hexdigest()
        candidate = {'kind': 'sync_complete', 'version': 1, 'generation': generation, 'binding': binding,
                     'deviceHash': hashlib.sha256((binding + ':' + old_address_hash).encode()).hexdigest(),
                     'snapshot': {'empty': False, 'oldest': 10, 'newest': 11, 'session': 7, 'free': 10, 'total': 100, 'expected': 2},
                     'pages': []}
        ReleaseLedger(self.worker.store).save(candidate)
        self.worker.query_device_info = AsyncMock(return_value=generation)
        self.worker.query_device_status = AsyncMock(return_value=candidate['snapshot'])
        with self.assertRaisesRegex(main.WorkerError, 'Connected device identity changed'):
            await self.worker.release_synced({'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.assertEqual(self.worker.client.writes, [])


if __name__ == '__main__':
    unittest.main()
