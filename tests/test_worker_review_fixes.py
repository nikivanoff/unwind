"""Regression tests for confirmed review findings #1, #2/#19, #3, #4 and #7 (worker side)."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import protocol as p
from protocol import ProtocolError
from sync import EncryptedIndex, ReleaseLedger, parse_time_response
from timeline import PartTimeline, valid_metadata
import test_worker_gaps as gaps
import test_worker_parts as parts
from test_worker_clock import time_reply
from test_worker_sync import HAS_RUNTIME, PACKETS

T0 = 1_795_708_800_000
SID_A = '00000000-0000-4000-8000-0000000000a1'
SID_B = '00000000-0000-4000-8000-0000000000b2'


class ClockJumpTimelineTests(unittest.TestCase):
    """#2/#19: a backwards pendant clock jump inside one part."""

    def test_backwards_jump_still_produces_valid_metadata(self):
        timeline = PartTimeline()
        timeline.note(0.0, T0)
        timeline.note(10.0, T0 - 3_600_000)  # clock set back one hour mid-part
        meta = timeline.metadata(12.0)
        self.assertTrue(valid_metadata(meta), meta)
        self.assertEqual(meta['recordedStart'], T0)
        self.assertEqual(meta['recordedEnd'], T0 + 10_000)  # latest end of any anchored stretch
        self.assertEqual(len(meta['timeline']), 2)

    def test_forward_clock_unchanged(self):
        timeline = PartTimeline()
        timeline.note(0.0, T0)
        timeline.note(10.0, T0 + 3_600_000)
        self.assertEqual(timeline.metadata(12.0)['recordedEnd'], T0 + 3_602_000)


