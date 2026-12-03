"""Stored parts record real-time timelines, and older parts recover them from their sources."""
import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import protocol as p
import test_worker_parts as parts
from test_worker_sync import HAS_RUNTIME, PACKETS

T0 = 1_795_708_800_000  # 2026-11-25T12:00:00Z
HOUR = 3_600_000


def timed_page(index, packets, at):
    raw = p.int_field(1, at) + p.int_field(2, 5000) + b''.join(
        p.bytes_field(3, p.bytes_field(2, p.bytes_field(4, packet))) for packet in packets)
    return p.bytes_field(2, p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(5, index) + p.bytes_field(6, raw))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class TimelineCaptureAndBackfillTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push
    wait_stop = parts.StoredPartTests.wait_stop

    async def copy_with_jump(self):
        packets = [PACKETS[i % len(PACKETS)] for i in range(50)]  # 50 x 20 ms = 1 s per page
        clocks = {10: T0, 11: T0 + 1000, 12: T0 + HOUR, 13: T0 + HOUR + 1000}
        with patch('storage.os.fsync', return_value=None):
            root = await self.begin(10, 13)
            for page, at in clocks.items():
                await self.push(timed_page(page, packets, at))
            result = await self.wait_stop(0)
        self.assertTrue(result['complete'], result)
        return root, result

    def assertTimeline(self, meta):
        anchors = meta['timeline']
        self.assertEqual(len(anchors), 2, anchors)
        self.assertEqual(anchors[0], [0.0, T0])
        self.assertAlmostEqual(anchors[1][0], 2.0, places=2)
        self.assertEqual(anchors[1][1], T0 + HOUR)
        self.assertEqual(meta['recordedStart'], T0)
        self.assertAlmostEqual(meta['recordedEnd'], T0 + HOUR + 2000, delta=40)

    async def test_copy_records_timeline_and_catalog_keeps_it(self):
        root, result = await self.copy_with_jump()
        self.assertTimeline(result['parts'][0])
        segments = [e['data'] for e in self.events if e.get('event') == 'capture_segment']
        self.assertTimeline(segments[-1]['part'])
        listed = self.worker.store.list_audio_parts()['parts']
        self.assertTimeline(next(part for part in listed if part['sessionId'] == root))

    async def test_backfill_recovers_the_same_timeline_from_source(self):
        root, result = await self.copy_with_jump()
        store = self.worker.store
        entry = store.catalog()[root]
        # Simulate a part copied by an older version: catalog entry without timeline fields.
        store.record_part(root, entry['rootSessionId'], entry['partIndex'],
                          {k: entry[k] for k in ('duration', 'audioFormat', 'bytes', 'frames', 'gaps')})
        self.assertNotIn('timeline', store.catalog()[root])
        recovered = await self.worker.dispatch('backfill_timeline', {'sessionId': root})
        self.assertTimeline(recovered)
        self.assertEqual(recovered['timeline'], result['parts'][0]['timeline'])
        self.assertTimeline(store.catalog()[root])
        audio_before = store.read_audio(root)
        self.assertEqual(store.read_audio(root), audio_before)

    async def test_backfill_reports_missing_source_and_refuses_during_copy(self):
        root, _ = await self.copy_with_jump()
        store = self.worker.store
        store.path(root, '.source').rename(store.path(root, '.source.bak'))
        self.assertEqual(await self.worker.dispatch('backfill_timeline', {'sessionId': root}), {'sessionId': root, 'missing': True})
        self.client.status = None
        await self.begin(20, 21)
        with self.assertRaisesRegex(Exception, 'no copy is running'):
            await self.worker.dispatch('backfill_timeline', {'sessionId': root})


if __name__ == '__main__':
    unittest.main()
