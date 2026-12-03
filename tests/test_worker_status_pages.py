"""Status-only pages (no audio chunk at all) count as copied once their exact bytes are proved.

Field data (firmware 1.1.20): 456 of 7,680 kept pages held only firmware logs and
battery/runtime/CPU/recording/storage/BLE status chunks. They used to block
coverage and release forever. Now each is held like an audio page: journaled in
its part's encrypted ``.source``, rebuilt byte-for-byte and strictly classified
as audio-free and unencrypted before it enters the dedup index or a release
proof. Encrypted and damaged pages still block.
"""
import asyncio
import base64
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from release_assert import assert_release_stops_before
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import main
import protocol as p
from audio import OpusDecoder
from protocol import Reassembler
from storage import AudioStore
from sync import EncryptedIndex, ReleaseLedger, generation_binding, page_audio_and_encrypted, page_identity, page_status_only
import test_worker_release as release_fixture
from test_worker_release import GENERATION
from test_worker_sync import HAS_RUNTIME, PACKETS, bytes_field, page_payload, status_payload

DEVICE_HASH = 'a' * 64
LOG = b'\x1b[0m[01:06:30.646,636] <inf> storage: Session num:169 started with err:0\x1b[0m'


def status_page(log=LOG, clock=1_760_000_000_000):
    """Firmware log, battery and storage-session chunks; no audio chunk."""
    battery = p.int_field(1, 0) + p.int_field(2, 3900) + p.int_field(5, 81)
    return (p.int_field(1, clock) + p.int_field(2, 5000) +
            bytes_field(3, bytes_field(10, bytes_field(1, log))) +
            bytes_field(3, bytes_field(6, battery)) +
            bytes_field(3, bytes_field(12, p.int_field(1, 1))))


def buffer_payload(index, raw_page, session=4, run=2):
    buffer = (p.int_field(1, 2) + p.int_field(2, session) + p.int_field(3, run) +
              p.int_field(4, index) + p.int_field(5, index) + bytes_field(6, raw_page))
    return bytes_field(2, buffer)


def status_payload_page(index, **kwargs):
    return buffer_payload(index, status_page(**kwargs))


def audio_raw(packet=None):
    return bytes_field(3, bytes_field(2, bytes_field(4, packet or PACKETS[0])))


