"""Reviewed Omi live protocol adaptation. See docs/PROTOCOL.md and LICENSE.OMI."""
import base64
from collections import OrderedDict
from dataclasses import dataclass
import math
import time

SERVICE_UUID = '632de001-604c-446b-a80f-7963e950f3fb'
TX_UUID = '632de002-604c-446b-a80f-7963e950f3fb'
RX_UUID = '632de003-604c-446b-a80f-7963e950f3fb'
MAX_NOTIFICATION = 4096
MAX_FRAGMENTS = 64
MAX_MESSAGE = 65536
MAX_PENDING = 32
MAX_BUFFER = 262144
FRAGMENT_TTL = 3.0
OPUS_TOC = frozenset((0xb8, 0x78, 0xf8, 0xb0, 0x70, 0xf0))


class ProtocolError(ValueError):
    pass


def varint(value):
    if not isinstance(value, int) or not 0 <= value <= (1 << 64) - 1:
        raise ProtocolError('Invalid unsigned integer')
    out = bytearray()
    while value > 127:
        out.append((value & 127) | 128)
        value >>= 7
    out.append(value)
    return bytes(out)


def read_varint(data, pos):
    value = 0
    for i in range(10):
        if pos >= len(data):
            raise ProtocolError('Truncated varint')
        byte = data[pos]
        pos += 1
        if i == 9 and byte > 1:
            raise ProtocolError('Overflow varint')
        value |= (byte & 127) << (7 * i)
        if not byte & 128:
            if i and byte == 0:
                raise ProtocolError('Noncanonical varint')
            return value, pos
    raise ProtocolError('Overflow varint')


def fields(data):
    """Validate all fields and lengths, including unknown fields, before extraction."""
    pos = 0
    result = []
    while pos < len(data):
        tag, pos = read_varint(data, pos)
        number, wire = tag >> 3, tag & 7
        if not 1 <= number <= 0x1fffffff:
            raise ProtocolError('Invalid field number')
        if wire == 0:
            value, pos = read_varint(data, pos)
        elif wire in (1, 2, 5):
            if wire == 2:
                length, pos = read_varint(data, pos)
            else:
                length = 8 if wire == 1 else 4
            if length > len(data) - pos:
                raise ProtocolError('Truncated field')
            value = bytes(data[pos:pos + length])
            pos += length
        else:
            raise ProtocolError('Unsupported wire type')
        result.append((number, wire, value))
    return result


def int_field(number, value):
    return varint(number << 3) + varint(value)


def bytes_field(number, value):
    return varint((number << 3) | 2) + varint(len(value)) + value


def ble_wrapper(index, payload, seq=0, count=1):
    return int_field(1, index) + int_field(2, seq) + int_field(3, count) + bytes_field(4, payload)


def request_data(request_id):
    return bytes_field(30, int_field(1, request_id) + int_field(2, 0))


def stream_command(index, request_id, enabled):
    # This command selects live mode only; stored copy uses batch_command.
    return ble_wrapper(index, bytes_field(8, int_field(1, 0) + int_field(2, int(bool(enabled)))) + request_data(request_id))


def batch_command(index, request_id, enabled):
    return ble_wrapper(index, bytes_field(8, int_field(1, int(bool(enabled))) + int_field(2, 0)) + request_data(request_id))


def status_command(index, request_id):
    return ble_wrapper(index, bytes_field(21, b'') + request_data(request_id))


def info_command(index, request_id):
    return ble_wrapper(index, bytes_field(14, b'') + request_data(request_id))


def led_command(index, request_id, brightness):
    if type(brightness) is not int or not 1 <= brightness <= 100:
        raise ProtocolError('Brightness must be a visible level from 1 to 100')
    return ble_wrapper(index, bytes_field(26, int_field(1, brightness)) + request_data(request_id))


def release_command(index, request_id, through_page):
    # Destructive: only the verified-release action may call this encoder.
    if type(through_page) is not int or not 0 <= through_page <= 0xffffffff:
        raise ProtocolError('Invalid verified page boundary')
    return ble_wrapper(index, bytes_field(7, int_field(1, through_page)) + request_data(request_id))


