"""Bounded stored sync and generation-bound, explicitly requested release proofs."""
import hashlib
import base64
from collections import OrderedDict
import io
import json
import os
import sys
import wave

from protocol import ProtocolError, fields, bytes_field, Reassembler
from storage import StorageError, aes, fsync_directory, session_id, MAX_JOURNAL_BYTES

MAX_PAGES = 100_000
MAX_SOURCE_CACHE_BYTES = 32 * 1024 * 1024
MAX_SOURCE_CACHE_PARTS = 4
UINT32_MAX = 0xffffffff
INDEX_MAGIC = b'PLOCS1'
INDEX_AAD = b'pendant-local:stored-sync-index:v1'
RELEASE_MAGIC = b'PLOCR1'
RELEASE_AAD = b'pendant-local:stored-sync-release:v1'


def one(fields_, number, wire=None, required=False):
    found = [(w, v) for n, w, v in fields_ if n == number]
    if len(found) > 1 or (required and len(found) != 1) or (found and wire is not None and found[0][0] != wire):
        raise ProtocolError('Missing, duplicate or mistyped stored-sync field')
    return found[0][1] if found else None


def uint(fields_, number, required=True):
    value = one(fields_, number, 0, required)
    if value is None or value > UINT32_MAX:
        raise ProtocolError('Invalid stored-sync integer')
    return value


def parse_status(payload):
    top = fields(payload)
    device_fields = fields(one(top, 5, 2, True))
    state = fields(one(device_fields, 5, 2, True))
    full = one(device_fields, 8, 0) == 1
    values = []
    for n in range(1, 6):
        value = one(state, n, 0, required=not full)
        value = 0 if value is None else value
        if value > UINT32_MAX:
            raise ProtocolError('Invalid stored-sync integer')
        values.append(value)
    oldest, newest, current, free, total = values
    if total == 0 or free > total:
        raise ProtocolError('Invalid storage capacity status')
    if oldest == newest == 0 and total > 0 and free == total:
        return {'empty': True, 'oldest': 0, 'newest': 0, 'session': current,
                'free': free, 'total': total, 'expected': 0}
    if newest < oldest:
        raise ProtocolError('Invalid inclusive stored-page range')
    expected = newest - oldest + 1
    return {'empty': False, 'oldest': oldest, 'newest': newest, 'session': current,
            'free': free, 'total': total, 'expected': expected}


def parse_time_response(payload, request_id):
    """Parse PendantAllMsg.set_current_time_response (field 3) for a fresh SetCurrentTime.

    SetCurrentTimeResponse = {1 rtc_sync_relative_timestamp uint64,
    2 invalid_rtc_reset_count uint32, 3 rtc_sync_session_number uint32}
    (Limitless app v2.1.11 descriptors). The echoed request id (field 6) must
    match when present; some firmware may omit it for this reply.
    """
    top = fields(payload)
    body = one(top, 3, 2, True)
    echoed = one(top, 6, 2)
    if echoed is not None:
        response = fields(echoed)
        if one(response, 1, 0) not in (None, request_id):
            raise ProtocolError('Clock response did not match the fresh request')
        # As parse_device_info: a reported error category means the pendant
        # rejected SetCurrentTime, so the clock must not be reported as set.
        error = one(response, 2, 2)
        if error is not None:
            error_fields = fields(error)
            message = one(error_fields, 2, 2)
            if message is not None:
                message.decode('utf-8', errors='strict')
            if one(error_fields, 1, 0) not in (None, 0):
                raise ProtocolError('Clock set request failed')
    values = fields(body)
    resets = one(values, 2, 0)
    session = one(values, 3, 0)
    if (resets or 0) > UINT32_MAX or (session or 0) > UINT32_MAX:
        raise ProtocolError('Invalid clock response integer')
    return {'invalidRtcResets': resets or 0, 'rtcSyncSession': session or 0,
            'rtcSyncRelative': one(values, 1, 0) or 0}


