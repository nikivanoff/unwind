"""Opt-in pendant audio encryption to a key held only on this PC.

Scheme (MAkcanca/pendant-cli ``crypto.py``, verified against firmware 1.1.x):

* We generate a P-256 "server" keypair. Its 65-byte uncompressed public key is
  sent with ServerCommandMsg field 28 ``SetServerPublicKey{1 server_pub_key}``.
* The pendant reports its own key in DeviceInfo field 15
  ``device_audio_encryption_pub_key`` (65-byte uncompressed 0x04 point).
* AES key = HKDF-SHA256(ECDH(server_private, device_public), salt=None,
  info=None, length=16).
* Each audio chunk then carries PendantAudioData field 13 ``EncryptedBytes{1
  nonce(12), 2 ciphertext, 3 authentication_tag(16), 4 packet_offsets}``,
  AES-128-GCM without associated data, whose plaintext is the Opus packet
  bytes. ``packet_offsets`` give packet boundaries when one chunk holds more
  than one packet.

The firmware keeps "encryption on" in RAM only: after any pendant restart it
records plaintext until the key is pushed again, so the worker re-pushes the
key on every connection while encryption is enabled.

Private keys exist only inside ``.pendant-keys.enc`` (AES-256-GCM with the
vault key, like every other ledger under the private root) and in memory.
They are never logged and never leave the worker except as the recovery key
the user explicitly asks to see. Older keys stay in the key history so pages
encrypted before a re-key remain decryptable. Decryption never guesses: a page
that fails authentication with every known key, or whose plaintext is not a
well-formed set of Opus packets, stays unreadable exactly as before.
"""
import base64
import hashlib
import hmac
import json
import os
import time

from protocol import OPUS_TOC, ProtocolError, fields, read_varint

KEYS_MAGIC = b'PLOCK1'
KEYS_AAD = b'pendant-local:pendant-audio-keys:v1'
KEYS_FILE = '.pendant-keys.enc'
MAX_KEYS = 64
RECOVERY_VERSION = 1
RECOVERY_CHECK = 7
RECOVERY_DOMAIN = b'pendant-local:recovery-key:v1'
RECOVERY_GROUP = 4
B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
# Order of the P-256 group; a private scalar must be in [1, n-1].
P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
NONCE_BYTES = 12
TAG_BYTES = 16
AES_KEY_BYTES = 16


class RecoveryKeyError(ValueError):
    pass


def _ec():
    from cryptography.hazmat.primitives.asymmetric import ec
    return ec


def generate_private():
    """Return a fresh P-256 private scalar as 32 big-endian bytes."""
    ec = _ec()
    key = ec.generate_private_key(ec.SECP256R1())
    return key.private_numbers().private_value.to_bytes(32, 'big')


def _private(raw):
    if not isinstance(raw, (bytes, bytearray)) or len(raw) != 32:
        raise ValueError('Invalid private key length')
    value = int.from_bytes(raw, 'big')
    if not 1 <= value < P256_N:
        raise ValueError('Invalid private key scalar')
    ec = _ec()
    return ec.derive_private_key(value, ec.SECP256R1())


def public_bytes(private_raw):
    """The 65-byte uncompressed public point for a private scalar."""
    from cryptography.hazmat.primitives import serialization
    return _private(private_raw).public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def valid_device_key(value):
    """True for a 65-byte uncompressed point on P-256 (all-zero = not provisioned)."""
    if not isinstance(value, (bytes, bytearray)) or len(value) != 65 or value[0] != 4:
        return False
    try:
        ec = _ec()
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), bytes(value))
        return True
    except Exception:
        return False


def derive_aes_key(private_raw, device_public):
    """HKDF-SHA256(ECDH shared secret, salt=None, info=None, length=16)."""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    if not valid_device_key(device_public):
        raise ValueError('Invalid pendant public key')
    ec = _ec()
    peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), bytes(device_public))
    shared = _private(private_raw).exchange(ec.ECDH(), peer)
    return HKDF(algorithm=hashes.SHA256(), length=AES_KEY_BYTES, salt=None, info=None).derive(shared)


def key_id(private_raw):
    """A short, non-secret label: hash of the public key (never of the private key)."""
    return hashlib.sha256(public_bytes(private_raw)).hexdigest()[:16]


# ---------------------------------------------------------------------------
# EncryptedBytes
# ---------------------------------------------------------------------------

def _varint(value):
    out = bytearray()
    while value > 127:
        out.append((value & 127) | 128)
        value >>= 7
    out.append(value)
    return bytes(out)


