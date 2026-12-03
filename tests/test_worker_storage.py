import base64
import importlib.util
import io
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import storage as s
from audio import OpusDecoder

HAS_CRYPTO = importlib.util.find_spec('cryptography') is not None
HAS_AV = importlib.util.find_spec('av') is not None
PACKETS = [bytes.fromhex(value) for value in json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets']]


class StorageValidationTests(unittest.TestCase):
    def test_session_paths(self):
        valid = str(uuid.uuid4())
        self.assertEqual(s.session_id(valid), valid)
        for value in ('../audio', '/tmp/audio', 'a' * 36, uuid.uuid4().hex, None, valid + '/x'):
            with self.assertRaises(s.StorageError):
                s.session_id(value)


@unittest.skipUnless(HAS_CRYPTO, 'cryptography is not installed')
class StorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.key = bytes(range(32))
        self.store = s.AudioStore(self.temp.name, self.key)
        self.sid = str(uuid.uuid4())

    def test_envelope_roundtrip_and_nonce_randomness(self):
        data = b'RIFF-private-audio'
        a = s.encrypt_audio(self.key, data)
        b = s.encrypt_audio(self.key, data)
        self.assertNotEqual(a, b)
        self.assertEqual(a[:5], b'PLOC1')
        self.assertEqual(len(a), len(data) + 33)
        self.assertNotIn(data, a)
        self.assertEqual(s.decrypt_audio(self.key, a), data)

    def test_tamper_wrong_key_aad_and_header(self):
        envelope = s.encrypt_audio(self.key, b'private-audio')
        for offset in (0, 5, 17, len(envelope) - 1):
            mutated = bytearray(envelope)
            mutated[offset] ^= 1
            with self.assertRaises(s.StorageError):
                s.decrypt_audio(self.key, mutated)
        with self.assertRaises(s.StorageError):
            s.decrypt_audio(bytes(reversed(self.key)), envelope)
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        nonce = b'\x01' * 12
        wrong = s.MAGIC + nonce + AESGCM(self.key).encrypt(nonce, b'audio', b'wrong-aad')
        with self.assertRaises(s.StorageError):
            s.decrypt_audio(self.key, wrong)

    @unittest.skipUnless(shutil.which('node'), 'Node is not available')
    def test_node_interoperability_both_directions(self):
        plaintext = b'RIFF\x00\x01\x02 cross-language encrypted audio'
        encoded = s.encrypt_audio(self.key, plaintext)
        script = """const c=require('node:crypto');const x=JSON.parse(process.argv[1]);
const k=Buffer.from(x.key,'base64'), e=Buffer.from(x.envelope,'base64');
const d=c.createDecipheriv('aes-256-gcm',k,e.subarray(5,17));d.setAAD(Buffer.from('pendant-local:audio:v1'));d.setAuthTag(e.subarray(-16));
const plain=Buffer.concat([d.update(e.subarray(17,-16)),d.final()]);
const n=c.randomBytes(12),a=c.createCipheriv('aes-256-gcm',k,n);a.setAAD(Buffer.from('pendant-local:audio:v1'));
const encrypted=Buffer.concat([Buffer.from('PLOC1'),n,a.update(plain),a.final(),a.getAuthTag()]);
console.log(JSON.stringify({plain:plain.toString('base64'),envelope:encrypted.toString('base64')}));"""
        args = json.dumps({'key': base64.b64encode(self.key).decode(), 'envelope': base64.b64encode(encoded).decode()})
        completed = subprocess.run(['node', '-e', script, args], check=True, capture_output=True, text=True)
        result = json.loads(completed.stdout)
        self.assertEqual(base64.b64decode(result['plain']), plaintext)
        self.assertEqual(s.decrypt_audio(self.key, base64.b64decode(result['envelope'])), plaintext)

    def test_fsync_before_accounting_and_ciphertext_only(self):
        with patch('storage.os.fsync', wraps=s.os.fsync) as sync:
            journal = self.store.begin(self.sid)
            before = sync.call_count
            journal.frame(PACKETS[0])
            self.assertGreater(sync.call_count, before)
            self.assertEqual(journal.seq, 2)
            journal.close()
        encrypted = self.store.path(self.sid, '.journal').read_bytes()
        self.assertNotIn(PACKETS[0], encrypted)
        self.assertNotIn(base64.b64encode(PACKETS[0]), encrypted)
        records, torn = self.store.records(self.sid)
        self.assertFalse(torn)
        self.assertEqual(records[1]['data'], base64.b64encode(PACKETS[0]).decode())

    def test_raw_notification_is_encrypted_and_empty_recovery_keeps_it(self):
        journal = self.store.begin(self.sid)
        data = b'PRIVATE_RAW_NOTIFICATION'
        journal.notification(data)
        journal.close()
        encrypted = self.store.path(self.sid, '.journal').read_bytes()
        self.assertNotIn(data, encrypted)
        records, torn = self.store.records(self.sid)
        self.assertFalse(torn)
        self.assertEqual(records[1], {'kind': 'notification', 'data': base64.b64encode(data).decode('ascii')})
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertEqual(recovered, [])
        # A malformed notification cannot yield audio on any later start: the
        # intact ciphertext is sealed byte-for-byte as audio-free evidence (info).
        self.assertFalse(errors)
        self.assertEqual(self.store.recovery_info[0]['classification'], 'no_audio')
        self.assertIs(self.store.recovery_info[0]['incompleteCustody'], True)
        self.assertFalse(self.store.path(self.sid, '.journal').exists())
        self.assertEqual(self.store.path(self.sid, '.source').read_bytes(), encrypted)

    def make_journal(self):
        journal = self.store.begin(self.sid)
        for packet in PACKETS:
            journal.frame(packet)
        journal.gap(2)
        journal.close()
        return self.store.path(self.sid, '.journal')

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_stored_generation_metadata_recovers_audio_but_not_release_authority(self):
        from sync import generation_binding
        generation = {'deviceId': 901, 'storageInstance': 902, 'storageRun': 3, 'factoryResetId': 4}
        journal = self.store.begin(self.sid)
        journal.append({'kind': 'sync_generation', 'version': 1, 'generation': generation,
                        'binding': generation_binding(generation), 'deviceHash': 'a' * 64})
        for packet in PACKETS:
            journal.frame(packet)
        journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(errors)
        self.assertEqual(recovered[0]['frames'], len(PACKETS))
        self.assertFalse((self.store.directory / '.sync-release.enc').exists())

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_invalid_generation_record_blocks_recovery_without_destroying_evidence(self):
        journal = self.store.begin(self.sid)
        journal.append({'kind': 'sync_generation', 'version': 1, 'generation': {}, 'binding': 'a' * 64, 'deviceHash': 'a' * 64})
        journal.frame(PACKETS[0])
        journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(recovered)
        self.assertTrue(errors)
        self.assertTrue(self.store.path(self.sid, '.journal').exists())
        self.assertFalse(self.store.path(self.sid).exists())

    def test_journal_tamper_retains_evidence(self):
        path = self.make_journal()
        encrypted = bytearray(path.read_bytes())
        encrypted[-1] ^= 1
        path.write_bytes(encrypted)
        with self.assertRaises(s.StorageError):
            self.store.records(self.sid)
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertEqual(recovered, [])
        self.assertEqual(len(errors), 1)
        self.assertTrue(path.exists())
        self.assertFalse(self.store.path(self.sid).exists())

    def test_journal_reordering_and_header_tamper(self):
        path = self.make_journal()
        original = path.read_bytes()
        header_len = len(s.JOURNAL_MAGIC) + 32
        pos = header_len
        records = []
        while pos < len(original):
            length = struct.unpack('>I', original[pos:pos + 4])[0]
            records.append(original[pos:pos + 4 + length])
            pos += 4 + length
        records[1], records[2] = records[2], records[1]
        path.write_bytes(original[:header_len] + b''.join(records))
        with self.assertRaises(s.StorageError):
            self.store.records(self.sid)
        mutated = bytearray(original)
        mutated[25] ^= 1
        path.write_bytes(mutated)
        with self.assertRaises(s.StorageError):
            self.store.records(self.sid)

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_recovery_complete_and_torn_suffix(self):
        path = self.make_journal()
        with path.open('ab') as file:
            file.write(struct.pack('>I', 100) + b'partial-encrypted-record')
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(errors)
        self.assertEqual(recovered[0]['frames'], len(PACKETS))
        self.assertEqual(recovered[0]['gaps'], 3)
        self.assertGreater(recovered[0]['duration'], .1)
        with wave.open(io.BytesIO(self.store.read_audio(self.sid)), 'rb') as wav:
            self.assertEqual((wav.getnchannels(), wav.getframerate(), wav.getsampwidth()), (1, 16000, 2))
        self.assertFalse(path.exists())
        self.assertEqual(self.store.recover(OpusDecoder), ([], []))

    def test_decode_failure_keeps_journal_no_false_saved(self):
        path = self.make_journal()
        class BadDecoder:
            def feed(self, packet):
                raise ValueError('test decode failure')
        recovered, errors = self.store.recover(BadDecoder)
        self.assertEqual(recovered, [])
        self.assertEqual(len(errors), 1)
        self.assertTrue(path.exists())
        self.assertFalse(self.store.path(self.sid).exists())

    def test_deleted_session_cannot_reappear(self):
        journal = self.store.begin(self.sid)
        journal.frame(PACKETS[0])
        journal.close()
        snapshot = self.store.path(self.sid, '.journal').read_bytes()
        self.store.delete(self.sid)
        with self.assertRaises(s.StorageError):
            self.store.begin(self.sid)
        # Even restoring an old journal cannot override a durable tombstone.
        self.store.path(self.sid, '.journal').write_bytes(snapshot)
        self.assertEqual(self.store.recover(OpusDecoder), ([], []))
        self.assertFalse(self.store.path(self.sid).exists())
        with self.assertRaises(s.StorageError):
            self.store.finalize(self.sid, b'RIFFtest')

    def test_main_deletion_fences_open_journal(self):
        journal = self.store.begin(self.sid)
        journal.path.unlink()
        with self.assertRaises(s.StorageError):
            journal.frame(PACKETS[0])
        journal.close()
        with self.assertRaises(s.StorageError):
            self.store.finalize(self.sid, b'RIFFtest')
        self.assertFalse(self.store.path(self.sid).exists())

    def test_empty_recovery_retains_evidence(self):
        journal = self.store.begin(self.sid)
        journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(recovered)
        self.assertFalse(errors)
        self.assertEqual(self.store.recovery_info[0]['classification'], 'no_audio')
        self.assertNotIn('incompleteCustody', self.store.recovery_info[0])
        self.assertFalse(self.store.path(self.sid, '.journal').exists())
        self.assertTrue(self.store.path(self.sid, '.source').exists())
        # Sealed once: the next start neither re-reports nor errors.
        self.assertEqual(self.store.recover(OpusDecoder), ([], []))
        self.assertFalse(self.store.recovery_info)

    def test_explicit_empty_duplicate_evidence_is_info_and_malformed_evidence_is_error(self):
        import protocol as p
        from test_worker_sync import status_payload
        for classification in ('empty', 'duplicate'):
            sid = str(uuid.uuid4())
            journal = self.store.begin(sid)
            journal.notification(p.ble_wrapper(100, status_payload()))
            journal.append({'kind': 'sync_evidence', 'classification': classification})
            journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(recovered)
        self.assertFalse(errors)
        self.assertEqual({i['classification'] for i in self.store.recovery_info}, {'empty', 'duplicate'})
        # An authenticated marker cannot bless malformed or incomplete raw data.
        journal = self.store.begin(self.sid)
        journal.notification(b'malformed-notification')
        journal.append({'kind': 'sync_evidence', 'classification': 'duplicate'})
        journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(recovered)
        self.assertEqual([e['sessionId'] for e in errors], [self.sid])
        self.assertTrue(self.store.path(self.sid, '.journal').exists())

    def test_valid_wrapper_with_malformed_inner_payload_is_not_informational_evidence(self):
        import protocol as p
        journal = self.store.begin(self.sid)
        journal.notification(p.ble_wrapper(100, b'\x80'))
        journal.append({'kind': 'sync_evidence', 'classification': 'duplicate'})
        journal.close()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(recovered)
        self.assertTrue(errors)
        self.assertFalse(self.store.recovery_info)

    def test_torn_or_tampered_audio_free_journal_is_not_info(self):
        journal = self.store.begin(self.sid)
        journal.append({'kind': 'sync_evidence', 'classification': 'empty'})
        journal.close()
        path = self.store.path(self.sid, '.journal')
        original = path.read_bytes()
        for altered in (original + b'\x00', original[:-1] + bytes([original[-1] ^ 1])):
            path.write_bytes(altered)
            recovered, errors = self.store.recover(OpusDecoder)
            self.assertFalse(recovered)
            self.assertTrue(errors)
            self.assertFalse(self.store.recovery_info)

    def test_journal_and_per_record_bounds_fail_without_accounting(self):
        journal = self.store.begin(self.sid)
        before = journal.seq
        with patch('storage.MAX_JOURNAL_BYTES', journal.file.tell() + 10):
            with self.assertRaisesRegex(s.StorageError, 'limit'):
                journal.notification(b'x' * 100)
        self.assertEqual(journal.seq, before)
        with self.assertRaisesRegex(s.StorageError, 'limit'):
            journal.append({'kind': 'oversized', 'value': 'x' * s.MAX_RECORD})
        self.assertEqual(journal.seq, before)
        journal.close()
        self.assertLess(self.store.path(self.sid, '.journal').stat().st_size, s.MAX_JOURNAL_BYTES)

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def playable_wav(self):
        decoder = OpusDecoder()
        for packet in PACKETS:
            decoder.feed(packet)
        return decoder.finish()

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_inspect_audio_authenticated_bounded_metadata_only(self):
        wav = self.playable_wav()
        self.store.path(self.sid).write_bytes(s.encrypt_audio(self.key, wav))
        meta = self.store.inspect_audio(self.sid)
        self.assertEqual(set(meta), {'sessionId', 'duration', 'audioFormat', 'bytes'})
        self.assertAlmostEqual(meta['duration'], .22, places=3)
        self.assertEqual(meta['bytes'], len(wav) + 33)
        self.assertFalse((self.store.directory / '.sync-release.enc').exists())
        with patch('storage.MAX_AUDIO_BYTES', 100):
            with self.assertRaisesRegex(s.StorageError, '50 MiB'):
                self.store.inspect_audio(self.sid)
        encrypted = bytearray(self.store.path(self.sid).read_bytes())
        encrypted[-1] ^= 1
        self.store.path(self.sid).write_bytes(encrypted)
        with self.assertRaisesRegex(s.StorageError, 'authentication'):
            self.store.inspect_audio(self.sid)
        self.store.path(self.sid).write_bytes(s.encrypt_audio(self.key, wav[:-2]))
        with self.assertRaisesRegex(s.StorageError, 'truncated'):
            self.store.inspect_audio(self.sid)
        self.store.delete(self.sid)
        with self.assertRaisesRegex(s.StorageError, 'deleted'):
            self.store.inspect_audio(self.sid)

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_existing_playable_audio_never_overwritten_when_recovery_source_fails(self):
        path = self.make_journal()
        wav = self.playable_wav()
        playable = s.encrypt_audio(self.key, wav)
        self.store.path(self.sid).write_bytes(playable)
        original = path.read_bytes()
        path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertTrue(errors)
        self.assertEqual(recovered[0]['sessionId'], self.sid)
        self.assertAlmostEqual(recovered[0]['duration'], .22, places=3)
        self.assertEqual(recovered[0]['bytes'], len(playable))
        self.assertIn('custody/integrity', recovered[0]['warning'])
        self.assertEqual(self.store.path(self.sid).read_bytes(), playable)
        self.assertTrue(path.exists())
        self.assertFalse((self.store.directory / '.sync-release.enc').exists())
        with self.assertRaisesRegex(s.StorageError, 'not be overwritten'):
            self.store.finalize(self.sid, b'not-a-wave')
        self.assertEqual(self.store.path(self.sid).read_bytes(), playable)

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_envelope_written_but_source_rename_failed_preserves_actual_playable_metadata(self):
        self.make_journal()
        wav = self.playable_wav()
        original_replace = s.os.replace
        def fail_source(source, target):
            if str(target).endswith('.source'):
                raise OSError('synthetic rename failure')
            return original_replace(source, target)
        with patch('storage.os.replace', side_effect=fail_source):
            with self.assertRaises(OSError):
                self.store.finalize(self.sid, wav)
        playable = self.store.path(self.sid).read_bytes()
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertFalse(errors)
        self.assertAlmostEqual(recovered[0]['duration'], .22, places=3)
        self.assertIn('preserved', recovered[0]['warning'])
        self.assertEqual(self.store.path(self.sid).read_bytes(), playable)
        self.assertTrue(self.store.path(self.sid, '.journal').exists())

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_pending_native_catalog_recovers_finalized_child_when_segment_event_was_lost(self):
        root = str(uuid.uuid4())
        journal = self.store.begin(self.sid)
        journal.append({'kind': 'capture_part', 'rootSessionId': root, 'partIndex': 2})
        for packet in PACKETS:
            journal.frame(packet)
        wav = self.playable_wav()
        self.store.record_part(self.sid, root, 2,
                               {'duration': .22, 'audioFormat': 'wav', 'bytes': len(wav) + 33,
                                'frames': len(PACKETS), 'gaps': 0}, pending=True)
        journal.close()
        self.store.finalize(self.sid, wav)
        # Crash here: no finalized catalog update and no segment event.
        restarted = s.AudioStore(self.temp.name, self.key)
        listed = restarted.list_audio_parts()
        self.assertEqual(len(listed['parts']), 1)
        child = listed['parts'][0]
        self.assertEqual(child['sessionId'], self.sid)
        self.assertEqual(child['rootSessionId'], root)
        self.assertEqual(child['partIndex'], 2)
        self.assertEqual(child['frames'], len(PACKETS))
        self.assertEqual(child['bytes'], len(wav) + 33)
        self.assertFalse((self.store.directory / '.sync-release.enc').exists())
        with patch.object(restarted, 'inspect_audio', side_effect=AssertionError('No blanket startup audio read')):
            self.assertEqual(restarted.list_audio_parts(), listed)
        for path in self.store.directory.iterdir():
            self.assertNotIn(root.encode(), path.read_bytes())

    @unittest.skipUnless(HAS_AV, 'PyAV is not installed')
    def test_native_catalog_listing_is_paginated_and_never_promotes_release(self):
        wav = self.playable_wav()
        ids = [str(uuid.uuid4()) for _ in range(3)]
        for i, sid in enumerate(ids, 1):
            self.store.path(sid).write_bytes(s.encrypt_audio(self.key, wav))
            self.store.record_part(sid, ids[0], i,
                                   {'duration': .22, 'audioFormat': 'wav', 'bytes': len(wav) + 33,
                                    'frames': len(PACKETS), 'gaps': 0})
        first = self.store.list_audio_parts(limit=2)
        self.assertEqual(len(first['parts']), 2)
        self.assertEqual(first['nextCursor'], 2)
        last = self.store.list_audio_parts(cursor=2, limit=2)
        self.assertEqual([x['sessionId'] for x in last['parts']], ids[2:])
        self.assertIsNone(last['nextCursor'])
        for cursor, limit in ((-1, 2), (0, 257), (True, 1), (100, 2)):
            with self.assertRaises(s.StorageError):
                self.store.list_audio_parts(cursor, limit)
        self.store.delete(ids[1])
        self.assertNotIn(ids[1], [x['sessionId'] for x in self.store.list_audio_parts()['parts']])
        self.assertFalse((self.store.directory / '.sync-release.enc').exists())


if __name__ == '__main__':
    unittest.main()