def server_key_command(index, request_id, server_public_key):
    # SetServerPublicKey (ServerCommandMsg field 28, {1 server_pub_key}): the
    # pendant encrypts new recordings to this key until it next restarts.
    if not isinstance(server_public_key, (bytes, bytearray)) or len(server_public_key) != 65 or server_public_key[0] != 4:
        raise ProtocolError('Server public key must be a 65-byte uncompressed point')
    return ble_wrapper(index, bytes_field(28, bytes_field(1, bytes(server_public_key))) + request_data(request_id))


def time_command(index, request_id, timestamp_ms):
    return ble_wrapper(index, bytes_field(6, int_field(1, timestamp_ms)) + request_data(request_id))


@dataclass(frozen=True)
class BlePacket:
    index: int
    seq: int
    count: int
    payload: bytes


def parse_packet(data):
    if not data or len(data) > MAX_NOTIFICATION:
        raise ProtocolError('Notification size invalid')
    found = {}
    for number, wire, value in fields(data):
        if number in (1, 2, 3, 4):
            if number in found or wire != (2 if number == 4 else 0):
                raise ProtocolError('Duplicate or mistyped wrapper field')
            found[number] = value
    # Protobuf leaves a zero field out: a message numbered 0 has no field 1, as
    # seq 0 has no field 2. The pendant numbers its reply to each stored-copy
    # request 0, so every copy's second notification arrived without field 1 and
    # was counted as a parse failure (copies marked incomplete, sync backed off).
    if not all(x in found for x in (3, 4)):
        raise ProtocolError('Missing wrapper field')
    index, seq, count, payload = found.get(1, 0), found.get(2, 0), found[3], found[4]
    if index > 0xffffffff or not 1 <= count <= MAX_FRAGMENTS or not 0 <= seq < count or not payload:
        raise ProtocolError('Invalid fragment bounds')
    return BlePacket(index, seq, count, payload)


