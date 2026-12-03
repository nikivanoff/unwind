"""Recorded wall-clock timelines for stored parts (no BLE, no audio decoding)."""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import protocol as p
from sync import page_clock
from timeline import JUMP_MS, MAX_ANCHORS, PartTimeline, valid_metadata

T0 = 1_795_708_800_000  # 2026-11-25T12:00:00Z


def flash_page(at=None, uptime=None):
    page = b''
    if at is not None:
        page += p.int_field(1, at)
    if uptime is not None:
        page += p.int_field(2, uptime)
    return page + p.bytes_field(3, p.int_field(1, 0))


class PageClockTests(unittest.TestCase):
    def test_reads_timestamp_and_uptime(self):
        self.assertEqual(page_clock(flash_page(T0, 4321)), (T0, 4321))

    def test_missing_fields_are_none(self):
        self.assertEqual(page_clock(flash_page()), (None, None))
        self.assertEqual(page_clock(flash_page(uptime=7)), (None, 7))


class PartTimelineTests(unittest.TestCase):
    def test_contiguous_pages_need_one_anchor(self):
        t = PartTimeline()
        for i in range(10):
            t.note(i * 2.0, T0 + i * 2000 + 150)  # small jitter stays within tolerance
        meta = t.metadata(20.0)
        self.assertEqual(meta['timeline'], [[0.0, T0 + 150]])
        self.assertEqual(meta['recordedStart'], T0 + 150)
        self.assertEqual(meta['recordedEnd'], T0 + 150 + 20000)
        self.assertTrue(valid_metadata(meta))

    def test_silence_skipped_by_pendant_creates_anchor(self):
        t = PartTimeline()
        t.note(0.0, T0)
        t.note(2.0, T0 + 2000)
        t.note(4.0, T0 + 45 * 60000)  # next speech 45 minutes later
        meta = t.metadata(10.0)
        self.assertEqual(meta['timeline'], [[0.0, T0], [4.0, T0 + 45 * 60000]])
        self.assertEqual(meta['recordedEnd'], T0 + 45 * 60000 + 6000)

    def test_small_drift_is_tolerated(self):
        t = PartTimeline()
        t.note(0.0, T0)
        t.note(1.0, T0 + 1000 + JUMP_MS)
        self.assertEqual(len(t.anchors), 1)
        t.note(2.0, T0 + 2000 + JUMP_MS + 1)
        self.assertEqual(len(t.anchors), 2)

    def test_unset_clock_is_counted_not_recorded(self):
        t = PartTimeline()
        t.note(0.0, 12345)  # pendant clock never set
        t.note(1.0, None)
        self.assertEqual(t.metadata(5.0), {})
        self.assertEqual(t.unclocked_pages, 2)

    def test_anchor_bound(self):
        t = PartTimeline()
        for i in range(MAX_ANCHORS + 5):
            t.note(float(i), T0 + i * 600000)
        self.assertEqual(len(t.anchors), MAX_ANCHORS)
        self.assertTrue(t.truncated)
        self.assertTrue(valid_metadata(t.metadata(MAX_ANCHORS + 5.0)))


class ValidMetadataTests(unittest.TestCase):
    def test_absent_is_valid(self):
        self.assertTrue(valid_metadata({'duration': 3.0}))

    def test_rejects_partial_or_malformed(self):
        good = {'recordedStart': T0, 'recordedEnd': T0 + 1000, 'timeline': [[0.0, T0]]}
        self.assertTrue(valid_metadata(good))
        self.assertFalse(valid_metadata({'recordedStart': T0}))
        self.assertFalse(valid_metadata({**good, 'recordedEnd': T0 - 1}))
        self.assertFalse(valid_metadata({**good, 'timeline': []}))
        self.assertFalse(valid_metadata({**good, 'timeline': [[1.0, T0], [0.5, T0]]}))
        self.assertFalse(valid_metadata({**good, 'timeline': [[0.0, T0 + 1]]}))
        self.assertFalse(valid_metadata({**good, 'recordedStart': 99, 'timeline': [[0.0, 99]]}))


if __name__ == '__main__':
    unittest.main()
