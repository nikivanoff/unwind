"""Honest stored-page accounting: received-but-unplayable pages are not "not received".

Field bug: every sync on a pendant whose stored range holds encrypted/no-audio
pages reported those pages as "not received", could never reach 'covered', ran
into the idle timeout, and the app then marked the last part of every run as
cut off. Coverage and release stay exactly as strict as before: any unsupported
page still blocks coverageVerified, complete and the release ledger.

Since status-only pages (no audio chunk at all) are held byte-for-byte in a
part's source and proved like audio pages, they count as copied
(``telemetryPages``) and are no longer unsupported; encrypted and damaged
pages still are.
"""
import asyncio
from pathlib import Path
import sys
import time
import unittest
from release_assert import assert_release_stops_before
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from sync import ReleaseLedger, Snapshot
import test_worker_release as release_fixture
from test_worker_sync import HAS_RUNTIME, bytes_field, page_payload, status_payload


def status(oldest, newest):
    return {'oldest': oldest, 'newest': newest, 'expected': newest - oldest + 1, 'empty': False,
            'session': 7, 'free': 10, 'total': 100}



def status_log_payload(index, session=4, run=2):
    """A page the pendant fills between recordings: firmware log and status chunks, no audio chunk."""
    raw_page = bytes_field(3, bytes_field(10, bytes_field(1, b'battery ok'))) + bytes_field(3, bytes_field(12, p.int_field(2, 1)))
    buffer = (p.int_field(1, 2) + p.int_field(2, session) + p.int_field(3, run) +
              p.int_field(4, index) + p.int_field(5, index) + bytes_field(6, raw_page))
    return bytes_field(2, buffer)