class ClassificationTests(unittest.TestCase):
    def test_only_pages_without_any_audio_chunk_are_status_only(self):
        self.assertTrue(page_status_only(status_page()))
        self.assertTrue(page_status_only(bytes_field(3, bytes_field(8, b''))), 'an IMU-only page')
        self.assertFalse(page_status_only(audio_raw()), 'audio page')
        encrypted = bytes_field(3, bytes_field(2, bytes_field(13, bytes_field(1, b'n' * 12) + bytes_field(2, b'c'))))
        self.assertFalse(page_status_only(encrypted), 'encrypted audio page')
        self.assertFalse(page_status_only(status_page() + encrypted), 'status page that also carries encrypted audio')
        # Firmware 1.1.20 writes recording start/stop markers as audio chunks with no
        # audio data (RecordingMarkerTests). Holding them like status pages loses no
        # audio; treating them as unplayable audio kept every copy incomplete forever.
        self.assertTrue(page_status_only(bytes_field(3, bytes_field(2, p.int_field(8, 1)))), 'a recording marker without audio is status-only')
        self.assertFalse(page_status_only(bytes_field(3, bytes_field(2, b''))), 'an empty audio chunk is not')
        self.assertFalse(page_status_only(bytes_field(3, bytes_field(14, b''))), 'unknown chunk field')
        self.assertFalse(page_status_only(bytes_field(4, b'x') + status_page()), 'unknown page field')
        self.assertFalse(page_status_only(bytes_field(3, bytes_field(10, b'\xff'))), 'malformed status message')
        self.assertFalse(page_status_only(p.int_field(1, 5)), 'a page with no chunk at all')
        self.assertFalse(page_status_only(b'\xff'), 'malformed page')


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class RecordingMarkerTests(unittest.TestCase):
    """The firmware closes a recording with an audio chunk holding only did_stop_recording (seen on hardware)."""
    REAL = bytes.fromhex('089cb3c7c3a13410f8b79a1c1a04120248011a06080162021001')

    def marker_page(self, audio):
        return p.int_field(1, 1795706444188) + bytes_field(3, bytes_field(2, audio))

    def test_stop_marker_page_from_the_pendant_is_status_only(self):
        self.assertTrue(page_status_only(self.REAL))
        self.assertEqual(page_audio_and_encrypted(self.REAL), ([], False))

    def test_marker_fields_without_audio_are_status_only(self):
        for audio in (p.int_field(8, 1), p.int_field(9, 1), p.int_field(9, 1) + p.int_field(10, 2) + p.int_field(11, 0) + p.int_field(12, 90)):
            with self.subTest(audio=audio.hex()):
                self.assertTrue(page_status_only(self.marker_page(audio)))

    def test_anything_that_could_be_audio_is_not(self):
        for audio in (p.int_field(9, 1) + p.int_field(11, 3),             # claims frames
                      p.int_field(9, 1) + bytes_field(4, PACKETS[0]),     # carries a packet
                      p.int_field(9, 1) + bytes_field(13, b'x' * 30),     # carries encrypted audio
                      p.int_field(9, 1) + p.int_field(20, 1),             # unknown field
                      bytes_field(9, b'ab'),                              # wrong wire type
                      b''):                                               # empty audio chunk
            with self.subTest(audio=audio.hex()):
                self.assertFalse(page_status_only(self.marker_page(audio)))


