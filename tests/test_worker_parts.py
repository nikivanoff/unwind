"""Native-only multipart tests: actual synthetic Opus, encrypted files, mocked BLE."""
import json
import asyncio
import base64
import io
from pathlib import Path
import sys
import threading
import time
import unittest
from release_assert import assert_release_stops_before
from unittest.mock import patch
import uuid
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from audio import OpusDecoder
from storage import AudioStore, MAX_JOURNAL_BYTES
from sync import EncryptedIndex, ReleaseLedger, verify_source_pages, MAX_SOURCE_CACHE_BYTES, MAX_SOURCE_CACHE_PARTS
import test_worker_release as release_fixture
from test_worker_sync import HAS_RUNTIME, PACKETS, page_payload, status_payload


def multi_page(index, packets):
    raw = b''.join(p.bytes_field(3, p.bytes_field(2, p.bytes_field(4, packet))) for packet in packets)
    return p.bytes_field(2, p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(5, index) + p.bytes_field(6, raw))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class StoredPartTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release_fixture.ReleaseTests.asyncSetUp
    asyncTearDown = release_fixture.ReleaseTests.asyncTearDown

    async def begin(self, oldest=10, newest=11):
        self.client.status = status_payload(oldest, newest, 500, 1000)
        sid = str(uuid.uuid4())
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        return sid

    async def push(self, payload, fragment_bytes=3500):
        # Same native notification entry point, including fragmentation and
        # before-parse encrypted custody; only the BLE adapter is synthetic.
        cap = self.worker.capture
        self.client.rx_index += 1
        pieces = [payload[i:i + fragment_bytes] for i in range(0, len(payload), fragment_bytes)]
        for i, piece in enumerate(pieces):
            self.worker.process_notification(cap, p.ble_wrapper(self.client.rx_index, piece, i, len(pieces)))
        await asyncio.sleep(0)

    async def wait_stop(self, prior):
        for _ in range(100):
            stopped = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
            if len(stopped) > prior:
                return stopped[-1]
            await asyncio.sleep(.01)
        self.fail('Stored capture did not finish')

    async def test_real_opus_over_600_seconds_parts_exact_replay_restart_dedup_partial_and_corrupt_release(self):
        # Fsync is deliberately skipped ONLY in this >600s stress fixture.
        # Codec, envelope authentication, reassembly, source proof and restart
        # are real. 128 whole pages * 256 actual 20ms packets = 655.36 seconds.
        packets = [PACKETS[i % len(PACKETS)] for i in range(256)]
        payloads = [multi_page(i, packets) for i in range(10, 138)]
        with patch('storage.os.fsync', return_value=None):
            root = await self.begin(10, 137)
            cap = self.worker.capture
            cap.started = time.monotonic() - 601  # Stored wall time is not capped.
            await self.push(payloads[0])
            await asyncio.sleep(.55)
            self.assertIs(self.worker.capture, cap)
            for payload in payloads[1:]:
                await self.push(payload)
            result = await self.wait_stop(0)
            self.assertTrue(result['complete'], result)
            self.assertGreater(result['duration'], 600)
            self.assertAlmostEqual(result['duration'], 655.36, places=3)
            self.assertEqual(result['frames'], 128 * 256)
            self.assertEqual(len(result['parts']), 3)
            self.assertEqual(result['parts'][0]['sessionId'], root)
            self.assertEqual([x['partIndex'] for x in result['parts']], [1, 2, 3])
            self.assertEqual(sum(x['frames'] for x in result['parts']), result['frames'])
            self.assertAlmostEqual(sum(x['duration'] for x in result['parts']), result['duration'], places=6)
            self.assertLess(result['parts'][0]['duration'], result['duration'])
            segments = [e['data'] for e in self.events if e.get('event') == 'capture_segment']
            self.assertEqual(len(segments), 3)
            self.assertTrue(all(e['sessionId'] == root and e['complete'] is False for e in segments))
            # The final result adds each part's received page span and the pages not
            # received inside it; the per-part events (sent while copying) cannot know them.
            attribution = ('firstPage', 'lastPage', 'missingInside')
            self.assertEqual([e['part'] for e in segments], [{k: v for k, v in x.items() if k not in attribution} for x in result['parts']])
            self.assertEqual(result['parts'][0]['firstPage'], 10)
            self.assertEqual(result['parts'][-1]['lastPage'], 137)
            self.assertEqual([x['missingInside'] for x in result['parts']], [0, 0, 0])
            self.assertEqual(result['missingAfterLastPage'], 0)
            self.assertEqual(result['unreadablePages'], 0)
            # One trace entry per rotated part, in order, adding up to the copy (counts only).
            trace = json.loads((self.worker.store.directory / '.copy-trace.json').read_text())[-1]
            self.assertEqual([x['part'] for x in trace['parts']], [1, 2, 3])
            self.assertEqual(sum(x['notes'] for x in trace['parts']), trace['notes'])
            self.assertEqual((trace['lost'], trace['overflows']), (0, 0))
            self.assertTrue(all(x['startMs'] > 0 and x['seconds'] >= 0 for x in trace['parts']))
            captures = [e['data'] for e in self.events if e.get('event') == 'capture']
            self.assertEqual([e['seconds'] for e in captures], sorted(e['seconds'] for e in captures))
            self.assertTrue(any(e['seconds'] > 600 for e in captures))
            candidate = ReleaseLedger(self.worker.store).load()
            index = EncryptedIndex(self.worker.store)
            self.assertTrue(ReleaseLedger(self.worker.store).verified(candidate, index))
            self.assertLessEqual(index.source_cache_bytes, MAX_SOURCE_CACHE_BYTES)
            self.assertLessEqual(len(index.source_cache), MAX_SOURCE_CACHE_PARTS)
            for part in result['parts']:
                sid = part['sessionId']
                records, torn = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
                self.assertFalse(torn)
                self.assertTrue(verify_source_pages(records, cap.device_hash))
                decoder = OpusDecoder()
                for record in records:
                    if record['kind'] == 'opus':
                        decoder.feed(base64.b64decode(record['data'], validate=True))
                self.assertEqual(decoder.finish(), self.worker.store.read_audio(sid))
                with wave.open(io.BytesIO(decoder.finish()), 'rb') as wav:
                    self.assertEqual(wav.getnframes(), round(part['duration'] * 16000))
                self.assertLess(self.worker.store.path(sid, '.source').stat().st_size, MAX_JOURNAL_BYTES)
            restarted = AudioStore(self.temp.name, bytes(range(32)))
            with patch.object(restarted, 'inspect_audio', side_effect=AssertionError('Finalized startup must not read every WAVE')):
                listing = restarted.list_audio_parts()
            self.assertEqual({x['sessionId'] for x in listing['parts']}, {x['sessionId'] for x in result['parts']})
            self.assertTrue(ReleaseLedger(restarted).verified(candidate, EncryptedIndex(restarted)))
            # Every individual part/source is essential, not just the root.
            for part in result['parts']:
                for suffix in ('.enc', '.source'):
                    path = self.worker.store.path(part['sessionId'], suffix)
                    original = path.read_bytes()
                    corrupt = bytearray(original)
                    corrupt[-1] ^= 1
                    path.write_bytes(corrupt)
                    self.assertFalse(ReleaseLedger(self.worker.store).verified(candidate, EncryptedIndex(self.worker.store)))
                    path.write_bytes(original)
                path = self.worker.store.path(part['sessionId'])
                original = path.read_bytes()
                path.unlink()
                self.assertFalse(ReleaseLedger(self.worker.store).verified(candidate, EncryptedIndex(self.worker.store)))
                path.write_bytes(original)
            self.assertNotIn(7, self.client.writes)  # No automatic release.
            # Dedup-only traffic also rotates. No fake audio or unbounded journal.
            prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
            duplicate_root = await self.begin(10, 137)
            with patch.object(main, 'STORED_JOURNAL_TARGET', 1024):
                for payload in payloads:
                    await self.push(payload)
            duplicate = await self.wait_stop(prior)
            self.assertTrue(duplicate['complete'], duplicate)
            self.assertTrue(duplicate['unchanged'])
            self.assertEqual(duplicate['parts'], [])
            self.assertEqual(duplicate['frames'], 0)
            # Every dedup-only part held no page of its own: deleted, never kept as evidence.
            self.assertNotIn('evidenceParts', duplicate)
            self.assertGreater(duplicate['discardedParts'], 1)
            self.assertFalse(self.worker.store.path(duplicate_root).exists())
            self.assertTrue(ReleaseLedger(self.worker.store).verified(ReleaseLedger(self.worker.store).load(), EncryptedIndex(self.worker.store)))
            # Every dedup-only part, the final one included, is gone: no journal left for recovery.
            self.assertFalse(list(self.worker.store.directory.glob('*.journal')))
            recovered, errors = self.worker.store.recover(OpusDecoder)
            self.assertFalse(recovered)
            self.assertFalse(errors)
            self.assertFalse(self.worker.store.recovery_info)
            self.assertFalse(self.worker.store.path(duplicate_root, '.source').exists())
            # A new snapshot missing its final page is always partial, even when
            # all received pages dedup against previously authenticated parts.
            await self.begin(10, 138)
            for payload in payloads:
                await self.push(payload)
            partial = await self.worker.stop_capture('user')
            self.assertFalse(partial['complete'])
            self.assertEqual(partial['missingPages'], 1)
            self.assertEqual(partial['missingAfterLastPage'], 1, 'page 138 follows the last page received')
            assert_release_stops_before(self, self.worker.store, 138)

    async def test_roll_waits_for_whole_multi_page_payload_and_pending_interleaved_fragments(self):
        root = await self.begin(10, 13)
        cap = self.worker.capture
        first = page_payload(10)
        second = page_payload(11) + page_payload(12)
        # An interleaved message begins before the threshold-crossing payload.
        self.worker.process_notification(cap, p.ble_wrapper(500, first[:8], 0, 2))
        with patch.object(main, 'STORED_PART_SECONDS', .001):
            await self.push(second)
            self.assertEqual(cap.part_index, 1)
            self.assertTrue(cap.parser.pending)
            self.worker.process_notification(cap, p.ble_wrapper(500, first[8:], 1, 2))
            self.assertEqual(cap.part_index, 2)
        result = await self.worker.stop_capture('user')
        self.assertFalse(result['complete'])
        self.assertEqual(len(result['parts']), 1)
        self.assertEqual(result['parts'][0]['sessionId'], root)
        self.assertEqual(result['parts'][0]['frames'], 3)
        self.assertEqual(result['parts'][0]['unsupported'], 0, 'per-part loss count is reported so the app can judge each part')
        records, torn = self.worker.store.records_path(self.worker.store.path(root, '.source'))
        self.assertFalse(torn)
        self.assertTrue(verify_source_pages(records, cap.device_hash))
        self.assertEqual({r['pageIndex'] for r in records if r['kind'] == 'sync_page'}, {10, 11, 12})
        assert_release_stops_before(self, self.worker.store, 13)

    async def test_301_second_roll_reused_transport_index_replays_original_timing(self):
        # Established software defect, not a claim about the user's firmware:
        # the RX index is reused after the protocol's completed-message TTL.
        # Runtime accepts it, but untimed, fast offline replay used to suppress
        # the final page and fail custody AFTER publishing one playable part.
        # 59 complete pages * 255 real 20ms packets = 300.9s (displayed 5:01).
        packets = [PACKETS[i % len(PACKETS)] for i in range(255)]
        with patch('storage.os.fsync', return_value=None):
            root = await self.begin(10, 68)
            cap = self.worker.capture
            origin = time.monotonic()
            for offset, page in enumerate(range(10, 69)):
                payload = multi_page(page, packets)
                pieces = [payload[i:i + 3500] for i in range(0, len(payload), 3500)]
                index = 500 if offset == 58 else 500 + offset
                for seq, piece in enumerate(pieces):
                    with patch('protocol.time.monotonic', return_value=origin + offset * 5.1 + seq * .001):
                        self.worker.process_notification(cap, p.ble_wrapper(index, piece, seq, len(pieces)))
            result = await self.wait_stop(0)
            self.assertTrue(result['complete'], result)
            self.assertEqual(len(result['parts']), 1)
            self.assertEqual(result['parts'][0]['sessionId'], root)
            self.assertAlmostEqual(result['parts'][0]['duration'], 300.9, places=3)
            source, torn = self.worker.store.records_path(self.worker.store.path(root, '.source'))
            self.assertFalse(torn)
            self.assertTrue(verify_source_pages(source, cap.device_hash))
            self.assertTrue(ReleaseLedger(self.worker.store).verified(
                ReleaseLedger(self.worker.store).load(), EncryptedIndex(self.worker.store)))
            self.assertNotIn(7, self.client.writes)

    async def test_child_source_retains_completed_fragment_boundary_without_decoder_state_carryover(self):
        root = await self.begin(10, 12)
        cap = self.worker.capture
        payload = page_payload(10)
        tail = p.ble_wrapper(501, payload[8:], 1, 2)
        with patch.object(main, 'STORED_PART_SECONDS', .001):
            self.worker.process_notification(cap, p.ble_wrapper(501, payload[:8], 0, 2))
            self.worker.process_notification(cap, tail)
            self.assertEqual(cap.part_index, 2)
            self.worker.process_notification(cap, tail)  # Late duplicate, no PCM.
            self.assertFalse(cap.parser.pending)
            await self.push(page_payload(11, packet=PACKETS[1]))
            self.assertEqual(cap.part_index, 3, cap.failure)
        result = await self.worker.stop_capture('user')
        self.assertFalse(result['complete'])  # Page 12 was never delivered.
        self.assertEqual(len(result['parts']), 2)
        for part in result['parts']:
            records, torn = self.worker.store.records_path(self.worker.store.path(part['sessionId'], '.source'))
            self.assertFalse(torn)
            self.assertTrue(verify_source_pages(records, cap.device_hash))
            decoder = OpusDecoder()
            for record in records:
                if record['kind'] == 'opus':
                    decoder.feed(base64.b64decode(record['data'], validate=True))
            self.assertEqual(decoder.finish(), self.worker.store.read_audio(part['sessionId']))
        self.assertEqual(result['parts'][0]['sessionId'], root)
        assert_release_stops_before(self, self.worker.store, 12)

    async def test_complete_final_zero_audio_journal_after_roll_is_not_failure(self):
        root = await self.begin(10, 11)
        with patch.object(main, 'STORED_PART_SECONDS', .001):
            await self.push(page_payload(10))
            await self.push(page_payload(11))
        result = await self.wait_stop(0)
        self.assertTrue(result['complete'], result)
        self.assertEqual(len(result['parts']), 2)
        self.assertEqual(result['parts'][0]['sessionId'], root)
        self.assertFalse(any(e.get('event') == 'capture_error' for e in self.events))
        self.assertTrue(ReleaseLedger(self.worker.store).verified(ReleaseLedger(self.worker.store).load(), EncryptedIndex(self.worker.store)))

    async def test_source_or_index_failure_preserves_audio_and_returns_true_part_metadata(self):
        for target in ('verify_source_pages', 'index_save'):
            prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
            root = await self.begin(10, 11)
            cap = self.worker.capture
            if target == 'verify_source_pages':
                failure = patch('main.verify_source_pages', return_value=False)
            else:
                failure = patch.object(cap.index, 'save', side_effect=OSError('/PRIVATE_PATH/' + PACKETS[0].hex()))
            with failure:
                await self.push(page_payload(10))
                await self.push(page_payload(11))
                result = await self.wait_stop(prior)
            self.assertFalse(result['complete'])
            self.assertTrue(result['parts'])
            self.assertIn('preserved', result['warning'])
            phase, category = ('source_verify', 'source_custody') if target == 'verify_source_pages' else ('index_save', 'index')
            self.assertEqual(result['failureReason'], {'phase': phase, 'category': category, 'partIndex': 1})
            self.assertNotIn('PRIVATE_PATH', str(self.events))
            self.assertNotIn(PACKETS[0].hex(), str(self.events))
            meta = await self.worker.dispatch('inspect_audio', {'sessionId': root})
            self.assertAlmostEqual(result['parts'][0]['duration'], meta['duration'])
            self.assertEqual(result['parts'][0]['bytes'], meta['bytes'])
            self.assertIsNone(ReleaseLedger(self.worker.store).load())
            self.worker.store.delete(root)

    async def test_failed_roll_emits_preserved_parts_not_false_no_audio(self):
        root = await self.begin(10, 11)
        with patch.object(main, 'STORED_PART_SECONDS', .001), patch('main.verify_source_pages', return_value=False):
            await self.push(page_payload(10))
            await asyncio.sleep(.03)
        errors = [e['data'] for e in self.events if e.get('event') == 'capture_error']
        self.assertTrue(errors)
        self.assertIn('preserved', errors[-1]['error'])
        self.assertNotIn('No decodable', errors[-1]['error'])
        self.assertEqual(errors[-1]['parts'][0]['sessionId'], root)
        self.assertFalse(errors[-1]['complete'])
        self.assertEqual(errors[-1]['failureReason'], {'phase': 'source_verify', 'category': 'source_custody', 'partIndex': 1})
        self.assertTrue(self.worker.store.path(root).exists())
        self.assertIsNone(ReleaseLedger(self.worker.store).load())

    async def test_callback_burst_during_synchronous_proof_reports_queue_overflow_not_complete(self):
        # Unlike the sequential >600s fixture, this produces BLE callbacks
        # from another thread WHILE proof blocks the receiving event loop.
        # This establishes backlog behavior, not the user's physical RX rate.
        await self.begin(10, 11)
        cap = self.worker.capture
        payload = page_payload(10)
        burst = self.worker.queue.maxsize + 16
        original = main.verify_source_pages
        def verify_with_rx_burst(records, device_hash, **options):
            def receive():
                for index in range(1000, 1000 + burst):
                    self.worker.on_notification(None, p.ble_wrapper(index, payload))
            producer = threading.Thread(target=receive)
            producer.start()
            producer.join(timeout=5)
            self.assertFalse(producer.is_alive())
            return original(records, device_hash, **options)
        with patch('storage.os.fsync', return_value=None), patch.object(main, 'STORED_PART_SECONDS', .001), patch('main.verify_source_pages', side_effect=verify_with_rx_burst):
            await self.push(payload)
        await asyncio.sleep(0)  # Admit callbacks delayed by synchronous proof.
        await self.worker.queue.join()
        result = await self.worker.stop_capture('user')
        self.assertGreaterEqual(cap.queue_overflows, 16)
        self.assertEqual(cap.queue_high_water, self.worker.queue.maxsize)
        self.assertFalse(result['complete'])
        self.assertFalse(result['coverageVerified'])
        self.assertEqual(result['failureReason'], {'phase': 'transfer', 'category': 'queue_overflow', 'partIndex': 2})
        self.assertEqual(len(result['parts']), 1)
        diagnostic = [e['data'] for e in self.events if e.get('event') == 'capture_diagnostic'][-1]
        self.assertEqual(diagnostic['queueOverflows'], cap.queue_overflows)
        self.assertIsInstance(diagnostic['verificationMs'], int)
        # The trace tells PC-side overflow from radio loss: overflow counted, and on the part it hit.
        trace = json.loads((self.worker.store.directory / '.copy-trace.json').read_text())[-1]
        self.assertEqual(trace['overflows'], cap.queue_overflows)
        self.assertEqual(sum(x['overflows'] for x in trace['parts']), cap.queue_overflows)
        self.assertEqual(trace['queueHighWater'], self.worker.queue.maxsize)
        assert_release_stops_before(self, self.worker.store, 11)
        self.assertNotIn(7, self.client.writes)

    async def test_interrupted_child_journal_recovers_independently_without_full_snapshot_release(self):
        root = await self.begin(10, 12)
        cap = self.worker.capture
        with patch.object(main, 'STORED_PART_SECONDS', .001):
            await self.push(page_payload(10))
        self.assertEqual(cap.part_index, 2)
        child = cap.part_sid
        await self.push(multi_page(11, PACKETS[:3]))
        # Simulate a process loss, not a user stop: no complete snapshot marker.
        self.worker.capture = None
        cap.timer.cancel()
        cap.journal.close()
        restarted = AudioStore(self.temp.name, bytes(range(32)))
        recovered, errors = restarted.recover(OpusDecoder)
        self.assertFalse(errors)
        record = next(x for x in recovered if x['sessionId'] == child)
        self.assertEqual(record['rootSessionId'], root)
        self.assertEqual(record['partIndex'], 2)
        self.assertEqual(record['frames'], 3)
        decoder = OpusDecoder()
        for packet in PACKETS[:3]:
            decoder.feed(packet)
        self.assertEqual(restarted.read_audio(child), decoder.finish())
        source, torn = restarted.records_path(restarted.path(child, '.source'))
        self.assertFalse(torn)
        self.assertTrue(verify_source_pages(source, cap.device_hash))
        self.assertEqual({x['sessionId'] for x in restarted.list_audio_parts()['parts']}, {root, child})
        self.assertIsNone(ReleaseLedger(restarted).load())

    async def test_atomic_page_decoder_and_transfer_budget_fail_explicitly(self):
        await self.begin(10, 11)
        cap = self.worker.capture
        with patch('audio.MAX_CAPTURE_SECONDS', .03):
            await self.push(multi_page(10, PACKETS[:2]))
            await asyncio.sleep(.03)
        self.assertNotIn(10, cap.snapshot.pages)
        self.assertFalse(cap.verified_identities)
        self.assertFalse(EncryptedIndex(self.worker.store).entries)
        self.assertIsNone(ReleaseLedger(self.worker.store).load())
        errors = [e['data'] for e in self.events if e.get('event') == 'capture_error']
        self.assertIn('per-part memory bound', errors[-1]['error'])
        await self.begin(10, 11)
        with patch.object(main, 'MAX_STORED_BYTES', 1):
            await self.push(page_payload(10))
            await asyncio.sleep(.03)
        self.assertIsNone(ReleaseLedger(self.worker.store).load())
        errors = [e['data'] for e in self.events if e.get('event') == 'capture_error']
        self.assertIn('safety byte budget', errors[-1]['error'])


if __name__ == '__main__':
    unittest.main()
