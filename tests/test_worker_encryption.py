"""Opt-in pendant audio encryption to a key held only on this PC.

A synthetic pendant keypair stands in for the firmware: pages are encrypted
exactly as pendant-cli describes the firmware doing it (ECDH P-256, HKDF-SHA256
to 16 bytes, AES-128-GCM without AAD over the Opus packet bytes, packet_offsets
for multi-packet chunks). Never run against a real pendant.
"""
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from release_assert import assert_release_stops_before
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import main
import pendant_crypto as pc
import protocol as p
from audio import OpusDecoder
from storage import AudioStore
from sync import EncryptedIndex, ReleaseLedger, page_audio_and_encrypted, source_raw_pages, device_audio_key, parse_ack
from protocol import ProtocolError
from test_worker_release import GENERATION, RespondingClient
from test_worker_sync import HAS_RUNTIME, PACKETS, bytes_field, status_payload


def encrypted_raw(aes_key, packets, num_frames=None, offsets=True, nonce=None):
    audio = bytes_field(13, pc.encrypt_packets(aes_key, packets, nonce=nonce, offsets=offsets))
    if num_frames is not None:
        audio += p.int_field(11, num_frames)
    return p.int_field(1, 1_760_000_000_000) + bytes_field(3, bytes_field(2, audio))


def buffer(index, raw_page, session=4, run=2):
    body = (p.int_field(1, 2) + p.int_field(2, session) + p.int_field(3, run) +
            p.int_field(4, index) + p.int_field(5, index) + bytes_field(6, raw_page))
    return bytes_field(2, body)


class FakePendant:
    """The firmware side: its own keypair and whatever server key it was given (RAM only)."""

    def __init__(self):
        self.private = pc.generate_private()
        self.public = pc.public_bytes(self.private)
        self.server_public = None

    def aes_key(self, server_public=None):
        return pc.derive_aes_key(self.private, server_public or self.server_public)

    def restart(self):
        self.server_public = None  # audio_encryption_enabled is RAM-only


class CryptoTests(unittest.TestCase):
    def test_ecdh_hkdf_matches_on_both_sides_and_is_16_bytes(self):
        pendant, server = pc.generate_private(), pc.generate_private()
        ours = pc.derive_aes_key(server, pc.public_bytes(pendant))
        theirs = pc.derive_aes_key(pendant, pc.public_bytes(server))
        self.assertEqual(ours, theirs)
        self.assertEqual(len(ours), 16)
        # Independent derivation with the reference parameters (salt=None, info=None).
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.kdf.hkdf import HKDF
        priv = ec.derive_private_key(int.from_bytes(server, 'big'), ec.SECP256R1())
        peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), pc.public_bytes(pendant))
        shared = priv.exchange(ec.ECDH(), peer)
        self.assertEqual(HKDF(algorithm=hashes.SHA256(), length=16, salt=None, info=None).derive(shared), ours)

    def test_public_key_is_uncompressed_point(self):
        pub = pc.public_bytes(pc.generate_private())
        self.assertEqual((len(pub), pub[0]), (65, 4))
        self.assertTrue(pc.valid_device_key(pub))
        self.assertFalse(pc.valid_device_key(bytes(65)))
        self.assertFalse(pc.valid_device_key(b'\x04' + bytes(64)))
        self.assertFalse(pc.valid_device_key(pub[:33]))

    def test_single_and_multi_packet_chunks_decrypt(self):
        key = bytes(range(16))
        ring = pc.Keyring([key])
        self.assertEqual(ring.decrypt(pc.encrypt_packets(key, [PACKETS[0]])), [PACKETS[0]])
        self.assertEqual(ring.decrypt(pc.encrypt_packets(key, PACKETS[:3])), PACKETS[:3])
        # End offsets and unpacked offsets are accepted too.
        sealed = pc.encrypt_packets(key, PACKETS[:3], offsets=False)
        ends = [len(PACKETS[0]), len(PACKETS[0]) + len(PACKETS[1]), sum(len(x) for x in PACKETS[:3])]
        self.assertEqual(ring.decrypt(sealed + bytes_field(4, b''.join(p.varint(x) for x in ends))), PACKETS[:3])
        starts = [0, len(PACKETS[0]), len(PACKETS[0]) + len(PACKETS[1])]
        self.assertEqual(ring.decrypt(sealed + b''.join(p.int_field(4, x) for x in starts)), PACKETS[:3])

    def test_bad_offsets_and_bad_envelopes_are_never_guessed(self):
        key = bytes(range(16))
        ring = pc.Keyring([key])
        sealed = pc.encrypt_packets(key, PACKETS[:2], offsets=False)
        for offsets in ([5, 3], [0, 0], [0, 10_000], [7, 9]):
            with self.subTest(offsets=offsets):
                self.assertIsNone(ring.decrypt(sealed + bytes_field(4, b''.join(p.varint(x) for x in offsets))))
        self.assertIsNone(ring.decrypt(bytes_field(1, b'n' * 12) + bytes_field(2, b'cipher') + bytes_field(3, b'tag')))
        self.assertIsNone(ring.decrypt(sealed + bytes_field(9, b'x')), 'unknown envelope field')
        tampered = bytearray(sealed)
        tampered[20] ^= 1
        self.assertIsNone(ring.decrypt(bytes(tampered)))

    def test_wrong_key_fails_and_history_keys_are_tried(self):
        right, wrong = bytes(range(16)), bytes(range(1, 17))
        sealed = pc.encrypt_packets(right, [PACKETS[1]])
        self.assertIsNone(pc.Keyring([wrong]).decrypt(sealed))
        self.assertEqual(pc.Keyring([wrong, right]).decrypt(sealed), [PACKETS[1]])
        self.assertIsNone(pc.Keyring().decrypt(sealed))

    def test_page_classifier_decrypts_only_with_a_matching_key(self):
        key = bytes(range(16))
        ring = pc.Keyring([key])
        raw = encrypted_raw(key, PACKETS[:2], num_frames=2)
        self.assertEqual(page_audio_and_encrypted(encrypted_raw(key, PACKETS[:2])), ([], True), 'no keyring: unreadable as before')
        self.assertEqual(page_audio_and_encrypted(raw), ([], True), 'no keyring with a declared frame count: unreadable, never an error')
        self.assertEqual(page_audio_and_encrypted(encrypted_raw(key, PACKETS[:2]), pc.Keyring([bytes(16)])), ([], True), 'wrong key')
        self.assertEqual(page_audio_and_encrypted(raw, ring), (PACKETS[:2], False))
        # Authenticated with this PC's key but unusable: damaged on the pendant. The chunk
        # is skipped whole (never split or guessed) and the page counts as read.
        for bad, why in ((encrypted_raw(key, PACKETS[:2], num_frames=3), 'declared frame count disagrees with decrypted packets'),
                         (encrypted_raw(key, [b'\x00' * 40]), 'plaintext that is not an Opus packet'),
                         (encrypted_raw(key, [PACKETS[0] * 4]), 'oversized plaintext packet')):
            damage = []
            self.assertEqual(page_audio_and_encrypted(bad, ring, damage), ([], False), why)
            self.assertEqual(damage, [1], why)
            self.assertEqual(page_audio_and_encrypted(bad, pc.Keyring([bytes(16)])), ([], True), why + ', with an unknown key: still a missing key')
        # A chunk no key opens, next to one this PC's key opens, was damaged on the
        # pendant (no key can ever open it): it is skipped and the rest is kept.
        mixed = (bytes_field(3, bytes_field(2, bytes_field(13, pc.encrypt_packets(key, [PACKETS[0]])))) +
                 bytes_field(3, bytes_field(2, bytes_field(13, pc.encrypt_packets(bytes(16), [PACKETS[1]])))))
        damage = []
        self.assertEqual(page_audio_and_encrypted(mixed, ring, damage), ([PACKETS[0]], False))
        self.assertEqual(damage, [1])
        # With no chunk opening, it is a missing key, not damage: unreadable as before.
        self.assertEqual(page_audio_and_encrypted(mixed, pc.Keyring([bytes(range(1, 17))])), ([], True))
        self.assertEqual(page_audio_and_encrypted(mixed), ([], True))
        # An authenticated chunk that is not well-formed (seen on a real pendant: non-Opus bytes
        # at a recording-session start) is skipped; its well-formed neighbor is kept.
        bad = (bytes_field(3, bytes_field(2, bytes_field(13, pc.encrypt_packets(key, [b'\x00' * 40])))) +
               bytes_field(3, bytes_field(2, bytes_field(13, pc.encrypt_packets(key, [PACKETS[0]])))))
        damage = []
        self.assertEqual(page_audio_and_encrypted(bad, ring, damage), ([PACKETS[0]], False))
        self.assertEqual(damage, [1])
        self.assertEqual(page_audio_and_encrypted(bad, pc.Keyring([bytes(range(1, 17))])), ([], True))
        # Plain packets beside an unusable encrypted envelope in ONE chunk are never split.
        split = bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[5]) + bytes_field(13, pc.encrypt_packets(key, [b'\x00' * 40]))))
        self.assertEqual(page_audio_and_encrypted(split + bytes_field(3, bytes_field(2, bytes_field(13, pc.encrypt_packets(key, [PACKETS[0]])))), ring), ([], True))


    def test_declared_frame_counts_on_encrypted_chunks_never_raise_or_accept_partially(self):
        # Real pendant pages: field 13 {nonce, ciphertext, tag, repeated unpacked
        # packet_offsets} plus field 11 (frame count) on the same audio data.
        key = bytes(range(16))
        ring = pc.Keyring([key])
        sealed = pc.encrypt_packets(key, PACKETS[:3], offsets=False)
        starts = [0, len(PACKETS[0]), len(PACKETS[0]) + len(PACKETS[1])]
        unpacked = sealed + b''.join(p.int_field(4, x) for x in starts)
        def page(*audio_datas):
            return p.int_field(1, 1_760_000_000_000) + b''.join(bytes_field(3, bytes_field(2, a)) for a in audio_datas)
        real = page(bytes_field(13, unpacked) + p.int_field(11, 3))
        self.assertEqual(page_audio_and_encrypted(real), ([], True), 'no keyring: unreadable, never an error')
        self.assertEqual(page_audio_and_encrypted(real, pc.Keyring()), ([], True), 'empty keyring')
        self.assertEqual(page_audio_and_encrypted(real, pc.Keyring([bytes(16)])), ([], True), 'unknown key')
        self.assertEqual(page_audio_and_encrypted(real, ring), (PACKETS[:3], False), 'repeated unpacked offsets, count matches')
        damage = []
        self.assertEqual(page_audio_and_encrypted(page(bytes_field(13, unpacked) + p.int_field(11, 2)), ring, damage), ([], False),
                         'count disagrees on an authenticated chunk: pendant damage, skipped whole, never partially accepted')
        self.assertEqual(damage, [1])
        self.assertEqual(page_audio_and_encrypted(page(bytes_field(13, unpacked) + p.int_field(11, 4)), pc.Keyring([bytes(16)])), ([], True))
        # Plain and encrypted chunks on one page.
        plain = bytes_field(4, PACKETS[5]) + p.int_field(11, 1)
        mixed = page(plain, bytes_field(13, unpacked) + p.int_field(11, 3))
        self.assertEqual(page_audio_and_encrypted(mixed, ring), ([PACKETS[5]] + PACKETS[:3], False))
        self.assertEqual(page_audio_and_encrypted(mixed), ([], True), 'one unreadable chunk makes the whole page unreadable')
        self.assertEqual(page_audio_and_encrypted(mixed, pc.Keyring([bytes(16)])), ([], True))
        # Plain packets beside an encrypted envelope in the same audio data count together.
        together = page(bytes_field(4, PACKETS[5]) + bytes_field(13, pc.encrypt_packets(key, [PACKETS[0]])) + p.int_field(11, 2))
        self.assertEqual(page_audio_and_encrypted(together, ring), ([PACKETS[5], PACKETS[0]], False))
        self.assertEqual(page_audio_and_encrypted(together), ([], True))
        # A plain-only chunk whose count disagrees is still a protocol error, exactly as before.
        with self.assertRaises(ProtocolError):
            page_audio_and_encrypted(page(bytes_field(4, PACKETS[5]) + p.int_field(11, 2)), ring)


