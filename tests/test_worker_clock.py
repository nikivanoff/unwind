"""Setting the pendant clock with SetCurrentTime (command 6) after a connection."""
from pathlib import Path
import sys
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import protocol as p
from protocol import ProtocolError
from sync import parse_time_response
import test_worker_release as release
from test_worker_sync import HAS_RUNTIME


def time_reply(request_id=None, resets=2, session=7, relative=12345):
    body = p.int_field(1, relative) + p.int_field(2, resets) + p.int_field(3, session)
    reply = p.bytes_field(3, body)
    if request_id is not None:
        reply += p.bytes_field(6, p.int_field(1, request_id))
    return reply


class ParseTimeResponseTests(unittest.TestCase):
    def test_reads_rtc_fields(self):
        self.assertEqual(parse_time_response(time_reply(5), 5),
                         {'invalidRtcResets': 2, 'rtcSyncSession': 7, 'rtcSyncRelative': 12345})

    def test_accepts_reply_without_echoed_request(self):
        self.assertEqual(parse_time_response(time_reply(None, 0, 0, 0), 5)['invalidRtcResets'], 0)

    def test_rejects_other_requests_and_other_messages(self):
        with self.assertRaises(ProtocolError):
            parse_time_response(time_reply(4), 5)
        with self.assertRaises(ProtocolError):
            parse_time_response(release.status_payload(10, 11), 5)


class ClockClient(release.RespondingClient):
    def __init__(self, worker, answer=True):
        super().__init__(worker)
        self.answer = answer
        self.sent_times = []

    async def write_gatt_char(self, char, data, response):
        payload = p.fields(p.parse_packet(data).payload)
        command = next(n for n, _, _ in payload if n != 30)
        if command != 6:
            return await super().write_gatt_char(char, data, response)
        self.writes.append(command)
        self.sent_times.append(p.fields(next(v for n, _, v in payload if n == 6))[0][2])
        request = p.fields(next(v for n, _, v in payload if n == 30))[0][2]
        if self.answer:
            self.notify(release.status_payload(10, 11))  # an unrelated message is ignored
            self.notify(time_reply(request))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class SyncClockTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release.ReleaseTests.asyncSetUp
    asyncTearDown = release.ReleaseTests.asyncTearDown

    async def test_sets_clock_to_pc_time_and_reports_rtc_resets(self):
        self.client = self.worker.client = ClockClient(self.worker)
        before = int(time.time() * 1000)
        result = await self.worker.dispatch('sync_clock', {})
        after = int(time.time() * 1000)
        self.assertTrue(result['set'])
        self.assertEqual(result['invalidRtcResets'], 2)
        self.assertEqual(self.client.writes, [6], 'only SetCurrentTime is sent')
        self.assertTrue(before <= self.client.sent_times[0] <= after)
        self.assertIn({'event': 'clock_sync', 'data': result}, [
            {'event': e.get('event'), 'data': e.get('data')} for e in self.events])

    async def test_unanswered_clock_reports_failure_without_raising(self):
        self.client = self.worker.client = ClockClient(self.worker, answer=False)
        self.worker.sync_clock.__func__.__defaults__ = (3, 0.05)
        try:
            result = await self.worker.dispatch('sync_clock', {})
        finally:
            self.worker.sync_clock.__func__.__defaults__ = (3, 2.5)
        self.assertFalse(result['set'])
        self.assertEqual(self.client.writes, [6, 6, 6])

    async def test_refused_during_copy(self):
        self.client = self.worker.client = ClockClient(self.worker)
        self.client.status = release.status_payload(10, 11)
        await self.worker.dispatch('start_sync', {'sessionId': '00000000-0000-4000-8000-000000000099'})
        result = await self.worker.dispatch('sync_clock', {})
        self.assertFalse(result['set'])
        self.assertNotIn(6, self.client.writes)


if __name__ == '__main__':
    unittest.main()
