"""Pure mocked BLE; real encrypted files and synthetic Opus decoding."""
import asyncio
import copy
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from release_assert import assert_release_stops_before
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from storage import AudioStore, encrypt_audio
from sync import EncryptedIndex, ReleaseLedger, Snapshot, parse_status, parse_device_info, ProtocolError
from test_worker_sync import HAS_RUNTIME, page_payload, status_payload

GENERATION = {'deviceId': 12345678901234, 'storageInstance': 0, 'storageRun': 0, 'factoryResetId': 0}


def info_payload(request_id, generation=None):
    g = generation if generation is not None else GENERATION
    data = b''.join(p.int_field(n, g[key]) for n, key in ((1, 'deviceId'), (5, 'storageInstance'), (6, 'storageRun'), (16, 'factoryResetId')) if key in g)
    return p.bytes_field(1, data) + p.bytes_field(6, p.int_field(1, request_id))


class RespondingClient:
    def __init__(self, worker):
        self.worker = worker
        self.address = 'MOCK-PRIVATE-ADDRESS'
        self.is_connected = True
        self.generation = dict(GENERATION)
        self.status = status_payload(10, 11)
        self.writes = []
        self.responses = []
        self.rx_index = 100
        self.confirm_release = True
        self.drop_confirmation = False

    async def write_gatt_char(self, char, data, response):
        payload = p.fields(p.parse_packet(data).payload)
        command = next(n for n, _, _ in payload if n != 30)
        self.writes.append(command)
        self.responses.append(response)
        request = p.fields(next(v for n, _, v in payload if n == 30))[0][2]
        if command == 14:
            self.notify(info_payload(request, self.generation))
        elif command == 21:
            if not (self.drop_confirmation and 7 in self.writes):
                self.notify(self.status)
        elif command == 7 and self.confirm_release:
            self.status = status_payload(12, 13, 95, 100)

    def notify(self, payload):
        self.rx_index += 1
        self.worker.on_notification(None, p.ble_wrapper(self.rx_index, payload))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class ReleaseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.events = []
        self.worker = main.Worker(self.events.append)
        self.worker.store = AudioStore(self.temp.name, bytes(range(32)))
        self.worker.initialized = True
        self.worker.tx = SimpleNamespace(properties=['write'])
        self.client = self.worker.client = RespondingClient(self.worker)
        self.worker.consumer = asyncio.create_task(self.worker.consume())

    async def asyncTearDown(self):
        if self.worker.capture:
            try:
                await self.worker.stop_capture('test')
            except Exception:
                pass
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        self.temp.cleanup()

    async def complete(self, pages=(10, 11)):
        sid = str(uuid.uuid4())
        prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        for i in pages:
            self.client.notify(page_payload(i))
            await asyncio.sleep(.02)
        if len(pages) == 2:
            for _ in range(100):
                stops = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
                if len(stops) > prior:
                    return sid, stops[-1]
                await asyncio.sleep(.01)
            self.fail('Sync did not finalize')
        return sid, None

    async def preview(self):
        return await self.worker.dispatch('preview_release', {})

    async def release(self):
        return await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})

    async def assert_blocked(self):
        self.assertFalse((await self.preview())['canRelease'])
        with self.assertRaises(main.WorkerError):
            await self.release()
        self.assertNotIn(7, self.client.writes)

    async def test_complete_preview_explicit_release_only_old_snapshot_and_response_write(self):
        sid, result = await self.complete()
        self.assertTrue(result['complete'])
        self.assertIs(result['coverageVerified'], True)
        self.assertNotIn(7, self.client.writes)
        self.client.status = status_payload(10, 13)  # Later recording is not ACKed.
        preview = await self.preview()
        self.assertEqual(preview, {'canRelease': True, 'oldest': 10, 'throughPage': 11, 'currentSession': 7, 'pages': 2, 'reason': ''})
        self.assertNotIn(7, self.client.writes)
        result = await self.release()
        self.assertTrue(result['confirmed'])
        self.assertEqual(result['throughPage'], 11)
        self.assertEqual(self.client.writes.count(7), 1)
        self.assertTrue(self.client.responses[self.client.writes.index(7)])
        self.assertFalse((await self.preview())['canRelease'])
        source, _ = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
        generation = next(r for r in source if r['kind'] == 'sync_generation')
        self.assertEqual(generation['generation'], GENERATION)
        for path in self.worker.store.directory.iterdir():
            self.assertNotIn(b'12345678901234', path.read_bytes())
            self.assertNotIn(b'MOCK-PRIVATE-ADDRESS', path.read_bytes())
        self.assertNotIn('deviceId', json.dumps(self.events))

    async def test_each_generation_component_changed_blocks_pointer_reuse(self):
        await self.complete()
        for component in GENERATION:
            with self.subTest(component=component):
                self.client.generation = dict(GENERATION)
                self.client.generation[component] += 1
                await self.assert_blocked()

    async def test_missing_explicit_identity_blocks_even_with_other_generation_fields(self):
        await self.complete()
        self.client.generation.pop('storageInstance')
        # Invalid info is ignored until the bounded query expires.
        original = self.worker.query_control
        async def short_query(kind, timeout):
            return await original(kind, .03 if kind == 'info' else timeout)
        self.worker.query_control = short_query
        await self.assert_blocked()

    async def test_pointer_regression_and_session_regression_block(self):
        await self.complete()
        session = lambda n: p.bytes_field(5, p.bytes_field(5, b''.join(p.int_field(i, v) for i, v in enumerate((10, 11, n, 90, 100), 1))))
        for status in (status_payload(9, 11), status_payload(10, 10), session(6)):
            self.client.status = status
            await self.assert_blocked()
        # A new recording session started after the copy: the proven pages are unchanged.
        self.client.status = session(8)
        preview = await self.preview()
        self.assertEqual((preview['canRelease'], preview['throughPage']), (True, 11))

    async def test_corrupt_raw_decoded_index_and_release_ledger_block(self):
        sid, _ = await self.complete()
        for path in (self.worker.store.path(sid, '.source'), self.worker.store.path(sid), self.worker.store.directory / '.sync-index.enc', self.worker.store.directory / '.sync-release.enc'):
            with self.subTest(file=path.suffix):
                original = path.read_bytes()
                corrupted = bytearray(original)
                corrupted[-1] ^= 1
                path.write_bytes(corrupted)
                await self.assert_blocked()
                path.write_bytes(original)
        # Even authenticated encryption cannot turn invalid decoded media into proof.
        path = self.worker.store.path(sid)
        path.write_bytes(encrypt_audio(self.worker.store.key, b'RIFFnotvalid'))
        await self.assert_blocked()

    async def test_deletion_after_preview_revalidated_and_never_acknowledged(self):
        sid, _ = await self.complete()
        self.assertTrue((await self.preview())['canRelease'])
        self.worker.store.delete(sid)
        await self.assert_blocked()

    async def test_gap_partial_and_conflicting_page_hash_have_no_candidate(self):
        await self.complete(pages=(10,))
        self.worker.mark_gap(self.worker.capture, 1)
        result = await self.worker.dispatch('stop_capture', {})
        self.assertFalse(result['complete'])
        self.assertFalse(result['coverageVerified'])
        # Page 10 arrived whole and may be freed on its own; page 11 never arrived.
        assert_release_stops_before(self, self.worker.store, 11)
        with self.assertRaises(main.WorkerError):
            await self.release()  # through 11
        self.assertNotIn(7, self.client.writes)
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        self.client.notify(page_payload(10))
        await asyncio.sleep(.02)
        self.client.notify(page_payload(10, packet=bytes.fromhex('b8' + '00' * 20)))
        await asyncio.sleep(.02)
        self.client.notify(page_payload(11))
        await asyncio.sleep(.02)
        if self.worker.capture:
            result = await self.worker.dispatch('stop_capture', {})
            self.assertFalse(result['complete'])
        await self.assert_blocked()

    async def test_no_generation_copy_succeeds_but_release_is_blocked(self):
        async def unavailable():
            raise main.WorkerError('Unavailable')
        self.worker.query_device_info = unavailable
        _, result = await self.complete()
        self.assertTrue(result['complete'])
        await self.assert_blocked()

    async def test_unsupported_audio_neighbor_is_not_silently_counted_as_complete(self):
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        from test_worker_sync import PACKETS
        audio = p.bytes_field(4, PACKETS[0]) + p.bytes_field(5, b'unsupported-audio')
        raw_page = p.bytes_field(3, p.bytes_field(2, audio))
        buffer = p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(5, 10) + p.bytes_field(6, raw_page)
        self.client.notify(p.bytes_field(2, buffer))
        await asyncio.sleep(.02)
        result = await self.worker.dispatch('stop_capture', {})
        self.assertFalse(result['complete'])
        self.assertEqual(result['pages'], 0)
        self.assertFalse(EncryptedIndex(self.worker.store).entries)
        await self.assert_blocked()

    async def test_encrypted_ledger_survives_worker_restart_with_fresh_identity_checks(self):
        await self.complete()
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        replacement = main.Worker(self.events.append)
        replacement.store = self.worker.store
        replacement.initialized = True
        replacement.tx = self.worker.tx
        replacement.client = self.client
        self.client.worker = replacement
        replacement.consumer = asyncio.create_task(replacement.consume())
        self.worker = replacement
        self.assertTrue((await self.preview())['canRelease'])
        self.client.generation['factoryResetId'] += 1
        await self.assert_blocked()

    async def test_all_duplicates_complete_metadata_only_and_release_proven(self):
        await self.complete()
        sid, result = await self.complete()
        self.assertTrue(result['complete'])
        self.assertTrue(result['unchanged'])
        self.assertFalse(result['started'])
        self.assertEqual(result['frames'], 0)
        self.assertNotIn('bytes', result)
        self.assertFalse(self.worker.store.path(sid).exists())
        self.assertTrue((await self.preview())['canRelease'])

    async def test_explicit_empty_metadata_only_and_no_batch_or_release(self):
        self.client.status = status_payload(0, 0, 100, 100)
        result = await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        self.assertTrue(result['empty'])
        self.assertFalse(result['started'])
        self.assertNotIn('bytes', result)
        self.assertNotIn(8, self.client.writes)
        await self.assert_blocked()

    async def test_pcm_cap_never_commits_partially_fed_page(self):
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        cap = self.worker.capture
        with patch('audio.MAX_CAPTURE_SECONDS', .00001):
            self.client.notify(page_payload(10))
            await asyncio.sleep(.05)
        self.assertNotIn(10, cap.snapshot.pages)
        self.assertFalse(cap.verified_identities)
        self.assertFalse(EncryptedIndex(self.worker.store).entries)
        await self.assert_blocked()

    async def test_unconfirmed_release_does_not_retry(self):
        await self.complete()
        self.client.confirm_release = False
        result = await self.release()
        self.assertFalse(result['confirmed'])
        with self.assertRaises(main.WorkerError):
            await self.release()
        self.assertEqual(self.client.writes.count(7), 1)

    async def test_failed_confirmation_query_returns_unconfirmed_without_retry(self):
        await self.complete()
        original = self.worker.query_device_status
        calls = 0
        async def fresh_then_fail():
            nonlocal calls
            calls += 1
            if calls > 1:
                raise main.WorkerError('Mock status failure')
            return await original()
        self.worker.query_device_status = fresh_then_fail
        result = await self.release()
        self.assertFalse(result['confirmed'])
        with self.assertRaises(main.WorkerError):
            await self.release()
        self.assertEqual(self.client.writes.count(7), 1)

    async def test_ambiguous_ack_write_invalidates_candidate_before_attempt(self):
        await self.complete()
        original = self.client.write_gatt_char
        async def fail_ack(char, data, response):
            content = p.fields(p.parse_packet(data).payload)
            if any(n == 7 for n, _, _ in content):
                self.assertIsNone(ReleaseLedger(self.worker.store).load())
                self.client.writes.append(7)
                raise TimeoutError('Mock ambiguous write')
            return await original(char, data, response)
        self.client.write_gatt_char = fail_ack
        with self.assertRaises(TimeoutError):
            await self.release()
        with self.assertRaises(main.WorkerError):
            await self.release()
        self.assertEqual(self.client.writes.count(7), 1)


