"""An incomplete copy may still free the unbroken run of proven pages from the oldest up."""
import asyncio
from pathlib import Path
import sys
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import test_worker_release as release_tests
from sync import ReleaseLedger
from test_worker_sync import HAS_RUNTIME, page_payload, status_payload

Base = release_tests.ReleaseTests


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class ReleasePrefixTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = Base.asyncSetUp
    asyncTearDown = Base.asyncTearDown
    preview = Base.preview

    async def partial_copy(self, payloads, oldest=10, newest=13):
        self.client.status = status_payload(oldest, newest)
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        for payload in payloads:
            self.client.notify(payload)
            await asyncio.sleep(.02)
        if self.worker.capture is not None:
            return await self.worker.dispatch('stop_capture', {})
        for _ in range(200):  # every page arrived: the copy stopped on its own
            stops = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
            if stops:
                return stops[-1]
            await asyncio.sleep(.01)
        self.fail('Sync did not finalize')

    async def test_pages_before_the_first_missing_one_are_proved_and_freed(self):
        result = await self.partial_copy([page_payload(10), page_payload(11), page_payload(13)])  # 12 never arrived
        self.assertFalse(result['complete'])
        self.assertEqual((result['releasablePages'], result['releasableThrough']), (2, 11))
        ledger = ReleaseLedger(self.worker.store).load()
        self.assertEqual((ledger['snapshot']['oldest'], ledger['snapshot']['newest'], ledger['snapshot']['expected']), (10, 11, 2))
        preview = await self.preview()
        self.assertEqual((preview['canRelease'], preview['oldest'], preview['throughPage'], preview['pages']), (True, 10, 11, 2))
        freed = await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.assertEqual(freed['throughPage'], 11, 'page 12 and later stay on the pendant')
        self.assertEqual(self.client.writes.count(7), 1)

    async def test_only_the_newest_page_missing_is_the_page_still_being_written(self):
        result = await self.partial_copy([page_payload(10), page_payload(11), page_payload(12)])  # 13 is still being written
        self.assertFalse(result['complete'], 'complete still means every page')
        self.assertEqual(result.get('openPageOnly'), 13)
        self.assertEqual(result['releasableThrough'], 12, 'the page being written is never freed')
        other = await self.partial_copy([page_payload(10), page_payload(12)], oldest=10, newest=13)  # 11 and 13 missing
        self.assertNotIn('openPageOnly', other)

    async def test_missing_oldest_page_frees_nothing(self):
        result = await self.partial_copy([page_payload(11), page_payload(12), page_payload(13)])
        self.assertNotIn('releasablePages', result)
        self.assertIsNone(ReleaseLedger(self.worker.store).load())
        self.assertFalse((await self.preview())['canRelease'])

    async def test_unreadable_encrypted_page_ends_the_run(self):
        result = await self.partial_copy([page_payload(10), page_payload(11, encrypted=True), page_payload(12), page_payload(13)])
        self.assertEqual(result.get('releasableThrough'), 10)

    async def test_the_run_is_reproved_before_freeing(self):
        await self.partial_copy([page_payload(10), page_payload(11), page_payload(13)])
        for path in self.worker.store.directory.glob('*.source'):
            data = bytearray(path.read_bytes()); data[-4] ^= 1; path.write_bytes(bytes(data))
        self.assertFalse((await self.preview())['canRelease'])
        self.assertNotIn(7, self.client.writes)

    async def test_reported_oldest_page_the_pendant_never_sends_is_skipped_after_three_reads(self):
        """Firmware 1.1.20 reports oldest page 0 but has never sent it (it holds no recording)."""
        for read in range(1, 4):
            result = await self.partial_copy([page_payload(10), page_payload(11)], oldest=9, newest=11)
            self.assertFalse(result['complete'])
            if read < 3:
                self.assertNotIn('releasablePages', result, f'read {read}: not yet trusted as never sent')
                self.assertFalse((await self.preview())['canRelease'])
        self.assertEqual((result['releasablePages'], result['releasableThrough']), (2, 11))
        preview = await self.preview()
        self.assertEqual((preview['canRelease'], preview['oldest'], preview['throughPage']), (True, 10, 11))
        await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.assertEqual(self.client.writes.count(7), 1)

    async def test_no_skip_when_the_next_page_is_missing_too(self):
        for _ in range(3):
            result = await self.partial_copy([page_payload(11)], oldest=9, newest=11)
        self.assertNotIn('releasablePages', result)
        self.assertFalse((await self.preview())['canRelease'])

    async def test_a_once_seen_oldest_page_is_never_skipped(self):
        for _ in range(3):
            await self.partial_copy([page_payload(10), page_payload(11)], oldest=9, newest=11)
        # A different storage (cleared pendant) shares nothing with that record.
        self.client.generation = {**self.client.generation, 'storageInstance': 5}
        result = await self.partial_copy([page_payload(10), page_payload(11)], oldest=9, newest=11)
        self.assertNotIn('releasablePages', result)

    async def test_after_a_release_the_lagging_oldest_pointer_is_ignored_up_to_what_was_released(self):
        """Hardware: after freeing 1..19,276 the pendant still reported oldest 254 and sent none of them."""
        self.client.confirm_release = False  # the pendant keeps reporting its old oldest page
        result = await self.partial_copy([page_payload(10), page_payload(11)], oldest=10, newest=11)
        self.assertTrue(result['complete'], result)
        await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        # Next copy: the pendant still says 10..13 but only sends the new pages.
        result = await self.partial_copy([page_payload(12), page_payload(13)], oldest=10, newest=13)
        self.assertTrue(result['complete'], result)
        self.assertEqual(result['pages'], 2)
        preview = await self.preview()
        self.assertEqual((preview['canRelease'], preview['oldest'], preview['throughPage']), (True, 12, 13))

    async def test_a_lagging_pointer_never_hides_pages_that_were_not_released(self):
        self.client.confirm_release = False
        await self.partial_copy([page_payload(10), page_payload(11)], oldest=10, newest=11)
        await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        result = await self.partial_copy([page_payload(13)], oldest=10, newest=13)  # 12 not sent
        self.assertFalse(result['complete'])
        self.assertEqual(result['missingPages'], 1, 'page 12 was never released, so it is still expected')

    async def test_continue_release_resends_only_the_released_page_until_the_pendant_catches_up(self):
        self.client.confirm_release = False  # the pendant erases slowly: oldest stays at 10
        await self.partial_copy([page_payload(10), page_payload(11)], oldest=10, newest=11)
        await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.client.status = status_payload(10, 13)
        result = await self.worker.dispatch('continue_release', {})
        self.assertEqual((result['sent'], result['releasedThrough']), (True, 11))
        self.assertEqual(self.client.writes.count(7), 2, 'the same delete, through 11 only')
        self.client.status = status_payload(12, 13)  # caught up
        result = await self.worker.dispatch('continue_release', {})
        self.assertFalse(result['sent'])
        self.assertEqual(self.client.writes.count(7), 2)

    async def test_continue_release_does_nothing_without_an_earlier_release(self):
        self.client.status = status_payload(10, 13)
        result = await self.worker.dispatch('continue_release', {})
        self.assertFalse(result['sent'])
        self.assertNotIn(7, self.client.writes)


del Base


if __name__ == '__main__':
    unittest.main()
