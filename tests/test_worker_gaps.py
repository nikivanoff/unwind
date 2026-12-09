"""Lost BLE fragments must not void a stored part or make every sync re-copy the same pages.

Reproduces the v0.1.7/0.2.0 field report: each automatic sync received the
first ~213 pages, a few notification fragments were lost, source verification
rejected the whole part, no page entered the dedup index, and the next sync
copied the same pages again (a new duplicate part every retry).
"""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import protocol as p
from sync import EncryptedIndex, ReleaseLedger, verify_source_pages
import test_worker_parts as parts
from test_worker_sync import HAS_RUNTIME, PACKETS


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class LostFragmentTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push
    wait_stop = parts.StoredPartTests.wait_stop

    async def copy_with_lost_fragment(self, prior_stops=0):
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]
        root = await self.begin(10, 12)
        cap = self.worker.capture
        await self.push(parts.multi_page(10, packets))
        # A message whose second fragment never arrives: the runtime drops it as a gap.
        self.client.rx_index += 1
        self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x01', 0, 2))
        await self.push(parts.multi_page(11, packets))
        await self.push(parts.multi_page(12, packets))
        result = await self.wait_stop(prior_stops)
        return root, cap, result

    async def test_part_with_lost_fragment_verifies_and_pages_are_indexed(self):
        with patch('storage.os.fsync', return_value=None):
            root, cap, result = await self.copy_with_lost_fragment()
        self.assertNotEqual(result.get('category'), 'source_auth_failed', result)
        self.assertNotEqual((result.get('failureReason') or {}).get('phase'), 'source_verify', result)
        self.assertEqual(len(result['parts']), 1)
        records, _ = self.worker.store.records_path(self.worker.store.path(root, '.source'))
        self.assertTrue(verify_source_pages(records, cap.device_hash, tolerate_gaps=True))
        with self.assertRaises(Exception):
            verify_source_pages(records, cap.device_hash)  # strict replay still sees the gap
        index = EncryptedIndex(self.worker.store)
        self.assertEqual(len({e['identity'] for e in index.entries}), 3, 'all three accepted pages are recorded as copied')

    async def test_part_with_malformed_notification_verifies_like_the_live_copy(self):
        """Field report 0.2.1: parserErrors == gaps == 10 and source_verify still failed."""
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]
        with patch('storage.os.fsync', return_value=None):
            root = await self.begin(10, 12)
            cap = self.worker.capture
            await self.push(parts.multi_page(10, packets))
            # Same transport index announced with two different fragment counts:
            # the live parser raises "Conflicting fragment count" and skips it.
            self.client.rx_index += 1
            self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x01', 0, 2))
            self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x02', 1, 3))
            await self.push(parts.multi_page(11, packets))
            await self.push(parts.multi_page(12, packets))
            result = await self.wait_stop(0)
        self.assertGreaterEqual(cap.parser_errors, 1, 'the live copy saw a parser error')
        self.assertNotEqual((result.get('failureReason') or {}).get('phase'), 'source_verify', result)
        records, _ = self.worker.store.records_path(self.worker.store.path(root, '.source'))
        self.assertTrue(verify_source_pages(records, cap.device_hash, tolerate_gaps=True))
        self.assertEqual(len({e['identity'] for e in EncryptedIndex(self.worker.store).entries}), 3)

    async def test_interrupted_copy_with_malformed_notification_recovers_on_restart(self):
        """Field notice (old wording): 'Audio recovery failed; encrypted custody evidence retained' on every start."""
        from audio import OpusDecoder
        from storage import AudioStore
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]
        root = await self.begin(10, 12)
        cap = self.worker.capture
        await self.push(parts.multi_page(10, packets))
        self.client.rx_index += 1
        self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x01', 0, 2))
        self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x02', 1, 3))
        await self.push(parts.multi_page(11, packets))
        # Process loss mid-copy: the journal is left behind unfinalized.
        self.worker.capture = None
        cap.timer.cancel()
        cap.journal.close()
        restarted = AudioStore(self.temp.name, bytes(range(32)))
        recovered, errors = restarted.recover(OpusDecoder)
        self.assertEqual(errors, [])
        record = next(x for x in recovered if x['sessionId'] == root)
        self.assertEqual(record['frames'], 100)
        self.assertGreaterEqual(record['gaps'], 1, 'the loss stays visible as a capture warning')

    async def test_next_sync_does_not_copy_the_same_pages_again(self):
        with patch('storage.os.fsync', return_value=None):
            first_root, _, _ = await self.copy_with_lost_fragment()
            second_root, _, second = await self.copy_with_lost_fragment(prior_stops=1)
        audio_parts = [part for part in second.get('parts', []) if self.worker.store.path(part['sessionId']).exists()]
        self.assertEqual(audio_parts, [], 'no duplicate audio part is created for pages already copied')
        self.assertFalse(self.worker.store.path(second_root).exists())
        self.assertTrue(self.worker.store.path(first_root).exists())

    async def test_a_lost_fragment_elsewhere_still_lets_whole_received_pages_be_freed(self):
        """Since 0.2.10/0.2.11: each page is proved on its own; the lost message was not a page."""
        with patch('storage.os.fsync', return_value=None):
            _, _, result = await self.copy_with_lost_fragment()
        self.assertFalse(result['complete'], 'the copy itself is never complete with a lost fragment')
        ledger = ReleaseLedger(self.worker.store)
        candidate = ledger.load()
        self.assertEqual(candidate['snapshot']['newest'], 12)
        self.assertTrue(ledger.verified(candidate, EncryptedIndex(self.worker.store)))