class RecoveryKeyTests(unittest.TestCase):
    def test_round_trip_and_grouping(self):
        private = pc.generate_private()
        text = pc.encode_recovery(private)
        groups = text.split('-')
        self.assertEqual((len(groups), {len(g) for g in groups}), (16, {4}))
        self.assertEqual(pc.decode_recovery(text), private)
        self.assertEqual(pc.decode_recovery(' '.join(groups).lower()), private, 'spaces and lower case are fine')
        self.assertEqual(pc.decode_recovery(text.replace('O', '0').replace('I', '1')), private, 'printed look-alikes')

    def test_checksum_catches_typos(self):
        private = pc.generate_private()
        text = pc.encode_recovery(private)
        for position in (0, 10, 40, len(text) - 1):
            if text[position] == '-':
                continue
            swapped = text[:position] + ('A' if text[position] != 'A' else 'B') + text[position + 1:]
            with self.subTest(position=position):
                with self.assertRaises(pc.RecoveryKeyError):
                    pc.decode_recovery(swapped)
        with self.assertRaises(pc.RecoveryKeyError):
            pc.decode_recovery(text[:-5])
        with self.assertRaises(pc.RecoveryKeyError):
            pc.decode_recovery(text + '-AAAA')
        with self.assertRaises(pc.RecoveryKeyError):
            pc.decode_recovery('not a key!')


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class KeyStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AudioStore(self.temp.name, bytes(range(32)))
        self.pendant = FakePendant()

    def enable(self, keys, device=None):
        prepared = keys.prepare()
        keys.confirm(prepared['token'], prepared['recoveryKey'].split('-')[-1], device)
        return prepared['recoveryKey']

    def test_enabling_requires_the_last_group_and_stores_no_plaintext_key(self):
        keys = pc.KeyStore(self.store)
        self.assertFalse(keys.status()['enabled'])
        prepared = keys.prepare()
        self.assertFalse(keys.path.exists(), 'nothing is saved before the recovery key is confirmed')
        with self.assertRaises(ValueError):
            keys.confirm(prepared['token'], 'ZZZZ')
        with self.assertRaises(ValueError):
            keys.confirm('wrong-token', prepared['recoveryKey'].split('-')[-1])
        keys.confirm(prepared['token'], prepared['recoveryKey'].split('-')[-1].lower())
        self.assertTrue(keys.status()['enabled'])
        private = pc.decode_recovery(prepared['recoveryKey'])
        blob = keys.path.read_bytes()
        for secret in (private, private.hex().encode(), pc._b64(private).encode(), prepared['recoveryKey'].encode()):
            self.assertNotIn(secret, blob)
        reloaded = pc.KeyStore(self.store)
        self.assertTrue(reloaded.status()['enabled'])
        self.assertEqual(reloaded.recovery_keys()[0]['recoveryKey'], prepared['recoveryKey'])
        self.assertNotIn('private', json.dumps(reloaded.status()))

    def test_recent_pushes_are_bounded_and_the_shown_warning_is_kept(self):
        keys = pc.KeyStore(self.store)
        self.enable(keys, self.pendant.public)
        keys.note_arm('sent', pushed_at=1_800_000_000_000, page_clock=1_800_000_000_000, page_index=5)
        warning = {'result': 'not_encrypting', 'at': 1, 'pageClock': 1_800_000_900_000, 'pushedAt': 1_800_000_000_000, 'source': 'audio'}
        self.assertTrue(keys.note_evidence({1_800_000_000_000: warning}))
        for i in range(1, pc.MAX_PUSHES + 4):
            keys.note_arm('sent', pushed_at=1_800_000_000_000 + i * 3_600_000, page_clock=None, page_index=5 + i)
        keys.note_arm('write_failed')
        reloaded = pc.KeyStore(self.store)
        self.assertEqual(len(reloaded.evidence_watch()), pc.MAX_PUSHES)
        self.assertEqual(reloaded.status()['lastEvidence'], warning, 'not dropped by later pushes or a failed write')
        self.assertEqual(reloaded.status()['lastArm']['result'], 'write_failed')
        self.assertNotIn('pushedAt', reloaded.status()['lastArm'])
        with self.assertRaises(ValueError):
            keys.note_arm('write_failed', pushed_at=1)

    def test_a_push_saved_by_the_previous_version_is_still_judged(self):
        keys = pc.KeyStore(self.store)
        self.enable(keys, self.pendant.public)
        evidence = {'result': 'verified', 'at': 1, 'pageClock': 1_800_000_010_000, 'source': 'audio'}
        keys.state['lastArm'] = {'at': 1, 'result': 'sent', 'pushedAt': 1_800_000_000_000, 'pageClock': 1_800_000_000_000,
                                 'keyId': keys.state['current']['id'], 'evidence': evidence}
        keys.save()
        reloaded = pc.KeyStore(self.store)
        self.assertEqual(reloaded.evidence_watch(), [{'pushedAt': 1_800_000_000_000, 'pageClock': 1_800_000_000_000, 'pageIndex': None, 'current': True}])
        self.assertEqual(reloaded.status()['lastEvidence'], {**evidence, 'pushedAt': 1_800_000_000_000})

    def test_rekey_keeps_history_and_both_keys_decrypt(self):
        keys = pc.KeyStore(self.store)
        first = self.enable(keys, self.pendant.public)
        old_page = encrypted_raw(self.pendant.aes_key(keys.server_public()), [PACKETS[0]])
        second = self.enable(keys, self.pendant.public)
        self.assertNotEqual(first, second)
        new_page = encrypted_raw(self.pendant.aes_key(keys.server_public()), [PACKETS[1]])
        ring = pc.KeyStore(self.store).keyring()
        self.assertEqual(page_audio_and_encrypted(old_page, ring), ([PACKETS[0]], False))
        self.assertEqual(page_audio_and_encrypted(new_page, ring), ([PACKETS[1]], False))
        self.assertEqual([k['recoveryKey'] for k in keys.recovery_keys()], [second, first])
        self.assertEqual(keys.status()['keyCount'], 2)

    def test_restore_on_a_new_pc_decrypts_pages_still_on_the_pendant(self):
        keys = pc.KeyStore(self.store)
        recovery = self.enable(keys, self.pendant.public)
        page = encrypted_raw(self.pendant.aes_key(keys.server_public()), [PACKETS[2]])
        with tempfile.TemporaryDirectory() as other:
            fresh = AudioStore(other, bytes(range(1, 33)))
            restored = pc.KeyStore(fresh)
            self.assertFalse(restored.keyring(), 'a new PC holds no key')
            restored.restore(recovery)
            self.assertFalse(restored.keyring(), 'unbound until the pendant key is known')
            self.assertEqual(page_audio_and_encrypted(page, restored.keyring(self.pendant.public)), ([PACKETS[2]], False))
            self.assertEqual(restored.bind(self.pendant.public), 'bound')
            self.assertEqual(page_audio_and_encrypted(page, pc.load_keyring(fresh)), ([PACKETS[2]], False))
            with self.assertRaises(pc.RecoveryKeyError):
                restored.restore(recovery[:-1] + ('A' if recovery[-1] != 'A' else 'B'))

    def test_binding_also_binds_keys_restored_while_disconnected(self):
        keys = pc.KeyStore(self.store)
        first, second = pc.generate_private(), pc.generate_private()
        keys.restore(pc.encode_recovery(first))
        keys.restore(pc.encode_recovery(second))
        old = encrypted_raw(self.pendant.aes_key(pc.public_bytes(first)), [PACKETS[0]])
        new = encrypted_raw(self.pendant.aes_key(pc.public_bytes(second)), [PACKETS[1]])
        self.assertEqual(keys.bind(self.pendant.public), 'bound')
        ring = pc.load_keyring(self.store)  # As release proof and crash recovery load it: no device.
        self.assertEqual(page_audio_and_encrypted(old, ring), ([PACKETS[0]], False))
        self.assertEqual(page_audio_and_encrypted(new, ring), ([PACKETS[1]], False))

    def test_resume_and_restore_with_a_pendant_bind_every_unbound_key(self):
        for flow in ('resume', 'restore'):
            with tempfile.TemporaryDirectory() as other:
                store = AudioStore(other, bytes(range(32)))
                keys = pc.KeyStore(store)
                first, second = pc.generate_private(), pc.generate_private()
                keys.restore(pc.encode_recovery(first))
                if flow == 'resume':
                    keys.restore(pc.encode_recovery(second))
                    keys.disable()
                    keys.resume(self.pendant.public)
                else:
                    keys.restore(pc.encode_recovery(second), self.pendant.public)
                old = encrypted_raw(self.pendant.aes_key(pc.public_bytes(first)), [PACKETS[0]])
                self.assertEqual(page_audio_and_encrypted(old, pc.load_keyring(store)), ([PACKETS[0]], False), flow)

    def test_changed_pendant_key_is_reported_not_silently_rebound(self):
        keys = pc.KeyStore(self.store)
        self.enable(keys, self.pendant.public)
        self.assertEqual(keys.bind(self.pendant.public), 'match')
        self.assertEqual(keys.bind(FakePendant().public), 'changed')
        self.assertIsNotNone(keys.status()['deviceKeyChanged'])

    def test_original_pendant_coming_back_clears_the_changed_flag(self):
        keys = pc.KeyStore(self.store)
        self.enable(keys, self.pendant.public)
        self.assertEqual(keys.bind(FakePendant().public), 'changed')
        self.assertIsNotNone(keys.status()['deviceKeyChanged'])
        self.assertEqual(keys.bind(self.pendant.public), 'match')
        self.assertIsNone(keys.status()['deviceKeyChanged'], 'the bound pendant is back: no new key is needed')
        self.assertIsNone(pc.KeyStore(self.store).status()['deviceKeyChanged'], 'cleared on disk too')

    def test_a_history_key_bound_to_the_pendant_is_used_again(self):
        keys = pc.KeyStore(self.store)
        self.enable(keys, self.pendant.public)
        first_public = keys.server_public()
        other = FakePendant()
        self.assertEqual(keys.bind(other.public), 'changed')
        self.enable(keys, other.public)  # The user made a new key for the second pendant.
        second_public = keys.server_public()
        self.assertEqual(keys.bind(self.pendant.public), 'switched')
        self.assertEqual(keys.server_public(), first_public, 'the key already bound to this pendant is reused')
        self.assertIsNone(keys.status()['deviceKeyChanged'])
        self.assertEqual(keys.status()['keyCount'], 2, 'no new key was made')
        self.assertEqual(keys.bind(other.public), 'switched')
        self.assertEqual(keys.server_public(), second_public)
        self.assertEqual(pc.KeyStore(self.store).server_public(), second_public)

    def test_turning_protection_back_on_reuses_the_saved_key(self):
        keys = pc.KeyStore(self.store)
        recovery = self.enable(keys, self.pendant.public)
        for _ in range(pc.MAX_KEYS + 5):
            keys.disable()
            keys.resume(self.pendant.public)
        status = pc.KeyStore(self.store).status()
        self.assertTrue(status['enabled'])
        self.assertEqual(status['keyCount'], 1)
        self.assertEqual(keys.recovery_keys()[0]['recoveryKey'], recovery, 'the recovery key the user saved stays current')
        with tempfile.TemporaryDirectory() as other:
            with self.assertRaises(ValueError):
                pc.KeyStore(AudioStore(other, bytes(range(32)))).resume()

    def test_unreadable_key_file_is_never_overwritten(self):
        keys = pc.KeyStore(self.store)
        self.enable(keys)
        data = keys.path.read_bytes()
        keys.path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))  # Always a real corruption.
        before = keys.path.read_bytes()
        broken = pc.KeyStore(self.store)
        self.assertTrue(broken.status()['unreadable'])
        prepared = broken.prepare()
        with self.assertRaises(ValueError):
            broken.confirm(prepared['token'], prepared['recoveryKey'].split('-')[-1])
        with self.assertRaises(ValueError):
            broken.disable()
        self.assertEqual(keys.path.read_bytes(), before)
        self.assertFalse(pc.load_keyring(self.store))
        # Restoring keeps the unreadable file under another name and starts from the recovery key.
        recovery = self.enable(pc.KeyStore(AudioStore(tempfile.mkdtemp(dir=self.temp.name), bytes(range(32)))))
        broken.restore(recovery)
        kept = [x for x in self.store.directory.iterdir() if x.name.startswith(pc.KEYS_FILE + '.unreadable-')]
        self.assertEqual([x.read_bytes() for x in kept], [before])
        self.assertTrue(pc.KeyStore(self.store).status()['enabled'])


    def test_startup_recovery_decrypts_an_interrupted_encrypted_copy(self):
        from protocol import Reassembler
        from sync import generation_binding, page_identity
        keys = pc.KeyStore(self.store)
        self.enable(keys, self.pendant.public)
        raw = encrypted_raw(self.pendant.aes_key(keys.server_public()), [PACKETS[0]])
        sid = str(uuid.uuid4())
        journal = self.store.begin(sid)
        journal.append(Reassembler().checkpoint())
        device_hash = 'b' * 64
        journal.append({'kind': 'sync_generation', 'version': 1, 'generation': GENERATION,
                        'binding': generation_binding(GENERATION), 'deviceHash': device_hash})
        journal.notification(p.ble_wrapper(1, buffer(10, raw)), at=1.0)
        identity, raw_hash = page_identity(device_hash, 4, 2, 10, raw)
        journal.append({'kind': 'sync_page', 'identity': identity, 'rawHash': raw_hash, 'session': 4, 'run': 2, 'pageIndex': 10})
        journal.frame(PACKETS[0])
        journal.close()  # The app stopped before the part was finalized.
        recovered, errors = self.store.recover(OpusDecoder)
        self.assertEqual(errors, [])
        self.assertEqual([r['sessionId'] for r in recovered], [sid])
        decoder = OpusDecoder()
        decoder.feed(PACKETS[0])
        self.assertEqual(self.store.read_audio(sid), decoder.finish())