def _bytes_field(number, value):
    return _varint((number << 3) | 2) + _varint(len(value)) + value


def encrypt_packets(aes_key, packets, nonce=None, offsets=True):
    """Build EncryptedBytes exactly as the firmware does (used to emulate a pendant in tests).

    One packet: no offsets. Several packets: packed start offsets [0, a, b...].
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    nonce = os.urandom(NONCE_BYTES) if nonce is None else nonce
    plaintext = b''.join(packets)
    sealed = AESGCM(aes_key).encrypt(nonce, plaintext, None)
    body = _bytes_field(1, nonce) + _bytes_field(2, sealed[:-TAG_BYTES]) + _bytes_field(3, sealed[-TAG_BYTES:])
    if offsets and len(packets) > 1:
        starts, at = [], 0
        for packet in packets:
            starts.append(at)
            at += len(packet)
        body += _bytes_field(4, b''.join(_varint(x) for x in starts))
    return body


def parse_envelope(envelope):
    """Strictly parse EncryptedBytes into (nonce, ciphertext, tag, offsets)."""
    nonce = ciphertext = tag = None
    offsets = []
    for number, wire, value in fields(envelope):
        if number == 1 and wire == 2 and nonce is None:
            nonce = value
        elif number == 2 and wire == 2 and ciphertext is None:
            ciphertext = value
        elif number == 3 and wire == 2 and tag is None:
            tag = value
        elif number == 4 and wire == 0:
            offsets.append(value)
        elif number == 4 and wire == 2:
            pos = 0
            while pos < len(value):
                item, pos = read_varint(value, pos)
                offsets.append(item)
        else:
            raise ProtocolError('Unexpected or duplicate encrypted-audio field')
    if nonce is None or len(nonce) != NONCE_BYTES or tag is None or len(tag) != TAG_BYTES or not ciphertext:
        raise ProtocolError('Encrypted audio envelope is incomplete')
    if len(offsets) > 256 or any(x > 0xffffffff for x in offsets):
        raise ProtocolError('Encrypted audio packet offsets out of range')
    return nonce, ciphertext, tag, offsets


def split_packets(plaintext, offsets):
    """Split by packet_offsets: start offsets [0, a, ...] or end offsets [..., len].

    Anything else (unordered, empty packets, past the end) is rejected rather
    than guessed. Callers still validate every resulting Opus packet.
    """
    if not offsets or offsets == [0]:
        return [plaintext]
    if any(b <= a for a, b in zip(offsets, offsets[1:])):
        raise ProtocolError('Encrypted audio packet offsets are not increasing')
    if offsets[0] == 0:
        if offsets[-1] >= len(plaintext):
            raise ProtocolError('Encrypted audio packet offset past the plaintext')
        bounds = offsets + [len(plaintext)]
    elif offsets[-1] == len(plaintext):
        bounds = [0] + offsets
    else:
        raise ProtocolError('Encrypted audio packet offsets do not describe the plaintext')
    return [plaintext[a:b] for a, b in zip(bounds, bounds[1:])]


class Keyring:
    """Derived AES content keys, current first, then history (newest first)."""

    def __init__(self, aes_keys=()):
        self.keys = [bytes(k) for k in aes_keys if isinstance(k, (bytes, bytearray)) and len(k) == AES_KEY_BYTES]

    def __bool__(self):
        return bool(self.keys)

    def open(self, envelope):
        """('ok', packets), ('malformed', None) when a key authenticates the chunk but its
        packet offsets do not describe the plaintext, or ('locked', None) when no key does."""
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        try:
            nonce, ciphertext, tag, offsets = parse_envelope(envelope)
        except ProtocolError:
            return 'locked', None
        for key in self.keys:
            try:
                plaintext = AESGCM(key).decrypt(nonce, ciphertext + tag, None)
            except Exception:
                continue  # Authentication failure: try the next (older) key.
            try:
                return 'ok', split_packets(plaintext, offsets)
            except ProtocolError:
                return 'malformed', None
        return 'locked', None

    def decrypt(self, envelope):
        """Return the Opus packets of one encrypted chunk, or None if no key authenticates it."""
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        try:
            nonce, ciphertext, tag, offsets = parse_envelope(envelope)
        except ProtocolError:
            return None
        for key in self.keys:
            try:
                plaintext = AESGCM(key).decrypt(nonce, ciphertext + tag, None)
            except Exception:
                continue  # Authentication failure: try the next (older) key.
            try:
                return split_packets(plaintext, offsets)
            except ProtocolError:
                return None
        return None


# ---------------------------------------------------------------------------
# Recovery key: base32 of version(1) + private scalar(32) + checksum(7) = 64 chars
# ---------------------------------------------------------------------------

def _checksum(body):
    return hashlib.sha256(RECOVERY_DOMAIN + body).digest()[:RECOVERY_CHECK]


def encode_recovery(private_raw):
    _private(private_raw)
    body = bytes([RECOVERY_VERSION]) + bytes(private_raw)
    text = base64.b32encode(body + _checksum(body)).decode('ascii').rstrip('=')
    return '-'.join(text[i:i + RECOVERY_GROUP] for i in range(0, len(text), RECOVERY_GROUP))


def normalize_recovery(text):
    if not isinstance(text, str) or len(text) > 400:
        raise RecoveryKeyError('Enter the recovery key exactly as it was shown')
    cleaned = ''.join(c for c in text.upper() if not c.isspace() and c != '-')
    # Common misreadings of a printed key; 0/1/8 are not base32 digits.
    cleaned = cleaned.replace('0', 'O').replace('1', 'I').replace('8', 'B')
    if any(c not in B32 for c in cleaned):
        raise RecoveryKeyError('The recovery key contains characters that are not part of a recovery key')
    return cleaned


def decode_recovery(text):
    cleaned = normalize_recovery(text)
    if len(cleaned) != 64:
        raise RecoveryKeyError('A recovery key has 16 groups of 4 characters')
    try:
        raw = base64.b32decode(cleaned)
    except Exception:
        raise RecoveryKeyError('The recovery key could not be read') from None
    body, check = raw[:-RECOVERY_CHECK], raw[-RECOVERY_CHECK:]
    if not hmac.compare_digest(_checksum(body), check):
        raise RecoveryKeyError('The recovery key has a typo: its check characters do not match')
    if body[0] != RECOVERY_VERSION:
        raise RecoveryKeyError('This recovery key was made by a newer version of UnWind')
    try:
        _private(body[1:])
    except ValueError:
        raise RecoveryKeyError('The recovery key is not a valid key') from None
    return body[1:]


def last_group(recovery):
    return recovery.split('-')[-1]


# ---------------------------------------------------------------------------
# Encrypted key store under the private root
# ---------------------------------------------------------------------------

def _now():
    return int(time.time() * 1000)


def _b64(raw):
    return base64.b64encode(raw).decode('ascii')


def _unb64(text):
    return base64.b64decode(text, validate=True)


# 'sent': the key went out in an acknowledged GATT write on this connection.
# Firmware 1.1.x accepts SetServerPublicKey without any protocol reply, so
# 'armed' (a reply echoing the request) is only seen if a firmware sends one.
# Whether the pendant really encrypts is judged from the pages it records
# afterwards (page_evidence). 'unconfirmed': the key went out in a write
# without response, so delivery is unknown. 'write_failed': the write itself
# failed, so no push is recorded. 'no_device_info': the pendant did not report
# its device information, so nothing was sent.
ARM_RESULTS = ('sent', 'armed', 'unconfirmed', 'write_failed', 'no_device_info', 'unsupported', 'device_changed', 'not_connected')
PUSHED_RESULTS = ('sent', 'armed', 'unconfirmed')
EVIDENCE_RESULTS = ('verified', 'not_encrypting', 'restart_gap')
CLOCK_SET_MS = 1_483_228_800_000  # Same rule as telemetry: earlier pendant clocks were never set.
PUSH_SLACK_MS = 5_000  # A page must start this long after the push before plain audio counts against it.
# The pendant clock drifts while it is not connected, and a page started
# before this connection set the clock carries the old clock. Bound on that
# drift (generous: watch crystals are ~20 ppm), counted from the previous
# clock set this PC knows of.
DRIFT_PPM = 200
UNKNOWN_DRIFT_MS = 1_800_000  # No earlier clock set known: by clock alone, only pages this long after the push count.
# The firmware log line about storing the key is written right after the push.
LOG_BEFORE_MS = 5_000
LOG_AFTER_MS = 120_000
EVIDENCE_LOG_MARKERS = (b'Encryption setup successfully', b'Server public key stored successfully')
MAX_PUSHES = 16  # Recent pushes kept, so each copied page is judged against the push in force when it was recorded.


def _drift(elapsed_ms):
    return max(0, elapsed_ms) * DRIFT_PPM // 1_000_000


def _signed32(value):
    if not 0 <= value < 1 << 64:
        return None
    value &= 0xffffffff
    return value - (1 << 32) if value & 0x80000000 else value


def _page_order(push, prior_clock, at, page_index):
    """Where a page started relative to one push: 'before', 'after' or None (cannot tell).

    The pendant's flash page index orders pages exactly, whatever its clock
    did: ``pageIndex`` is the newest page a status reply reported just before
    the push, so pages up to it started before the push; two pages of margin
    cover a page being written around the push. Without it the page clock
    decides, and only when that connection set the clock: a page started
    before the clock was set may carry a clock that ran fast, so it counts as
    after the push only past the possible drift since the previous clock set.
    """
    index, clock = push.get('pageIndex'), push.get('pageClock')
    if index is not None and page_index is not None:
        if page_index <= index:
            return 'before'
        if page_index < index + 3:
            return None
        # Started after the push, so stamped from the clock that connection set.
        return None if clock is not None and at < clock - PUSH_SLACK_MS else 'after'
    if clock is None:
        return 'after' if at >= push['pushedAt'] else None
    if at < clock:
        return 'before'
    margin = PUSH_SLACK_MS + (_drift(clock - prior_clock) if prior_clock is not None else UNKNOWN_DRIFT_MS)
    return 'after' if at > clock + margin else None


def _log_text(top):
    """A page's firmware log text joined (a line may span chunks), with (start, chunk time offset) per piece."""
    text, starts = b'', []
    for number, wire, chunk in top:
        if number != 3 or wire != 2:
            continue
        chunk_fields = fields(chunk)
        offset = 0
        for cn, cw, value in chunk_fields:
            if cn == 1 and cw == 0:
                signed = _signed32(value)
                offset = signed if signed is not None and abs(signed) <= 86_400_000 else 0
                break
        for cn, cw, content in chunk_fields:
            if cn == 10 and cw == 2:
                line = next((v for n, w, v in fields(content) if n == 1 and w == 2), b'')
                if line:
                    starts.append((len(text), offset))
                    text += line
    return text, starts