class SnapshotCountTests(unittest.TestCase):
    def test_encrypted_pages_are_received_not_missing(self):
        snap = Snapshot(status(10, 19))
        snap.pages.update(range(10, 17))
        snap.unsupported.update((17, 18))  # received, encrypted
        counts = snap.counts()
        self.assertEqual(counts['missingPages'], 1, 'only page 19 was never received')
        self.assertEqual(counts['unreadablePages'], 2)
        self.assertEqual(counts['unsupportedPages'], 2)
        self.assertEqual(counts['missingAfterLastPage'], 1)
        self.assertFalse(counts['coverageVerified'])
        self.assertFalse(snap.all_received())
        snap.unsupported.add(19)
        self.assertTrue(snap.all_received())
        self.assertFalse(snap.covered(), 'received is never coverage')
        self.assertEqual(snap.counts()['missingPages'], 0)
        self.assertFalse(snap.counts()['coverageVerified'])

    def test_missing_after_last_page_counts_only_the_tail(self):
        snap = Snapshot(status(10, 19))
        snap.pages.update((10, 12, 13))
        snap.unsupported.add(14)
        counts = snap.counts()
        self.assertEqual(counts['missingPages'], 6)  # 11, 15..19
        self.assertEqual(counts['missingAfterLastPage'], 5)  # 15..19
        self.assertEqual(snap.missing_indexes(), [11, 15, 16, 17, 18, 19])
        empty = Snapshot(status(10, 19))
        self.assertEqual(empty.counts()['missingPages'], 10)
        self.assertEqual(empty.counts()['missingAfterLastPage'], 10, 'nothing received: every page is after it')

    def test_unreadable_copy_superseded_by_a_good_copy_is_not_unreadable_but_still_blocks_coverage(self):
        snap = Snapshot(status(10, 11))
        snap.pages.update((10, 11))
        snap.unsupported.add(11)  # an io_error copy, later received intact
        counts = snap.counts()
        self.assertEqual(counts['unreadablePages'], 0)
        self.assertEqual(counts['unsupportedPages'], 1)
        self.assertFalse(counts['coverageVerified'], 'strict coverage is unchanged')


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class StoredAccountingTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release_fixture.ReleaseTests.asyncSetUp
    asyncTearDown = release_fixture.ReleaseTests.asyncTearDown

    async def begin(self, oldest, newest):
        self.client.status = status_payload(oldest, newest, 500, 1000)
        sid = str(uuid.uuid4())
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        return sid

    async def push(self, payload):
        self.client.rx_index += 1
        self.worker.process_notification(self.worker.capture, p.ble_wrapper(self.client.rx_index, payload))
        await asyncio.sleep(0)

    async def wait_stopped(self, timeout=2.0):
        end = time.monotonic() + timeout
        while self.worker.capture is not None and time.monotonic() < end:
            await asyncio.sleep(.01)
        self.assertIsNone(self.worker.capture, 'the copy did not stop promptly once every page was received')
        return [e['data'] for e in self.events if e.get('event') == 'capture_stopped'][-1]

    async def test_all_pages_received_some_encrypted_stops_promptly_and_is_never_complete_or_released(self):
        await self.begin(10, 13)
        started = time.monotonic()
        await self.push(page_payload(10))
        await self.push(page_payload(11, encrypted=True))
        await self.push(page_payload(12))
        await self.push(status_log_payload(13))
        result = await self.wait_stopped()
        self.assertLess(time.monotonic() - started, 4.0, 'stopped before the 5 s idle timeout')
        # The status-log page used to be unsupported (1, 1) and blocked like the
        # encrypted one. It is now held and counted as copied; the encrypted page
        # alone still keeps the copy partial and unreleasable.
        self.assertEqual((result['encryptedPages'], result['statusOnlyPages'], result['telemetryPages']), (1, 0, 1), 'unplayable pages are counted by kind')
        self.assertEqual(result['reason'], 'received')
        self.assertIs(result['complete'], False)
        self.assertIs(result['partial'], True)
        self.assertIs(result['coverageVerified'], False)
        self.assertEqual(result['missingPages'], 0)
        self.assertEqual(result['missingAfterLastPage'], 0)
        self.assertEqual(result['unreadablePages'], 1)
        self.assertEqual(result['unsupportedPages'], 1)
        self.assertEqual(result['pages'], 3)
        self.assertEqual(result['failureReason']['category'], 'incomplete')
        assert_release_stops_before(self, self.worker.store, 11)  # no proof reaches the unplayable page
        preview = await self.worker.dispatch('preview_release', {})
        self.assertTrue(not preview['canRelease'] or preview['throughPage'] < 11)
        self.assertEqual([x['missingInside'] for x in result['parts']], [0])
        self.assertEqual((result['parts'][0]['firstPage'], result['parts'][0]['lastPage']), (10, 13))
        self.assertNotIn(7, self.client.writes)

    async def test_fully_playable_range_still_stops_as_covered(self):
        await self.begin(10, 11)
        await self.push(page_payload(10))
        await self.push(page_payload(11))
        result = await self.wait_stopped()
        self.assertEqual(result['reason'], 'covered')
        self.assertTrue(result['complete'])
        self.assertEqual(result['unreadablePages'], 0)

    async def test_missing_pages_are_attributed_to_the_part_they_fall_inside_or_to_the_tail(self):
        root = await self.begin(10, 16)
        await self.push(page_payload(10))
        with patch.object(main, 'STORED_JOURNAL_TARGET', 1):  # roll right after page 12
            await self.push(page_payload(12))  # page 11 never arrives: a hole inside part 1
        cap = self.worker.capture
        self.assertEqual(cap.part_index, 2)
        await self.push(page_payload(13))
        await self.push(page_payload(14, encrypted=True))  # received, unplayable; still part 2's page
        result = await self.worker.stop_capture('user')  # 15 and 16 never arrive
        self.assertFalse(result['complete'])
        self.assertEqual(result['missingPages'], 3)
        self.assertEqual(result['missingAfterLastPage'], 2)
        self.assertEqual(result['unreadablePages'], 1)
        one, two = result['parts']
        self.assertEqual(one['sessionId'], root)
        self.assertEqual((one['firstPage'], one['lastPage'], one['missingInside']), (10, 12, 1))
        self.assertEqual((two['firstPage'], two['lastPage'], two['missingInside']), (13, 14, 0))
        assert_release_stops_before(self, self.worker.store, 11)


    async def test_a_page_missing_at_a_part_boundary_belongs_to_the_following_part(self):
        # Parts roll after a message, so a page lost right after a roll would have
        # been the first page of the NEXT part: that part's leading audio is missing.
        await self.begin(10, 14)
        await self.push(page_payload(10))
        with patch.object(main, 'STORED_JOURNAL_TARGET', 1):
            await self.push(page_payload(11))  # part 1 ends here
        await self.push(page_payload(13))  # page 12 never arrives
        await self.push(page_payload(14))
        result = await self.worker.stop_capture('user')
        self.assertEqual((result['missingPages'], result['missingAfterLastPage']), (1, 0))
        one, two = result['parts']
        self.assertEqual((one['firstPage'], one['lastPage'], one['missingInside']), (10, 11, 0))
        self.assertEqual((two['firstPage'], two['lastPage'], two['missingInside']), (12, 14, 1))
        self.assertEqual(sum(p['missingInside'] for p in result['parts']), result['missingPages'] - result['missingAfterLastPage'])

    async def test_pages_missing_before_the_first_received_page_belong_to_the_first_part(self):
        await self.begin(10, 13)
        await self.push(page_payload(12))  # 10 and 11 never arrive
        await self.push(page_payload(13))
        result = await self.worker.stop_capture('user')
        (only,) = result['parts']
        self.assertEqual((only['firstPage'], only['lastPage'], only['missingInside']), (10, 13, 2))
        self.assertEqual(result['missingAfterLastPage'], 0)

    async def test_a_page_re_sent_into_a_later_part_does_not_stretch_that_part(self):
        await self.begin(10, 16)
        await self.push(page_payload(10))
        with patch.object(main, 'STORED_JOURNAL_TARGET', 1):
            await self.push(page_payload(12))  # page 11 is a hole inside part 1
        await self.push(page_payload(13))
        await self.push(page_payload(10))  # a duplicate re-send of part 1's page
        result = await self.worker.stop_capture('user')
        one, two = result['parts']
        self.assertEqual((one['firstPage'], one['lastPage'], one['missingInside']), (10, 12, 1))
        self.assertEqual((two['firstPage'], two['lastPage'], two['missingInside']), (13, 13, 0))
        self.assertLessEqual(sum(p['missingInside'] for p in result['parts']), result['missingPages'])


if __name__ == '__main__':
    unittest.main()