class ClockErrorTests(unittest.TestCase):
    """#3: a SetCurrentTime rejected with an error category is not a set clock."""

    def reply(self, category):
        error = p.int_field(1, category) + p.bytes_field(2, b'rejected')
        body = p.int_field(1, 1) + p.int_field(2, 0) + p.int_field(3, 0)
        return p.bytes_field(3, body) + p.bytes_field(6, p.int_field(1, 5) + p.bytes_field(2, error))

    def test_error_category_raises(self):
        with self.assertRaises(ProtocolError):
            parse_time_response(self.reply(3), 5)

    def test_zero_category_and_no_error_are_accepted(self):
        self.assertEqual(parse_time_response(self.reply(0), 5)['rtcSyncRelative'], 1)
        self.assertEqual(parse_time_response(time_reply(5), 5)['rtcSyncRelative'], 12345)


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class CatalogTimelineTests(unittest.TestCase):
    """#2/#19: one invalid timeline must not reject the whole catalog."""

    def setUp(self):
        from storage import AudioStore
        self.temp = tempfile.TemporaryDirectory()
        self.store = AudioStore(self.temp.name, bytes(range(32)))

    def tearDown(self):
        self.temp.cleanup()

    def audio(self, sid, **extra):
        return {'sessionId': sid, 'duration': 12.0, 'audioFormat': 'wav', 'bytes': 1000, 'frames': 600, 'gaps': 0, **extra}

    def test_record_part_drops_invalid_timeline_fields(self):
        bad = {'recordedStart': T0, 'recordedEnd': T0 - 50_000, 'timeline': [[0.0, T0], [10.0, T0 - 60_000]]}
        with patch('storage.os.fsync', return_value=None):
            self.store.record_part(SID_A, SID_A, 1, self.audio(SID_A, **bad))
        from storage import AudioStore
        entries = AudioStore(self.temp.name, bytes(range(32))).catalog()
        self.assertEqual(entries[SID_A]['state'], 'finalized')
        self.assertFalse({'recordedStart', 'recordedEnd', 'timeline'} & set(entries[SID_A]))

    def test_catalog_strips_one_invalid_timeline_instead_of_raising(self):
        from storage import AudioStore, CATALOG_AAD, CATALOG_MAGIC
        from sync import atomic_encrypted
        good = {'recordedStart': T0, 'recordedEnd': T0 + 12_000, 'timeline': [[0.0, T0]]}
        entries = {
            SID_A: {'rootSessionId': SID_A, 'partIndex': 1, 'state': 'finalized', **self.audio(SID_A),
                    'recordedStart': T0, 'recordedEnd': T0 - 50_000, 'timeline': [[0.0, T0], [10.0, T0 - 60_000]]},
            SID_B: {'rootSessionId': SID_B, 'partIndex': 1, 'state': 'finalized', **self.audio(SID_B, **good)},
        }
        with patch('storage.os.fsync', return_value=None):
            atomic_encrypted(self.store, self.store.directory / '.capture-parts.enc', entries, CATALOG_MAGIC, CATALOG_AAD)
        loaded = AudioStore(self.temp.name, bytes(range(32))).catalog()
        self.assertEqual(set(loaded), {SID_A, SID_B})
        self.assertFalse({'recordedStart', 'recordedEnd', 'timeline'} & set(loaded[SID_A]))
        self.assertEqual(loaded[SID_B]['recordedEnd'], T0 + 12_000)


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class TransportLossDedupTests(unittest.IsolatedAsyncioTestCase):
    """#1: strict sources are preferred; tolerant-only dedup is reported honestly."""
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push
    wait_stop = parts.StoredPartTests.wait_stop
    copy_with_lost_fragment = gaps.LostFragmentTests.copy_with_lost_fragment

    async def clean_copy(self, prior_stops):
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]
        root = await self.begin(10, 12)
        for page in (10, 11, 12):
            await self.push(parts.multi_page(page, packets))
        return root, await self.wait_stop(prior_stops)

    async def test_clean_copy_deduped_against_lossy_source_proves_each_page_and_can_free(self):
        """Since 0.2.10 a page is proved on its own: a fragment lost elsewhere in its
        source drops only that message. Before, such pages could never be freed."""
        with patch('storage.os.fsync', return_value=None):
            lossy, _, first = await self.copy_with_lost_fragment()
            second, result = await self.clean_copy(1)
        self.assertFalse(first['complete'], 'the copy that lost a fragment is itself never complete')
        self.assertFalse(self.worker.store.path(second).exists(), 'pages are not copied again')
        self.assertTrue(self.worker.store.path(lossy).exists())
        self.assertTrue(result['complete'], result)
        self.assertTrue(result['unchanged'], result)
        self.assertNotIn('transportLossPages', result)
        candidate = ReleaseLedger(self.worker.store).load()
        self.assertIsNotNone(candidate)
        self.assertEqual({p['source'] for p in candidate['pages']}, {lossy})
        self.assertTrue(ReleaseLedger(self.worker.store).verified(candidate, EncryptedIndex(self.worker.store)))
        # Still byte for byte: a changed lossy source proves nothing.
        path = self.worker.store.path(lossy, '.source')
        data = bytearray(path.read_bytes()); data[-3] ^= 1; path.write_bytes(bytes(data))
        self.assertFalse(ReleaseLedger(self.worker.store).verified(candidate, EncryptedIndex(self.worker.store)))

    async def test_reference_prefers_strictly_valid_source(self):
        with patch('storage.os.fsync', return_value=None):
            lossy, _, _ = await self.copy_with_lost_fragment()
            lossy_entries = list(EncryptedIndex(self.worker.store).entries)
            (self.worker.store.directory / '.sync-index.enc').unlink()
            clean, _ = await self.clean_copy(1)
            index = EncryptedIndex(self.worker.store)
            index.entries = lossy_entries + index.entries  # lossy source listed first
            index.save()
            index = EncryptedIndex(self.worker.store)
            index.tolerate_gaps = True
            for identity in {e['identity'] for e in lossy_entries}:
                entry, strict = index.lookup(identity)
                self.assertEqual(entry['source'], clean)
                self.assertTrue(strict)
            third, result = await self.clean_copy(2)
        self.assertFalse(self.worker.store.path(third).exists())
        self.assertTrue(result['complete'], result)
        self.assertNotIn('transportLossPages', result)
        ledger = ReleaseLedger(self.worker.store)
        self.assertTrue(ledger.verified(ledger.load(), EncryptedIndex(self.worker.store)))
        self.assertTrue(all(page['source'] == clean for page in ledger.load()['pages']))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class PreservedRecoveryGapTests(unittest.IsolatedAsyncioTestCase):
    """#4: preserved-audio recovery counts parser errors and gaps like a fresh recovery."""
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push

    async def test_preserved_branch_reports_same_gaps(self):
        from audio import OpusDecoder
        from storage import AudioStore
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]
        root = await self.begin(10, 12)
        cap = self.worker.capture
        await self.push(parts.multi_page(10, packets))
        self.client.rx_index += 1
        self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'', 0, 2))
        self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'', 1, 3))
        await self.push(parts.multi_page(11, packets))
        self.worker.capture = None
        cap.timer.cancel()
        cap.journal.close()
        store = AudioStore(self.temp.name, bytes(range(32)))
        first, errors = store.recover(OpusDecoder)
        self.assertEqual(errors, [])
        fresh = next(x for x in first if x['sessionId'] == root)
        self.assertGreaterEqual(fresh['gaps'], 1)
        # Crash between publishing the WAVE and sealing the journal: audio exists, journal remains.
        store.path(root, '.source').replace(store.path(root, '.journal'))
        restarted = AudioStore(self.temp.name, bytes(range(32)))
        second, errors = restarted.recover(OpusDecoder)
        self.assertEqual(errors, [])
        preserved = next(x for x in second if x['sessionId'] == root)
        self.assertIn('preserved', preserved['warning'])
        self.assertEqual(preserved['gaps'], fresh['gaps'])


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class IndexedKeeperTests(unittest.IsolatedAsyncioTestCase):
    """#7: never report the dedup index's source part as a duplicate."""
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push
    wait_stop = parts.StoredPartTests.wait_stop
    copy_with_lost_fragment = gaps.LostFragmentTests.copy_with_lost_fragment

    async def test_index_source_is_kept_even_when_listed_last(self):
        with patch('storage.os.fsync', return_value=None):
            first, _, _ = await self.copy_with_lost_fragment()
            (self.worker.store.directory / '.sync-index.enc').unlink()
            second, _, _ = await self.copy_with_lost_fragment(prior_stops=1)
        sources = {e['source'] for e in EncryptedIndex(self.worker.store).entries}
        self.assertEqual(sources, {second})
        index_before = (self.worker.store.directory / '.sync-index.enc').read_bytes()
        result = await self.worker.dispatch('find_duplicate_parts', {'sessionIds': [first, second]})
        self.assertEqual([d['sessionId'] for d in result['duplicates']], [first])
        self.assertEqual(result['duplicates'][0]['duplicateOf'], [second])
        self.assertEqual(result['kept'], 1)
        self.assertEqual((self.worker.store.directory / '.sync-index.enc').read_bytes(), index_before, 'read-only')


if __name__ == '__main__':
    unittest.main()
