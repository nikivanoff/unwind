"""Idle syncs must not pile up copy streams, and the ones already kept are removed safely."""
import asyncio
from pathlib import Path
import sys
import unittest
import unittest.mock
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from evidence import prune_redundant_evidence
import test_worker_restart_dedup as restart_tests
from test_worker_sync import HAS_RUNTIME, PACKETS, page_payload, status_payload
from test_worker_status_pages import status_payload_page

Harness = restart_tests.RestartDedupTests


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class EvidencePruneTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = Harness.asyncSetUp
    asyncTearDown = Harness.asyncTearDown
    preview = Harness.preview
    copy = Harness.copy
    restart = Harness.restart

    def sources(self):
        return {path.stem for path in self.worker.store.directory.glob('*.source')}

    async def old_idle_copy(self, payloads):
        """What every idle sync did before 0.2.9: seal the whole stream as evidence."""
        with unittest.mock.patch.object(main.Worker, 'discard_redundant_part', return_value=False):
            return await self.copy(payloads)

    async def test_idle_sync_keeps_no_stream(self):
        first, _ = await self.copy([page_payload(10), page_payload(11)])
        before = self.sources()
        second, result = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(result['unchanged'])
        self.assertEqual(result['discardedParts'], 1)
        self.assertEqual(self.sources(), before, 'an idle sync leaves nothing on disk')
        self.assertFalse(list(self.worker.store.directory.glob('*.journal')))
        self.assertTrue((await self.preview())['canRelease'])

    async def test_old_idle_streams_are_removed_and_nothing_is_copied_again(self):
        first, _ = await self.copy([page_payload(10), page_payload(11)])
        idle = [(await self.old_idle_copy([page_payload(10), page_payload(11)]))[0] for _ in range(2)]
        self.assertTrue(all(self.worker.store.path(sid, '.source').exists() for sid in idle))
        result = prune_redundant_evidence(self.worker.store, [])
        self.assertEqual(result['removed'], 2)
        self.assertGreater(result['bytes'], 0)
        self.assertEqual(result['kept'], [])
        self.assertEqual(self.sources(), {first})
        for sid in idle:
            self.assertTrue(self.worker.store.path(sid, '.deleted').exists())
        self.assertTrue(self.worker.store.path(first).exists())
        sid, after = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(after['unchanged'], after)
        self.assertTrue((await self.preview())['canRelease'])

    async def test_streams_after_a_restart_are_removed_too(self):
        first, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        idle, _ = await self.old_idle_copy([page_payload(10), page_payload(11)])
        self.assertEqual(prune_redundant_evidence(self.worker.store, [])['removed'], 1)
        self.assertFalse(self.worker.store.path(idle, '.source').exists())

    async def test_protected_and_unheld_streams_are_kept(self):
        first, _ = await self.copy([page_payload(10), page_payload(11)])
        protected, _ = await self.old_idle_copy([page_payload(10), page_payload(11)])
        # A stream holding a page no kept part holds (beyond the snapshot, so never journaled).
        unheld, _ = await self.old_idle_copy([page_payload(10), page_payload(12, PACKETS[1]), page_payload(11)])
        result = prune_redundant_evidence(self.worker.store, [protected])
        self.assertEqual(result['removed'], 0)
        self.assertEqual(result['kept'], [unheld])
        self.assertTrue(self.worker.store.path(protected, '.source').exists())
        self.assertTrue(self.worker.store.path(unheld, '.source').exists())

    async def test_stream_with_a_pendant_io_error_page_is_kept(self):
        await self.copy([page_payload(10), page_payload(11)])
        buffer = (p.int_field(1, 2) + p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(4, 11) +
                  p.int_field(5, 11) + p.bytes_field(6, b'') + p.int_field(7, 5))
        faulty = str(uuid.uuid4())
        with unittest.mock.patch.object(main.Worker, 'discard_redundant_part', return_value=False):
            await self.worker.dispatch('start_sync', {'sessionId': faulty})
            self.client.notify(page_payload(10))
            await asyncio.sleep(.02)
            self.client.notify(p.bytes_field(2, buffer))
            await asyncio.sleep(.05)
            await self.worker.dispatch('stop_capture', {})
        self.assertTrue(self.worker.store.path(faulty, '.source').exists())
        self.assertEqual(prune_redundant_evidence(self.worker.store, [])['removed'], 0)
        self.assertTrue(self.worker.store.path(faulty, '.source').exists())

    async def test_status_page_journaled_only_by_a_non_keeper_is_kept(self):
        # The status page's only bytes are in a stream that is neither audio nor indexed.
        await self.copy([page_payload(10), page_payload(11)])
        self.client.status = status_payload(10, 12)
        with unittest.mock.patch.object(main.Worker, 'index_evidence_part', return_value=None):
            lone, _ = await self.old_idle_copy([page_payload(10), page_payload(11), status_payload_page(12)])
        self.assertTrue(self.worker.store.path(lone, '.source').exists())
        self.assertEqual(prune_redundant_evidence(self.worker.store, [])['removed'], 0)

    async def test_nothing_is_read_when_there_is_nothing_to_check(self):
        await self.copy([page_payload(10), page_payload(11)])
        with unittest.mock.patch.object(self.worker.store, 'records_path', side_effect=AssertionError('decrypted')):
            result = prune_redundant_evidence(self.worker.store, [])
        self.assertEqual((result['removed'], result['bytes'], result['kept']), (0, 0, []))

    async def test_worker_refuses_during_a_copy(self):
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        with self.assertRaises(main.WorkerError):
            await self.worker.dispatch('prune_evidence', {'protect': []})

    async def test_catalog_keeps_no_entry_for_removed_parts(self):
        await self.copy([page_payload(10), page_payload(11)])
        idle = (await self.old_idle_copy([page_payload(10), page_payload(11)]))[0]
        discarded, _ = await self.copy([page_payload(10), page_payload(11)])
        catalog = self.worker.store.catalog()
        self.assertNotIn(discarded, catalog, 'a deleted part leaves no catalog entry')
        self.assertIn(idle, catalog)
        prune_redundant_evidence(self.worker.store, [])
        self.assertNotIn(idle, self.worker.store.catalog())
        self.assertEqual(self.worker.store.orphan_parts(), [])

    async def test_a_failed_delete_leaves_the_journal_for_recovery_not_an_error(self):
        await self.copy([page_payload(10), page_payload(11)])
        with unittest.mock.patch.object(self.worker.store, 'discard_journal', side_effect=OSError('locked')):
            sid, result = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(result['complete'], result)
        from audio import OpusDecoder
        self.worker.store.recover(OpusDecoder)
        self.assertFalse(list(self.worker.store.directory.glob('*.journal')))

    async def test_remembered_streams_are_skipped_only_while_the_index_is_unchanged(self):
        await self.copy([page_payload(10), page_payload(11)])
        unheld, _ = await self.old_idle_copy([page_payload(10), page_payload(12, PACKETS[1]), page_payload(11)])
        first = prune_redundant_evidence(self.worker.store, [])
        self.assertEqual(first['kept'], [unheld])
        skip = {'ids': first['kept'], 'indexEntries': first['indexEntries']}
        with unittest.mock.patch('evidence._streamed', side_effect=AssertionError('read again')):
            again = prune_redundant_evidence(self.worker.store, [], skip)
        self.assertEqual(again['kept'], [unheld], 'still remembered')
        # A later copy holds page 12: the index grew, so the stream is checked again and removed.
        self.client.status = status_payload(10, 12)
        await self.copy([page_payload(10), page_payload(11), page_payload(12, PACKETS[1])])
        later = prune_redundant_evidence(self.worker.store, [], skip)
        self.assertEqual(later['removed'], 1)
        self.assertFalse(self.worker.store.path(unheld, '.source').exists())


del Harness


if __name__ == '__main__':
    unittest.main()
