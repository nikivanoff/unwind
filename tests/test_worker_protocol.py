import base64
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import protocol as p

FIXTURES = ROOT / 'tests' / 'fixtures' / 'omi_golden'


def golden_pages(payload):
    # Test adapter ONLY: upstream golden samples contain stored-page wrappers.
    # Unwrap locally to test the same primary live audio layout, never ship a
    # stored-page downloader/parser/ACK API.
    for number, wire, storage in p.fields(payload):
        if number == 2 and wire == 2:
            for inner, kind, page in p.fields(storage):
                if inner == 6 and kind == 2:
                    yield page


class ProtocolTests(unittest.TestCase):
    def test_varints(self):
        for value in (0, 1, 127, 128, 1750000000000, 2**64 - 1):
            encoded = p.varint(value)
            self.assertEqual(p.read_varint(encoded, 0), (value, len(encoded)))
        for invalid in (b'\x80', b'\x80\x00', b'\xff' * 10 + b'\x00', b'\xff' * 9 + b'\x02'):
            with self.assertRaises(p.ProtocolError):
                p.read_varint(invalid, 0)

    def test_valid_packet_seq_default(self):
        packet = p.parse_packet(p.ble_wrapper(7, b'payload', 1, 3))
        self.assertEqual((packet.index, packet.seq, packet.count, packet.payload), (7, 1, 3, b'payload'))
        data = p.int_field(1, 7) + p.int_field(3, 1) + p.bytes_field(4, b'abc')
        self.assertEqual(p.parse_packet(data).seq, 0)

    def test_message_zero_omits_its_index_field(self):
        # Real notification (2026-11-30): the pendant's reply to a stored-copy
        # request, numbered 0, so protobuf leaves field 1 out. It is index 0, not an error.
        reply = bytes.fromhex('180122043202081b')
        packet = p.parse_packet(reply)
        self.assertEqual((packet.index, packet.seq, packet.count, packet.payload), (0, 0, 1, bytes.fromhex('3202081b')))
        reassembly = p.Reassembler()
        self.assertEqual(reassembly.push(reply, 0), bytes.fromhex('3202081b'))
        # A count and a payload are still required.
        for data in (p.bytes_field(4, b'abc'), p.int_field(3, 1)):
            with self.assertRaises(p.ProtocolError):
                p.parse_packet(data)

    def test_invalid_packets(self):
        good = p.ble_wrapper(1, b'abc')
        invalid = [b'', good[:-1], good + b'\x2a\x08abc', good + p.int_field(1, 2),
                   p.ble_wrapper(1, b'abc', 2, 2), p.ble_wrapper(1, b'abc', 0, 0),
                   p.ble_wrapper(1, b'abc', 0, 65), p.ble_wrapper(2**32, b'abc'),
                   p.ble_wrapper(1, b''), p.ble_wrapper(1, b'a' * 4096),
                   good + b'\x07', p.int_field(1, 1) + p.bytes_field(3, b'1') + p.bytes_field(4, b'abc')]
        for data in invalid:
            with self.subTest(data=data[:24]), self.assertRaises(p.ProtocolError):
                p.parse_packet(data)

    def test_out_of_order_and_duplicate(self):
        reassembly = p.Reassembler()
        self.assertIsNone(reassembly.push(p.ble_wrapper(1, b'B', 1, 3), 0))
        self.assertIsNone(reassembly.push(p.ble_wrapper(1, b'B', 1, 3), .1))
        self.assertIsNone(reassembly.push(p.ble_wrapper(1, b'A', 0, 3), .2))
        self.assertEqual(reassembly.push(p.ble_wrapper(1, b'C', 2, 3), .3), b'ABC')
        self.assertIsNone(reassembly.push(p.ble_wrapper(1, b'C', 2, 3), .4))
        self.assertEqual(reassembly.buffer_bytes, 0)

    def test_conflicts_and_expiration(self):
        r = p.Reassembler()
        r.push(p.ble_wrapper(1, b'A', 0, 2), 0)
        with self.assertRaises(p.ProtocolError):
            r.push(p.ble_wrapper(1, b'X', 0, 2), .1)
        self.assertEqual(r.gaps, 1)
        r.push(p.ble_wrapper(2, b'A', 0, 2), 1)
        with self.assertRaises(p.ProtocolError):
            r.push(p.ble_wrapper(2, b'B', 1, 3), 1.1)
        r.push(p.ble_wrapper(3, b'A', 0, 2), 2)
        r.expire(5)
        self.assertEqual(r.gaps, 3)
        self.assertEqual(r.buffer_bytes, 0)

    def test_journal_replay_clock_keeps_ttl_index_reuse_and_legacy_semantics(self):
        def record(payload, at=None):
            result = {'kind': 'notification', 'data': base64.b64encode(p.ble_wrapper(5, payload)).decode()}
            if at is not None:
                result['at'] = at
            return result
        r = p.Reassembler()
        self.assertEqual(r.push_record(record(b'A', 0)), b'A')
        self.assertIsNone(r.push_record(record(b'A', 1)))
        self.assertEqual(r.push_record(record(b'B', 4)), b'B')
        self.assertEqual(p.Reassembler().push_record(record(b'A')), b'A')
        for value in (True, -1, float('nan'), float('inf'), 10 ** 400):
            with self.subTest(value=repr(value)), self.assertRaises(p.ProtocolError):
                p.Reassembler().push_record(record(b'A', value))
        for bad in (record(b'C', 3), record(b'C'), {**record(b'C', 5), 'extra': 1}):
            with self.assertRaises(p.ProtocolError):
                r.push_record(bad)
        legacy = p.Reassembler()
        legacy.push_record(record(b'A'))
        with self.assertRaises(p.ProtocolError):
            legacy.push_record(record(b'B', 4))

    def test_journal_completed_checkpoint_ignores_only_prior_duplicates_and_is_bounded(self):
        source = p.Reassembler()
        source.push(p.ble_wrapper(7, b'A', 0, 2), 0)
        source.push(p.ble_wrapper(7, b'B', 1, 2), .1)
        checkpoint = source.checkpoint()
        replay = p.Reassembler()
        replay.restore_checkpoint(checkpoint)
        tail = {'kind': 'notification', 'data': base64.b64encode(p.ble_wrapper(7, b'B', 1, 2)).decode(), 'at': .2}
        self.assertIsNone(replay.push_record(tail))
        self.assertFalse(replay.pending)
        self.assertEqual(replay.push_record({'kind': 'notification', 'data': base64.b64encode(p.ble_wrapper(7, b'NEW')).decode(), 'at': 4}), b'NEW')
        with self.assertRaises(p.ProtocolError):
            replay.restore_checkpoint(checkpoint)
        pending = p.Reassembler()
        pending.push(p.ble_wrapper(7, b'A', 0, 2), 0)
        with self.assertRaises(p.ProtocolError):
            pending.checkpoint()
        invalid = ([[1, 2], [1, 3]], [[1, 2], [2, 1]], [[True, 0]], [[1, float('nan')]],
                   [[i, 0] for i in range(129)], [[1]], 'bad')
        for completed in invalid:
            with self.subTest(completed=repr(completed)[:100]), self.assertRaises(p.ProtocolError):
                p.Reassembler().restore_checkpoint({'kind': 'reassembly_checkpoint', 'completed': completed})
        replay = p.Reassembler()
        replay.restore_checkpoint(checkpoint)
        with self.assertRaises(p.ProtocolError):
            replay.push_record({'kind': 'notification', 'data': tail['data']})

    def test_memory_bounds_and_flush(self):
        r = p.Reassembler()
        for index in range(100):
            r.push(p.ble_wrapper(index, b'A' * 1000, 0, 64), 0)
        self.assertLessEqual(len(r.pending), p.MAX_PENDING)
        self.assertLessEqual(r.buffer_bytes, p.MAX_BUFFER)
        r.flush()
        self.assertEqual(r.gaps, 100)
        self.assertEqual(r.buffer_bytes, 0)
        r = p.Reassembler()
        with self.assertRaises(p.ProtocolError):
            for seq in range(64):
                r.push(p.ble_wrapper(1, b'A' * 2000, seq, 64), 0)

    def test_live_primary_fallback_and_invalid_payload(self):
        packet = b'\x78' + b'\x55' * 39
        primary = p.bytes_field(3, p.int_field(1, 0) + p.bytes_field(2, p.bytes_field(1, packet)))
        self.assertEqual(p.extract_live_opus(primary), [packet])
        self.assertEqual(p.extract_live_opus(p.bytes_field(4, packet)), [packet])
        self.assertEqual(p.extract_live_opus(p.bytes_field(4, b'\x11' * 40)), [])
        with self.assertRaises(p.ProtocolError):
            p.extract_live_opus(primary + b'\x22\xff\x01abc')
        self.assertEqual(p.extract_live_opus(p.bytes_field(5, packet)), [])

    def test_nested_depth_bound(self):
        packet = b'\x78' + b'\x55' * 39
        for _ in range(12):
            packet = p.bytes_field(1, packet)
        payload = p.bytes_field(3, p.bytes_field(2, packet))
        with self.assertRaises(p.ProtocolError):
            p.extract_live_opus(payload)

    def test_upstream_command_parity_and_safe_allowlist(self):
        vectors = json.loads((FIXTURES / 'encoders.json').read_text())['vectors']
        checked = 0
        for vector in vectors:
            name = vector['name']
            if name.startswith('msg6'):
                value = p.time_command(vector['messageIndex'], vector['requestId'], vector['timestampMs'])
            elif name.startswith('msg8') and vector['batchMode'] is False:
                value = p.stream_command(vector['messageIndex'], vector['requestId'], vector['realTime'])
            else:
                continue
            checked += 1
            self.assertEqual(value.hex(), vector['hex'])
            command_types = [number for number, _, _ in p.fields(p.parse_packet(value).payload)]
            self.assertTrue(set(command_types).issubset({6, 8, 30}))
        self.assertEqual(checked, 4)
        self.assertFalse(hasattr(p, 'acknowledge'))

    def test_upstream_golden_valid_audio(self):
        for name in ('single_fragment_audio_page', 'three_fragments_out_of_order', 'nested_audio_containers', 'invalid_toc_interleaved'):
            fixture = json.loads((FIXTURES / (name + '.json')).read_text())
            r = p.Reassembler()
            found = []
            for packet in fixture['packets']:
                payload = r.push(bytes.fromhex(packet), 0)
                if payload is not None:
                    for page in golden_pages(payload):
                        found.extend(frame.hex() for frame in p.extract_live_opus(page))
            expected = [frame for page in fixture['expectedPages'] for frame in page['frames']]
            self.assertEqual(found, expected, name)

    def test_stored_status_release_and_led_command_vectors(self):
        self.assertEqual(p.batch_command(2, 3, True).hex(), '080210001801220d420408011000f2010408031000')
        self.assertEqual(p.status_command(4, 5).hex(), '080410001801220aaa0100f2010408051000')
        self.assertEqual(p.batch_command(6, 7, False).hex(), '080610001801220d420408001000f2010408071000')
        self.assertEqual(p.info_command(4, 5), p.ble_wrapper(4, p.bytes_field(14, b'') + p.request_data(5)))
        self.assertEqual(p.release_command(3, 4, 12345).hex(), '080310001801220c3a0308b960f2010408041000')
        self.assertEqual(p.led_command(0, 1, 50).hex(), '080010001801220cd201020832f2010408011000')
        for value in (0, 101, -1, True, '50'):
            with self.assertRaises(p.ProtocolError):
                p.led_command(0, 1, value)
        for value in (-1, 2**32, True, '42'):
            with self.assertRaises(p.ProtocolError):
                p.release_command(0, 1, value)

    def test_full_omi_audio_envelopes_without_test_unwrapping(self):
        for name in ('single_fragment_audio_page', 'three_fragments_out_of_order', 'nested_audio_containers', 'invalid_toc_interleaved'):
            fixture = json.loads((FIXTURES / (name + '.json')).read_text())
            r = p.Reassembler()
            found = []
            for notification in fixture['packets']:
                payload = r.push(bytes.fromhex(notification), 0)
                if payload is not None:
                    found.extend(packet.hex() for packet in p.extract_live_opus(payload))
            self.assertEqual(found, [packet for page in fixture['expectedPages'] for packet in page['frames']], name)

    def test_source_shaped_plaintext_codec_four_and_five(self):
        import sync
        packets = [bytes.fromhex(x) for x in json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets'][:2]]
        for codec in (4, 5):
            raw_page = p.int_field(1, 1750000000000) + p.int_field(2, 5000)
            for packet in packets:
                audio = p.bytes_field(codec, packet)
                raw_page += p.bytes_field(3, p.int_field(1, 0) + p.bytes_field(2, audio))
            storage = p.int_field(1, 2) + p.int_field(2, 7) + p.int_field(3, 3) + p.int_field(4, 1) + p.int_field(5, 9) + p.bytes_field(6, raw_page)
            payload = p.bytes_field(2, storage)
            self.assertEqual(p.extract_live_opus(payload), packets)
            self.assertEqual(sync.page_audio_and_encrypted(raw_page), (packets, False))

    def test_stored_pcm_fields_are_not_misclassified_as_opus(self):
        import sync
        packet = bytes.fromhex(json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets'][0])
        for pcm_field in (1, 2, 3, 7):
            raw_page = p.bytes_field(3, p.bytes_field(2, p.bytes_field(pcm_field, packet)))
            with self.assertRaises(p.ProtocolError):
                sync.page_audio_and_encrypted(raw_page)

    def test_unknown_control_envelopes_are_not_audio(self):
        packet = b'\x78' + b'\x55' * 39
        self.assertEqual(p.extract_live_opus(p.bytes_field(5, p.bytes_field(4, packet))), [])
        self.assertEqual(p.extract_live_opus(p.bytes_field(2, p.bytes_field(4, packet))), [])
        with self.assertRaises(p.ProtocolError):
            p.extract_live_opus(p.bytes_field(2, p.bytes_field(6, b'\x1a\xff')))

    def test_upstream_malformed_wrappers_stricter_than_omi(self):
        # Omi tolerates a truncated unknown trailing field; our boundary parser
        # deliberately rejects the entire notification instead of partial audio.
        for name in ('overflow_varint_length', 'truncated_trailing_field'):
            fixture = json.loads((FIXTURES / (name + '.json')).read_text())
            for packet in fixture['packets']:
                with self.assertRaises(p.ProtocolError):
                    parsed = p.parse_packet(bytes.fromhex(packet))
                    for page in golden_pages(parsed.payload):
                        p.extract_live_opus(page)


if __name__ == '__main__':
    unittest.main()
