import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch, AsyncMock
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from audio import OpusDecoder
from protocol import ble_wrapper, bytes_field, fields
from storage import AudioStore
from sync import EncryptedIndex, ProtocolError, parse_status

PACKETS = [bytes.fromhex(x) for x in json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets']]
HAS_RUNTIME = True
try:
    import av  # noqa
    import cryptography  # noqa
except Exception:
    HAS_RUNTIME = False


def status_payload(oldest=2, newest=2, free=90, total=100):
    state = b''.join(p.int_field(i, v) for i, v in enumerate((oldest, newest, 7, free, total), 1))
    return bytes_field(5, bytes_field(5, state))


def page_payload(index, packet=None, encrypted=False, session=4, run=2):
    if encrypted:
        audio = bytes_field(13, bytes_field(1, b'n' * 12) + bytes_field(2, b'cipher') + bytes_field(3, b'tag'))
    else:
        audio = bytes_field(4, packet if packet is not None else PACKETS[0])
    chunk = bytes_field(2, audio)
    raw_page = bytes_field(3, chunk)
    buffer = (p.int_field(1, 2) + p.int_field(2, session) + p.int_field(3, run) +
              p.int_field(4, index) + p.int_field(5, index) + bytes_field(6, raw_page))
    return bytes_field(2, buffer)


class FakeClient:
    def __init__(self):
        self.is_connected = True
        self.address = 'TEST-MOCK-ADDRESS'
        self.writes = []

    async def write_gatt_char(self, char, data, response):
        self.writes.append(bytes(data))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class StoredSyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.events = []
        self.worker = main.Worker(self.events.append)
        self.worker.store = AudioStore(self.temp.name, bytes(range(32)))
        self.worker.initialized = True
        self.worker.consumer = asyncio.create_task(self.worker.consume())
        self.worker.client = FakeClient()
        self.worker.tx = SimpleNamespace(properties=['write'])
        # This copy-only fixture intentionally has no DeviceInfo identity.
        self.worker.query_device_info = AsyncMock(side_effect=main.WorkerError('Identity unavailable'))

    async def asyncTearDown(self):
        if self.worker.capture:
            try:
                await self.worker.stop_capture('test_teardown')
            except Exception:
                pass
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        self.temp.cleanup()

    async def begin(self, status=None, oldest=2, newest=2, free=90, total=100):
        sid = str(uuid.uuid4())
        task = asyncio.create_task(self.worker.start_sync({'sessionId': sid}))
        while not self.worker.client.writes:
            await asyncio.sleep(0)
        if status is not None:
            self.worker.on_notification(None, ble_wrapper(100, status_payload(oldest, newest, free, total)))
            await self.worker.queue.join()
            return await task, sid
        return task, sid

    async def test_valid_complete_coverage_finalizes_playable_wav_and_never_acknowledges(self):
        result, sid = await self.begin(status=True, oldest=10, newest=11)
        self.assertEqual(result['rangePages'], 2)
        for i in (10, 11):
            self.worker.on_notification(None, ble_wrapper(i, page_payload(i)))
            await asyncio.sleep(.01)
            await self.worker.queue.join()
        for _ in range(100):
            if self.worker.capture is None:
                break
            await asyncio.sleep(.01)
        stopped = [e['data'] for e in self.events if e.get('event') == 'capture_stopped'][-1]
        self.assertTrue(stopped['complete'])
        self.assertIs(stopped['coverageVerified'], True)
        self.assertEqual(stopped['pages'], 2)
        self.assertEqual(self.worker.store.read_audio(sid)[:4], b'RIFF')
        self.assertTrue(self.worker.store.path(sid, '.source').exists())
        command_fields = [p.fields(p.parse_packet(raw).payload) for raw in self.worker.client.writes]
        command_numbers = [next(n for n, _, _ in fields if n != 30) for fields in command_fields]
        self.assertEqual(command_numbers, [21, 8, 8])
        self.assertNotIn(7, command_numbers)

    async def test_highest_page_alone_is_partial(self):
        _, sid = await self.begin(status=True, oldest=10, newest=11)
        self.worker.on_notification(None, ble_wrapper(11, page_payload(11)))
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        result = await self.worker.stop_capture('user')
        self.assertFalse(result['complete'])
        self.assertEqual(result['coverageVerified'], 0)
        self.assertEqual(result['pages'], 1)
        self.assertEqual(result['rangePages'], 2)
        self.assertIn('partial', result['warning'].lower())
        self.assertTrue(self.worker.store.path(sid, '.source').exists())
        self.assertTrue(self.worker.store.path(sid).exists())

    async def test_missing_fields_and_explicit_empty_status(self):
        with self.assertRaises(ProtocolError):
            parse_status(bytes_field(5, bytes_field(5, p.int_field(1, 0))))
        empty = parse_status(status_payload(0, 0, 100, 100))
        self.assertTrue(empty['empty'])
        self.assertEqual(empty['expected'], 0)

    async def test_fresh_device_status_is_bounded_and_brightness_is_requested_not_confirmed(self):
        task = asyncio.create_task(self.worker.dispatch('get_device_status', {}))
        while not self.worker.client.writes:
            await asyncio.sleep(0)
        self.worker.on_notification(None, ble_wrapper(101, status_payload(3, 5, 91, 100)))
        await asyncio.sleep(.01)
        result = await task
        self.assertEqual(result, {'oldest': 3, 'newest': 5, 'currentSession': 7,
                                  'freePages': 91, 'totalPages': 100})
        led = await self.worker.dispatch('set_led_brightness', {'brightness': 47})
        self.assertEqual(led, {'lastSentBrightness': 47, 'confirmed': False})
        with self.assertRaises(main.WorkerError):
            await self.worker.dispatch('set_led_brightness', {'brightness': 0})

    async def test_release_is_blocked_without_storage_generation_proof_and_sends_no_ack(self):
        preview = await self.worker.dispatch('preview_release', {})
        self.assertFalse(preview['canRelease'])
        self.assertIn('generation', preview['reason'].lower())
        before = len(self.worker.client.writes)
        with self.assertRaises(main.WorkerError):
            await self.worker.dispatch('release_synced', {'expectedThrough': 2,
                                                          'expectedOldest': 2,
                                                          'expectedSession': 7})
        self.assertEqual(len(self.worker.client.writes), before)

    async def wait_stopped(self):
        for _ in range(200):
            if self.worker.capture is None:
                break
            await asyncio.sleep(.01)
        self.assertIsNone(self.worker.capture, 'stored copy should have stopped by itself')
        return [e['data'] for e in self.events if e.get('event') == 'capture_stopped'][-1]

    async def test_encrypted_audio_is_preserved_but_not_decoded_or_indexed(self):
        _, sid = await self.begin(status=True)
        self.worker.on_notification(None, ble_wrapper(2, page_payload(2, encrypted=True)))
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        # The only page in range was received (encrypted): the copy stops by itself
        # with reason 'received' (it used to wait for Stop or the idle timeout).
        result = await self.wait_stopped()
        self.assertEqual(result['reason'], 'received')
        self.assertFalse(result['complete'])
        self.assertEqual(result['unsupportedPages'], 1)
        self.assertEqual(result['frames'], 0)
        # Sealed as audio-free evidence, never left for a failing startup recovery.
        self.assertFalse(self.worker.store.path(sid, '.journal').exists())
        self.assertFalse(self.worker.store.path(sid).exists())
        records, torn = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
        self.assertFalse(torn)
        self.assertTrue(any(r.get('kind') == 'notification' for r in records))
        self.assertEqual(records[-1], {'kind': 'sync_evidence', 'classification': 'no_audio'})
        self.assertEqual(result['evidenceParts'], [{'sessionId': sid, 'partIndex': 1, 'classification': 'no_audio'}])
        self.assertFalse(EncryptedIndex(self.worker.store).entries)

    async def test_restart_dedup_requires_authenticated_source_and_invalidates_when_deleted(self):
        result, sid = await self.begin(status=True)
        self.worker.on_notification(None, ble_wrapper(2, page_payload(2)))
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        for _ in range(200):
            if any(e.get('event') == 'capture_stopped' for e in self.events):
                break
            await asyncio.sleep(.01)
        self.assertTrue(self.worker.store.path(sid, '.source').exists())
        identity, raw_hash = __import__('sync').page_identity(hashlib.sha256(b'TEST-MOCK-ADDRESS').hexdigest(), 4, 2, 2,
                                                               p.fields(p.fields(page_payload(2))[0][2])[5][2])
        idx = EncryptedIndex(self.worker.store)
        self.assertTrue(idx.known(identity, hashlib.sha256(b'TEST-MOCK-ADDRESS').hexdigest()))
        replay_task = asyncio.create_task(self.worker.start_sync({'sessionId': str(uuid.uuid4())}))
        writes = len(self.worker.client.writes)
        while len(self.worker.client.writes) == writes:
            await asyncio.sleep(0)
        self.worker.on_notification(None, ble_wrapper(103, status_payload()))
        await asyncio.sleep(.01)
        await replay_task
        prior_stops = len([e for e in self.events if e.get('event') == 'capture_stopped'])
        self.worker.on_notification(None, ble_wrapper(104, page_payload(2)))
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        for _ in range(200):
            if len([e for e in self.events if e.get('event') == 'capture_stopped']) > prior_stops:
                break
            await asyncio.sleep(.01)
        replay_result = [e['data'] for e in self.events if e.get('event') == 'capture_stopped'][-1]
        self.assertEqual(replay_result['duplicatePages'], 1)
        self.assertEqual(replay_result['frames'], 0)
        self.assertTrue(replay_result['unchanged'])
        self.assertTrue(replay_result['complete'])
        self.worker.store.delete(sid)
        self.assertFalse(idx.known(identity, hashlib.sha256(b'TEST-MOCK-ADDRESS').hexdigest()))

    async def test_page_decode_failure_retains_encrypted_journal_and_marks_partial(self):
        _, sid = await self.begin(status=True)
        with patch.object(self.worker.capture.decoder, 'feed', side_effect=ValueError('test decode failure')):
            self.worker.on_notification(None, ble_wrapper(2, page_payload(2)))
            await asyncio.sleep(.01)
            await self.worker.queue.join()
            await asyncio.sleep(.02)
        self.assertIsNone(self.worker.capture)
        self.assertTrue(self.worker.store.path(sid, '.journal').exists())
        self.assertFalse(self.worker.store.path(sid).exists())
        stopped = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
        self.assertFalse(stopped and stopped[-1].get('complete'))


if __name__ == '__main__':
    unittest.main()