class Reassembler:
    def __init__(self):
        self.pending = OrderedDict()
        self.completed = OrderedDict()
        # Fragment count of each recently completed message. A later message
        # that reuses the index with a different count is a new message, not a
        # repeat: the pendant numbers its replies and its page stream from the
        # same small counter, and a 1-fragment status reply numbered 5 used to
        # swallow the 9-fragment page message 5 that followed within FRAGMENT_TTL.
        self.completed_count = {}
        self.gaps = 0
        self.buffer_bytes = 0
        self.record_mode = None
        self.record_at = None
        self.record_checkpoint = False
        # Whether the message last returned by push() arrived as fragments
        # 0, 1, ..., n-1 with none missing in between. Only such messages can
        # prove a page for release: a fragment index the pendant reused while an
        # older message was still incomplete could otherwise splice two
        # messages into one well-formed but wrong page.
        self.last_ordered = False

    def checkpoint(self):
        if self.pending:
            raise ProtocolError('Cannot checkpoint pending notification fragments')
        return {'kind': 'reassembly_checkpoint',
                'completed': [[index, at, self.completed_count[index]] if index in self.completed_count else [index, at]
                              for index, at in self.completed.items()]}

    def restore_checkpoint(self, record):
        if self.record_checkpoint or self.record_mode is not None or self.pending or self.completed:
            raise ProtocolError('Invalid notification checkpoint boundary')
        if set(record) != {'kind', 'completed'} or record['kind'] != 'reassembly_checkpoint':
            raise ProtocolError('Invalid notification checkpoint')
        items = record['completed']
        if not isinstance(items, list) or len(items) > 128:
            raise ProtocolError('Notification checkpoint exceeds its bound')
        completed = OrderedDict()
        previous = None
        counts = {}
        for item in items:
            if not isinstance(item, list) or len(item) not in (2, 3):
                raise ProtocolError('Invalid notification checkpoint item')
            index, at = item[0], item[1]
            if len(item) == 3:
                if type(item[2]) is not int or not 1 <= item[2] <= MAX_FRAGMENTS:
                    raise ProtocolError('Invalid notification checkpoint count')
                counts[index] = item[2]
            if type(index) is not int or not 0 <= index <= 0xffffffff or index in completed:
                raise ProtocolError('Invalid notification checkpoint index')
            if not self.valid_record_time(at) or (previous is not None and at < previous):
                raise ProtocolError('Invalid notification checkpoint clock')
            completed[index] = at
            previous = at
        self.completed = completed
        self.completed_count = counts
        self.record_at = previous
        self.record_checkpoint = True

    @staticmethod
    def valid_record_time(at):
        return type(at) in (int, float) and 0 <= at <= 1e12 and math.isfinite(at)

    def push_record(self, record):
        # Replay the same clock used for admission, not the verifier's speed.
        # Legacy untimed sources keep their old semantics; never guess a clock
        # or silently relax raw-page custody for them.
        timed = 'at' in record
        if set(record) != ({'kind', 'data', 'at'} if timed else {'kind', 'data'}) or record['kind'] != 'notification':
            raise ProtocolError('Invalid notification journal content')
        if self.record_mode is not None and self.record_mode != timed or self.record_checkpoint and not timed:
            raise ProtocolError('Mixed notification journal clocks')
        at = record.get('at')
        if timed and (not self.valid_record_time(at) or self.record_at is not None and at < self.record_at):
            raise ProtocolError('Invalid notification journal clock')
        try:
            data = base64.b64decode(record['data'], validate=True)
        except (ValueError, TypeError):
            raise ProtocolError('Invalid encoded notification journal content') from None
        self.record_mode = timed
        self.record_at = at
        return self.push(data, at if timed else None)

    def _drop(self, index):
        item = self.pending.pop(index)
        self.buffer_bytes -= item['size']
        self.gaps += 1

    def expire(self, now=None):
        now = time.monotonic() if now is None else now
        for index, item in list(self.pending.items()):
            if now - item['at'] >= FRAGMENT_TTL:
                self._drop(index)
        for index, at in list(self.completed.items()):
            if now - at >= FRAGMENT_TTL:
                del self.completed[index]
                self.completed_count.pop(index, None)

    def flush(self):
        for index in list(self.pending):
            self._drop(index)

    def push(self, data, now=None):
        now = time.monotonic() if now is None else now
        self.expire(now)
        packet = parse_packet(data)
        if packet.index in self.completed:
            if self.completed_count.get(packet.index, packet.count) == packet.count:
                return None  # a repeat of the message just completed
            del self.completed[packet.index]  # a new message reusing the index
            self.completed_count.pop(packet.index, None)
        item = self.pending.get(packet.index)
        if item and item['count'] != packet.count:
            self._drop(packet.index)
            raise ProtocolError('Conflicting fragment count')
        if item and packet.seq in item['parts']:
            if item['parts'][packet.seq] != packet.payload:
                self._drop(packet.index)
                raise ProtocolError('Conflicting duplicate fragment')
            return None
        if item and item['size'] + len(packet.payload) > MAX_MESSAGE:
            self._drop(packet.index)
            raise ProtocolError('Reassembled message too large')
        while self.pending and ((item is None and len(self.pending) >= MAX_PENDING) or self.buffer_bytes + len(packet.payload) > MAX_BUFFER):
            oldest = next(iter(self.pending))
            self._drop(oldest)
            if oldest == packet.index:
                item = None
        if item is None:
            item = {'count': packet.count, 'parts': {}, 'size': 0, 'at': now, 'ordered': True}
            self.pending[packet.index] = item
        item['ordered'] = item['ordered'] and packet.seq == len(item['parts'])
        item['parts'][packet.seq] = packet.payload
        item['size'] += len(packet.payload)
        self.buffer_bytes += len(packet.payload)
        if len(item['parts']) != item['count']:
            return None
        payload = b''.join(item['parts'][i] for i in range(packet.count))
        self.last_ordered = item['ordered']
        del self.pending[packet.index]
        self.buffer_bytes -= item['size']
        self.completed[packet.index] = now
        self.completed_count[packet.index] = packet.count
        while len(self.completed) > 128:
            old, _ = self.completed.popitem(last=False)
            self.completed_count.pop(old, None)
        return payload