class IdentityParserTests(unittest.TestCase):
    def test_zero_explicit_generation_accepted_nonzero_id_required(self):
        self.assertEqual(parse_device_info(info_payload(9), 9), GENERATION)
        for component in GENERATION:
            g = dict(GENERATION)
            del g[component]
            with self.assertRaises(ProtocolError):
                parse_device_info(info_payload(9, g), 9)
        g = dict(GENERATION, deviceId=0)
        with self.assertRaises(ProtocolError):
            parse_device_info(info_payload(9, g), 9)

    def test_stale_request_duplicate_wrongwire_and_malformed_trailing_fields_rejected(self):
        valid = info_payload(9)
        with self.assertRaises(ProtocolError):
            parse_device_info(valid, 10)
        for bad in (valid + p.bytes_field(1, b''), valid + b'\x80', p.bytes_field(1, p.bytes_field(1, b'wrong')) + p.bytes_field(6, p.int_field(1, 9))):
            with self.assertRaises(ProtocolError):
                parse_device_info(bad, 9)

    def test_capacity_read_not_transfer_bound_and_full_status_defaults_only_explicit(self):
        large = parse_status(status_payload(1, 200000, 0, 200000))
        self.assertEqual(large['expected'], 200000)
        with self.assertRaises(ProtocolError):
            Snapshot(large)
        full = p.bytes_field(5, p.bytes_field(5, p.int_field(5, 100)) + p.int_field(8, 1))
        self.assertEqual(parse_status(full)['free'], 0)
        with self.assertRaises(ProtocolError):
            parse_status(p.bytes_field(5, p.bytes_field(5, p.int_field(5, 100))))


if __name__ == '__main__':
    unittest.main()
