"""A stored copy ends as 'idle' only on the pendant's silence, never on the worker's own stall.

Incident 2026-12-08 (0.3.8): every copy of an 8,000-page backlog stopped 0-4 s into a new
5-minute part ("Copied 499 of 2,882 stored pages") while the pendant's log showed it still
sending. Sealing a part stalled the event loop past the 5 s idle limit; the idle clock was
the last notification PROCESSED, so the timer saw silence and stopped the copy.

Notifications are delivered as in production: the BLE library posts the callback to the
event loop (bleak WinRT: try_call_soon_threadsafe), so nothing is seen while the loop is stalled.
"""
import asyncio
from pathlib import Path
import sys
import threading
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import test_worker_release as release_tests
from test_worker_sync import HAS_RUNTIME, page_payload, status_payload

IDLE, TICK, LATE = 1.0, 0.05, 0.4   # the real limits are 5 s / 0.5 s / 1.5 s
STALL = 1.5                         # longer than the idle limit


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class IdleStopTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        await release_tests.ReleaseTests.asyncSetUp(self)
        self.saved = (main.STORED_IDLE_SECONDS, main.CAPTURE_TICK_SECONDS, main.LATE_TICK_SECONDS)
        main.STORED_IDLE_SECONDS, main.CAPTURE_TICK_SECONDS, main.LATE_TICK_SECONDS = IDLE, TICK, LATE

    async def asyncTearDown(self):
        main.STORED_IDLE_SECONDS, main.CAPTURE_TICK_SECONDS, main.LATE_TICK_SECONDS = self.saved
        await release_tests.ReleaseTests.asyncTearDown(self)

    def stopped(self):
        return [e['data'] for e in self.events if e.get('event') == 'capture_stopped']

    async def start(self, oldest=10, newest=13):
        self.client.status = status_payload(oldest, newest)
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})

    def pendant_sends(self, *pages, after=0.0):
        """The pendant's radio thread: each notification is posted to the event loop."""
        loop = asyncio.get_running_loop()
        def run():
            time.sleep(after)
            for page in pages:
                loop.call_soon_threadsafe(self.client.notify, page_payload(page))
        thread = threading.Thread(target=run)
        thread.start()
        return thread

    async def until_stopped(self, seconds=4.0):
        end = time.monotonic() + seconds
        while not self.stopped() and time.monotonic() < end:
            await asyncio.sleep(0.02)
        self.assertTrue(self.stopped(), 'the copy never stopped')
        return self.stopped()[-1]

    async def test_a_copy_survives_its_own_stall_while_the_pendant_keeps_sending(self):
        await self.start()
        self.client.notify(page_payload(10))
        await asyncio.sleep(0.1)
        sender = self.pendant_sends(11, after=0.5)   # arrives mid-stall, waits in the loop
        time.sleep(STALL)                            # the event loop is stalled, as when a part is sealed
        sender.join()
        await asyncio.sleep(0.2)
        self.assertEqual(self.stopped(), [], 'the copy must survive its own stall')
        self.pendant_sends(12, 13).join()
        result = await self.until_stopped()
        self.assertEqual((result['reason'], result['complete'], result['missingPages']), ('covered', True, 0))

    async def test_a_stall_alone_is_not_silence_but_real_silence_after_it_still_ends_the_copy(self):
        await self.start()
        self.client.notify(page_payload(10))
        await asyncio.sleep(0.1)
        time.sleep(STALL)
        await asyncio.sleep(0.2)
        self.assertEqual(self.stopped(), [], 'silence counts from when the loop could listen again')
        result = await self.until_stopped()
        self.assertEqual(result['reason'], 'idle')
        self.assertFalse(result['complete'])

    async def test_notifications_still_waiting_in_the_queue_are_not_silence(self):
        await self.start()
        self.client.notify(page_payload(10))
        await asyncio.sleep(0.1)
        # The consumer cannot finish page 11 for a while (it goes back on the queue, the loop keeps
        # turning): the queue is never empty although nothing new arrives. Bounded by time, so a
        # copy that wrongly stops fails this test instead of hanging it.
        original = self.worker.process_notification
        hold_until = time.monotonic() + IDLE + 0.6
        def held(cap, data):
            if time.monotonic() < hold_until and self.worker.capture is cap:
                self.worker.queue.put_nowait((cap, data))
            else:
                original(cap, data)
        self.worker.process_notification = held
        self.client.notify(page_payload(11))
        await asyncio.sleep(IDLE + 0.4)
        self.assertEqual(self.stopped(), [], 'unprocessed notifications mean the pendant is not silent')
        await asyncio.sleep(0.4)
        self.worker.process_notification = original
        self.client.notify(page_payload(12)); self.client.notify(page_payload(13))
        result = await self.until_stopped()
        self.assertEqual((result['reason'], result['complete']), ('covered', True))

    async def test_silence_must_hold_on_two_ticks_so_a_waiting_notification_is_seen_first(self):
        await self.start()
        self.client.notify(page_payload(10))
        # Silent for just under the limit, then the pendant resumes in a steady trickle.
        await asyncio.sleep(IDLE - 0.15)
        for page in (11, 12, 13):
            self.pendant_sends(page).join()
            await asyncio.sleep(0.1)
        result = await self.until_stopped()
        self.assertEqual((result['reason'], result['complete']), ('covered', True))

    async def test_the_pendants_own_silence_still_ends_the_copy(self):
        await self.start()
        self.client.notify(page_payload(10))
        started = time.monotonic()
        result = await self.until_stopped()
        self.assertEqual(result['reason'], 'idle')
        self.assertGreaterEqual(time.monotonic() - started, IDLE - 0.05)
        self.assertLess(time.monotonic() - started, IDLE + 1.0, 'and not much later than the limit')


if __name__ == '__main__':
    unittest.main()
