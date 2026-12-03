"""Cleanup of the duplicate parts that pendant restarts made before v0.2.7.

Before v0.2.7 every pendant restart (a storageRun bump) made the next copy
take the whole pendant again. Those re-copies are anchored in the dedup index
under the new run, so the old duplicate scan never reported them.
"""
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
from duplicates import find_duplicates
import test_worker_restart_dedup as restart_tests
from test_worker_sync import HAS_RUNTIME, PACKETS, page_payload, status_payload

Harness = restart_tests.RestartDedupTests


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class RestartDuplicateTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = Harness.asyncSetUp
    asyncTearDown = Harness.asyncTearDown
    preview = Harness.preview
    copy = Harness.copy
    restart = Harness.restart

    async def old_copy(self, payloads, lose_fragment=False):
        """A copy as v0.2.6 made it: earlier storage runs are never searched."""
        with unittest.mock.patch.object(main, 'restart_namespaces', return_value=[]):
            if not lose_fragment:
                return await self.copy(payloads)
            sid = str(uuid.uuid4())
            prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
            await self.worker.dispatch('start_sync', {'sessionId': sid})
            for n, payload in enumerate(payloads):
                self.client.notify(payload)
                await asyncio.sleep(.02)
                if n == 0:
                    self.client.rx_index += 1  # a message whose second fragment never arrives
                    self.worker.on_notification(None, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x01', 0, 2))
                    await asyncio.sleep(.02)
            for _ in range(200):
                stops = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
                if len(stops) > prior:
                    return sid, stops[-1]
                await asyncio.sleep(.01)
            self.fail('Sync did not finalize')

    def remove(self, sid):
        for suffix in ('', '.source'):  # what the app's removal deletes
            self.worker.store.path(sid, suffix).unlink(missing_ok=True)

    async def test_recopy_after_restart_is_reported_and_removing_it_is_safe(self):
        original, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        recopy, result = await self.old_copy([page_payload(10), page_payload(11)])
        self.assertTrue(self.worker.store.path(recopy).exists(), 'v0.2.6 copied the pendant again')
        for order in ([original, recopy], [recopy, original]):
            with self.subTest(order=order):
                found = find_duplicates(self.worker.store, order, self.client.address)
                self.assertEqual([d['sessionId'] for d in found['duplicates']], [recopy])
                self.assertEqual(found['duplicates'][0]['duplicateOf'], [original])
        self.remove(recopy)
        sid, after = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(after['unchanged'], after)
        self.assertFalse(self.worker.store.path(sid).exists(), 'removing the duplicate made nothing copy again')
        self.assertTrue((await self.preview())['canRelease'])

    async def test_recopy_is_kept_when_the_earlier_copy_lost_fragments(self):
        """The re-copy may be the only copy that can prove the pages for freeing pendant space."""
        original, _ = await self.old_copy([page_payload(10), page_payload(11)], lose_fragment=True)
        self.restart()
        recopy, _ = await self.old_copy([page_payload(10), page_payload(11)])
        self.assertTrue(self.worker.store.path(recopy).exists())
        found = find_duplicates(self.worker.store, [original, recopy], self.client.address)
        self.assertNotIn(recopy, [d['sessionId'] for d in found['duplicates']])

    async def test_recopy_with_a_new_page_is_kept(self):
        original, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        self.client.status = status_payload(10, 12)
        recopy, _ = await self.old_copy([page_payload(10), page_payload(11), page_payload(12, PACKETS[1])])
        found = find_duplicates(self.worker.store, [original, recopy], self.client.address)
        self.assertEqual(found['duplicates'], [])

    async def test_factory_reset_or_cleared_storage_is_never_a_duplicate(self):
        for change in ({'factoryResetId': 1}, {'storageInstance': 1}, {'deviceId': 99}):
            with self.subTest(change=change):
                self.client.generation = dict(restart_tests.GENERATION)
                original, _ = await self.copy([page_payload(10), page_payload(11)])
                self.restart(**change)
                recopy, _ = await self.old_copy([page_payload(10), page_payload(11)])
                found = find_duplicates(self.worker.store, [original, recopy], self.client.address)
                self.assertNotIn(recopy, [d['sessionId'] for d in found['duplicates']])
                self.assertNotIn(original, [d['sessionId'] for d in found['duplicates']])

    async def test_the_original_is_never_reported_against_its_recopy(self):
        original, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        recopy, _ = await self.old_copy([page_payload(10), page_payload(11)])
        self.remove(recopy)
        found = find_duplicates(self.worker.store, [recopy, original], self.client.address)
        self.assertEqual(found['duplicates'], [])

    async def test_without_the_pendant_address_no_restart_duplicate_is_reported(self):
        original, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        recopy, _ = await self.old_copy([page_payload(10), page_payload(11)])
        for address in (None, '', 'ANOTHER-ADDRESS'):
            with self.subTest(address=address):
                self.assertEqual(find_duplicates(self.worker.store, [original, recopy], address)['duplicates'], [])

    async def test_original_copied_at_another_address_keeps_the_recopy(self):
        """The copy's earlier-run search only looks under the current address: removing would re-copy."""
        self.client.address = 'FIRST-ADDRESS'
        original, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        self.client.address = 'SECOND-ADDRESS'
        recopy, _ = await self.old_copy([page_payload(10), page_payload(11)])
        for address in ('FIRST-ADDRESS', 'SECOND-ADDRESS'):
            with self.subTest(address=address):
                self.assertEqual(find_duplicates(self.worker.store, [original, recopy], address)['duplicates'], [])

    async def test_release_reason_after_removing_the_copy_the_proof_named(self):
        original, _ = await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        recopy, _ = await self.old_copy([page_payload(10), page_payload(11)])
        self.assertTrue((await self.preview())['canRelease'])
        self.remove(recopy)
        preview = await self.preview()
        self.assertFalse(preview['canRelease'])
        self.assertIn('sync once more', preview['reason'])
        await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue((await self.preview())['canRelease'])


del Harness  # keep the borrowed suite from running twice


if __name__ == '__main__':
    unittest.main()