def page_evidence(raw_page, pushes, current, page_index=None):
    """Judge one copied FlashPage against the recent key pushes (see KeyStore.evidence_watch).

    ``pushes`` lists them oldest first, each marked ``current`` when it pushed
    the current key; ``current`` is a Keyring holding only that key;
    ``page_index`` is the page's flash index. A page is judged against the
    push in force when it started (the newest push it started after), so a
    page recorded while the pendant was away is judged against the push of an
    earlier connection, not the one just made. Returns an evidence dict naming
    that push (``pushedAt``), or None (nothing learned):

    * audio that decrypts with the current key: 'verified' (source 'audio');
    * the firmware log line about storing the key, timed by the page clock
      plus its chunk's time offset and matched to the nearest push, which
      must be of the current key: 'verified' (source 'log');
    * plain audio in the same boot as the push in force: 'not_encrypting';
    * plain audio on a page whose boot began after that push: the pendant
      restarted and forgot the key, the documented 'restart_gap'.

    Plain audio is judged only when the pendant clock was set on the pushing
    connection and the page carries its boot uptime, and never when the push
    in force or the boot cannot be told apart. Never raises.
    """
    try:
        top = fields(raw_page)
        at = uptime = None
        for number, wire, value in top:
            if number == 1 and wire == 0 and at is None:
                at = value
            elif number == 2 and wire == 0 and uptime is None:
                uptime = value
        if at is None or not CLOCK_SET_MS <= at < (1 << 53) or not pushes:
            return None
        if uptime is not None and not 0 <= uptime <= at:
            uptime = None
        if type(page_index) is not int or page_index < 0:
            page_index = None
        boot = at - uptime if uptime is not None else None

        def found(push, result, source, **extra):
            return {'result': result, 'at': _now(), 'pageClock': at, 'pushedAt': push['pushedAt'], 'source': source, **extra}

        plain = ours = False
        for number, wire, chunk in top:
            if number != 3 or wire != 2:
                continue
            for cn, cw, content in fields(chunk):
                if cn == 2 and cw == 2:
                    for an, aw, audio in fields(content):
                        if an == 13 and aw == 2 and not ours and current:
                            packets = current.decrypt(audio)
                            ours = packets is not None and all(10 <= len(x) <= 200 and x[0] in OPUS_TOC for x in packets)
                        elif an in (4, 5) and aw == 2 and audio:
                            plain = True

        in_force = None
        for i in range(len(pushes) - 1, -1, -1):
            prior = next((q['pageClock'] for q in reversed(pushes[:i]) if q.get('pageClock') is not None), None)
            order = _page_order(pushes[i], prior, at, page_index)
            if order == 'after':
                in_force = pushes[i]
                break
            if order != 'before':
                break  # Around a push: which push was in force cannot be told.
        if in_force is not None and in_force.get('current') and (plain or ours):
            clock = in_force.get('pageClock')
            restarted = same_boot = False
            if clock is not None and boot is not None:
                margin = PUSH_SLACK_MS + _drift(at - clock)
                restarted, same_boot = boot > clock + margin, boot < clock - margin
            if plain and restarted:
                return found(in_force, 'restart_gap', 'audio', restartAt=boot)
            if plain and same_boot:
                return found(in_force, 'not_encrypting', 'audio')
            if ours and not plain and not restarted:
                return found(in_force, 'verified', 'audio')

        clocked = [q for q in pushes if q.get('pageClock') is not None]
        if clocked:
            text, starts = _log_text(top)
            for marker in EVIDENCE_LOG_MARKERS:
                position = text.find(marker)
                while position >= 0:
                    line_at = at + next((o for start, o in reversed(starts) if start <= position), 0)
                    near = [q for q in clocked if q['pageClock'] - LOG_BEFORE_MS <= line_at <= q['pageClock'] + LOG_AFTER_MS]
                    push = min(near, key=lambda q: abs(line_at - q['pageClock'])) if near else None
                    # A boot that began after the push cannot hold the log of that push.
                    if push is not None and push.get('current') and not (boot is not None and boot > push['pageClock'] + PUSH_SLACK_MS):
                        return found(push, 'verified', 'log')
                    position = text.find(marker, position + 1)
        return None
    except Exception:
        return None