class EvidenceSourceProofTests(unittest.TestCase):
    """authenticated() on a sealed audio-free source: status pages only, byte-for-byte."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AudioStore(self.temp.name, bytes(range(32)))

    def sealed_source(self, raw_pages, tamper=None, opus=()):
        sid = str(uuid.uuid4())
        journal = self.store.begin(sid)
        journal.append(Reassembler().checkpoint())
        journal.append({'kind': 'sync_generation', 'version': 1, 'generation': GENERATION,
                        'binding': generation_binding(GENERATION), 'deviceHash': DEVICE_HASH})
        entries = []
        for i, raw in enumerate(raw_pages):
            sent = tamper(raw) if tamper else raw
            journal.notification(p.ble_wrapper(i + 1, buffer_payload(10 + i, sent)), at=1.0 + i)
            identity, raw_hash = page_identity(DEVICE_HASH, 4, 2, 10 + i, raw)
            journal.append({'kind': 'sync_page', 'identity': identity, 'rawHash': raw_hash, 'session': 4, 'run': 2, 'pageIndex': 10 + i})
            entries.append({'identity': identity, 'rawHash': raw_hash, 'source': sid})
        for packet in opus:
            journal.frame(packet)
        journal.append({'kind': 'sync_evidence', 'classification': 'no_audio'})
        self.store.retain_evidence(journal)
        source_hash = hashlib.sha256(self.store.path(sid, '.source').read_bytes()).hexdigest()
        return [{**e, 'sourceHash': source_hash} for e in entries]

    def test_status_page_is_proved_from_a_source_without_wave(self):
        [entry] = self.sealed_source([status_page()])
        self.assertTrue(EncryptedIndex(self.store).authenticated(entry, DEVICE_HASH, GENERATION))

    def test_tampered_status_page_bytes_never_prove(self):
        [entry] = self.sealed_source([status_page()], tamper=lambda raw: raw.replace(b'started', b'stopped'))
        self.assertFalse(EncryptedIndex(self.store).authenticated(entry, DEVICE_HASH, GENERATION))

    def test_audio_page_cannot_be_proved_from_a_source_without_wave(self):
        [entry] = self.sealed_source([audio_raw()])
        self.assertFalse(EncryptedIndex(self.store).authenticated(entry, DEVICE_HASH, GENERATION))
        # Not even when its Opus is journaled: without a WAVE the source must hold no audio at all.
        [entry] = self.sealed_source([audio_raw()], opus=[PACKETS[0]])
        self.assertFalse(EncryptedIndex(self.store).authenticated(entry, DEVICE_HASH, GENERATION))
        [entry] = self.sealed_source([status_page()], opus=[PACKETS[0]])
        self.assertFalse(EncryptedIndex(self.store).authenticated(entry, DEVICE_HASH, GENERATION))

    def test_encrypted_page_never_proves(self):
        encrypted = bytes_field(3, bytes_field(2, bytes_field(13, bytes_field(1, b'n' * 12) + bytes_field(2, b'c'))))
        [entry] = self.sealed_source([encrypted])
        self.assertFalse(EncryptedIndex(self.store).authenticated(entry, DEVICE_HASH, GENERATION))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class StatusPageCopyTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release_fixture.ReleaseTests.asyncSetUp
    asyncTearDown = release_fixture.ReleaseTests.asyncTearDown

    async def copy(self, payloads, oldest=10):
        self.client.status = status_payload(oldest, oldest + len(payloads) - 1)
        sid = str(uuid.uuid4())
        prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        for payload in payloads:
            self.client.notify(payload)
            await asyncio.sleep(.02)
        for _ in range(200):
            stops = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
            if len(stops) > prior and self.worker.capture is None:
                return sid, stops[-1]
            await asyncio.sleep(.01)
        if self.worker.capture:
            return sid, await self.worker.dispatch('stop_capture', {})
        self.fail('Sync did not finalize')

    async def preview(self):
        return await self.worker.dispatch('preview_release', {})

    def source_pages(self, sid):
        records, _ = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
        return [r for r in records if r.get('kind') == 'sync_page']

    async def test_audio_and_status_pages_reach_covered_and_release_under_the_explicit_flow(self):
        sid, result = await self.copy([page_payload(10), status_payload_page(11), page_payload(12)])
        self.assertEqual(result['reason'], 'covered')
        self.assertIs(result['complete'], True)
        self.assertIs(result['coverageVerified'], True)
        self.assertEqual((result['pages'], result['telemetryPages'], result['unreadablePages'], result['statusOnlyPages']), (3, 1, 0, 0))
        # The WAVE still equals exactly the decoded audio pages.
        decoder = OpusDecoder()
        for packet in (PACKETS[0], PACKETS[0]):
            decoder.feed(packet)
        self.assertEqual(self.worker.store.read_audio(sid), decoder.finish())
        entries = EncryptedIndex(self.worker.store).entries
        self.assertEqual(len(entries), 3)
        self.assertEqual({e['source'] for e in entries}, {sid})
        ledger = ReleaseLedger(self.worker.store).load()
        self.assertEqual([x['pageIndex'] for x in ledger['pages']], [10, 11, 12])
        self.assertNotIn(7, self.client.writes, 'nothing is released without the explicit action')
        preview = await self.preview()
        self.assertTrue(preview['canRelease'])
        self.assertEqual((preview['oldest'], preview['throughPage'], preview['pages']), (10, 12, 3))
        released = await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 12, 'expectedSession': 7})
        self.assertEqual(released['throughPage'], 12)
        self.assertEqual(self.client.writes.count(7), 1)

    async def test_status_only_run_is_sealed_as_evidence_indexed_and_releasable(self):
        sid, result = await self.copy([status_payload_page(10), status_payload_page(11, clock=1_760_000_001_000)])
        self.assertIs(result['complete'], True)
        self.assertEqual(result['telemetryPages'], 2)
        self.assertIs(result['telemetryOnly'], True, 'a complete copy of status pages is not a failed audio copy')
        self.assertEqual(result['warning'], '')
        self.assertFalse(self.worker.store.path(sid).exists(), 'no fake WAVE')
        self.assertTrue(self.worker.store.path(sid, '.source').exists())
        self.assertEqual(self.worker.store.catalog()[sid]['state'], 'evidence')
        self.assertEqual(result['evidenceParts'], [{'sessionId': sid, 'partIndex': 1, 'classification': 'no_audio'}])
        self.assertEqual({e['source'] for e in EncryptedIndex(self.worker.store).entries}, {sid})
        self.assertTrue((await self.preview())['canRelease'])
        self.assertNotIn(7, self.client.writes)

    async def test_status_pages_are_not_downloaded_again_by_a_later_sync(self):
        first, _ = await self.copy([page_payload(10), status_payload_page(11)])
        before = list(EncryptedIndex(self.worker.store).entries)
        second, result = await self.copy([page_payload(10), status_payload_page(11)])
        self.assertIs(result['complete'], True)
        self.assertIs(result['unchanged'], True)
        self.assertNotIn('telemetryOnly', result)
        self.assertEqual(result['duplicatePages'], 2)
        # The second copy journals no page again, so its stream is not kept at all.
        self.assertFalse(self.worker.store.path(second, '.source').exists())
        self.assertEqual(result['discardedParts'], 1)
        self.assertEqual(EncryptedIndex(self.worker.store).entries, before)
        self.assertTrue((await self.preview())['canRelease'])

    async def test_stop_marker_page_is_held_and_the_copy_can_be_freed(self):
        sid, result = await self.copy([page_payload(10), buffer_payload(11, RecordingMarkerTests.REAL)])
        self.assertIs(result['complete'], True, result)
        self.assertTrue((await self.preview())['canRelease'])
        second, again = await self.copy([page_payload(10), buffer_payload(11, RecordingMarkerTests.REAL)])
        self.assertIs(again['unchanged'], True, 'the marker page is not journaled again by later syncs')

    async def test_encrypted_page_still_blocks_coverage_and_release(self):
        _, result = await self.copy([page_payload(10), status_payload_page(11), page_payload(12, encrypted=True)])
        self.assertIs(result['complete'], False)
        self.assertIs(result['coverageVerified'], False)
        self.assertEqual((result['telemetryPages'], result['encryptedPages'], result['unreadablePages']), (1, 1, 1))
        assert_release_stops_before(self, self.worker.store, 12)
        preview = await self.preview()
        self.assertTrue(not preview['canRelease'] or preview['throughPage'] < 12)
        self.assertNotIn(7, self.client.writes)

    async def test_io_error_status_page_still_blocks(self):
        buffer = p.int_field(2, 4) + p.int_field(3, 2) + p.int_field(5, 11) + bytes_field(6, status_page()) + p.int_field(7, 1)
        _, result = await self.copy([page_payload(10), bytes_field(2, buffer)])
        self.assertIs(result['complete'], False)
        assert_release_stops_before(self, self.worker.store, 11)

    async def rewrite_source(self, sid, change):
        """Re-seal ``sid``'s source with ``change`` applied to its notification bytes, and
        re-point the index and release ledger at the new source hash, so only the
        byte-for-byte page rebuild can notice."""
        store = self.worker.store
        path = store.path(sid, '.source')
        records, _ = store.records_path(path)
        old_hash = hashlib.sha256(path.read_bytes()).hexdigest()
        path.unlink()
        journal = store.begin(sid)
        for record in records[1:]:
            if record.get('kind') == 'notification':
                record = {**record, 'data': base64.b64encode(change(base64.b64decode(record['data']))).decode('ascii')}
            journal.append(record)
        journal.close()
        store.path(sid, '.journal').replace(path)
        new_hash = hashlib.sha256(path.read_bytes()).hexdigest()
        index = EncryptedIndex(store)
        for entry in index.entries:
            if entry['sourceHash'] == old_hash:
                entry['sourceHash'] = new_hash
        index.save()
        ledger = ReleaseLedger(store)
        candidate = ledger.load()
        for page in candidate['pages']:
            if page['sourceHash'] == old_hash:
                page['sourceHash'] = new_hash
        ledger.save(candidate)

    async def test_tampered_status_page_blocks_release(self):
        sid, result = await self.copy([status_payload_page(10), status_payload_page(11)])
        self.assertTrue((await self.preview())['canRelease'])
        await self.rewrite_source(sid, lambda data: data)
        self.assertTrue((await self.preview())['canRelease'], 'an identical re-seal still proves (control)')
        await self.rewrite_source(sid, lambda data: data.replace(b'started', b'stopped'))
        preview = await self.preview()
        self.assertFalse(preview['canRelease'])
        with self.assertRaises(main.WorkerError):
            await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.assertNotIn(7, self.client.writes)


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class StatusPageRecoveryTests(unittest.TestCase):
    def test_crashed_journal_mixing_audio_and_status_pages_recovers_its_audio(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        store = AudioStore(temp.name, bytes(range(32)))
        sid = str(uuid.uuid4())
        journal = store.begin(sid)
        journal.append(Reassembler().checkpoint())
        journal.append({'kind': 'sync_generation', 'version': 1, 'generation': GENERATION,
                        'binding': generation_binding(GENERATION), 'deviceHash': DEVICE_HASH})
        for i, raw in enumerate((audio_raw(), status_page())):
            journal.notification(p.ble_wrapper(i + 1, buffer_payload(10 + i, raw)), at=1.0 + i)
            identity, raw_hash = page_identity(DEVICE_HASH, 4, 2, 10 + i, raw)
            journal.append({'kind': 'sync_page', 'identity': identity, 'rawHash': raw_hash, 'session': 4, 'run': 2, 'pageIndex': 10 + i})
            if i == 0:
                journal.frame(PACKETS[0])
        journal.close()
        recovered, errors = store.recover(OpusDecoder)
        self.assertEqual(errors, [])
        self.assertEqual([r['sessionId'] for r in recovered], [sid])
        self.assertTrue(store.path(sid, '.source').exists())
        self.assertFalse(EncryptedIndex(store).entries, 'recovery never grants dedup or release authority')



class DuplicateScanTests(unittest.TestCase):
    """A part is only a duplicate when its status pages are held elsewhere too."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AudioStore(self.temp.name, bytes(range(32)))

    def part(self, pages):
        sid = str(uuid.uuid4())
        journal = self.store.begin(sid)
        for name, audio in pages:
            journal.append({'kind': 'sync_page', 'identity': hashlib.sha256(name.encode()).hexdigest(),
                            'rawHash': hashlib.sha256(b'raw' + name.encode()).hexdigest(), 'session': 4, 'run': 2, 'pageIndex': 1})
            if audio:
                journal.frame(PACKETS[0])
        journal.close()
        self.store.path(sid, '.journal').replace(self.store.path(sid, '.source'))
        return sid

    def test_unique_status_page_keeps_an_otherwise_repeated_part(self):
        from duplicates import find_duplicates
        a = self.part([('x', True), ('s', False)])
        b = self.part([('x', True)])
        c = self.part([('x', True), ('s2', False)])
        result = find_duplicates(self.store, [a, b, c])
        self.assertEqual([d['sessionId'] for d in result['duplicates']], [b])
        self.assertEqual(result['kept'], 2)

    def test_part_the_index_names_for_a_status_page_is_kept(self):
        from duplicates import find_duplicates
        a = self.part([('x', True), ('s', False)])
        d = self.part([('x', True), ('s', False)])
        index = EncryptedIndex(self.store)
        index.add(hashlib.sha256(b's').hexdigest(), hashlib.sha256(b'raws').hexdigest(), d, 'b' * 64)
        result = find_duplicates(self.store, [a, d])
        self.assertEqual([x['sessionId'] for x in result['duplicates']], [a], 'the indexed holder of the status page stays')


if __name__ == '__main__':
    unittest.main()
