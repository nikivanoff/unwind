"""A reused BLE message index must never splice two messages into one provable page.

Found in review: with message A missing a fragment, a later message B reusing
A's wrapper index within FRAGMENT_TTL could complete A with B's fragments. The
live copy and the replay would build the same wrong page, so every custody
check would agree and release could free the real page. Only messages whose
fragments arrived 0, 1, ..., n-1 may now produce pages.
"""
import base64
import hashlib
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
from protocol import ProtocolError, Reassembler, ble_wrapper, bytes_field, int_field
from sync import page_identity, source_raw_pages, storage_buffers

DEV = 'ab' * 32


def opus(fill):
    return bytes([0xb8]) + bytes([fill]) * 39


def page(ts, fill):
    return int_field(1, ts) + b''.join(bytes_field(3, bytes_field(2, bytes_field(4, opus(fill + i)))) for i in range(6))


def message(idx, fill):
    raw = page(1_700_000_000_000 + idx, fill)
    return bytes_field(2, int_field(2, 7) + int_field(3, 1) + int_field(5, idx) + bytes_field(6, raw)), raw


def frags(index, payload, n=3):
    size = -(-len(payload) // n)
    return [ble_wrapper(index, payload[i * size:(i + 1) * size], seq, n) for seq in range(n) for i in [seq]]


def records(stream):
    return [{'kind': 'notification', 'data': base64.b64encode(d).decode(), 'at': 10.0 + i * 0.05} for i, d in enumerate(stream)]


def live_pages(stream):
    parser, pages = Reassembler(), []
    for record in records(stream):
        try:
            payload = parser.push_record(record)
        except ProtocolError:
            continue
        if payload is not None and parser.last_ordered:  # as the live copy now does
            pages += [(i, raw) for _, _, i, raw, _ in storage_buffers(payload)]
    return pages


class SpliceTests(unittest.TestCase):
    def setUp(self):
        (self.a, self.a_raw), (self.b, self.b_raw), (self.c, self.c_raw) = message(100, 0x10), message(101, 0x40), message(102, 0x70)
        self.truth = {100: self.a_raw, 101: self.b_raw, 102: self.c_raw}

    def assert_no_wrong_page_is_provable(self, stream):
        for index, raw in live_pages(stream):
            self.assertEqual(raw, self.truth[index], 'the live copy keeps no spliced page')
        for tolerate in (False, True):
            try:
                found = source_raw_pages(records(stream), DEV, tolerate_gaps=tolerate)
            except (ProtocolError, Exception):
                continue
            for (identity, digest), (_, _, index, raw) in found.items():
                self.assertEqual(raw, self.truth[index], f'replay (tolerate_gaps={tolerate}) proves no spliced page')

    def test_lost_first_fragment_and_reused_index(self):
        fa, fb = frags(5, self.a), frags(5, self.b)
        self.assert_no_wrong_page_is_provable(fa[1:] + fb)

    def test_lost_middle_fragment_and_two_reuses(self):
        fa, fb, fc = frags(5, self.a), frags(5, self.b), frags(5, self.c)
        self.assert_no_wrong_page_is_provable([fa[0], fa[2]] + fb + fc)

    def test_in_order_messages_still_prove_their_pages(self):
        stream = frags(5, self.a) + frags(6, self.b)
        found = source_raw_pages(records(stream), DEV)
        self.assertEqual(sorted(i for _, _, i, _ in found.values()), [100, 101])
        self.assertEqual(sorted(i for i, _ in live_pages(stream)), [100, 101])

    def test_a_lost_fragment_elsewhere_still_proves_the_other_pages(self):
        fa, fb = frags(5, self.a), frags(6, self.b)
        found = source_raw_pages(records(fa[1:] + fb), DEV, tolerate_gaps=True)
        self.assertEqual([i for _, _, i, _ in found.values()], [101])

    def test_out_of_order_fragments_prove_nothing(self):
        fa = frags(5, self.a)
        stream = [fa[1], fa[0], fa[2]]
        self.assertEqual(live_pages(stream), [])
        self.assertEqual(source_raw_pages(records(stream), DEV, tolerate_gaps=True), {})
        with self.assertRaises(ProtocolError):
            source_raw_pages(records(stream), DEV)



class IndexReuseTests(unittest.TestCase):
    """Seen on hardware: the copy's 1-fragment status reply and page message 5 share index 5."""
    def test_a_new_message_reusing_an_index_is_not_dropped_as_a_repeat(self):
        status_reply = ble_wrapper(5, b'status', 0, 1)
        (page5, raw), _ = message(5, 0x20), None
        stream = [status_reply] + frags(5, page5, 9)
        parser, got = Reassembler(), []
        for record in records(stream):
            payload = parser.push_record(record)
            if payload is not None:
                got.append(payload)
        self.assertEqual(got, [b'status', page5])
        found = source_raw_pages(records(stream)[1:], DEV)
        self.assertEqual([i for _, _, i, _ in found.values()], [5])
        found = source_raw_pages(records(stream), DEV, tolerate_gaps=True)
        self.assertEqual([i for _, _, i, _ in found.values()], [5], 'the replay rebuilds page 5 too')

    def test_a_real_repeat_is_still_ignored(self):
        page5, _ = message(5, 0x20)
        stream = frags(5, page5) + frags(5, page5)
        parser, got = Reassembler(), []
        for record in records(stream):
            payload = parser.push_record(record)
            if payload is not None:
                got.append(payload)
        self.assertEqual(got, [page5])

    def test_checkpoint_keeps_fragment_counts(self):
        parser = Reassembler()
        for record in records([ble_wrapper(5, b'status', 0, 1)]):
            parser.push_record(record)
        checkpoint = parser.checkpoint()
        self.assertEqual(checkpoint['completed'][0][2], 1)
        restored = Reassembler()
        restored.restore_checkpoint(checkpoint)
        page5, _ = message(5, 0x20)
        got = [p for r in [{**x, 'at': x['at'] + 0.2} for x in records(frags(5, page5, 9))] for p in [restored.push_record(r)] if p is not None]
        self.assertEqual(got, [page5])
        legacy = Reassembler()
        legacy.restore_checkpoint({'kind': 'reassembly_checkpoint', 'completed': [[5, 10.0]]})  # old journals still load


if __name__ == '__main__':
    unittest.main()
