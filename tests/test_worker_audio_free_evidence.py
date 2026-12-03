"""Audio-free stored copies are sealed as evidence, never left as failing journals.

Reproduces the three leftover journal shapes found in a real 0.2.4 store and
the live path that produced the newest one (a part after a 32 MiB rollover
whose pages were all encrypted). Recovery and the live path keep every byte of
ciphertext, grant no dedup or release authority, and still fail loudly for
torn or unauthenticated journals.
"""
import asyncio
from pathlib import Path
import sys
import tempfile
import unittest
from release_assert import assert_release_stops_before
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import main
import protocol as p
from audio import OpusDecoder
from protocol import Reassembler
from storage import AudioStore, StorageError
from sync import EncryptedIndex, ReleaseLedger, generation_binding, page_identity
import test_worker_release as release_fixture
from test_worker_release import GENERATION
from test_worker_sync import HAS_RUNTIME, page_payload, status_payload

DEVICE_HASH = 'a' * 64


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class RecoveredAudioFreeShapeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AudioStore(self.temp.name, bytes(range(32)))

    def stored_part(self, sid, root=None, index=1):
        journal = self.store.begin(sid)
        journal.append({'kind': 'capture_part', 'rootSessionId': root or sid, 'partIndex': index})
        self.store.record_part(sid, root or sid, index)
        journal.append(Reassembler().checkpoint())
        journal.append({'kind': 'sync_generation', 'version': 1, 'generation': GENERATION,
                        'binding': generation_binding(GENERATION), 'deviceHash': DEVICE_HASH})
        return journal

    def assert_sealed_info(self, sid, original, part=None):
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertEqual(recovered, [])
        self.assertEqual(errors, [])
        info = self.store.recovery_info
        self.assertEqual(len(info), 1)
        self.assertEqual(info[0]['sessionId'], sid)
        self.assertEqual(info[0]['classification'], 'no_audio')
        self.assertEqual(info[0]['info'], 'Audio-free encrypted evidence retained')
        self.assertIs(info[0]['incompleteCustody'], True)
        for key, value in (part or {}).items():
            self.assertEqual(info[0][key], value)
        # Same ciphertext, retained-evidence form; no fake WAVE, no authority.
        self.assertFalse(self.store.path(sid, '.journal').exists())
        self.assertEqual(self.store.path(sid, '.source').read_bytes(), original)
        self.assertFalse(self.store.path(sid).exists())
        self.assertFalse(EncryptedIndex(self.store).entries)
        self.assertIsNone(ReleaseLedger(self.store).load())
        if part:
            self.assertEqual(self.store.catalog()[sid]['state'], 'evidence')
        # Not re-reported (or re-failed) on the next launch.
        self.assertEqual(self.store.recover(OpusDecoder), ([], []))
        self.assertEqual(self.store.recovery_info, [])

    def test_begin_and_gap_only_journal_is_retained_as_info(self):
        # a36d3a92: {begin: 1, gap: 1}, not torn.
        sid = str(uuid.uuid4())
        journal = self.store.begin(sid)
        journal.gap(1)
        journal.close()
        self.assert_sealed_info(sid, self.store.path(sid, '.journal').read_bytes())

    def test_notifications_that_never_formed_a_page_with_a_gap_are_retained_as_info(self):
        # 6923eec0: begin, capture_part, checkpoint, generation, notifications, gap.
        sid = str(uuid.uuid4())
        journal = self.stored_part(sid)
        payload = page_payload(10)
        half = len(payload) // 2
        for i in range(4):  # First fragments of messages whose second fragment never arrived.
            journal.notification(p.ble_wrapper(200 + i, payload[:half], 0, 2), at=1.0 + i)
        journal.gap(1)
        journal.close()
        self.assert_sealed_info(sid, self.store.path(sid, '.journal').read_bytes(), {'rootSessionId': sid, 'partIndex': 1})

    def test_rolled_part_with_only_encrypted_pages_is_retained_as_info(self):
        # 65e84547: child part after a rollover, notifications and sync_page records, zero Opus.
        root, sid = str(uuid.uuid4()), str(uuid.uuid4())
        journal = self.stored_part(sid, root, 2)
        for i, index in enumerate((20, 21, 22)):
            payload = page_payload(index, encrypted=True)
            journal.notification(p.ble_wrapper(300 + i, payload), at=1.0 + i)
            raw_page = p.fields(p.fields(payload)[0][2])[5][2]
            identity, raw_hash = page_identity(DEVICE_HASH, 4, 2, index, raw_page)
            journal.append({'kind': 'sync_page', 'identity': identity, 'rawHash': raw_hash,
                            'session': 4, 'run': 2, 'pageIndex': index})
        journal.close()
        self.assert_sealed_info(sid, self.store.path(sid, '.journal').read_bytes(), {'rootSessionId': root, 'partIndex': 2})

    def test_crash_after_sync_page_of_a_playable_page_stays_an_error_and_keeps_the_journal(self):
        # The live copy journals sync_page before that page's Opus; a crash between
        # them leaves a playable page with no Opus records. It must not be sealed
        # as audio-free evidence, or its audio would drop out of recovery for good.
        for pages in (((20, False),), ((20, True), (21, False))):
            sid = str(uuid.uuid4())
            journal = self.stored_part(sid)
            for i, (index, encrypted) in enumerate(pages):
                payload = page_payload(index, encrypted=encrypted)
                journal.notification(p.ble_wrapper(300 + i, payload), at=1.0 + i)
                raw_page = p.fields(p.fields(payload)[0][2])[5][2]
                identity, raw_hash = page_identity(DEVICE_HASH, 4, 2, index, raw_page)
                journal.append({'kind': 'sync_page', 'identity': identity, 'rawHash': raw_hash,
                                'session': 4, 'run': 2, 'pageIndex': index})
            journal.close()
            path = self.store.path(sid, '.journal')
            original = path.read_bytes()
            recovered, errors = self.store.recover(OpusDecoder)
            self.assertEqual(recovered, [])
            self.assertEqual([e['sessionId'] for e in errors], [sid])
            self.assertEqual(self.store.recovery_info, [])
            self.assertEqual(path.read_bytes(), original)
            self.assertFalse(self.store.path(sid, '.source').exists())
            self.assertNotEqual(self.store.catalog()[sid].get('state'), 'evidence')
            path.unlink()

    def test_audio_free_sync_page_that_cannot_be_rebuilt_stays_an_error(self):
        sid = str(uuid.uuid4())
        journal = self.stored_part(sid)
        journal.append({'kind': 'sync_page', 'identity': 'b' * 64, 'rawHash': 'c' * 64,
                        'session': 4, 'run': 2, 'pageIndex': 20})
        journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertEqual([e['sessionId'] for e in errors], [sid])
        self.assertTrue(self.store.path(sid, '.journal').exists())
        self.assertFalse(self.store.path(sid, '.source').exists())

    def test_torn_or_unauthenticated_audio_free_journals_stay_errors(self):
        sid = str(uuid.uuid4())
        journal = self.stored_part(sid)
        journal.gap(1)
        journal.close()
        path = self.store.path(sid, '.journal')
        original = path.read_bytes()
        for altered in (original + b'\x00\x00', original[:-1] + bytes([original[-1] ^ 1])):
            path.write_bytes(altered)
            recovered, errors = self.store.recover(OpusDecoder)
            self.assertEqual(recovered, [])
            self.assertEqual([e['sessionId'] for e in errors], [sid])
            self.assertEqual(self.store.recovery_info, [])
            self.assertEqual(path.read_bytes(), altered)
            self.assertFalse(self.store.path(sid, '.source').exists())

    def test_empty_or_duplicate_marker_cannot_bless_incomplete_audio_free_custody(self):
        for classification in ('empty', 'duplicate'):
            sid = str(uuid.uuid4())
            journal = self.stored_part(sid)
            journal.gap(1)
            journal.append({'kind': 'sync_evidence', 'classification': classification})
            journal.close()
            recovered, errors = self.store.recover(OpusDecoder)
            self.assertEqual([e['sessionId'] for e in errors], [sid])
            self.assertTrue(self.store.path(sid, '.journal').exists())
            self.store.path(sid, '.journal').unlink()

    def test_existing_source_is_never_overwritten(self):
        sid = str(uuid.uuid4())
        journal = self.store.begin(sid)
        journal.gap(1)
        journal.close()
        self.store.path(sid, '.source').write_bytes(b'prior evidence')
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertEqual([e['sessionId'] for e in errors], [sid])
        self.assertEqual(self.store.path(sid, '.source').read_bytes(), b'prior evidence')
        self.assertTrue(self.store.path(sid, '.journal').exists())
        with self.assertRaises(StorageError):
            self.store.retain_recovered_evidence(sid, self.store.path(sid, '.journal'))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class LiveAudioFreePartTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release_fixture.ReleaseTests.asyncSetUp
    asyncTearDown = release_fixture.ReleaseTests.asyncTearDown

    async def begin(self, oldest=10, newest=11):
        self.client.status = status_payload(oldest, newest, 500, 1000)
        sid = str(uuid.uuid4())
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        return sid

    async def push(self, payload):
        self.client.rx_index += 1
        self.worker.process_notification(self.worker.capture, p.ble_wrapper(self.client.rx_index, payload))
        await asyncio.sleep(0)

    def journals(self):
        return list(self.worker.store.directory.glob('*.journal'))

    async def test_part_after_rollover_with_only_encrypted_pages_is_sealed_not_left_for_recovery(self):
        root = await self.begin(10, 12)
        with patch.object(main, 'STORED_JOURNAL_TARGET', 1):  # Roll after every whole message.
            await self.push(page_payload(10))
            cap = self.worker.capture
            self.assertEqual(cap.part_index, 2)
            child = cap.part_sid
            await self.push(page_payload(11, encrypted=True))
            self.assertEqual(cap.part_index, 3)
            last = cap.part_sid
            await self.push(page_payload(12, encrypted=True))
            # Every index 10..12 has now been received (two encrypted), so the copy
            # stops by itself with reason 'received' instead of waiting for an idle
            # timeout or a manual Stop. It is never complete or released.
            for _ in range(200):
                if self.worker.capture is None:
                    break
                await asyncio.sleep(.01)
        result = [e['data'] for e in self.events if e.get('event') == 'capture_stopped'][-1]
        self.assertEqual(result['reason'], 'received')
        self.assertFalse(result['complete'])
        self.assertEqual(result['unsupportedPages'], 2)
        self.assertEqual(result['unreadablePages'], 2)
        self.assertEqual(result['missingPages'], 0, 'encrypted pages were received; they are not "not received"')
        self.assertEqual([x['sessionId'] for x in result['parts']], [root])
        self.assertEqual(self.journals(), [])
        evidence = {x['sessionId']: x for x in result['evidenceParts']}
        self.assertEqual(evidence[child]['classification'], 'no_audio')
        self.assertEqual(evidence[last]['classification'], 'no_audio')
        for sid, index in ((child, 2), (last, 3)):
            self.assertFalse(self.worker.store.path(sid).exists())
            records, torn = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
            self.assertFalse(torn)
            self.assertEqual(records[1], {'kind': 'capture_part', 'rootSessionId': root, 'partIndex': index})
            self.assertTrue(any(r['kind'] == 'sync_page' for r in records))
            self.assertFalse(any(r['kind'] == 'opus' for r in records))
            self.assertEqual(self.worker.store.catalog()[sid]['state'], 'evidence')
        # Only the playable page is indexed; encrypted pages gain no authority.
        self.assertEqual({e['source'] for e in EncryptedIndex(self.worker.store).entries}, {root})
        assert_release_stops_before(self, self.worker.store, 11)
        self.assertEqual(self.worker.store.recover(OpusDecoder), ([], []))
        self.assertNotIn(7, self.client.writes)

    async def assert_final_unplayable_part_after_duplicate_is_no_audio(self, final_payload):
        await self.begin(10, 12)
        with patch.object(main, 'STORED_JOURNAL_TARGET', 1):  # Roll after every whole message.
            await self.push(page_payload(10))
            cap = self.worker.capture
            dup = cap.part_sid
            await self.push(page_payload(10))  # Same page again: a duplicate-only part.
            self.assertTrue(cap.snapshot.duplicates)
            last = cap.part_sid
        await self.push(final_payload)  # The final part receives only this message.
        self.assertEqual(cap.part_sid, last)
        result = await self.worker.dispatch('stop_capture', {})
        self.assertFalse(result['complete'])
        self.assertEqual(self.journals(), [])
        evidence = {x['sessionId']: x['classification'] for x in result['evidenceParts']}
        # The duplicate-only part held no page of its own: deleted, not kept as evidence.
        self.assertNotIn(dup, evidence)
        self.assertFalse(self.worker.store.path(dup, '.source').exists())
        self.assertGreaterEqual(result['discardedParts'], 1)
        self.assertEqual(evidence[last], 'no_audio')
        records, torn = self.worker.store.records_path(self.worker.store.path(last, '.source'))
        self.assertEqual([r['classification'] for r in records if r['kind'] == 'sync_evidence'], ['no_audio'])
        assert_release_stops_before(self, self.worker.store, 11)

    async def test_final_part_with_only_an_io_error_page_never_claims_duplicate(self):
        buffer = (p.int_field(1, 2) + p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(4, 11) +
                  p.int_field(5, 11) + p.bytes_field(6, b'\x01') + p.int_field(7, 5))
        await self.assert_final_unplayable_part_after_duplicate_is_no_audio(p.bytes_field(2, buffer))

    async def test_final_part_with_only_an_unparsable_stored_message_never_claims_duplicate(self):
        buffer = p.int_field(1, 2) + p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(4, 11) + p.int_field(5, 11)
        await self.assert_final_unplayable_part_after_duplicate_is_no_audio(p.bytes_field(2, buffer))

    async def test_final_part_with_only_a_lost_fragment_is_deleted_not_left_for_recovery(self):
        root = await self.begin(10, 11)
        cap = self.worker.capture
        payload = page_payload(10)
        self.client.rx_index += 1
        self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, payload[:len(payload) // 2], 0, 2))
        result = await self.worker.dispatch('stop_capture', {})
        self.assertGreater(result['gaps'], 0)
        self.assertEqual(self.journals(), [])
        # Half a message can never rebuild a page, and the page stays missing (the
        # copy is incomplete and the next sync asks for it again): nothing to keep.
        self.assertNotIn('evidenceParts', result)
        self.assertEqual(result['discardedParts'], 1)
        self.assertFalse(result['complete'])
        self.assertFalse(self.worker.store.path(root, '.source').exists())
        self.assertEqual(self.worker.store.recover(OpusDecoder), ([], []))
        self.assertIsNone(ReleaseLedger(self.worker.store).load())

    async def test_stop_before_status_snapshot_seals_the_journal_and_still_reports(self):
        sid = str(uuid.uuid4())
        original = self.client.write_gatt_char
        async def no_status(char, data, response):  # The status request is never answered.
            if next(n for n, _, _ in p.fields(p.parse_packet(data).payload) if n != 30) != 21:
                await original(char, data, response)
        self.client.write_gatt_char = no_status
        task = asyncio.create_task(self.worker.start_sync({'sessionId': sid}))
        for _ in range(200):
            if self.worker.capture is not None and self.worker.capture.status_future is not None:
                break
            await asyncio.sleep(.01)
        cap = self.worker.capture
        with self.assertRaises(main.WorkerError):
            await self.worker.stop_capture('user')
        self.client.write_gatt_char = original
        cap.status_future.cancel()
        await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(self.journals(), [])
        self.assertTrue(self.worker.store.path(sid, '.source').exists())
        self.assertEqual(self.worker.store.recover(OpusDecoder), ([], []))


if __name__ == '__main__':
    unittest.main()