class ProtocolTests(unittest.TestCase):
    def test_server_key_command_and_ack(self):
        pub = pc.public_bytes(pc.generate_private())
        packet = p.parse_packet(p.server_key_command(3, 41, pub))
        top = p.fields(packet.payload)
        body = next(v for n, _, v in top if n == 28)
        self.assertEqual(p.fields(body), [(1, 2, pub)])
        with self.assertRaises(ProtocolError):
            p.server_key_command(3, 41, pub[:64])
        self.assertEqual(parse_ack(bytes_field(6, p.int_field(1, 41)), 41), {'acknowledged': True})
        with self.assertRaises(ProtocolError):
            parse_ack(bytes_field(6, p.int_field(1, 40)), 41)
        with self.assertRaises(ProtocolError):
            parse_ack(bytes_field(6, p.int_field(1, 41) + bytes_field(2, p.int_field(1, 3))), 41)
        with self.assertRaises(ProtocolError):
            parse_ack(bytes_field(5, b'') + bytes_field(6, p.int_field(1, 41)), 41)

    def test_device_info_audio_key(self):
        pub = pc.public_bytes(pc.generate_private())
        def info(extra):
            return p.bytes_field(1, p.int_field(1, 5) + extra) + p.bytes_field(6, p.int_field(1, 1))
        self.assertEqual(device_audio_key(info(bytes_field(15, pub))), pub)
        self.assertIsNone(device_audio_key(info(b'')))
        self.assertIsNone(device_audio_key(info(bytes_field(15, bytes(65)))))


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class LiveStreamTests(unittest.TestCase):
    # A nonce that starts like an Opus TOC byte: the old live walk turned it into a frame.
    NONCE = bytes([0xb8]) + bytes(range(1, 12))

    def setUp(self):
        self.pendant = FakePendant()
        self.server = pc.generate_private()
        self.aes = self.pendant.aes_key(pc.public_bytes(self.server))

    def test_encrypted_bytes_are_never_live_opus(self):
        page = encrypted_raw(self.aes, [PACKETS[0]], nonce=self.NONCE)
        self.assertEqual(p.extract_live_opus(page), [])
        wrapped = p.bytes_field(2, p.bytes_field(6, page))
        self.assertEqual(p.extract_live_opus(wrapped), [])
        self.assertEqual(p.extract_live_audio(page), ([], 1))

    def test_live_encrypted_audio_decrypts_with_a_matching_key(self):
        ring = pc.Keyring([self.aes])
        page = encrypted_raw(self.aes, PACKETS[:3], nonce=self.NONCE)
        self.assertEqual(p.extract_live_audio(page, ring), (PACKETS[:3], 0))
        self.assertEqual(p.extract_live_audio(p.bytes_field(2, p.bytes_field(6, page)), ring), (PACKETS[:3], 0))
        other = pc.Keyring([pc.derive_aes_key(pc.generate_private(), self.pendant.public)])
        self.assertEqual(p.extract_live_audio(page, other), ([], 1))
        plain = p.bytes_field(3, p.bytes_field(2, p.bytes_field(4, PACKETS[4])))
        self.assertEqual(p.extract_live_audio(plain, ring), ([PACKETS[4]], 0))


