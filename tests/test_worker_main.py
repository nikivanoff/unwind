import asyncio
import base64
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main as m
from audio import OpusDecoder, TranscriptionCancelled
from protocol import SERVICE_UUID, TX_UUID, RX_UUID, ble_wrapper, bytes_field, fields, parse_packet
from storage import AudioStore, encrypt_audio

HAS_RUNTIME = all(importlib.util.find_spec(name) is not None for name in ('cryptography', 'av'))
PACKETS = [bytes.fromhex(value) for value in json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets']]


class TestOnlyBleakClient:
    """Mock adapter exists in tests ONLY; production imports real Bleak."""
    instances = []
    valid_service = True
    valid_properties = True

    def __init__(self, device, **kwargs):
        self.device = device
        self.kwargs = kwargs
        self.writes = []
        self.is_connected = False
        self.notifying = False
        self.__class__.instances.append(self)
        self.tx = SimpleNamespace(uuid=TX_UUID, properties=['write'] if self.valid_properties else ['read'])
        self.rx = SimpleNamespace(uuid=RX_UUID, properties=['notify'])
        service = SimpleNamespace(characteristics=[self.tx, self.rx])
        self.services = SimpleNamespace(get_service=lambda value: service if self.valid_service and value == SERVICE_UUID else None)

    async def connect(self):
        self.is_connected = True

    async def disconnect(self):
        self.is_connected = False

    async def start_notify(self, char, callback):
        self.notifying = True
        self.callback = callback

    async def stop_notify(self, char):
        self.notifying = False

    async def write_gatt_char(self, char, data, response):
        self.writes.append(bytes(data))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class WorkerAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.events = []
        self.worker = m.Worker(self.events.append)
        self.worker.store = AudioStore(self.temp.name, bytes(range(32)))
        self.worker.initialized = True
        self.worker.consumer = asyncio.create_task(self.worker.consume())
        self.device = SimpleNamespace(address='TEST-ONLY-ADDRESS', name='Limitless test adapter')
        self.worker.devices[self.device.address] = (self.device, True, self.device.name)
        module = ModuleType('bleak')
        module.BleakClient = TestOnlyBleakClient
        self.module_patch = patch.dict(sys.modules, {'bleak': module})
        self.module_patch.start()
        TestOnlyBleakClient.instances = []
        TestOnlyBleakClient.valid_service = True
        TestOnlyBleakClient.valid_properties = True

    async def asyncTearDown(self):
        self.worker.cancel_transcription()
        if self.worker.inference:
            try:
                await self.worker.inference
            except Exception:
                pass
        try:
            await self.worker.disconnect()
        except Exception:
            pass
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        self.module_patch.stop()
        self.temp.cleanup()

    async def connect(self):
        return await self.worker.dispatch('connect', {'address': self.device.address})

    async def start(self):
        await self.connect()
        sid = str(uuid.uuid4())
        await self.worker.dispatch('start_capture', {'sessionId': sid})
        return sid

    async def feed(self):
        for index, packet in enumerate(PACKETS):
            payload = bytes_field(3, bytes_field(2, bytes_field(1, packet)))
            self.worker.on_notification(None, ble_wrapper(index, payload))
        await asyncio.sleep(.02)
        await self.worker.queue.join()

    async def test_windows_pairing_service_validation_subscribe_without_stream(self):
        with patch('main.sys.platform', 'win32'):
            result = await self.connect()
        client = TestOnlyBleakClient.instances[-1]
        self.assertTrue(client.kwargs['pair'])
        self.assertTrue(client.notifying)
        self.assertEqual(client.writes, [])
        self.assertEqual(result['address'], self.device.address)

    async def test_reject_wrong_service_and_characteristic(self):
        TestOnlyBleakClient.valid_service = False
        with self.assertRaises(m.WorkerError):
            await self.connect()
        self.assertFalse(TestOnlyBleakClient.instances[-1].is_connected)
        TestOnlyBleakClient.valid_service = True
        TestOnlyBleakClient.valid_properties = False
        with self.assertRaises(m.WorkerError):
            await self.connect()
        self.assertIsNone(self.worker.client)

    async def test_reject_incompatible_advertisement(self):
        self.worker.devices[self.device.address] = (self.device, False, 'not-compatible')
        with self.assertRaises(m.WorkerError):
            await self.connect()
        self.assertEqual(TestOnlyBleakClient.instances, [])

    async def test_pairing_failure_reports_status_and_safe_cleanup(self):
        class BleakError(Exception):
            pass
        cause = OSError('PRIVATE_KEY /private/audio.wav AA:BB:CC:DD:EE:FF')
        cause.winerror = -2147024891
        error = BleakError('Could not pair with device: REMOTE_DEVICE_HAS_ASSOCIATION')
        error.__cause__ = cause
        with patch.object(TestOnlyBleakClient, 'connect', side_effect=error):
            with self.assertRaises(m.WorkerError) as caught:
                await self.connect()
        self.assertIn('REMOTE_DEVICE_HAS_ASSOCIATION', str(caught.exception))
        self.assertNotIn('PRIVATE_KEY', str(caught.exception))
        diagnostic = [x['data'] for x in self.events if x.get('event') == 'bluetooth_diagnostic'][-1]
        self.assertEqual(diagnostic['phase'], 'pairing')
        self.assertEqual(diagnostic['winerror'], -2147024891)
        self.assertNotIn('AA:BB', json.dumps(diagnostic))
        self.assertIsNone(self.worker.client)
        self.assertFalse(TestOnlyBleakClient.instances[-1].is_connected)
        self.assertEqual(TestOnlyBleakClient.instances[-1].writes, [])

    async def test_notification_timeout_reports_stage_and_disconnects(self):
        with patch.object(TestOnlyBleakClient, 'start_notify', side_effect=TimeoutError('PRIVATE_AUDIO')):
            with self.assertRaises(m.WorkerError) as caught:
                await self.connect()
        self.assertNotIn('PRIVATE_AUDIO', str(caught.exception))
        diagnostic = [x['data'] for x in self.events if x.get('event') == 'bluetooth_diagnostic'][-1]
        self.assertEqual(diagnostic['phase'], 'notification_setup')
        self.assertEqual(diagnostic['category'], 'timeout')
        self.assertIsNone(self.worker.client)
        self.assertFalse(TestOnlyBleakClient.instances[-1].is_connected)

    async def test_constructor_failure_is_sanitized(self):
        with patch.object(sys.modules['bleak'], 'BleakClient', side_effect=ValueError('PRIVATE_KEY')):
            with self.assertRaises(m.WorkerError) as caught:
                await self.connect()
        self.assertNotIn('PRIVATE_KEY', str(caught.exception))
        diagnostic = [x['data'] for x in self.events if x.get('event') == 'bluetooth_diagnostic'][-1]
        self.assertEqual(diagnostic['phase'], 'client_creation')
        self.assertIsNone(self.worker.client)

    async def test_capture_command_order_journal_and_late_packet_fence(self):
        sid = await self.start()
        client = TestOnlyBleakClient.instances[-1]
        self.assertTrue(self.worker.store.path(sid, '.journal').exists())
        commands = [fields(parse_packet(value).payload)[0][0] for value in client.writes]
        self.assertEqual(commands, [6, 8])
        await self.feed()
        result = await self.worker.dispatch('stop_capture', {})
        self.assertEqual(result['frames'], len(PACKETS))
        self.assertEqual(result['audioFormat'], 'wav')
        self.assertTrue(result['streamDisabled'])
        self.assertAlmostEqual(result['duration'], .22, places=3)
        self.assertFalse(self.worker.store.path(sid, '.journal').exists())
        output = self.worker.store.read_audio(sid)
        self.assertEqual(output[:4], b'RIFF')
        before = self.worker.store.path(sid).read_bytes()
        self.worker.on_notification(None, ble_wrapper(500, bytes_field(4, PACKETS[0])))
        await asyncio.sleep(.01)
        self.assertEqual(self.worker.store.path(sid).read_bytes(), before)
        last_payload = parse_packet(client.writes[-1]).payload
        self.assertEqual(fields(fields(last_payload)[0][2]), [(1, 0, 0), (2, 0, 0)])
        self.assertTrue(any(event.get('event') == 'capture_stopped' for event in self.events))

    async def test_full_envelope_notification_decodes_and_retains_source(self):
        sid = await self.start()
        for index, packet in enumerate(PACKETS):
            page = bytes_field(3, bytes_field(2, bytes_field(1, packet)))
            payload = bytes_field(2, bytes_field(6, page))
            self.worker.on_notification(None, ble_wrapper(index, payload))
        await asyncio.sleep(.02)
        await self.worker.queue.join()
        self.assertEqual(self.worker.capture.notifications, len(PACKETS))
        self.assertEqual(self.worker.capture.messages, len(PACKETS))
        self.assertEqual(self.worker.capture.audio_packets, len(PACKETS))
        result = await self.worker.dispatch('stop_capture', {})
        self.assertEqual(result['frames'], len(PACKETS))
        self.assertEqual(self.worker.store.read_audio(sid)[:4], b'RIFF')
        self.assertTrue(self.worker.store.path(sid, '.source').exists())
        self.assertFalse(self.worker.store.path(sid, '.journal').exists())
        diagnostic = [e['data'] for e in self.events if e.get('event') == 'capture_diagnostic'][-1]
        self.assertEqual(diagnostic['notifications'], len(PACKETS))
        self.assertNotIn('sessionId', diagnostic)

    async def test_disconnect_interruption_finalizes(self):
        sid = await self.start()
        await self.feed()
        client = self.worker.client
        client.is_connected = False
        await self.worker.device_lost(client)
        stopped = [event['data'] for event in self.events if event.get('event') == 'capture_stopped'][-1]
        self.assertTrue(stopped['interrupted'])
        self.assertFalse(stopped['streamDisabled'])
        self.assertEqual(stopped['sessionId'], sid)
        self.assertTrue(self.worker.store.path(sid).exists())
        self.assertIsNone(self.worker.capture)
        self.assertIsNone(self.worker.client)
        self.assertTrue(any(event.get('event') == 'device_lost' for event in self.events))

    async def test_a_dropped_client_is_released_so_windows_lets_go_of_the_pendant(self):
        await self.start()
        client = self.worker.client
        released = []
        async def disconnect():
            released.append(True)
        client.disconnect = disconnect
        client.is_connected = False
        await self.worker.device_lost(client)
        self.assertEqual(released, [True], 'the stale Windows GATT session is closed, not just forgotten')
        self.assertIsNone(self.worker.client)

    async def test_a_failing_release_never_breaks_device_loss(self):
        await self.start()
        client = self.worker.client
        async def disconnect():
            raise OSError('already gone')
        client.disconnect = disconnect
        client.is_connected = False
        await self.worker.device_lost(client)
        self.assertIsNone(self.worker.client)

    async def test_automatic_wall_cap_finalizes(self):
        sid = await self.start()
        await self.feed()
        self.worker.capture.started = time.monotonic() - 601
        await asyncio.sleep(.55)
        self.assertIsNone(self.worker.capture)
        stopped = [event['data'] for event in self.events if event.get('event') == 'capture_stopped'][-1]
        self.assertEqual(stopped['reason'], 'limit')
        self.assertTrue(self.worker.store.path(sid).exists())

    async def test_live_limit_keeps_final_complete_packet_instead_of_failing_decoder(self):
        with patch('main.MAX_CAPTURE_SECONDS', .04):
            sid = await self.start()
            await self.feed()
            await asyncio.sleep(.03)
        self.assertIsNone(self.worker.capture)
        stopped = [event['data'] for event in self.events if event.get('event') == 'capture_stopped'][-1]
        self.assertEqual(stopped['reason'], 'limit')
        self.assertEqual(stopped['frames'], 3)
        self.assertAlmostEqual(stopped['duration'], .06, places=3)
        self.assertTrue(self.worker.store.path(sid).exists())
        self.assertFalse(any(e.get('event') == 'capture_error' for e in self.events))

    async def test_invalid_notification_gap_and_no_audio_error_retains_evidence(self):
        sid = await self.start()
        self.worker.on_notification(None, b'bad-protobuf')
        await asyncio.sleep(.01)
        await self.worker.queue.join()
        self.assertGreater(self.worker.capture.gaps, 0)
        with self.assertRaises(Exception):
            await self.worker.dispatch('stop_capture', {})
        self.assertIsNone(self.worker.capture)
        self.assertTrue(self.worker.store.path(sid, '.journal').exists())
        self.assertFalse(self.worker.store.path(sid).exists())

    async def test_decoder_failure_retains_ciphertext_and_disconnects_safely(self):
        sid = await self.start()
        payload = bytes_field(4, b'\x78' + b'\x00' * 9)
        with patch.object(self.worker.capture.decoder, 'feed', side_effect=ValueError('TEST-ONLY decode failure')):
            self.worker.on_notification(None, ble_wrapper(4, payload))
            await asyncio.sleep(.02)
        await asyncio.sleep(.02)
        self.assertIsNone(self.worker.capture)
        self.assertTrue(self.worker.store.path(sid, '.journal').exists())
        self.assertFalse(self.worker.store.path(sid).exists())
        await self.worker.dispatch('disconnect', {})
        self.assertIsNone(self.worker.client)
        self.assertTrue(any(event.get('event') == 'capture_error' for event in self.events))

    def imported_session(self):
        decoder = OpusDecoder()
        for packet in PACKETS:
            decoder.feed(packet)
        sid = str(uuid.uuid4())
        self.worker.store.path(sid).write_bytes(encrypt_audio(self.worker.store.key, decoder.finish()))
        model = Path(self.temp.name) / 'model'
        model.mkdir()
        for name in ('model.bin', 'config.json', 'tokenizer.json'):
            (model / name).write_bytes(b'test-only-local-model')
        return {'sessionId': sid, 'modelPath': str(model), 'language': 'en'}

    async def test_transcription_cancellation_is_responsive_and_fences_late_results(self):
        params = self.imported_session()
        started, release = threading.Event(), threading.Event()
        def test_inference(data, model, language, cancel, progress):
            started.set()
            release.wait(5)
            progress(1.0)
            return {'segments': [{'start': 0, 'end': 1, 'text': 'TEST-ONLY must never publish'}], 'duration': 1, 'model': 'test'}
        try:
            with patch('main.transcribe_local', side_effect=test_inference):
                task = asyncio.create_task(self.worker.dispatch('transcribe', params))
                while not started.is_set():
                    await asyncio.sleep(.01)
                before = time.monotonic()
                self.assertEqual(await self.worker.dispatch('cancel_transcription', {}), {})
                with self.assertRaises(TranscriptionCancelled):
                    await asyncio.wait_for(task, .25)
                self.assertLess(time.monotonic() - before, .25)
                with self.assertRaises(m.WorkerError):
                    await self.worker.dispatch('transcribe', params)
                release.set()
                await self.worker.inference
                await asyncio.sleep(.01)
                self.assertFalse(any(event.get('event') == 'transcription' for event in self.events))
        finally:
            release.set()

    async def test_deleted_audio_fences_pending_transcription(self):
        params = self.imported_session()
        started, release = threading.Event(), threading.Event()
        def test_inference(*args):
            started.set()
            release.wait(5)
            return {'segments': [], 'duration': .22, 'model': 'test'}
        try:
            with patch('main.transcribe_local', side_effect=test_inference):
                task = asyncio.create_task(self.worker.dispatch('transcribe', params))
                while not started.is_set():
                    await asyncio.sleep(.01)
                self.worker.store.path(params['sessionId']).unlink()
                release.set()
                with self.assertRaises(TranscriptionCancelled):
                    await task
                self.assertFalse(self.worker.store.path(params['sessionId']).exists())
        finally:
            release.set()


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class StdioTests(unittest.TestCase):
    def test_isolated_ndjson_initialize_unknown_shutdown(self):
        with tempfile.TemporaryDirectory() as temp:
            lines = [json.dumps({'id': 'init', 'method': 'initialize', 'params': {'root': temp, 'key_b64': base64.b64encode(bytes(range(32))).decode()}}),
                     json.dumps({'id': 'unknown', 'method': 'flash_download', 'params': {}}),
                     json.dumps({'id': 'shutdown', 'method': 'shutdown', 'params': {}})]
            result = subprocess.run([sys.executable, '-I', '-u', str(ROOT / 'worker/main.py')], input='\n'.join(lines) + '\n', capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            outputs = [json.loads(line) for line in result.stdout.splitlines()]
            responses = {value['id']: value for value in outputs if 'id' in value}
            self.assertTrue(responses['init']['ok'])
            self.assertEqual(responses['init']['result']['version'], '0.3.19')
            self.assertFalse(responses['unknown']['ok'])
            self.assertTrue(responses['shutdown']['ok'])
            self.assertEqual(result.stderr, '')
            self.assertNotIn('key_b64', result.stdout)

    def test_a_large_cleanup_request_is_answered_by_its_id(self):
        # 2026-12-16: the cleanup request (every library id plus up to 5,000 kept ids) outgrew the old
        # 64 KB line limit; the worker answered "Invalid NDJSON request" with no id, the app never
        # matched it and paused sync for its 15-minute timeout, again and again.
        with tempfile.TemporaryDirectory() as temp:
            protect = [f'{index:08x}-0000-4000-8000-000000000000' for index in range(8000)]
            lines = [json.dumps({'id': 'init', 'method': 'initialize', 'params': {'root': temp, 'key_b64': base64.b64encode(bytes(range(32))).decode()}}),
                     json.dumps({'id': 'prune', 'method': 'prune_evidence', 'params': {'protect': protect}}),
                     json.dumps({'id': 'shutdown', 'method': 'shutdown', 'params': {}})]
            self.assertGreater(len(lines[1]), 300_000)
            result = subprocess.run([sys.executable, '-I', '-u', str(ROOT / 'worker/main.py')], input='\n'.join(lines) + '\n', capture_output=True, text=True, timeout=60)
            responses = {value.get('id'): value for value in map(json.loads, result.stdout.splitlines()) if 'event' not in value}
            self.assertIn('prune', responses)
            self.assertTrue(responses['prune']['ok'], responses['prune'])

    def test_an_oversized_request_is_refused_by_its_id(self):
        limit = __import__('main').MAX_LINE
        line = json.dumps({'id': 'big', 'method': 'scan', 'params': {'pad': 'x' * limit}})
        result = subprocess.run([sys.executable, '-I', '-u', str(ROOT / 'worker/main.py')], input=line + '\n', capture_output=True, text=True, timeout=60)
        responses = [json.loads(value) for value in result.stdout.splitlines()]
        self.assertEqual(responses, [{'id': 'big', 'ok': False, 'error': 'Request is too large'}])

    def test_malformed_input_redacted_protocol_error(self):
        result = subprocess.run([sys.executable, '-I', '-u', str(ROOT / 'worker/main.py')], input='not-json\n', capture_output=True, text=True, timeout=10)
        lines = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(lines, [{'id': None, 'ok': False, 'error': 'Invalid NDJSON request'}])
        self.assertEqual(result.stderr, '')


class QueueHangTests(unittest.IsolatedAsyncioTestCase):
    """2026-12-16: one unexpected error while handling a queued item ended consume() for good; the next
    pendant request then waited on queue.join() forever while holding the worker lock, and every later
    request (status, cleanup, copy) queued behind it."""

    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.worker = m.Worker(lambda *a: None)
        self.worker.store = SimpleNamespace(directory=Path(self.temp.name))
        self.worker.consumer = asyncio.create_task(self.worker.consume())

    async def asyncTearDown(self):
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except (asyncio.CancelledError, Exception):
            pass
        self.temp.cleanup()

    def faults(self):
        path = Path(self.temp.name) / '.worker-faults.json'
        return json.loads(path.read_text()) if path.exists() else []

    async def test_audio_item_error_does_not_end_the_consumer(self):
        cap = SimpleNamespace(failure=None)
        self.worker.capture = cap
        seen = []

        def process(c, data):
            seen.append(data)
            if data == b'first':
                raise RuntimeError('unexpected')
        self.worker.process_notification = process
        self.worker.queue.put_nowait((cap, b'first'))
        self.worker.queue.put_nowait((cap, b'second'))
        await asyncio.wait_for(self.worker.queue.join(), 2)
        self.assertEqual(seen, [b'first', b'second'])
        self.assertFalse(self.worker.consumer.done())
        fault = self.faults()[-1]
        self.assertEqual((fault['where'], fault['type']), ('consume', 'RuntimeError'))
        self.assertNotIn('unexpected', json.dumps(fault))  # content-free: no message text

    async def test_control_reply_error_does_not_end_the_consumer(self):
        client = object()
        self.worker.client = client
        self.worker.control_future = asyncio.get_running_loop().create_future()
        self.worker.control_parser = SimpleNamespace(push=lambda data: (_ for _ in ()).throw(KeyError('field')))
        receipt = m.ControlReceipt(self.worker.control_future, client, self.worker.connection_epoch)
        self.worker.queue.put_nowait((receipt, b'reply'))
        await asyncio.wait_for(self.worker.queue.join(), 2)
        self.assertFalse(self.worker.consumer.done())
        self.assertIsInstance(self.worker.control_future.exception(), m.WorkerError)  # the request ends now, not at its timeout
        self.assertEqual(self.faults()[-1]['type'], 'KeyError')

    async def test_a_stopped_reader_is_restarted_before_a_request(self):
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        self.worker.queue.put_nowait((None, b'left behind'))
        await asyncio.wait_for(self.worker.drain_queue(), 3)
        self.assertFalse(self.worker.consumer.done())
        self.assertEqual(self.faults()[-1]['where'], 'consumer_restarted')

    async def test_lock_holder_and_waiters_are_recorded_by_name(self):
        path = Path(self.temp.name) / '.worker-busy.json'
        inside = asyncio.Event()
        release = asyncio.Event()

        async def holder():
            async with self.worker.held('get_device_status'):
                inside.set()
                await release.wait()

        async def waiter():
            async with self.worker.held('prune_evidence'):
                pass
        first = asyncio.create_task(holder())
        await inside.wait()
        second = asyncio.create_task(waiter())
        await asyncio.sleep(0.01)
        busy = json.loads(path.read_text())
        self.assertEqual((busy['holder'], busy['waiting']), ('get_device_status', ['prune_evidence']))
        release.set()
        await asyncio.wait_for(asyncio.gather(first, second), 2)
        busy = json.loads(path.read_text())
        self.assertEqual((busy['holder'], busy['waiting']), (None, []))
        self.assertFalse(self.worker.lock.locked())

    async def test_a_reader_that_died_with_an_error_is_restarted_and_recorded(self):
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass

        async def dies():
            raise OSError('gone')
        self.worker.consumer = asyncio.create_task(dies())
        await asyncio.sleep(0)
        self.worker.queue.put_nowait((None, b'left behind'))
        await asyncio.wait_for(self.worker.drain_queue(), 3)
        self.assertFalse(self.worker.consumer.done())
        fault = self.faults()[-1]
        self.assertEqual((fault['where'], fault['type']), ('consumer_restarted', 'OSError'))

    async def test_request_does_not_wait_forever_for_a_stuck_queue(self):
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        self.worker.consumer = asyncio.create_task(asyncio.sleep(60))  # alive, never drains
        self.worker.client = SimpleNamespace(is_connected=True)
        self.worker.queue.put_nowait((None, b'stuck'))
        with patch.object(m, 'QUEUE_DRAIN_SECONDS', 0.1):
            with self.assertRaises(m.WorkerError):
                await asyncio.wait_for(self.worker.query_control('status', 1.0), 3)
        self.assertEqual(self.faults()[-1]['where'], 'queue_drain')


if __name__ == '__main__':
    unittest.main()