def merge_evidence(old, new):
    """The most telling evidence for one push: plain audio in the same boot always stays; otherwise the newest page wins."""
    if new is None:
        return old
    if old is None:
        return new
    if old['result'] == 'not_encrypting':
        return old
    if new['result'] == 'not_encrypting' or new['pageClock'] >= old['pageClock']:
        return new
    return old


def valid_evidence(value):
    return (isinstance(value, dict) and value.get('result') in EVIDENCE_RESULTS
            and all(type(value.get(k)) is int for k in ('at', 'pageClock', 'pushedAt')))


def _valid_push(push):
    return (isinstance(push, dict) and type(push.get('pushedAt')) is int
            and all(push.get(k) is None or type(push.get(k)) is int for k in ('pageClock', 'pageIndex'))
            and (push.get('keyId') is None or isinstance(push.get('keyId'), str)))


def shown_evidence(pushes):
    """What the user is told: plain audio after a push stays until a later push is verified; otherwise the newest push's evidence."""
    judged = [p for p in pushes if valid_evidence(p.get('evidence'))]
    warned = [p for p in judged if p['evidence']['result'] == 'not_encrypting']
    if warned and not any(q['pushedAt'] > warned[-1]['pushedAt'] and q['evidence']['result'] == 'verified' for q in judged):
        return warned[-1]
    return judged[-1] if judged else None