@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class DuplicateScanTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push
    wait_stop = parts.StoredPartTests.wait_stop
    copy_with_lost_fragment = LostFragmentTests.copy_with_lost_fragment

    async def legacy_duplicate_pair(self):
        """Two copies of the same pages, as pre-0.2.0 retries left behind."""
        with patch('storage.os.fsync', return_value=None):
            first, _, _ = await self.copy_with_lost_fragment()
            (self.worker.store.directory / '.sync-index.enc').unlink()  # forget what was copied
            second, _, _ = await self.copy_with_lost_fragment(prior_stops=1)
            # Pre-0.2.0 copies never entered the index; an indexed source is
            # always kept (see test_worker_review_fixes.IndexedKeeperTests).
            (self.worker.store.directory / '.sync-index.enc').unlink()
        self.assertTrue(self.worker.store.path(second).exists())
        return first, second

    async def test_exact_repeat_is_reported_against_the_preferred_copy(self):
        first, second = await self.legacy_duplicate_pair()
        result = await self.worker.dispatch('find_duplicate_parts', {'sessionIds': [first, second]})
        self.assertEqual([d['sessionId'] for d in result['duplicates']], [second])
        self.assertEqual(result['duplicates'][0]['duplicateOf'], [first])
        self.assertEqual(result['kept'], 1)
        reversed_order = await self.worker.dispatch('find_duplicate_parts', {'sessionIds': [second, first]})
        self.assertEqual([d['sessionId'] for d in reversed_order['duplicates']], [first])

    async def test_part_with_any_unique_page_is_kept_and_missing_sources_are_reported(self):
        first, second = await self.legacy_duplicate_pair()
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]
        with patch('storage.os.fsync', return_value=None):
            third = await self.begin(10, 13)
            for page in (10, 11, 12, 13):  # page 13 exists only here
                await self.push(parts.multi_page(page, packets))
            await self.wait_stop(2)
            (self.worker.store.directory / '.sync-index.enc').unlink()  # legacy: unindexed
        self.assertTrue(self.worker.store.path(third).exists())
        missing = '00000000-0000-4000-8000-0000000000ff'
        result = await self.worker.dispatch('find_duplicate_parts', {'sessionIds': [first, second, third, missing]})
        self.assertEqual([d['sessionId'] for d in result['duplicates']], [second])
        self.assertEqual(result['unreadable'], [missing])
        self.assertEqual(result['kept'], 2)


if __name__ == '__main__':
    unittest.main()