class EncryptingClient(RespondingClient):
    """Firmware 1.1.x as seen on a real pendant: SetServerPublicKey is stored with no reply at all."""

    def __init__(self, worker, pendant):
        super().__init__(worker)
        self.pendant = pendant
        self.ack_key = False  # Some other firmware might reply; 1.1.x never does.
        self.fail_key_write = False

    async def write_gatt_char(self, char, data, response):
        payload = p.fields(p.parse_packet(data).payload)
        command = next(n for n, _, _ in payload if n != 30)
        if command == 14:
            self.writes.append(command)
            self.responses.append(response)
            request = p.fields(next(v for n, _, v in payload if n == 30))[0][2]
            g = self.generation
            body = b''.join(p.int_field(n, g[key]) for n, key in ((1, 'deviceId'), (5, 'storageInstance'), (6, 'storageRun'), (16, 'factoryResetId')))
            self.notify(p.bytes_field(1, body + bytes_field(15, self.pendant.public)) + p.bytes_field(6, p.int_field(1, request)))
            return
        if command == 28:
            self.writes.append(command)
            self.responses.append(response)
            if self.fail_key_write:
                raise OSError('GATT write failed')
            request = p.fields(next(v for n, _, v in payload if n == 30))[0][2]
            self.pendant.server_public = p.fields(next(v for n, _, v in payload if n == 28))[0][2]
            if self.ack_key:
                self.notify(bytes_field(6, p.int_field(1, request)))
            return
        await super().write_gatt_char(char, data, response)


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class EncryptedCopyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.events = []
        self.worker = main.Worker(self.events.append)
        self.worker.store = AudioStore(self.temp.name, bytes(range(32)))
        self.worker.initialized = True
        self.worker.arm_ack_wait = 0.05
        self.worker.tx = SimpleNamespace(properties=['write'])
        self.pendant = FakePendant()
        self.client = self.worker.client = EncryptingClient(self.worker, self.pendant)
        self.worker.connection_epoch = 1
        self.worker.consumer = asyncio.create_task(self.worker.consume())

    async def asyncTearDown(self):
        if self.worker.capture:
            try:
                await self.worker.stop_capture('test')
            except Exception:
                pass
        self.worker.consumer.cancel()
        try:
            await self.worker.consumer
        except asyncio.CancelledError:
            pass
        self.temp.cleanup()

    def reconnect(self):
        """A new BLE connection; the pendant may have restarted in between."""
        self.worker.connection_epoch += 1

    async def enable(self):
        prepared = await self.worker.dispatch('encryption_prepare', {})
        status = await self.worker.dispatch('encryption_enable', {'token': prepared['token'], 'lastGroup': prepared['recoveryKey'].split('-')[-1]})
        return prepared['recoveryKey'], status

    async def copy(self, raw_pages, oldest=10):
        self.client.status = status_payload(oldest, oldest + len(raw_pages) - 1)
        sid = str(uuid.uuid4())
        prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        for i, raw in enumerate(raw_pages):
            self.client.notify(buffer(oldest + i, raw))
            await asyncio.sleep(.02)
        for _ in range(200):
            stops = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
            if len(stops) > prior and self.worker.capture is None:
                return sid, stops[-1]
            await asyncio.sleep(.01)
        if self.worker.capture:
            return sid, await self.worker.dispatch('stop_capture', {})
        self.fail('Sync did not finalize')

    def page(self, packets, **kwargs):
        return encrypted_raw(self.pendant.aes_key(), packets, **kwargs)

    async def test_off_by_default_never_pushes_a_key(self):
        status = await self.worker.dispatch('encryption_status', {})
        self.assertFalse(status['enabled'])
        await self.copy([bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[0])))])
        self.assertNotIn(28, self.client.writes)
        self.assertFalse(self.worker.key_store().path.exists())

    async def test_key_is_pushed_before_copying_on_every_connection(self):
        _, status = await self.enable()
        self.assertTrue(status['enabled'])
        self.assertEqual(status['lastArm']['result'], 'sent')
        self.assertTrue(status['armedThisConnection'])
        self.assertEqual(self.pendant.server_public, self.worker.key_store().server_public())
        self.client.writes.clear()
        await self.copy([self.page([PACKETS[0]])])
        self.assertEqual(self.client.writes[:2], [14, 21], 'already armed on this connection: not pushed again')
        recorded = self.page([PACKETS[1]])
        self.pendant.restart()
        self.reconnect()
        self.client.writes.clear()
        await self.copy([recorded], oldest=11)
        self.assertEqual(self.client.writes[:5], [14, 21, 28, 21, 8], 'info, newest page, key push, then status and copy')
        self.assertEqual(self.pendant.server_public, self.worker.key_store().server_public())
        events = [e['data'] for e in self.events if e.get('event') == 'encryption_status']
        self.assertTrue(events and events[-1]['lastArm']['result'] == 'sent')
        self.assertNotIn(pc._b64(pc.decode_recovery((await self.worker.dispatch('encryption_recovery_keys', {}))['keys'][0]['recoveryKey'])), json.dumps(self.events))

    async def test_key_is_sent_once_per_connection_with_no_reply_and_no_delay(self):
        # Firmware 1.1.x: no reply to SetServerPublicKey; the acknowledged GATT write is the delivery.
        started = asyncio.get_running_loop().time()
        _, status = await self.enable()
        self.assertLess(asyncio.get_running_loop().time() - started, 1.0, 'no multi-second wait for a reply that never comes')
        self.assertEqual(self.client.writes.count(28), 1)
        self.assertIs(self.client.responses[self.client.writes.index(28)], True, 'write-with-response')
        self.assertEqual(status['lastArm']['result'], 'sent')
        self.assertTrue(status['armedThisConnection'])
        self.assertIsNone(status['lastEvidence'])
        self.assertEqual(self.pendant.server_public, self.worker.key_store().server_public())
        for i in range(3):
            _, result = await self.copy([bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[i])))], oldest=10 + i)
            self.assertIs(result['complete'], True)
        self.assertEqual(self.client.writes.count(28), 1, 'once per connection, not once per copy')
        self.reconnect()
        await self.copy([bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[3])))], oldest=13)
        self.assertEqual(self.client.writes.count(28), 2, 'a new connection pushes again')
        await self.enable()  # A new key is pushed once more on the same connection.
        self.assertEqual(self.client.writes.count(28), 3)

    async def test_a_reply_from_some_firmware_is_still_accepted(self):
        self.client.ack_key = True
        _, status = await self.enable()
        self.assertEqual(status['lastArm']['result'], 'armed')
        self.assertTrue(status['armedThisConnection'])
        self.assertEqual(self.client.writes.count(28), 1)

    async def test_write_without_response_is_unconfirmed_and_not_repeated(self):
        self.worker.tx = SimpleNamespace(properties=['write-without-response'])
        _, status = await self.enable()
        self.assertEqual(status['lastArm']['result'], 'unconfirmed')
        self.assertTrue(status['armedThisConnection'], 'written on this connection, delivery unknown')
        self.assertIs(self.client.responses[self.client.writes.index(28)], False)
        await self.copy([bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[0])))])
        self.assertEqual(self.client.writes.count(28), 1, 'no reply will ever come: not pushed again on this connection')

    async def test_a_failed_write_is_retried_before_later_copies_bounded(self):
        self.client.fail_key_write = True
        _, status = await self.enable()
        self.assertEqual(status['lastArm']['result'], 'write_failed')
        self.assertNotIn('pushedAt', status['lastArm'], 'a failed write is not a push')
        self.assertFalse(status['armedThisConnection'])
        self.assertFalse(status['armRetriesUsed'])
        for i in range(4):
            _, result = await self.copy([bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[i])))], oldest=10 + i)
            self.assertIs(result['complete'], True, 'never blocks a copy')
        self.assertEqual(self.client.writes.count(28), main.ARM_ROUNDS, 'bounded per connection')
        status = await self.worker.dispatch('encryption_status', {})
        self.assertTrue(status['armRetriesUsed'], 'nothing more is sent on this connection')
        self.client.fail_key_write = False
        self.reconnect()
        self.assertFalse((await self.worker.dispatch('encryption_status', {}))['armRetriesUsed'])
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertEqual(status['lastArm']['result'], 'sent')
        self.assertTrue(status['armedThisConnection'])

    # -- evidence that the pendant encrypts (it never replies to the key push) --
    async def enable_with_clock(self, newest=5):
        self.worker.clock_epoch = self.worker.connection_epoch  # sync_clock set the pendant clock on this connection.
        self.client.status = status_payload(1, newest)  # Newest page before the push.
        _, status = await self.enable()
        self.assertEqual(status['lastArm']['result'], 'sent')
        return status['lastArm']['pushedAt']

    def timed(self, at, uptime, *chunks):
        return p.int_field(1, at) + (p.int_field(2, uptime) if uptime is not None else b'') + b''.join(bytes_field(3, c) for c in chunks)

    def sealed(self, packets):
        return bytes_field(2, bytes_field(13, pc.encrypt_packets(self.pendant.aes_key(), packets)) + p.int_field(11, len(packets)))

    @staticmethod
    def plain(packet):
        return bytes_field(2, bytes_field(4, packet) + p.int_field(11, 1))

    @staticmethod
    def log(text):
        return bytes_field(10, bytes_field(1, text))

    async def test_a_decryptable_page_recorded_after_the_push_verifies_protection(self):
        pushed = await self.enable_with_clock()
        self.assertEqual(self.worker.key_store().status()['lastArm']['pageClock'], pushed)
        before = self.timed(pushed - 3_600_000, 1_000_000, self.sealed([PACKETS[0]]))
        _, result = await self.copy([before], oldest=5)
        self.assertIs(result['complete'], True)
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'], 'a page from before the push says nothing about it')
        after = self.timed(pushed + 10_000, 3_600_000, self.sealed(PACKETS[1:3]))
        _, result = await self.copy([after], oldest=11)
        self.assertIs(result['complete'], True)
        status = await self.worker.dispatch('encryption_status', {})
        self.assertEqual(status['lastEvidence']['result'], 'verified')
        self.assertEqual((status['lastEvidence']['source'], status['lastEvidence']['pageClock']), ('audio', pushed + 10_000))
        self.assertEqual(status['lastArm']['result'], 'sent')
        events = [e['data'] for e in self.events if e.get('event') == 'encryption_status']
        self.assertEqual(events[-1]['lastEvidence']['result'], 'verified', 'published to the app')
        self.assertEqual(pc.KeyStore(self.worker.store).status()['lastEvidence']['result'], 'verified', 'saved in the key file')
        self.assertEqual(self.client.writes.count(28), 1, 'no extra Bluetooth traffic')
        # The next connection's push keeps what earlier recordings showed.
        self.reconnect()
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertEqual(status['lastEvidence']['pushedAt'], pushed)

    async def test_an_older_key_on_a_post_push_page_does_not_verify(self):
        await self.enable_with_clock()
        old = self.pendant.aes_key()
        pushed = await self.enable_with_clock()
        page = self.timed(pushed + 10_000, 3_600_000, bytes_field(2, bytes_field(13, pc.encrypt_packets(old, [PACKETS[0]]))))
        _, result = await self.copy([page])
        self.assertIs(result['complete'], True, 'still readable with the key history')
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])

    async def test_the_firmware_log_line_verifies_protection_before_any_audio(self):
        pushed = await self.enable_with_clock()
        lines = b'[I] remote_cmd: Set server public key requested\n[I] crypto: Server public key stored successfully\n'
        page = self.timed(pushed - 3_000, 3_600_000, self.log(lines))
        _, result = await self.copy([page])
        self.assertIs(result['complete'], True)
        status = await self.worker.dispatch('encryption_status', {})
        self.assertEqual((status['lastEvidence']['result'], status['lastEvidence']['source']), ('verified', 'log'))
        # The same line from a boot that began after the push belongs to another push, not this one.
        self.reconnect()
        pushed = await self.enable_with_clock()
        page = self.timed(pushed + 60_000, 20_000, self.log(b'[I] remote_cmd: Encryption setup successfully\n'))
        await self.copy([page], oldest=11)
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])

    async def test_a_log_line_is_placed_by_its_chunk_time_and_matched_to_its_own_push(self):
        first = await self.enable_with_clock()
        old_line = b'[I] crypto: Server public key stored successfully\n'
        second = await self.push_again(newest=5, after_ms=120_000)  # Pushed again 2 minutes later in the same boot.
        # A page started 30 s before the first push: the line's own time (page clock plus chunk offset) is that push.
        page = self.timed(first - 30_000, 3_600_000, p.int_field(1, 30_500) + self.log(old_line))
        found = pc.page_evidence(page, self.watch(), self.worker.key_store().current_keyring())
        self.assertIsNotNone(found)
        self.assertEqual((found['result'], found['source'], found['pushedAt']), ('verified', 'log', first))
        # A line split across two chunks is still found, at the second push.
        late = self.timed(second - 10_000, 3_600_000, p.int_field(1, 10_400) + self.log(b'[I] crypto: Server public key st'),
                          p.int_field(1, 10_401) + self.log(b'ored successfully\n'))
        self.assertEqual(pc.page_evidence(late, self.watch(), self.worker.key_store().current_keyring())['pushedAt'], second)
        # The previous key's line, two minutes before a new key was pushed, does not verify the new key.
        await self.enable_with_clock()
        newest = self.worker.key_store().status()['lastArm']['pushedAt']
        stale = self.timed(newest - 100_000, 3_600_000, self.log(old_line))
        self.assertIsNone(pc.page_evidence(stale, self.watch(), self.worker.key_store().current_keyring()))

    def watch(self):
        return self.worker.key_store().evidence_watch()

    async def test_plain_audio_after_the_push_in_the_same_boot_warns(self):
        pushed = await self.enable_with_clock()
        page = self.timed(pushed + 10_000, 3_600_000, self.plain(PACKETS[0]))
        later = self.timed(pushed + 20_000, 3_610_000, self.sealed([PACKETS[1]]))
        _, result = await self.copy([page, later], oldest=10)
        self.assertIs(result['complete'], True, 'never blocks a copy')
        status = await self.worker.dispatch('encryption_status', {})
        self.assertEqual(status['lastEvidence']['result'], 'not_encrypting')
        self.assertEqual(status['lastEvidence']['pageClock'], pushed + 10_000)
        # A later encrypted page does not hide that plain recording.
        self.assertEqual(pc.KeyStore(self.worker.store).status()['lastEvidence']['result'], 'not_encrypting')

    async def test_plain_audio_after_a_pendant_restart_is_the_restart_gap(self):
        pushed = await self.enable_with_clock()
        verified = self.timed(pushed + 10_000, 3_600_000, self.sealed([PACKETS[0]]))
        restarted = self.timed(pushed + 600_000, 30_000, self.plain(PACKETS[1]))  # Booted 9.5 minutes after the push.
        _, result = await self.copy([verified, restarted])
        self.assertIs(result['complete'], True)
        evidence = (await self.worker.dispatch('encryption_status', {}))['lastEvidence']
        self.assertEqual(evidence['result'], 'restart_gap', 'not reported as the pendant failing to encrypt')
        self.assertEqual(evidence['restartAt'], pushed + 570_000)

    async def reconnect_and_push(self, newest, after_ms):
        """The pendant comes back ``after_ms`` later: this connection sets its clock and pushes again."""
        self.reconnect()
        return await self.push_again(newest, after_ms)

    async def push_again(self, newest, after_ms):
        """Push the key again (``after_ms`` from now) with the clock set; ``newest``: the pendant's newest page then."""
        self.worker.armed_epoch = self.worker.arm_attempted_epoch = None
        self.worker.clock_epoch = self.worker.connection_epoch
        self.client.status = status_payload(1, newest)
        real = main.time.time
        main.time.time = lambda: real() + after_ms / 1000
        try:
            status = await self.worker.dispatch('arm_encryption', {})
        finally:
            main.time.time = real
        self.assertEqual(status['lastArm']['result'], 'sent')
        return status['lastArm']['pushedAt']

    async def test_recordings_made_while_away_are_judged_against_the_push_then_in_force(self):
        # Push on connection 1; the pendant leaves, restarts and records plain audio; it reconnects an hour later.
        first = await self.enable_with_clock()
        restart = first + 1_800_000
        away = [self.timed(restart + 60_000, 60_000, self.plain(PACKETS[0])), self.timed(restart + 120_000, 120_000, self.plain(PACKETS[1]))]
        await self.reconnect_and_push(newest=9, after_ms=3_600_000)  # Pages 8 and 9 were recorded before this push.
        _, result = await self.copy(away, oldest=8)
        self.assertIs(result['complete'], True)
        evidence = (await self.worker.dispatch('encryption_status', {}))['lastEvidence']
        self.assertEqual((evidence['result'], evidence['pushedAt'], evidence['restartAt']), ('restart_gap', first, restart))

    async def test_plain_audio_recorded_while_away_in_the_same_boot_warns_and_the_warning_stays(self):
        first = await self.enable_with_clock()
        away = self.timed(first + 900_000, 3_600_000 + 900_000, self.plain(PACKETS[0]))  # Same boot, 15 minutes after the push.
        await self.reconnect_and_push(newest=8, after_ms=3_600_000)
        await self.copy([away], oldest=8)
        evidence = (await self.worker.dispatch('encryption_status', {}))['lastEvidence']
        self.assertEqual((evidence['result'], evidence['pushedAt']), ('not_encrypting', first))
        # Reconnecting pushes again, but nothing has shown the pendant encrypting since: the warning stays.
        second = await self.reconnect_and_push(newest=8, after_ms=7_200_000)
        status = await self.worker.dispatch('encryption_status', {})
        self.assertEqual(status['lastEvidence']['result'], 'not_encrypting')
        self.assertEqual(pc.KeyStore(self.worker.store).status()['lastEvidence']['result'], 'not_encrypting', 'saved')
        # Audio recorded after a later push that decrypts with the key replaces it.
        await self.copy([self.timed(second + 60_000, 9_000_000, self.sealed([PACKETS[1]]))], oldest=11)
        evidence = (await self.worker.dispatch('encryption_status', {}))['lastEvidence']
        self.assertEqual((evidence['result'], evidence['pushedAt']), ('verified', second))

    async def test_encrypted_recordings_made_while_away_verify_the_earlier_push(self):
        first = await self.enable_with_clock()
        away = self.timed(first + 900_000, 3_600_000 + 900_000, self.sealed([PACKETS[0]]))
        await self.reconnect_and_push(newest=8, after_ms=3_600_000)
        await self.copy([away], oldest=8)
        evidence = (await self.worker.dispatch('encryption_status', {}))['lastEvidence']
        self.assertEqual((evidence['result'], evidence['pushedAt']), ('verified', first))

    async def test_a_fast_pendant_clock_before_the_clock_sync_raises_no_false_alarm(self):
        # The pendant clock ran 60 s fast while away; the page in flash before this push carries that clock.
        pushed = await self.enable_with_clock(newest=9)
        fast = self.timed(pushed + 50_000, 3_600_000, self.plain(PACKETS[0]))  # Really recorded before the push.
        _, result = await self.copy([fast], oldest=9)
        self.assertIs(result['complete'], True)
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])
        # Without a page index the clock alone decides, past the possible drift (none known before the first push).
        watch = [{**w, 'pageIndex': None} for w in self.watch()]
        ring = self.worker.key_store().current_keyring()
        self.assertIsNone(pc.page_evidence(fast, watch, ring, 9))
        later = self.timed(pushed + pc.UNKNOWN_DRIFT_MS + 60_000, 3_600_000 + pc.UNKNOWN_DRIFT_MS, self.plain(PACKETS[1]))
        self.assertEqual(pc.page_evidence(later, watch, ring, 30)['result'], 'not_encrypting')

    async def test_a_failed_key_write_is_never_blamed_on_the_pendant(self):
        # Protection was just turned on and every write of the key failed: the pendant never got it.
        self.client.fail_key_write = True
        self.worker.clock_epoch = self.worker.connection_epoch
        self.client.status = status_payload(1, 5)
        _, status = await self.enable()
        self.assertEqual(status['lastArm']['result'], 'write_failed')
        self.assertIsNone(self.watch(), 'no push to judge recordings against')
        now = int(main.time.time() * 1000)
        page = self.timed(now + 60_000, 3_600_000, self.plain(PACKETS[0]))  # Same boot, plain, as expected.
        _, result = await self.copy([page], oldest=20)
        self.assertIs(result['complete'], True)
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'], 'never NOT ENCRYPTING')

    async def test_disconnecting_tells_the_app_the_key_is_no_longer_sent_on_this_connection(self):
        await self.enable()
        self.assertTrue((await self.worker.dispatch('encryption_status', {}))['armedThisConnection'])
        self.events.clear()
        self.client.is_connected = False
        await self.worker.device_lost(self.client)
        published = [e['data'] for e in self.events if e.get('event') == 'encryption_status']
        self.assertTrue(published, 'published on device_lost')
        self.assertFalse(published[-1]['armedThisConnection'])
        self.client = self.worker.client = EncryptingClient(self.worker, self.pendant)
        self.reconnect()
        await self.worker.dispatch('arm_encryption', {})
        self.events.clear()
        self.worker.intentional_disconnect = False
        self.client.disconnect = self.client.stop_notify = lambda *a: asyncio.sleep(0)
        await self.worker.disconnect()
        published = [e['data'] for e in self.events if e.get('event') == 'encryption_status']
        self.assertTrue(published and not published[-1]['armedThisConnection'], 'published on disconnect')

    async def test_plain_audio_is_not_judged_without_a_set_clock_or_near_the_push(self):
        pushed = await self.enable_with_clock()
        edge = self.timed(pushed + 1_000, 3_600_000, self.plain(PACKETS[0]))  # May have started before the key took effect.
        await self.copy([edge, self.timed(pushed + 2_000, 3_601_000, self.plain(PACKETS[1]))], oldest=6)  # The two pages after the newest one before the push.
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])
        self.assertIsNone(pc.page_evidence(edge, [{**w, 'pageIndex': None} for w in self.watch()], None), 'nor by clock alone')
        no_uptime = self.timed(pushed + 10_000, None, self.plain(PACKETS[1]))
        await self.copy([no_uptime], oldest=20)
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])
        self.reconnect()  # This connection did not set the pendant clock.
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertIsNone(status['lastArm']['pageClock'])
        await self.copy([self.timed(status['lastArm']['pushedAt'] + 10_000, 3_600_000, self.plain(PACKETS[2]))], oldest=30)
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])

    async def test_no_evidence_is_kept_while_protection_is_off(self):
        pushed = await self.enable_with_clock()
        await self.worker.dispatch('encryption_disable', {})
        await self.copy([self.timed(pushed + 10_000, 3_600_000, self.plain(PACKETS[0]))])
        self.assertIsNone((await self.worker.dispatch('encryption_status', {}))['lastEvidence'])

    async def test_changed_pendant_key_sends_nothing_and_tells_the_user(self):
        await self.enable()
        self.client.pendant = FakePendant()
        self.reconnect()
        self.client.writes.clear()
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertEqual(status['lastArm']['result'], 'device_changed')
        self.assertIsNotNone(status['deviceKeyChanged'])
        self.assertNotIn(28, self.client.writes)
        # Confirming a new recovery key re-keys (keeping history) and arms again.
        _, status = await self.enable()
        self.assertEqual(status['keyCount'], 2)
        self.assertIsNone(status['deviceKeyChanged'])
        self.assertEqual(status['lastArm']['result'], 'sent')

    async def test_encrypted_pages_copy_decode_and_release_only_with_the_key(self):
        await self.enable()
        raws = [self.page([PACKETS[0]], num_frames=1), self.page(PACKETS[1:4], num_frames=3)]
        sid, result = await self.copy(raws)
        self.assertIs(result['complete'], True)
        self.assertEqual((result['encryptedPages'], result['unreadablePages'], result['pages']), (0, 0, 2))
        decoder = OpusDecoder()
        for packet in [PACKETS[0]] + PACKETS[1:4]:
            decoder.feed(packet)
        self.assertEqual(self.worker.store.read_audio(sid), decoder.finish())
        # Custody: the source keeps the original encrypted page bytes, byte for byte.
        records, _ = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
        device_hash = next(r for r in records if r['kind'] == 'sync_generation')['deviceHash']
        rebuilt = {v[2]: v[3] for v in source_raw_pages(records, device_hash).values()}
        self.assertEqual(rebuilt, {10: raws[0], 11: raws[1]})
        for packet in PACKETS[:4]:
            self.assertNotIn(packet, self.worker.store.path(sid, '.source').read_bytes())
        preview = await self.worker.dispatch('preview_release', {})
        self.assertTrue(preview['canRelease'])
        self.assertNotIn(7, self.client.writes)
        # Without the key at release time the proof cannot re-derive the audio: refused.
        keyfile = self.worker.key_store().path
        saved = keyfile.read_bytes()
        keyfile.unlink()
        self.assertFalse((await self.worker.dispatch('preview_release', {}))['canRelease'])
        with self.assertRaises(main.WorkerError):
            await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.assertNotIn(7, self.client.writes)
        keyfile.write_bytes(saved)
        self.assertTrue((await self.worker.dispatch('preview_release', {}))['canRelease'])
        released = await self.worker.dispatch('release_synced', {'expectedOldest': 10, 'expectedThrough': 11, 'expectedSession': 7})
        self.assertEqual(released['throughPage'], 11)
        self.assertEqual(self.client.writes.count(7), 1)

    async def test_release_proof_rejects_a_source_whose_wave_does_not_match_the_decrypted_audio(self):
        await self.enable()
        sid, result = await self.copy([self.page([PACKETS[0]]), self.page([PACKETS[1]])])
        self.assertIs(result['complete'], True)
        decoder = OpusDecoder()
        decoder.feed(PACKETS[2])
        decoder.feed(PACKETS[1])
        from storage import encrypt_audio
        self.worker.store.path(sid).write_bytes(encrypt_audio(self.worker.store.key, decoder.finish()))
        self.assertFalse((await self.worker.dispatch('preview_release', {}))['canRelease'])

    async def test_pages_encrypted_to_another_key_stay_blocking(self):
        await self.enable()
        stranger = FakePendant()
        foreign = encrypted_raw(pc.derive_aes_key(stranger.private, pc.public_bytes(pc.generate_private())), [PACKETS[0]])
        _, result = await self.copy([self.page([PACKETS[0]]), foreign])
        self.assertIs(result['complete'], False)
        self.assertEqual((result['encryptedPages'], result['unreadablePages']), (1, 1))
        assert_release_stops_before(self, self.worker.store, 11)  # the page this PC cannot read stays
        preview = await self.worker.dispatch('preview_release', {})
        self.assertTrue(not preview['canRelease'] or preview['throughPage'] < 11)
        self.assertNotIn(7, self.client.writes)
        self.assertIs(result['encryptionEnrolled'], True, 'this PC saved a pendant key: the UI points to restoring it')

    async def test_a_pc_that_never_enrolled_does_not_report_enrollment(self):
        stranger = encrypted_raw(pc.derive_aes_key(pc.generate_private(), self.pendant.public), [PACKETS[0]])
        _, result = await self.copy([stranger])
        self.assertEqual(result['encryptedPages'], 1)
        self.assertNotIn('encryptionEnrolled', result)

    async def test_pages_from_before_a_rekey_still_prove_with_key_history(self):
        await self.enable()
        old_key = self.pendant.aes_key()
        first = encrypted_raw(old_key, [PACKETS[0]])
        await self.enable()  # New key; the previous one moves to history.
        self.assertNotEqual(self.pendant.aes_key(), old_key)
        _, result = await self.copy([first, self.page([PACKETS[1]])])
        self.assertIs(result['complete'], True)
        self.assertTrue((await self.worker.dispatch('preview_release', {}))['canRelease'])

    async def test_plain_and_encrypted_pages_mix(self):
        await self.enable()
        plain = bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[5])))
        sid, result = await self.copy([plain, self.page([PACKETS[6]])])
        self.assertIs(result['complete'], True)
        decoder = OpusDecoder()
        decoder.feed(PACKETS[5])
        decoder.feed(PACKETS[6])
        self.assertEqual(self.worker.store.read_audio(sid), decoder.finish())

    async def test_restore_from_recovery_key_reads_pages_left_on_the_pendant(self):
        recovery, _ = await self.enable()
        raw = self.page([PACKETS[0]])
        # New PC: empty private root, same pendant.
        self.worker.store = AudioStore(tempfile.mkdtemp(dir=self.temp.name), bytes(range(2, 34)))
        self.worker.keys = None
        self.reconnect()
        self.assertFalse((await self.worker.dispatch('encryption_status', {}))['hasKey'])
        with self.assertRaises(main.WorkerError):
            await self.worker.dispatch('encryption_restore', {'recoveryKey': 'AAAA-BBBB'})
        status = await self.worker.dispatch('encryption_restore', {'recoveryKey': recovery})
        self.assertTrue(status['enabled'])
        self.assertEqual(status['lastArm']['result'], 'sent')
        _, result = await self.copy([raw])
        self.assertIs(result['complete'], True)
        self.assertEqual(result['encryptedPages'], 0)

    async def test_keys_restored_while_disconnected_release_after_the_copy(self):
        # Two recovery keys restored with no pendant connected; the pendant
        # recorded pages under both. Release proof must authenticate both.
        first, second = pc.generate_private(), pc.generate_private()
        keys = pc.KeyStore(self.worker.store)
        keys.restore(pc.encode_recovery(first))
        keys.restore(pc.encode_recovery(second))
        self.worker.keys = None
        self.reconnect()
        raws = [encrypted_raw(self.pendant.aes_key(pc.public_bytes(first)), [PACKETS[0]]),
                encrypted_raw(self.pendant.aes_key(pc.public_bytes(second)), [PACKETS[1]])]
        _, result = await self.copy(raws)
        self.assertIs(result['complete'], True)
        self.assertEqual(result['encryptedPages'], 0)
        self.assertIsNotNone(ReleaseLedger(self.worker.store).load(), 'the post-copy check proved every page')
        self.assertTrue((await self.worker.dispatch('preview_release', {}))['canRelease'])
        self.assertNotIn(7, self.client.writes)

    async def test_keys_restored_while_disconnected_are_bound_even_with_protection_off(self):
        # Restored while disconnected, then protection turned off: the copy
        # still learns the pendant key, and must save the binding so crash
        # recovery and duplicate checks (no device) can authenticate the pages.
        first, second = pc.generate_private(), pc.generate_private()
        keys = pc.KeyStore(self.worker.store)
        keys.restore(pc.encode_recovery(first))
        keys.restore(pc.encode_recovery(second))
        keys.disable()
        self.worker.keys = None
        self.reconnect()
        raws = [encrypted_raw(self.pendant.aes_key(pc.public_bytes(first)), [PACKETS[0]]),
                encrypted_raw(self.pendant.aes_key(pc.public_bytes(second)), [PACKETS[1]])]
        _, result = await self.copy(raws)
        self.assertIs(result['complete'], True)
        ring = pc.load_keyring(self.worker.store)  # As crash recovery and duplicates load it.
        self.assertEqual(page_audio_and_encrypted(raws[0], ring), ([PACKETS[0]], False))
        self.assertEqual(page_audio_and_encrypted(raws[1], ring), ([PACKETS[1]], False))
        self.assertFalse(pc.KeyStore(self.worker.store).status()['enabled'], 'binding never turns protection on')
        self.assertNotIn(7, self.client.writes)

    async def live(self, raws):
        sid = str(uuid.uuid4())
        await self.worker.dispatch('start_capture', {'sessionId': sid})
        for raw in raws:
            self.client.notify(raw)
            await asyncio.sleep(.02)
        return sid

    async def test_live_stream_decrypts_encrypted_audio_with_this_pcs_key(self):
        await self.enable()
        sid = await self.live([self.page([PACKETS[0]]), self.page(PACKETS[1:3])])
        result = await self.worker.dispatch('stop_capture', {})
        self.assertEqual(result['frames'], 3)
        self.assertNotIn('encryptedUnreadable', result)
        decoder = OpusDecoder()
        for packet in PACKETS[:3]:
            decoder.feed(packet)
        self.assertEqual(self.worker.store.read_audio(sid), decoder.finish())

    async def test_live_stream_with_no_matching_key_saves_no_garbage_and_says_why(self):
        stranger = pc.derive_aes_key(pc.generate_private(), self.pendant.public)
        locked = encrypted_raw(stranger, [PACKETS[0]], nonce=bytes([0xb8]) + bytes(11))
        await self.live([locked, bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[5]))), locked])
        result = await self.worker.dispatch('stop_capture', {})
        self.assertEqual((result['frames'], result['encryptedUnreadable']), (1, 2))
        self.assertIn('no key on this PC can unlock', result['warning'])
        await self.live([locked])
        with self.assertRaises(main.WorkerError) as raised:
            await self.worker.dispatch('stop_capture', {})
        self.assertIn('no key on this PC can unlock', str(raised.exception))

    def drop_info_replies(self, count):
        original = self.client.write_gatt_char
        dropped = {'n': 0}
        async def flaky(char, data, response):
            payload = p.fields(p.parse_packet(data).payload)
            if next(n for n, _, _ in payload if n != 30) == 14 and dropped['n'] < count:
                dropped['n'] += 1
                self.client.writes.append(14)
                return  # This DeviceInfo request is lost.
            return await original(char, data, response)
        self.client.write_gatt_char = flaky

    async def test_a_lost_device_info_reply_is_retried_before_the_push(self):
        await self.enable()
        self.pendant.restart()
        self.reconnect()
        self.client.writes.clear()
        self.drop_info_replies(1)
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertEqual(status['lastArm']['result'], 'sent')
        self.assertEqual(self.client.writes, [14, 14, 21, 28])
        self.assertEqual(self.pendant.server_public, self.worker.key_store().server_public())

    async def test_no_device_info_reply_does_not_use_up_the_connection_or_say_unsupported(self):
        await self.enable()
        self.pendant.restart()
        self.reconnect()
        self.client.writes.clear()
        self.drop_info_replies(3)
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertEqual(self.client.writes, [14, 14, 14], 'bounded: three DeviceInfo attempts')
        self.assertEqual(status['lastArm']['result'], 'no_device_info', 'nothing was sent: not reported as a failed delivery')
        self.assertNotIn('pushedAt', status['lastArm'])
        self.assertFalse(status['armedThisConnection'])
        self.assertFalse(status['armRetriesUsed'], 'tried again before the next copy')
        self.client.writes.clear()
        await self.copy([bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[0])))])
        self.assertEqual(self.client.writes[:4], [14, 21, 28, 21], 'the copy on the same connection pushes the key first')
        self.assertEqual(self.pendant.server_public, self.worker.key_store().server_public())

    async def test_resume_turns_protection_back_on_with_the_same_key(self):
        recovery, _ = await self.enable()
        public = self.worker.key_store().server_public()
        await self.worker.dispatch('encryption_disable', {})
        self.pendant.restart()
        self.reconnect()
        self.client.writes.clear()
        status = await self.worker.dispatch('encryption_resume', {})
        self.assertTrue(status['enabled'])
        self.assertEqual(status['keyCount'], 1)
        self.assertEqual(status['lastArm']['result'], 'sent')
        self.assertEqual(self.pendant.server_public, public)
        keys = (await self.worker.dispatch('encryption_recovery_keys', {}))['keys']
        self.assertEqual([k['recoveryKey'] for k in keys], [recovery])

    async def test_switching_back_to_a_known_pendant_pushes_its_key(self):
        await self.enable()
        first_public = self.worker.key_store().server_public()
        first = self.client.pendant
        self.client.pendant = FakePendant()
        self.reconnect()
        await self.worker.dispatch('arm_encryption', {})
        await self.enable()  # New recovery key for the second pendant.
        self.client.pendant = first
        first.restart()
        self.reconnect()
        self.client.writes.clear()
        status = await self.worker.dispatch('arm_encryption', {})
        self.assertEqual(status['lastArm']['result'], 'sent')
        self.assertIsNone(status['deviceKeyChanged'])
        self.assertEqual(first.server_public, first_public)
        self.assertEqual(status['keyCount'], 2)

    async def test_disable_stops_pushing_but_keeps_keys(self):
        await self.enable()
        status = await self.worker.dispatch('encryption_disable', {})
        self.assertFalse(status['enabled'])
        self.assertTrue(status['hasKey'])
        raw = self.page([PACKETS[0]])  # The pendant still encrypts until it restarts.
        self.reconnect()
        self.client.writes.clear()
        _, result = await self.copy([raw])
        self.assertNotIn(28, self.client.writes)
        self.assertIs(result['complete'], True, 'pages encrypted before turning it off still decrypt')

    async def test_transcription_process_refuses_encryption_methods(self):
        worker = main.Worker(lambda _: None, role='transcription')
        with self.assertRaises(main.WorkerError):
            await worker.dispatch('arm_encryption', {})


if __name__ == '__main__':
    unittest.main()