class KeyStore:
    """Persistent, vault-encrypted pendant key state. Never exposes private keys except recovery_keys()."""

    def __init__(self, store):
        self.store = store
        self.path = store.directory / KEYS_FILE
        self.pending = None  # Prepared key awaiting the user's recovery confirmation; memory only.
        self.state = self._empty()
        self.load_error = False
        self.load()

    @staticmethod
    def _empty():
        return {'version': 1, 'enabled': False, 'current': None, 'history': [],
                'enabledAt': None, 'deviceKeyChanged': None, 'lastArm': None}

    @staticmethod
    def _valid_entry(entry):
        if not isinstance(entry, dict) or set(entry) != {'id', 'private', 'device', 'createdAt', 'boundAt'}:
            return False
        private = _unb64(entry['private'])
        if key_id(private) != entry['id']:
            return False
        if entry['device'] is not None and not valid_device_key(_unb64(entry['device'])):
            return False
        return all(entry[k] is None or type(entry[k]) is int for k in ('createdAt', 'boundAt'))

    def load(self):
        if not self.path.exists():
            return
        from storage import aes
        try:
            data = self.path.read_bytes()
            if not data.startswith(KEYS_MAGIC) or len(data) < len(KEYS_MAGIC) + 28:
                raise ValueError()
            body = aes(self.store.key).decrypt(data[len(KEYS_MAGIC):len(KEYS_MAGIC) + 12],
                                               data[len(KEYS_MAGIC) + 12:], KEYS_AAD)
            state = json.loads(body)
            if not isinstance(state, dict) or state.get('version') != 1 or set(state) != set(self._empty()):
                raise ValueError()
            if state['current'] is not None and not self._valid_entry(state['current']):
                raise ValueError()
            if not isinstance(state['history'], list) or len(state['history']) > MAX_KEYS or not all(self._valid_entry(e) for e in state['history']):
                raise ValueError()
            if type(state['enabled']) is not bool:
                raise ValueError()
            self.state = state
        except Exception:
            # Never overwrite an unreadable key file: it may be the only copy of a key.
            self.load_error = True

    def save(self):
        if self.load_error:
            raise ValueError('The pendant key file could not be read; it was left untouched')
        from storage import aes, fsync_directory
        nonce = os.urandom(12)
        body = json.dumps(self.state, separators=(',', ':'), sort_keys=True).encode()
        blob = KEYS_MAGIC + nonce + aes(self.store.key).encrypt(nonce, body, KEYS_AAD)
        temp = self.path.with_suffix('.enc.tmp')
        with temp.open('wb') as file:
            file.write(blob)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temp, self.path)
        fsync_directory(self.store.directory)

    # -- key entries -------------------------------------------------------
    def entries(self):
        current = self.state['current']
        return ([current] if current else []) + list(self.state['history'])

    def _install(self, private, device=None):
        """Make ``private`` the current key; the previous current key joins the history."""
        kid = key_id(private)
        existing = next((e for e in self.entries() if e['id'] == kid), None)
        history = [e for e in self.entries() if e['id'] != kid]
        if len(history) >= MAX_KEYS:
            raise ValueError('The pendant key history is full')
        entry = existing or {'id': kid, 'private': _b64(private), 'device': None, 'createdAt': _now(), 'boundAt': None}
        if device is not None and entry['device'] is None:
            entry = {**entry, 'device': _b64(device), 'boundAt': _now()}
        self.state['current'] = entry
        self.state['history'] = history

    def _bind_unbound(self, device):
        """Bind every key not yet tied to a pendant (current and history) to ``device``.

        A key restored or created while no pendant was connected is unbound;
        pages the pendant encrypted under it can only be authenticated by
        release proof, duplicate checks and crash recovery (which load the
        keyring without a device) once it is bound. Returns True when changed.
        """
        changed = False
        now = _now()
        stamp = lambda e: {**e, 'device': _b64(device), 'boundAt': now}
        if self.state['current'] is not None and self.state['current']['device'] is None:
            self.state['current'] = stamp(self.state['current'])
            changed = True
        history = []
        for entry in self.state['history']:
            if entry['device'] is None:
                entry = stamp(entry)
                changed = True
            history.append(entry)
        self.state['history'] = history
        return changed

    def keyring(self, device=None):
        """AES keys for every stored key bound to a pendant (or to ``device`` when unbound)."""
        keys = []
        for entry in self.entries():
            bound = _unb64(entry['device']) if entry['device'] else device
            if bound is None:
                continue
            try:
                keys.append(derive_aes_key(_unb64(entry['private']), bound))
            except Exception:
                continue
        return Keyring(keys)

    # -- user flows ---------------------------------------------------------
    def prepare(self):
        private = generate_private()
        recovery = encode_recovery(private)
        self.pending = {'private': private, 'token': os.urandom(16).hex(), 'recovery': recovery}
        return {'recoveryKey': recovery, 'token': self.pending['token'],
                'groups': len(recovery.split('-'))}

    def confirm(self, token, typed_group, device=None):
        pending = self.pending
        if pending is None or not isinstance(token, str) or not hmac.compare_digest(token, pending['token']):
            raise ValueError('Start again: the recovery key shown is no longer current')
        try:
            typed = normalize_recovery(typed_group)
        except RecoveryKeyError:
            typed = ''
        if not hmac.compare_digest(typed, last_group(pending['recovery'])):
            raise ValueError('The last group does not match the recovery key shown')
        self._install(pending['private'], device)
        self.state.update({'enabled': True, 'enabledAt': _now(), 'deviceKeyChanged': None, 'lastArm': None})
        self.save()
        self.pending = None

    def resume(self, device=None):
        """Turn protection back on with the current key (no new key, same recovery key)."""
        if self.load_error:
            raise ValueError('The pendant key file could not be read; it was left untouched')
        current = self.state['current']
        if current is None:
            raise ValueError('No pendant key has been created on this PC')
        self.pending = None
        if device is not None and (current['device'] is None or _unb64(current['device']) == bytes(device)):
            self._bind_unbound(device)
        self.state.update({'enabled': True, 'enabledAt': _now(), 'lastArm': None})
        self.save()

    def disable(self):
        self.pending = None
        self.state['enabled'] = False
        self.save()

    def restore(self, text, device=None):
        private = decode_recovery(text)
        if self.load_error:
            # Keep the unreadable file (it may hold other keys) under a new
            # name, never overwritten or deleted, and start from the recovery key.
            aside = self.path.with_name(KEYS_FILE + '.unreadable-' + str(_now()))
            os.replace(self.path, aside)
            self.state, self.load_error = self._empty(), False
        self._install(private, None)
        current = self.state['current']
        if current['device'] is not None and device is not None and _unb64(current['device']) != bytes(device):
            # A restored key belongs to one pendant generation; a different
            # pendant key means it was reset and needs a new key.
            self.state['deviceKeyChanged'] = _now()
        elif device is not None:
            self._bind_unbound(device)
            self.state['deviceKeyChanged'] = None
        self.state.update({'enabled': True, 'enabledAt': _now(), 'lastArm': None})
        self.pending = None
        self.save()

    def enrolled(self):
        """True once this PC has ever saved a pendant key file (readable or set aside as unreadable)."""
        return self.path.exists() or any(self.path.parent.glob(KEYS_FILE + '.unreadable-*'))

    def recovery_keys(self):
        return [{'recoveryKey': encode_recovery(_unb64(e['private'])), 'createdAt': e['createdAt'],
                 'current': i == 0 and self.state['current'] is not None}
                for i, e in enumerate(self.entries())]

    # -- connection --------------------------------------------------------
    def bind(self, device):
        """Bind the current key to the pendant: 'bound', 'match', 'switched' or 'changed'."""
        current = self.state['current']
        if current is None:
            raise ValueError('No pendant key')
        if current['device'] is None:
            self._bind_unbound(device)
            self.state['deviceKeyChanged'] = None
            self.save()
            return 'bound'
        if _unb64(current['device']) == bytes(device):
            changed = self._bind_unbound(device)
            if self.state['deviceKeyChanged'] is not None:
                # The bound pendant is back (the other key was a second pendant
                # or a one-off report): no new key is needed.
                self.state['deviceKeyChanged'] = None
                changed = True
            if changed:
                self.save()
            return 'match'
        known = next((e for e in self.state['history'] if e['device'] and _unb64(e['device']) == bytes(device)), None)
        if known is not None:
            # A key this PC already holds (and whose recovery key the user
            # confirmed) is bound to this pendant: use it again, keeping the
            # other key in the history.
            self._install(_unb64(known['private']))
            self._bind_unbound(device)
            self.state['deviceKeyChanged'] = None
            self.save()
            return 'switched'
        if self.state['deviceKeyChanged'] is None:
            self.state['deviceKeyChanged'] = _now()
            self.save()
        return 'changed'

    def adopt(self, device):
        """Bind keys restored while disconnected to the connected pendant, whether or not protection is on.

        Only when the current key is unbound or already bound to ``device``
        (a different pendant key is left to ``bind``, which reports it). Never
        changes whether protection is on. Returns True when the file changed.
        """
        current = self.state['current']
        if current is None or self.load_error or not self.path.exists() or not valid_device_key(bytes(device)):
            return False
        if current['device'] is not None and _unb64(current['device']) != bytes(device):
            return False
        if not self._bind_unbound(device):
            return False
        self.save()
        return True

    def server_public(self):
        return public_bytes(_unb64(self.state['current']['private']))

    def current_keyring(self, device=None):
        """A Keyring with only the current key (the one pushed to the pendant)."""
        current = self.state['current']
        bound = _unb64(current['device']) if current and current['device'] else device
        if current is None or bound is None:
            return Keyring()
        try:
            return Keyring([derive_aes_key(_unb64(current['private']), bound)])
        except Exception:
            return Keyring()

    def _pushes(self):
        """Recent key pushes, oldest first (kept inside lastArm, so the key file schema is unchanged)."""
        arm = self.state['lastArm']
        if not isinstance(arm, dict):
            return []
        pushes = arm.get('pushes')
        if isinstance(pushes, list):
            return [dict(p) for p in pushes if _valid_push(p)]
        if type(arm.get('pushedAt')) is int:  # A single push recorded by the previous version.
            legacy = {'pushedAt': arm['pushedAt'], 'pageClock': arm.get('pageClock') if type(arm.get('pageClock')) is int else None,
                      'pageIndex': None, 'keyId': arm.get('keyId') if isinstance(arm.get('keyId'), str) else None}
            evidence = arm.get('evidence')
            if isinstance(evidence, dict) and 'pushedAt' not in evidence:
                evidence = {**evidence, 'pushedAt': arm['pushedAt']}
            if valid_evidence(evidence):
                legacy['evidence'] = evidence
            return [legacy]
        return []

    def _set_arm(self, arm, pushes):
        shown = shown_evidence(self._current_pushes(pushes))
        while len(pushes) > MAX_PUSHES:
            # The oldest go first, except the push whose warning is still shown.
            pushes.remove(next(p for p in pushes if p is not shown))
        self.state['lastArm'] = {**arm, 'pushes': pushes}

    def _current_pushes(self, pushes):
        current = self.state['current']
        return [p for p in pushes if current is not None and p.get('keyId') == current['id']]

    def note_arm(self, result, pushed_at=None, page_clock=None, page_index=None):
        """Record a push attempt; ``pushed_at`` (wall ms) when SetServerPublicKey was written.

        Only a write that went out ('sent', 'armed', 'unconfirmed') is a push:
        it joins the recent pushes with ``page_clock``, the pendant clock at the
        push when this connection set it (pages are stamped from it), and
        ``page_index``, the newest flash page just before it. Earlier pushes and
        their evidence are kept: pages recorded while the pendant was away are
        judged against the push in force then.
        """
        if result not in ARM_RESULTS:
            raise ValueError('Invalid arm result')
        if pushed_at is not None and result not in PUSHED_RESULTS:
            raise ValueError('Only a key write that went out is a push')
        arm = {'at': _now(), 'result': result}
        pushes = self._pushes()
        if pushed_at is not None:
            push = {'pushedAt': int(pushed_at), 'pageClock': None if page_clock is None else int(page_clock),
                    'pageIndex': None if page_index is None else int(page_index),
                    'keyId': self.state['current']['id'] if self.state['current'] else None}
            arm.update({'pushedAt': push['pushedAt'], 'pageClock': push['pageClock']})
            pushes.append(push)
        self._set_arm(arm, pushes)
        self.save()

    def evidence_watch(self):
        """The recent pushes copied pages are judged against (see page_evidence), oldest first, or None."""
        current = self.state['current']
        if self.load_error or not self.state['enabled'] or current is None:
            return None
        pushes = [{'pushedAt': p['pushedAt'], 'pageClock': p['pageClock'], 'pageIndex': p.get('pageIndex'),
                   'current': p.get('keyId') == current['id']} for p in self._pushes()]
        pushes.sort(key=lambda p: p['pushedAt'])
        return pushes if any(p['current'] for p in pushes) else None

    def note_evidence(self, evidence):
        """Merge evidence (pushedAt -> evidence) into the pushes it is about; True when the saved status changed."""
        if self.load_error or not isinstance(evidence, dict):
            return False
        pushes = self._pushes()
        changed = False
        for push in self._current_pushes(pushes):
            new = evidence.get(push['pushedAt'])
            if not valid_evidence(new) or new['pushedAt'] != push['pushedAt']:
                continue
            old = push.get('evidence') if valid_evidence(push.get('evidence')) else None
            merged = merge_evidence(old, new)
            if merged != old:
                push['evidence'] = merged
                changed = True
        if not changed:
            return False
        self._set_arm({k: v for k, v in self.state['lastArm'].items() if k not in ('pushes', 'evidence', 'keyId')}, pushes)
        self.save()
        return True

    def status(self):
        current = self.state['current']
        arm = self.state['lastArm'] if isinstance(self.state['lastArm'], dict) else None
        shown = shown_evidence(self._current_pushes(self._pushes())) if arm and current else None
        return {'enabled': bool(self.state['enabled'] and current), 'hasKey': current is not None,
                'keyCount': len(self.entries()), 'bound': bool(current and current['device']),
                'enabledAt': self.state['enabledAt'], 'deviceKeyChanged': self.state['deviceKeyChanged'],
                'lastArm': {k: arm[k] for k in ('at', 'result', 'pushedAt', 'pageClock') if k in arm} if arm else None,
                'lastEvidence': dict(shown['evidence']) if shown else None,
                'unreadable': self.load_error, 'pending': self.pending is not None}


def load_keyring(store, device=None):
    """Keyring from the store's key file; empty (never an error) when absent or unreadable."""
    try:
        return KeyStore(store).keyring(device)
    except Exception:
        return Keyring()