def extract_live_opus(payload):
    """Plaintext live Opus frames only; encrypted audio is never returned (see extract_live_audio)."""
    return extract_live_audio(payload)[0]


# PendantAudioData field 13 is EncryptedBytes (nonce, tag, ciphertext and
# packet offsets): never Opus, whatever its bytes happen to look like.
ENCRYPTED_AUDIO_FIELD = 13


def _page_has_encrypted_audio(page_fields):
    for number, wire, wrapper in page_fields:
        if number == 3 and wire == 2:
            for inner, inner_wire, data in fields(wrapper):
                if inner == 2 and inner_wire == 2 and any(n == ENCRYPTED_AUDIO_FIELD and w == 2 for n, w, _ in fields(data)):
                    return True
    return False


def extract_live_audio(payload, keyring=None):
    """Return (opus_frames, unreadable_encrypted_pages) for one live message.

    Plaintext pages keep the lenient Omi-compatible walk. A page holding
    encrypted audio (opt-in pendant encryption) is parsed with the strict
    stored-page structure (sync.page_audio_and_encrypted) and decrypted only
    with a key from ``keyring``; without a matching key it yields no frames
    and is counted as unreadable, never turned into garbage Opus.
    """
    if len(payload) > MAX_MESSAGE:
        raise ProtocolError('Payload too large')
    top = fields(payload)
    frames = []
    unreadable = 0

    def recurse(data, depth=0):
        if depth > 8:
            raise ProtocolError('Audio nesting too deep')
        for number, wire, value in fields(data):
            if depth == 0 and number == ENCRYPTED_AUDIO_FIELD:
                continue  # EncryptedBytes children are never Opus.
            if wire == 2 and value:
                if 10 <= len(value) <= 200 and value[0] in OPUS_TOC:
                    frames.append(value)
                elif len(value) > 10:
                    # Unsupported Opus TOCs are not necessarily protobufs.
                    # Omi skips those leaves while retaining valid neighbors.
                    try:
                        fields(value)
                    except ProtocolError:
                        continue
                    recurse(value, depth + 1)
        if len(frames) > 256:
            raise ProtocolError('Too many audio frames')

    def page_audio(raw, page_fields):
        nonlocal unreadable
        if _page_has_encrypted_audio(page_fields):
            from sync import page_audio_and_encrypted
            packets, locked = page_audio_and_encrypted(raw, keyring)
            if locked:
                unreadable += 1
            else:
                frames.extend(packets)
                if len(frames) > 256:
                    raise ProtocolError('Too many audio frames')
            return
        # Timestamp/flags then field-3 audio wrappers with field-2 audio data.
        for number, wire, wrapper in page_fields:
            if number == 3 and wire == 2:
                for inner, inner_wire, data in fields(wrapper):
                    if inner == 2 and inner_wire == 2:
                        recurse(data)

    page_audio(payload, top)
    # Current Omi also supplies the full PendantMessage -> StorageBuffer ->
    # page envelope to its live parser. Validate only the proven 2 -> 6 path;
    # never scan arbitrary unknown control containers for audio-looking bytes.
    for number, wire, buffer in top:
        if number == 2 and wire == 2:
            for inner, inner_wire, page in fields(buffer):
                if inner == 6 and inner_wire == 2:
                    page_audio(page, fields(page))
    if frames or unreadable:
        return frames, unreadable
    # Omi fallback observed field-4 Opus marker, but only at validated field
    # boundaries, never byte-scanning arbitrary malformed control messages.
    for number, wire, value in top:
        if number == 4 and wire == 2 and 10 <= len(value) <= 200 and value[0] in OPUS_TOC:
            frames.append(value)
    return frames, unreadable