def parse_device_info(payload, request_id):
    """Require explicit identity and generation, never protobuf default values."""
    top = fields(payload)
    if [n for n, _, _ in top if n in (1, 2, 3, 4, 5, 7, 8, 9, 10)] != [1]:
        raise ProtocolError('Device information response had conflicting content')
    info = fields(one(top, 1, 2, True))
    # A fresh matching command response is mandatory, not an unsolicited cache.
    response = fields(one(top, 6, 2, True))
    if one(response, 1, 0, True) != request_id:
        raise ProtocolError('Device information response did not match the fresh request')
    error = one(response, 2, 2)
    if error is not None:
        error_fields = fields(error)
        category = one(error_fields, 1, 0)
        message = one(error_fields, 2, 2)
        if message is not None:
            message.decode('utf-8', errors='strict')
        if category not in (None, 0):
            raise ProtocolError('Device information request failed')
    wires = {1: 0, 2: 2, 3: 2, 4: 0, 5: 0, 6: 0, 7: 2, 8: 2,
             9: 2, 10: 0, 11: 0, 12: 0, 13: 2, 14: 2, 15: 2, 16: 0}
    for n, wire in wires.items():
        value = one(info, n, wire)
        if value is None:
            continue
        if n in (2, 3):
            value.decode('utf-8', errors='strict')
        elif n in (4, 6, 16) and value > UINT32_MAX:
            raise ProtocolError('Invalid device generation integer')
        elif n == 13:
            nested = fields(value)
            for k in range(1, 11):
                v = one(nested, k, 0)
                if v is not None and v > (3 if k == 5 else 1):
                    raise ProtocolError('Invalid debug feature field')
        elif n == 14:
            # Validate every nested field encoding, including optional status
            # containers; no absent storage fields become release defaults.
            nested = fields(value)
            for k, w in {1: 2, 2: 2, 3: 2, 4: 0, 5: 2, 6: 0, 7: 2, 8: 0, 9: 2}.items():
                v = one(nested, k, w)
                if v is not None and w == 2:
                    fields(v)
    generation = {'deviceId': one(info, 1, 0, True),
                  'storageInstance': one(info, 5, 0, True),
                  'storageRun': uint(info, 6), 'factoryResetId': uint(info, 16)}
    validate_generation(generation)
    return generation


def device_audio_key(payload):
    """DeviceInfo field 15 device_audio_encryption_pub_key, or None when absent/unprovisioned.

    Call only on a payload parse_device_info already accepted. Only a valid
    65-byte uncompressed P-256 point is returned; zeros or junk mean the
    pendant cannot encrypt to a key from this PC.
    """
    from pendant_crypto import valid_device_key
    try:
        value = one(fields(one(fields(payload), 1, 2, True)), 15, 2)
    except ProtocolError:
        return None
    return bytes(value) if value is not None and valid_device_key(value) else None


def parse_ack(payload, request_id):
    """Accept only PendantAllMsg.response_data echoing ``request_id`` with no error category."""
    top = fields(payload)
    if any(n in (1, 2, 3, 4, 5, 7, 8, 9, 10) for n, _, _ in top):
        raise ProtocolError('Not a bare command acknowledgement')
    response = fields(one(top, 6, 2, True))
    if one(response, 1, 0, True) != request_id:
        raise ProtocolError('Acknowledgement did not match the request')
    error = one(response, 2, 2)
    if error is not None and one(fields(error), 1, 0) not in (None, 0):
        raise ProtocolError('The pendant rejected the command')
    return {'acknowledged': True}


def validate_generation(generation):
    if not isinstance(generation, dict) or set(generation) != {'deviceId', 'storageInstance', 'storageRun', 'factoryResetId'}:
        raise ProtocolError('Missing device storage generation identity')
    for key, value in generation.items():
        limit = (1 << 64) - 1 if key in ('deviceId', 'storageInstance') else UINT32_MAX
        if type(value) is not int or not 0 <= value <= limit:
            raise ProtocolError('Invalid device storage generation identity')
    if not generation['deviceId']:
        raise ProtocolError('Missing nonzero device identity')
    return generation


def generation_binding(generation):
    validate_generation(generation)
    return hashlib.sha256(json.dumps(generation, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


MAX_RESTART_RUNS = 256  # earlier storage runs searched for pages copied before a pendant restart


def device_hash_for(generation, address_hash):
    """The copy namespace of one pendant storage generation at one Bluetooth address."""
    return hashlib.sha256((generation_binding(generation) + ':' + address_hash).encode()).hexdigest()


def restart_namespaces(generation, address_hash):
    """``[(device_hash, generation)]`` of this pendant's earlier storage runs, newest first.

    A pendant restart (ResetDevice, a flat battery) only bumps ``storageRun``:
    the same ``deviceId``, ``storageInstance`` and ``factoryResetId`` mean the
    same flash with the same pages. A page copied before the restart is still
    the same page, so copy dedup and release proof may use it, but only when it
    matches byte for byte (``page_identity`` binds session, run, page index and
    the raw page hash). A cleared storage or a factory reset changes the other
    fields and never matches. Without a real Bluetooth address there is no
    namespace to share.
    """
    if not generation or not address_hash:
        return []
    validate_generation(generation)
    current = generation['storageRun']
    return [(device_hash_for(alt, address_hash), alt)
            for alt in ({**generation, 'storageRun': run}
                        for run in range(current - 1, max(-1, current - 1 - MAX_RESTART_RUNS), -1))]


def validate_generation_record(record):
    return (isinstance(record, dict) and set(record) == {'kind', 'version', 'generation', 'binding', 'deviceHash'}
            and record['kind'] == 'sync_generation' and record['version'] == 1
            and generation_binding(record['generation']) == record['binding']
            and is_hash(record['deviceHash']))


def is_hash(value):
    return isinstance(value, str) and len(value) == 64 and all(c in '0123456789abcdef' for c in value)


def storage_buffers(payload):
    """Yield validated (session, run, page_index, raw_page, io_error)."""
    for number, wire, raw in fields(payload):
        if number != 2 or wire != 2:
            continue
        vals = fields(raw)
        page = one(vals, 6, 2, True)
        if not page:
            raise ProtocolError('Empty stored flash page')
        yield (uint(vals, 2), uint(vals, 3), uint(vals, 5), page,
               uint(vals, 7, False) if one(vals, 7, 0, False) is not None else 0)


def page_clock(raw_page):
    """Return (absolute_timestamp_ms, boot_uptime_ms) from a FlashPage; either may be None.

    FlashPage field 1 is the pendant's wall clock in Unix epoch milliseconds and
    field 2 its uptime since boot (Limitless app v2.1.11 descriptors). Values
    are reported as found; callers decide whether the clock is plausible.
    """
    at = uptime = None
    for number, wire, value in fields(raw_page):
        if number == 1 and wire == 0 and at is None:
            at = value
        elif number == 2 and wire == 0 and uptime is None:
            uptime = value
    return at, uptime


def page_audio_and_encrypted(raw_page, keyring=None, damage=None):
    """Return (opus_frames, unreadable_encrypted) for a stored FlashPage.

    Plaintext packets must pass the strict Opus checks. An encrypted chunk
    (PendantAudioData field 13) is decrypted only with a key from ``keyring``
    (this PC's opt-in pendant keys, see pendant_crypto); every decrypted packet
    must pass the same Opus checks. If any encrypted chunk cannot be
    authenticated with a known key, or decrypts to anything but well-formed
    Opus packets, the whole page is ([], True): unreadable, never guessed.

    One exception: pendant-side damage. Once one encrypted chunk on a page
    authenticates with a key on this PC, the key is proven for that page, so
    any other encrypted chunk that fails authentication, and any authenticated
    chunk whose plaintext is not well-formed Opus (bad packet offsets, a
    wrong frame count, non-Opus bytes), was damaged on the pendant and can
    never be read by any key. Seen on a real pendant: a page with one of six
    chunks failing authentication, read identically three times; two pages at
    a recording-session boundary (an authenticated chunk ending in an empty
    packet; an authenticated chunk of non-Opus bytes), each read identically
    nine times while they blocked every release. Such chunks are
    skipped, the page's good audio is kept, and the page counts as read; its
    exact bytes stay in the copy's source. ``damage`` (a list), when given,
    receives the number of chunks skipped. A page where no encrypted chunk
    authenticates is a missing key, never damage: ([], True) as before.
    """
    from protocol import OPUS_TOC
    frames = []
    encrypted = False
    unreadable = False
    authenticated = damaged = 0
    def playable(packet):
        return 10 <= len(packet) <= 200 and packet[0] in OPUS_TOC
    def open_chunk(envelope):
        # ('ok', packets) | ('malformed', None): authenticated, unusable | ('locked', None)
        if not keyring:
            return 'locked', None
        opener = getattr(keyring, 'open', None)
        if opener is not None:
            return opener(envelope)
        packets = keyring.decrypt(envelope)
        return ('locked', None) if packets is None else ('ok', packets)
    for n, w, chunk in fields(raw_page):
        if n != 3 or w != 2:
            continue
        chunk_fields = fields(chunk)
        one(chunk_fields, 2, 2)
        for cn, cw, content in chunk_fields:
            if cn != 2 or cw != 2:
                continue
            audio_fields = fields(content)
            plain = decrypted = 0
            state = None  # None (no encrypted audio), 'ok', 'locked' or 'malformed'
            chunk_frames = []
            for key in range(1, 14):
                one(audio_fields, key, 2 if key in (1, 2, 3, 4, 5, 6, 7, 13) else 0)
            for an, aw, audio in audio_fields:
                if an == 13 and aw == 2:
                    fields(audio)  # Validate the encrypted envelope before any key is tried.
                    encrypted = True
                    state, packets = open_chunk(audio)
                    if state == 'ok' and not all(playable(p) for p in packets):
                        state = 'malformed'
                    if state == 'ok':
                        chunk_frames.extend(packets)
                        decrypted += len(packets)
                elif aw == 2 and audio:
                    # Unlike the live parser, release proof must never skip an
                    # unsupported neighbor and call the rest a complete page.
                    if an not in (4, 5) or not playable(audio):
                        raise ProtocolError('Stored page contains an unsupported audio packet')
                    chunk_frames.append(audio)
                    plain += 1
            declared = one(audio_fields, 11, 0)
            if declared is not None:
                if state is not None:
                    # Decrypted packets that disagree with the page are never trusted.
                    if state == 'ok' and declared != plain + decrypted:
                        state = 'malformed'
                elif declared != plain:
                    raise ProtocolError('Stored page frame count does not match fully parsed packets')
            if state in ('ok', 'malformed'):
                authenticated += 1
            if state is None or state == 'ok':
                frames.extend(chunk_frames)
            elif plain:
                unreadable = True  # never split a chunk that mixes plain and unusable encrypted audio
            else:
                damaged += 1  # skipped below if a chunk on this page proves the key
    if encrypted and (unreadable or not authenticated):
        return [], True  # no chunk authenticated: a missing key, not damage
    if damaged and damage is not None:
        damage.append(damaged)
    return frames, False


# Chunk fields that carry pendant status, never audio (the pendant's Chunk
# message): button, wifi, ble, battery, usb, imu,
# recording, log output, runtime, storage and cpu status. Field 1 is the chunk's
# time offset; field 2 (audio_data) is deliberately absent.
STATUS_CHUNK_FIELDS = frozenset((3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13))


# PendantAudioData fields that describe a recording but carry no audio:
# did_start_recording (8), did_stop_recording (9), codec_type (10),
# num_frames (11, must be 0) and degree_of_arrival (12).
AUDIO_MARKER_FIELDS = frozenset((8, 9, 10, 11, 12))


def audio_marker_only(content):
    """True for a PendantAudioData that holds only marker fields: no audio, plain or encrypted."""
    try:
        values = fields(content)
    except ProtocolError:
        return False
    if not values:
        return False
    for number, wire, value in values:
        if number not in AUDIO_MARKER_FIELDS or wire != 0:
            return False
        if number == 11 and value != 0:
            return False
    return True


def page_status_only(raw_page):
    """True only for a FlashPage that holds status chunks and no audio chunk at all.

    Strict, like the release proof that relies on it: every top-level field must
    be the page clock (1, 2) or a chunk (3); every chunk may carry only its time
    offset and known status messages, each a well-formed protobuf; at least one
    chunk must exist; and the audio classifier must find neither plaintext nor
    encrypted audio. Anything unknown, malformed or audio-bearing is False, so
    such a page keeps blocking coverage and release exactly as before.
    """
    try:
        chunks = 0
        for number, wire, value in fields(raw_page):
            if number in (1, 2):
                if wire != 0:
                    return False
                continue
            if number != 3 or wire != 2:
                return False
            chunks += 1
            for cn, cw, content in fields(value):
                if cn == 1:
                    if cw != 0:
                        return False
                    continue
                if cn == 2 and cw == 2 and audio_marker_only(content):
                    continue  # a recording start/stop marker: an audio chunk with no audio data
                if cn not in STATUS_CHUNK_FIELDS or cw != 2:
                    return False
                fields(content)
        if not chunks:
            return False
        frames, encrypted = page_audio_and_encrypted(raw_page)
        return not frames and not encrypted
    except ProtocolError:
        return False


def page_identity(device_hash, session, run, page_index, raw_page):
    digest = hashlib.sha256(raw_page).hexdigest()
    return page_identity_from_digest(device_hash, session, run, page_index, digest), digest


def page_identity_from_digest(device_hash, session, run, page_index, digest):
    return hashlib.sha256((device_hash + ':' + str(session) + ':' + str(run) + ':' + str(page_index) + ':' + digest).encode()).hexdigest()


def source_raw_pages(records, device_hash, tolerate_gaps=False):
    """Replay a source journal into its complete stored pages.

    Strict by default: any lost or malformed notification rejects the source,
    as release proof requires. With ``tolerate_gaps`` (copy-time custody) the
    replay treats them exactly as the live copy did (``process_notification``
    and ``process_stored_message``): a fragment that never completed, or a
    notification or message that fails to parse, drops only that message and
    the parser state carries on. Every page that is returned is still
    reproduced byte-for-byte from the journal, and callers must still find
    each accepted ``sync_page`` among them.
    """
    parser = Reassembler()
    found = {}
    for record in records:
        if record.get('kind') == 'reassembly_checkpoint':
            parser.restore_checkpoint(record)
            continue
        if record.get('kind') != 'notification':
            continue
        try:
            payload = parser.push_record(record)
        except ProtocolError:
            if not tolerate_gaps:
                raise
            continue  # live copy: parser error, counted as a gap
        if payload is None:
            continue
        if not parser.last_ordered:
            # The live copy never journals pages from such a message, so none can be proved from it.
            if not tolerate_gaps:
                raise ProtocolError('Stored source has a message whose fragments arrived out of order')
            continue
        try:
            buffers = list(storage_buffers(payload))
        except ProtocolError:
            if not tolerate_gaps:
                raise
            continue  # live copy: unparsable stored message is skipped
        for session, run, page_index, raw_page, error in buffers:
            if error:
                continue
            identity, digest = page_identity(device_hash, session, run, page_index, raw_page)
            found[(identity, digest)] = (session, run, page_index, raw_page)
    parser.flush()
    if parser.gaps and not tolerate_gaps:
        raise StorageError('Stored source has notification gaps')
    return found


def verify_source_pages(records, device_hash, tolerate_gaps=False):
    found = source_raw_pages(records, device_hash, tolerate_gaps)
    expected = {(r['identity'], r['rawHash']) for r in records if r.get('kind') == 'sync_page'}
    return bool(expected) and expected.issubset(found)


def validate_wav(wav):
    with wave.open(io.BytesIO(wav), 'rb') as reader:
        if reader.getcomptype() != 'NONE' or reader.getnchannels() != 1 or reader.getsampwidth() != 2 or reader.getframerate() != 16000 or reader.getnframes() <= 0:
            raise StorageError('Stored audio is not a valid decoded WAVE')
        if len(reader.readframes(reader.getnframes())) != reader.getnframes() * 2:
            raise StorageError('Stored WAVE audio is truncated')


def atomic_encrypted(store, path, value, magic, aad):
    nonce = os.urandom(12)
    body = json.dumps(value, separators=(',', ':'), sort_keys=True, allow_nan=False).encode()
    blob = magic + nonce + aes(store.key).encrypt(nonce, body, aad)
    temp = path.with_suffix('.enc.tmp')
    with temp.open('wb') as file:
        file.write(blob)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temp, path)
    fsync_directory(store.directory)


def load_encrypted(store, path, magic, aad):
    data = path.read_bytes()
    if len(data) < len(magic) + 28 or not data.startswith(magic):
        raise StorageError('Invalid encrypted sync ledger')
    return json.loads(aes(store.key).decrypt(data[len(magic):len(magic)+12], data[len(magic)+12:], aad))


class EncryptedIndex:
    """Atomic AES-GCM index; legacy lists remain copy-only until a new proof."""
    def __init__(self, store, keyring=None):
        self.store = store
        # Pendant audio keys (opt-in encryption). Pages encrypted to a key this
        # PC no longer holds can never authenticate, so release is refused.
        if keyring is None:
            from pendant_crypto import load_keyring
            keyring = load_keyring(store)
        self.keyring = keyring
        self.path = store.directory / '.sync-index.enc'
        self.entries = []
        # Every page is proved on its own: a Bluetooth fragment lost elsewhere in
        # its source drops only that one message (never part of another), and
        # each page that does rebuild is checked byte for byte against the raw
        # hash recorded when it was copied, its journal record, and its audio in
        # the WAVE. Until 0.2.10 one lost fragment anywhere voided every page of
        # the source for release, so pages whose only copy had a gap could never
        # be freed from the pendant (they are never copied again). Torn or
        # changed journals and pages that never arrived still prove nothing.
        self.tolerate_gaps = True
        self.source_cache = OrderedDict()
        self.source_cache_bytes = 0
        # Sources that failed the strict replay; keyed like source_cache so a
        # changed file is checked again. Bounded and never a release input.
        self.strict_rejected = OrderedDict()
        self.by_identity = None
        self.by_identity_from = None
        self.load()

    def load(self):
        if not self.path.exists():
            return
        try:
            entries = load_encrypted(self.store, self.path, INDEX_MAGIC, INDEX_AAD)
            if not isinstance(entries, list) or len(entries) > MAX_PAGES * 10:
                raise ValueError()
            for x in entries:
                if not isinstance(x, dict) or set(x) != {'identity', 'rawHash', 'source', 'sourceHash'}:
                    raise ValueError()
                session_id(x['source'])
                if not all(is_hash(x[k]) for k in ('identity', 'rawHash', 'sourceHash')):
                    raise ValueError()
            self.entries = entries
        except Exception:
            self.entries = []

    def authenticated(self, entry, device_hash=None, generation=None, expected_page=None, also=()):
        """Prove ``entry`` from its source. ``also``: extra ``(device_hash, generation)``
        namespaces (earlier storage runs of the same pendant) the source may belong to.

        The source must name exactly one of the allowed namespaces in its own
        sync_generation record; its pages are then rebuilt under that namespace."""
        allowed = [(device_hash, generation), *also] if generation is not None else None
        try:
            sid = session_id(entry['source'])
            if self.store.path(sid, '.deleted').exists():
                return False
            source = self.store.path(sid, '.source')
            audio = self.store.path(sid)
            # A sealed audio-free part keeps its .source and has no WAVE. Only
            # status-only pages can ever be proved from such a source (below).
            has_audio = audio.exists()
            def fingerprint(path):
                if path == audio and not has_audio:
                    if audio.exists():
                        raise StorageError('Stored audio appeared during verification')
                    return None
                stat = path.stat()
                if path == source and stat.st_size > MAX_JOURNAL_BYTES:
                    raise StorageError('Stored source exceeds journal bound')
                return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            observed = (fingerprint(source), fingerprint(audio))
            key = (sid, entry['sourceHash'], self.tolerate_gaps, observed,
                   tuple((h, generation_binding(g)) for h, g in allowed) if allowed is not None else device_hash)
            if key in self.strict_rejected:
                return False
            item = self.source_cache.get(key)
            cached = item[0] if item is not None else None
            if item is not None:
                self.source_cache.move_to_end(key)
            if cached is None:
                if has_audio:
                    wav = self.store.read_audio(sid)
                    validate_wav(wav)
                else:
                    wav = None
                    if self.store.path(sid, '.journal').exists():
                        return False  # Still being written; never proof.
                if hashlib.sha256(source.read_bytes()).hexdigest() != entry['sourceHash']:
                    return False
                records, torn = self.store.records_path(source)
                if torn:
                    return False
                gens = [r for r in records if r.get('kind') == 'sync_generation']
                if allowed is not None:
                    if len(gens) != 1 or not validate_generation_record(gens[0]):
                        return False
                    if not any(gens[0]['deviceHash'] == h and gens[0]['generation'] == g for h, g in allowed):
                        return False
                    device_hash = gens[0]['deviceHash']
                binding_hash = device_hash
                if binding_hash is None:
                    if len(gens) != 1 or not validate_generation_record(gens[0]):
                        return False
                    binding_hash = gens[0]['deviceHash']
                try:
                    raw = source_raw_pages(records, binding_hash, self.tolerate_gaps)
                except (ProtocolError, StorageError):
                    if not self.tolerate_gaps:
                        self.strict_rejected[key] = True
                        while len(self.strict_rejected) > 1024:
                            self.strict_rejected.popitem(last=False)
                    return False
                metadata = {}
                for record in records:
                    if record.get('kind') == 'sync_page':
                        metadata.setdefault((record.get('identity'), record.get('rawHash')), []).append(record)
                packets = [base64.b64decode(r['data'], validate=True) for r in records if r.get('kind') == 'opus']
                positions = {}
                if wav is None:
                    # No WAVE: the source must hold no audio either, so it can
                    # never stand in for an audio page whose WAVE is missing.
                    if packets:
                        return False
                else:
                    from audio import OpusDecoder
                    decoder = OpusDecoder()
                    for i, packet in enumerate(packets):
                        decoder.feed(packet)
                        positions.setdefault(packet, []).append(i)
                    if decoder.finish() != wav:
                        return False
                if observed != (fingerprint(source), fingerprint(audio)) or self.store.path(sid, '.deleted').exists():
                    return False
                cached = (raw, metadata, packets, positions)
                self.cache_source(key, cached)
            raw, metadata, packets, positions = cached
            identity = (entry['identity'], entry['rawHash'])
            matching = metadata.get(identity, [])
            if len(matching) != 1 or identity not in raw:
                return False
            meta = matching[0]
            if expected_page is not None and any(meta.get(k) != expected_page[k] for k in ('identity', 'rawHash', 'pageIndex', 'session', 'run')):
                return False
            session, run, page_index, page = raw[identity]
            if (meta.get('session'), meta.get('run'), meta.get('pageIndex')) != (session, run, page_index):
                return False
            damage = []
            page_frames, encrypted = page_audio_and_encrypted(page, self.keyring, damage)
            if encrypted:
                return False
            if not page_frames:
                # A status-only page (or one whose only audio was damaged on the
                # pendant, see page_audio_and_encrypted) holds no audio to match
                # against the WAVE: its proof is the byte-for-byte rebuild above
                # (identity and raw hash) plus the strict classification.
                return page_status_only(page) or bool(damage)
            return any(packets[i:i+len(page_frames)] == page_frames for i in positions.get(page_frames[0], []))
        except Exception:
            return False

    def candidates(self, identity):
        """Index entries for one page identity (a dict kept in step with ``entries``)."""
        # Entries are only ever replaced on load or appended by add(), so a
        # different list object or size means the map must be rebuilt.
        if self.by_identity is None or self.by_identity_from != (id(self.entries), len(self.entries)):
            self.by_identity = {}
            for x in self.entries:
                self.by_identity.setdefault(x['identity'], []).append(x)
            self.by_identity_from = (id(self.entries), len(self.entries))
        return self.by_identity.get(identity, [])

    def has_identity(self, identity):
        return bool(self.candidates(identity))

    def cache_source(self, key, value):
        # Bound actual Python container/packet memory, not just compressed disk
        # bytes. A large part may be verified without ever entering the cache.
        seen = set()
        def size(obj):
            identity = id(obj)
            if identity in seen:
                return 0
            seen.add(identity)
            result = sys.getsizeof(obj)
            if isinstance(obj, dict):
                result += sum(size(k) + size(v) for k, v in obj.items())
            elif isinstance(obj, (list, tuple, set)):
                result += sum(size(x) for x in obj)
            return result
        weight = size(key) + size(value)
        if weight > MAX_SOURCE_CACHE_BYTES:
            return
        while self.source_cache and (len(self.source_cache) >= MAX_SOURCE_CACHE_PARTS or self.source_cache_bytes + weight > MAX_SOURCE_CACHE_BYTES):
            _, (_, old_weight) = self.source_cache.popitem(last=False)
            self.source_cache_bytes -= old_weight
        self.source_cache[key] = (value, weight)
        self.source_cache_bytes += weight

    def lookup(self, identity, device_hash=None, generation=None):
        """Return ``(entry, strict)`` for a page already held, or ``(None, False)``.

        Sources that replay with no lost fragment at all are preferred. Unless
        ``tolerate_gaps`` was turned off, a page proved on its own in a source
        that lost fragments elsewhere is held just as fully (``strict`` True):
        see ``tolerate_gaps`` above.
        """
        candidates = list(self.candidates(identity))
        if len({x['rawHash'] for x in candidates}) > 1:
            return None, False
        tolerant = self.tolerate_gaps
        self.tolerate_gaps = False
        try:
            strict = next((x for x in candidates if self.authenticated(x, device_hash, generation)), None)
        finally:
            self.tolerate_gaps = tolerant
        if strict is not None or not tolerant:
            return strict, strict is not None
        found = next((x for x in candidates if self.authenticated(x, device_hash, generation)), None)
        return found, found is not None

    def reference(self, identity, device_hash=None, generation=None):
        return self.lookup(identity, device_hash, generation)[0]

    def known(self, identity, device_hash=None):
        return self.reference(identity, device_hash) is not None

    def add(self, identity, raw_hash, sid, source_hash, persist=True):
        if not any(x['identity'] == identity and x['rawHash'] == raw_hash and x['source'] == sid for x in self.entries):
            if len(self.entries) >= MAX_PAGES * 10:
                raise StorageError('Stored index reached its metadata safety bound')
            self.entries.append({'identity': identity, 'rawHash': raw_hash, 'source': sid, 'sourceHash': source_hash})
            if persist:
                self.save()

    def save(self):
        atomic_encrypted(self.store, self.path, self.entries, INDEX_MAGIC, INDEX_AAD)


class ReleaseLedger:
    def __init__(self, store):
        self.store = store
        self.path = store.directory / '.sync-release.enc'

    def save(self, candidate):
        atomic_encrypted(self.store, self.path, candidate, RELEASE_MAGIC, RELEASE_AAD)

    def load(self):
        try:
            return load_encrypted(self.store, self.path, RELEASE_MAGIC, RELEASE_AAD)
        except Exception:
            return None

    def verified(self, candidate, index, also=()):
        """``also``: earlier storage runs of this pendant at the connected address
        (``restart_namespaces``), whose byte-identical pages still count as held."""
        try:
            if not isinstance(candidate, dict) or set(candidate) != {'kind', 'version', 'generation', 'binding', 'deviceHash', 'snapshot', 'pages'} or candidate['kind'] != 'sync_complete' or candidate['version'] != 1:
                return False
            if generation_binding(candidate['generation']) != candidate['binding'] or not is_hash(candidate['deviceHash']):
                return False
            st = candidate['snapshot']
            if set(st) != {'empty', 'oldest', 'newest', 'session', 'free', 'total', 'expected'} or st['empty'] or type(st['empty']) is not bool:
                return False
            if any(type(st[k]) is not int or not 0 <= st[k] <= UINT32_MAX for k in ('oldest', 'newest', 'session', 'free', 'total', 'expected')):
                return False
            if not 1 <= st['expected'] <= MAX_PAGES or st['newest']-st['oldest']+1 != st['expected'] or st['free'] > st['total']:
                return False
            pages = candidate['pages']
            if not isinstance(pages, list) or len(pages) != st['expected']:
                return False
            for expected, page in zip(range(st['oldest'], st['newest']+1), pages):
                if set(page) != {'pageIndex', 'session', 'run', 'identity', 'rawHash', 'source', 'sourceHash'} or type(page['pageIndex']) is not int or page['pageIndex'] != expected:
                    return False
                if any(type(page[k]) is not int or not 0 <= page[k] <= UINT32_MAX for k in ('session', 'run')):
                    return False
                ref = {k: page[k] for k in ('identity', 'rawHash', 'source', 'sourceHash')}
                if ref not in index.candidates(ref['identity']) or not index.authenticated(ref, candidate['deviceHash'], candidate['generation'], expected_page=page, also=also):
                    return False
            return True
        except Exception:
            return False


class Snapshot:
    def __init__(self, status):
        if status['expected'] > MAX_PAGES:
            raise ProtocolError('Stored-page snapshot exceeds the safe transfer bound')
        self.status = status
        self.pages = set()
        self.duplicates = set()
        self.unsupported = set()
        # Kinds of received-but-unplayable pages (subsets of unsupported), for honest messages only.
        # Status-only pages (no audio chunk at all: firmware logs, battery/CPU/runtime
        # status, session markers) are held like audio pages once their exact bytes
        # are in a part's source, so they enter ``pages`` and count as copied.
        self.status_only = set()
        # Audio encrypted to a key no keyring here holds (subset of unsupported):
        # a key enrolled by the Limitless app, or one of this PC's own opt-in
        # keys whose key file is unreadable or was never restored.
        self.encrypted = set()

    def covered(self):
        if not self.status['expected']:
            return True
        # pages only ever holds in-range indexes, so a short set cannot cover.
        return len(self.pages) >= self.status['expected'] and all(i in self.pages for i in range(self.status['oldest'], self.status['newest'] + 1))

    def received(self):
        """Indexes that arrived at all: held pages (playable, status-only or
        deduplicated) AND pages that were received but cannot be held (encrypted,
        an audio chunk without playable packets, io_error, identity or hash
        conflict). Only membership in ``pages`` ever counts as coverage."""
        return self.pages | self.unsupported

    def all_received(self):
        """Nothing more to wait for: every index arrived, playable or not. This
        is NOT coverage; unsupported pages still block coverage and release."""
        expected = self.status['expected']
        return bool(expected) and len(self.pages) + len(self.unsupported) >= expected and len(self.received()) >= expected

    def missing_indexes(self):
        """Indexes in [oldest..newest] that were truly never received."""
        if not self.status['expected']:
            return []
        received = self.received()
        return [i for i in range(self.status['oldest'], self.status['newest'] + 1) if i not in received]

    def counts(self):
        expected = self.status['expected']
        received = self.received()  # Every member is inside [oldest..newest]; out-of-range pages never enter.
        missing = max(0, expected - len(received))
        # Pages after the highest index received: the copy stopped before them.
        missing_after = missing if not received else max(0, self.status['newest'] - max(received))
        return {'pages': len(self.pages), 'duplicatePages': len(self.duplicates),
                'missingPages': missing, 'missingAfterLastPage': min(missing, missing_after),
                'unreadablePages': len(self.unsupported - self.pages),
                'statusOnlyPages': len((self.status_only & self.unsupported) - self.pages),
                'encryptedPages': len((self.encrypted & self.unsupported) - self.pages),
                'telemetryPages': len(self.status_only & self.pages),
                'rangePages': expected, 'coverageVerified': bool(self.covered() and not self.unsupported),
                'unsupportedPages': len(self.unsupported)}
