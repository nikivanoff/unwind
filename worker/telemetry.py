"""Pendant telemetry kept from stored flash pages: battery, resets, recording,
storage sessions, Bluetooth, buttons and firmware log lines.

Every FlashPage chunk other than audio is pendant status (the pendant's
Chunk / BatteryStatus / RuntimeStatus / ... messages).
The copy extracts it from every page it receives, audio pages included; a
one-time backfill extracts it from sources kept before this existed. The
result is a compact, bounded, rolling store encrypted with the vault key
(``audio/.telemetry.enc``). It is descriptive only: never a custody, dedup or
release input, and it can always be rebuilt from the kept ``.source`` files.

Privacy: firmware log lines lose their ANSI colour codes and other control
characters, and Bluetooth addresses (and long hex runs that could be keys or
identifiers) are replaced by a redaction token at extraction time, before
anything is stored. An address is six hex pairs joined by ':' or '-' wherever
it appears (also next to other punctuation or letters), six standalone hex
pairs joined by '.' or '_', a dotted ``xxxx.xxxx.xxxx`` address, or a
standalone run of exactly 12 hex digits (optionally ``0x``-prefixed); 13 or
more hex digits, and six or more space-separated hex pairs (a LOG_HEXDUMP,
whose 8-byte groups are split by a double space), are ``[hex]``. The log_output chunks of one page are joined before splitting into
lines, so a line the firmware split across chunks is redacted whole. A line
split across two pages cannot be rejoined (pages are deduplicated and
backfilled one at a time), so the unterminated last line of a page loses any
trailing hex or address-like run, and a page's first line that does not start
with ``[`` loses any leading one, whatever the separator (':' '-' '.' '_' or
spaces): neither half of a split address or dump is kept.
Nothing here is ever logged.

Bounds (rolling; the oldest entries are dropped first):
  * firmware log lines: the newest 50,000 (each at most 300 characters);
  * each sample series (battery, resets, recording, storage, ble, button):
    the newest 20,000 entries;
  * page identities remembered for deduplication: the newest 120,000;
  * sources already scanned by the backfill: 100,000 (the part-catalog bound);
  * the encrypted file itself: refused above 64 MiB on load.

Time: ``epochMs`` is the page's wall clock (FlashPage field 1) plus the chunk's
time offset, but only when the clock had been set (on or after 2017-01-01).
Pages recorded before that carry ``epochMs: None`` and ``uptimeMs`` (boot
uptime, FlashPage field 2, plus the offset) instead of a fake date. Log lines
use the page's own time, as the firmware writes them in page order.

Order: every entry carries its flash ``pageIndex`` (the pendant's own recording
order). Clocked entries are ordered by time; an unclocked entry is placed right
after the nearest earlier clocked page (by index), so pages recorded after a
reboot but before the clock is set again sort, and survive the rolling bound,
as the newest data rather than the oldest.

Resets: one entry per boot. Runtime samples fold into one boot while the reset
source is the same and boot uptime keeps rising in page order (a sample that
lands inside a boot's page range must fall inside its uptime range). A clock
correction within a boot therefore never splits it; clocked samples whose boot
times differ by more than an hour never merge. A boot learns ``bootMs`` from
its first clocked sample.

Log pagination: each stored line has a stable ``id``; ``logCursor`` is the id of
the last line returned, so lines a running copy adds between two requests never
shift or repeat a page. A cursor whose line was trimmed by the bound ends the
listing (everything older was trimmed with it).
"""

import bisect

import base64
import hashlib
import re

from protocol import ProtocolError, Reassembler, fields
from storage import StorageError, session_id

TELEMETRY_MAGIC = b'PLOCT1'
TELEMETRY_AAD = b'pendant-local:telemetry:v1'
# Older versions are discarded and rebuilt by the backfill: v1 had no page order
# or log ids; v2 missed separated/dotted hex redaction and the USB power series;
# v3 kept halves of separated/dotted addresses split across pages and the
# hexdump group after a double space.
TELEMETRY_VERSION = 4
TELEMETRY_FILE = '.telemetry.enc'
MAX_LOG_LINES = 50_000
MAX_SAMPLES = 20_000
MAX_LOG_LINE = 300
MAX_SEEN_PAGES = 120_000
MAX_SOURCES = 100_000
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_PENDING_PAGES = 2_000  # A running copy flushes once this many pages wait.
CLOCK_SET_MS = 1_483_228_800_000  # 2017-01-01T00:00:00Z: earlier clocks were never set.
BOOT_MATCH_MS = 10_000  # Without uptimes, runtime samples whose boot time agrees this closely are one reset.
BOOT_SPLIT_MS = 3_600_000  # Clocked samples whose boot times differ more than this are different boots.
MAX_CURSOR = (1 << 53) - 1
SERIES = ('battery', 'usb', 'resets', 'recording', 'storage', 'ble', 'button')
LEVELS = {'err': 'error', 'wrn': 'warning', 'inf': 'info', 'dbg': 'debug'}
LEVEL_RANK = {'debug': 0, 'info': 1, 'warning': 2, 'error': 3}

BATTERY_STATES = {0: 'discharging', 1: 'charging', 2: 'full'}
USB_STATES = {0: 'disconnected', 1: 'connected'}
RESET_SOURCES = {0: 'power_on', 1: 'brownout', 2: 'pin', 3: 'watchdog', 4: 'wakeup_from_system_off', 5: 'soft', 6: 'cpu_lock'}
RECORD_STATES = {0: 'not_recording', 1: 'recording', 2: 'listening'}
RECORD_SOURCES = {0: 'button', 1: 'ambient_sound'}
BLE_STATES = {0: 'init', 1: 'enabled', 2: 'connected', 3: 'disconnected', 4: 'paired', 5: 'unpaired', 6: 'security_changed'}
BUTTON_EVENTS = {0: 'not_pressed', 1: 'short_press', 2: 'long_press', 3: 'double_press', 4: 'short_and_super_long_press'}

ANSI = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]')
CONTROL = re.compile(r'[\x00-\x08\x0b-\x1f\x7f]')
# Six hex pairs with one separator, anywhere: touching ':' '-' or letters never hides one.
MAC = re.compile(r'[0-9A-Fa-f]{2}([:-])[0-9A-Fa-f]{2}(?:\1[0-9A-Fa-f]{2}){4}')
BARE_MAC = re.compile(r'(?<![0-9A-Fa-f])(?:0[xX])?[0-9A-Fa-f]{12}(?![0-9A-Fa-f])')
LONG_HEX = re.compile(r'(?<![0-9A-Fa-f])(?:0[xX])?[0-9A-Fa-f]{13,}(?![0-9A-Fa-f])')
# Hex pairs separated by a space, '.' or '_' (LOG_HEXDUMP 'ff ee dd cc bb aa'):
# six or more, standing alone. Six with '.' or '_' are an address; longer runs
# and space-separated dumps are [hex]. Words and timestamps never form six
# standalone two-character hex tokens.
# Space-separated runs may hold the double space LOG_HEXDUMP puts between
# 8-byte groups, so a short last group stays part of the run.
SEPARATED_HEX = re.compile(r'(?<![0-9A-Za-z])[0-9A-Fa-f]{2}(?:( {1,2})[0-9A-Fa-f]{2}(?: {1,2}[0-9A-Fa-f]{2}){4,}'
                           r'|([._])[0-9A-Fa-f]{2}(?:\2[0-9A-Fa-f]{2}){4,})(?![0-9A-Za-z])')
HEX_PAIR = re.compile(r'[0-9A-Fa-f]{2}')
# Cisco-style dotted address 'xxxx.xxxx.xxxx'.
DOTTED_MAC = re.compile(r'(?<![0-9A-Za-z.])[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}(?![0-9A-Za-z.])')
# Halves of an address a page boundary may have split (see the module docstring),
# with every separator an address or dump uses: ':' '-' '.' '_' or one or two
# spaces, between hex pairs or dotted groups of four.
HEAD_PARTIAL = re.compile(r'^[-:._]?(?:0[xX])?[0-9A-Fa-f]{1,12}(?:(?:[-:._]| {1,2})[0-9A-Fa-f]{1,4})*(?![0-9A-Za-z])')
TAIL_PARTIAL = re.compile(r'(?<![0-9A-Za-z])(?:0[xX])?[0-9A-Fa-f]{1,12}(?:(?:[-:._]| {1,2})[0-9A-Fa-f]{0,4})*$')
LEVEL = re.compile(r'<(err|wrn|inf|dbg)>')
REDACTED_ADDRESS = '[address]'
REDACTED_HEX = '[hex]'


def _signed32(value):
    """Protobuf int32 travels as a 64-bit two's-complement varint."""
    if value >= 1 << 63:
        value -= 1 << 64
    return value if -(1 << 31) <= value < (1 << 31) else None


def _scalars(data):
    """First varint of each field number in a status message; malformed or mistyped values are dropped."""
    found = {}
    for number, wire, value in fields(data):
        if wire == 0 and number not in found:
            found[number] = value
    return found


def _named(names, value):
    return names.get(value, value) if type(value) is int else None


def _separated(match):
    pairs = len(HEX_PAIR.findall(match.group(0)))
    return REDACTED_ADDRESS if pairs == 6 and match.group(2) else REDACTED_HEX


def redact_separated(text):
    """Redact space/dot/underscore-separated hex runs and dotted (Cisco) addresses."""
    return DOTTED_MAC.sub(REDACTED_ADDRESS, SEPARATED_HEX.sub(_separated, text))


def clean_log_line(text, head=False, tail=False):
    """Strip ANSI codes and control characters, redact addresses and long hex, bound the length.

    ``head`` and ``tail`` mark a page's first line and its unterminated last
    line, which may be halves of a line split across pages."""
    text = ANSI.sub('', text)
    text = CONTROL.sub('', text.replace('\t', ' ')).strip()
    text = MAC.sub(REDACTED_ADDRESS, text)
    text = redact_separated(text)
    text = LONG_HEX.sub(REDACTED_HEX, text)
    text = BARE_MAC.sub(REDACTED_ADDRESS, text)
    if head and not text.startswith('['):
        text = HEAD_PARTIAL.sub(REDACTED_ADDRESS, text, count=1)
    if tail:
        text = TAIL_PARTIAL.sub(REDACTED_ADDRESS, text, count=1)
    return text[:MAX_LOG_LINE]


def page_key(raw_page):
    """Deduplication key: the exact page bytes, so re-copies and backfill never double count."""
    return hashlib.sha256(raw_page).hexdigest()[:32]


def page_telemetry(raw_page, page_index=None):
    """Return ``{series: [entries], 'logs': [entries]}`` for one FlashPage (empty lists when none)."""
    out = {name: [] for name in SERIES}
    out['logs'] = []
    try:
        top = fields(raw_page)
    except ProtocolError:
        return out
    at = uptime = None
    for number, wire, value in top:
        if number == 1 and wire == 0 and at is None:
            at = value
        elif number == 2 and wire == 0 and uptime is None:
            uptime = value
    clocked = at is not None and CLOCK_SET_MS <= at < (1 << 53)
    if uptime is not None and uptime >= 1 << 53:
        uptime = None

    if type(page_index) is not int or not 0 <= page_index <= MAX_CURSOR:
        page_index = None

    def when(offset=0):
        if clocked:
            return {'epochMs': at + offset, 'uptimeMs': None, 'pageIndex': page_index}
        return {'epochMs': None, 'uptimeMs': None if uptime is None else max(0, uptime + offset), 'pageIndex': page_index}

    log_text = []

    for number, wire, chunk in top:
        if number != 3 or wire != 2:
            continue
        try:
            chunk_fields = fields(chunk)
        except ProtocolError:
            continue
        offset = 0
        for cn, cw, value in chunk_fields:
            if cn == 1 and cw == 0:
                signed = _signed32(value)
                offset = signed if signed is not None and abs(signed) <= 86_400_000 else 0
                break
        for cn, cw, content in chunk_fields:
            if cw != 2 or cn in (1, 2):
                continue
            try:
                if cn == 10:
                    text = next((v for n, w, v in fields(content) if n == 1 and w == 2), None)
                    if text is not None:
                        log_text.append(text)  # Joined below: a line may span chunks.
                    continue
                s = _scalars(content)
                stamp = when(offset)
                if cn == 6:
                    current, temperature = s.get(3), s.get(4)
                    out['battery'].append({**stamp, 'soc': s.get(5), 'voltageMv': s.get(2),
                                           'currentMa': None if current is None else _signed32(current),
                                           'temperature': None if temperature is None else _signed32(temperature),
                                           'state': _named(BATTERY_STATES, s.get(1, 0)),
                                           'usb': _named(USB_STATES, s.get(9, 0)),
                                           'overTemperature': bool(s.get(7)),
                                           'underTemperature': bool(s.get(8))})
                elif cn == 7:
                    # UsbStatus: the pendant's own USB power report. The battery
                    # reading's usb_state is often left out (zero), so this is
                    # the only reliable "on battery" signal.
                    out['usb'].append({**stamp, 'state': _named(USB_STATES, s.get(1, 0))})
                elif cn == 11:
                    entry = {**stamp, 'resetSource': _named(RESET_SOURCES, s.get(8, 0)),
                             'sinceBootMs': uptime, 'lastPageIndex': page_index, 'lastSinceBootMs': uptime}
                    if clocked and uptime is not None and uptime <= at:
                        entry['bootMs'] = at - uptime  # Same boot, same reset.
                    out['resets'].append(entry)
                elif cn == 9:
                    out['recording'].append({**stamp, 'state': _named(RECORD_STATES, s.get(1, 0)),
                                             'source': _named(RECORD_SOURCES, s.get(2)),
                                             'vadLevel': s.get(3)})
                elif cn == 12:
                    if s.get(1):
                        out['storage'].append({**stamp, 'event': 'start'})
                    if s.get(2):
                        out['storage'].append({**stamp, 'event': 'stop'})
                elif cn == 5:
                    rssi = s.get(2)
                    out['ble'].append({**stamp, 'state': _named(BLE_STATES, s.get(1, 0)),
                                       'rssi': None if rssi is None else _signed32(rssi),
                                       'error': s.get(4)})
                elif cn == 3:
                    pressed = s.get(6)
                    out['button'].append({**stamp, 'event': _named(BUTTON_EVENTS, s.get(1, 0)),
                                          'buttonEventAbsoluteTimestampMs': pressed if pressed is not None and pressed < (1 << 53) else None})
            except ProtocolError:
                continue  # One malformed status message loses only itself.
    if log_text:
        text = b''.join(log_text).decode('utf-8', errors='replace')
        terminated = text.endswith(('\n', '\r'))
        lines = text.splitlines()
        stamp = when()
        for i, line in enumerate(lines):
            level = LEVEL.search(line)
            line = clean_log_line(line, head=i == 0, tail=i == len(lines) - 1 and not terminated)
            if line:
                out['logs'].append({**stamp, 'level': LEVELS[level.group(1)] if level else None, 'line': line})
    return out


def _orderer(data):
    """Sort key over all stored entries (see "Order" in the module docstring)."""
    anchors = {}
    for name in ('logs', *SERIES):
        for entry in data[name]:
            index, epoch = entry.get('pageIndex'), entry.get('epochMs')
            if index is not None and epoch is not None and epoch > anchors.get(index, -1):
                anchors[index] = epoch
    indexes = sorted(anchors)

    def key(entry):
        index, epoch = entry.get('pageIndex'), entry.get('epochMs')
        if epoch is not None:
            return (1, epoch, -1 if index is None else index)
        if index is None:
            return (0, entry.get('uptimeMs') or 0, 0)  # No page order known: oldest.
        at = bisect.bisect_left(indexes, index)
        if at:
            return (1, anchors[indexes[at - 1]], index)  # Right after the earlier clocked page.
        if at < len(indexes):
            return (1, anchors[indexes[at]], index - (1 << 54))  # Just before the later one.
        return (1, 0, index)
    return key


def _same_boot(boot, sample):
    if boot.get('resetSource') != sample.get('resetSource'):
        return False
    if 'bootMs' in boot and 'bootMs' in sample and abs(boot['bootMs'] - sample['bootMs']) > BOOT_SPLIT_MS:
        return False
    first, last, now = boot.get('sinceBootMs'), boot.get('lastSinceBootMs'), sample.get('sinceBootMs')
    if first is None or last is None or now is None:
        return 'bootMs' in boot and 'bootMs' in sample and abs(boot['bootMs'] - sample['bootMs']) <= BOOT_MATCH_MS
    end, index = boot.get('lastPageIndex'), sample.get('pageIndex')
    if end is not None and index is not None and index <= end:
        return first <= now <= last  # Inside the boot's pages: inside its uptimes.
    return now >= last


def _fold_resets(resets):
    """One entry per boot; ``resets`` is already in order."""
    boots = []
    for sample in resets:
        boot = boots[-1] if boots else None
        if boot is None or not _same_boot(boot, sample):
            boots.append(sample)
            continue
        end, index = boot.get('lastPageIndex'), sample.get('lastPageIndex')
        if end is None or (index is not None and index > end):
            boot['lastPageIndex'], boot['lastSinceBootMs'] = index, sample.get('lastSinceBootMs')
        if 'bootMs' not in boot and 'bootMs' in sample:
            boot['bootMs'] = sample['bootMs']
    return boots


class TelemetryStore:
    """Bounded encrypted telemetry; callers serialize access (the worker lock or a running copy)."""

    def __init__(self, store):
        self.store = store
        self.path = store.directory / TELEMETRY_FILE
        self.data = None
        self.pending = []  # (key, telemetry) waiting for the next flush
        self.pending_keys = set()

    def empty(self):
        return {'version': TELEMETRY_VERSION, 'nextLogId': 1, 'pages': [], 'sources': [], 'logs': [], **{name: [] for name in SERIES}}

    def load(self):
        if self.data is not None:
            return self.data
        data = self.empty()
        if self.path.exists():
            try:
                if self.path.stat().st_size > MAX_FILE_BYTES:
                    raise StorageError('Telemetry exceeds its bound')
                from sync import load_encrypted
                loaded = load_encrypted(self.store, self.path, TELEMETRY_MAGIC, TELEMETRY_AAD)
                if not isinstance(loaded, dict) or loaded.get('version') != TELEMETRY_VERSION:
                    raise StorageError('Invalid telemetry')
                if type(loaded.get('nextLogId')) is not int or not 1 <= loaded['nextLogId'] <= MAX_CURSOR:
                    raise StorageError('Invalid telemetry')
                for key in ('pages', 'sources', 'logs', *SERIES):
                    if not isinstance(loaded.get(key), list):
                        raise StorageError('Invalid telemetry')
                data = {key: loaded[key] for key in data}
            except Exception:
                # Derived data only: rebuilt from the kept sources by the backfill.
                data = self.empty()
        self.data = data
        self.seen = set(data['pages'])
        self.scanned = set(data['sources'])
        return data

    def note_page(self, raw_page, page_index=None):
        """Queue one received page; returns True when the caller should flush."""
        key = page_key(raw_page)
        self.load()
        if key in self.seen or key in self.pending_keys:
            return False
        self.pending_keys.add(key)
        self.pending.append((key, page_telemetry(raw_page, page_index)))
        return len(self.pending) >= MAX_PENDING_PAGES

    def merge(self, items, sources=()):
        data = self.load()
        added = 0
        for key, telemetry in items:
            if key in self.seen:
                continue
            self.seen.add(key)
            data['pages'].append(key)
            added += 1
            for name in ('logs', *SERIES):
                for entry in telemetry.get(name, []):
                    if name == 'logs':
                        entry['id'] = data['nextLogId']
                        data['nextLogId'] = min(MAX_CURSOR, data['nextLogId'] + 1)
                    data[name].append(entry)
        for sid in sources:
            if sid not in self.scanned:
                self.scanned.add(sid)
                data['sources'].append(sid)
        order = _orderer(data)
        for name, bound in (('logs', MAX_LOG_LINES), *((n, MAX_SAMPLES) for n in SERIES)):
            series = data[name]
            series.sort(key=order)  # Stable: a page's entries keep their order.
            if name == 'resets':
                series[:] = _fold_resets(series)
            if len(series) > bound:
                del series[:len(series) - bound]
        for name, bound in (('pages', MAX_SEEN_PAGES), ('sources', MAX_SOURCES)):
            if len(data[name]) > bound:
                del data[name][:len(data[name]) - bound]
        self.seen = set(data['pages'])
        self.scanned = set(data['sources'])
        return added

    def flush(self, sources=()):
        """Merge queued pages (and mark ``sources`` scanned), then save atomically. Returns pages added."""
        items, self.pending, self.pending_keys = self.pending, [], set()
        self.load()
        if not items and all(sid in self.scanned for sid in sources):
            return 0
        added = self.merge(items, sources)
        self.save()
        return added

    def save(self):
        from sync import atomic_encrypted
        atomic_encrypted(self.store, self.path, self.load(), TELEMETRY_MAGIC, TELEMETRY_AAD)

    def read(self, series=None, sample_limit=2000, log_cursor=0, log_limit=200, text='', level=None):
        """Bounded read: the newest ``sample_limit`` entries of each series, and one page of
        log lines, newest first, optionally filtered by text (case-insensitive) and a
        minimum level. ``log_cursor`` is 0 for the newest lines, else the previous
        page's ``nextCursor`` (the id of its last line)."""
        data = self.load()
        names = SERIES if series is None else series
        result = {name: data[name][-sample_limit:] if sample_limit else [] for name in names}
        needle = text.casefold()
        floor = LEVEL_RANK.get(level, -1)
        newest = list(reversed(data['logs']))
        start = 0
        if log_cursor:
            start = next((i + 1 for i, entry in enumerate(newest) if entry.get('id') == log_cursor), None)
        matched = [i for i, entry in enumerate(newest)
                   if (not needle or needle in entry['line'].casefold())
                   and (floor < 0 or LEVEL_RANK.get(entry.get('level'), -1) >= floor)]
        after = [] if start is None else matched[bisect.bisect_left(matched, start):]
        lines = [newest[i] for i in after[:log_limit]]
        next_cursor = lines[-1]['id'] if len(after) > log_limit else None
        return {'series': result,
                'logs': {'lines': lines, 'total': len(matched), 'nextCursor': next_cursor},
                'counts': {'logs': len(data['logs']), 'pages': len(data['pages']), **{name: len(data[name]) for name in SERIES}},
                'bounds': {'logs': MAX_LOG_LINES, 'samples': MAX_SAMPLES, 'logLine': MAX_LOG_LINE}}


def source_pages(store, sid):
    """(pageIndex, raw page) a kept source journaled with ``sync_page``, in journal order (tolerant replay)."""
    path = store.path(sid, '.source')
    records, _torn = store.records_path(path)  # A torn tail only loses its last pages.
    wanted = [r.get('rawHash') for r in records if r.get('kind') == 'sync_page']
    if not wanted:
        return []
    from sync import storage_buffers
    parser = Reassembler()
    pages = {}
    for record in records:
        kind = record.get('kind')
        try:
            if kind == 'reassembly_checkpoint':
                parser = Reassembler()
                parser.restore_checkpoint(record)
            elif kind == 'notification':
                payload = parser.push_record(record)
                if payload is not None:
                    for _session, _run, index, raw_page, error in storage_buffers(payload):
                        if not error:
                            pages[hashlib.sha256(raw_page).hexdigest()] = (index, raw_page)
        except ProtocolError:
            continue  # A damaged record loses at most its own pages' telemetry.
    found, seen = [], set()
    for raw_hash in wanted:
        if raw_hash in pages and raw_hash not in seen:
            seen.add(raw_hash)
            found.append(pages[raw_hash])
    return found


def pending_sources(store, telemetry):
    telemetry.load()
    result = []
    for path in sorted(store.directory.glob('*.source')):
        try:
            sid = session_id(path.stem)
        except Exception:
            continue
        if sid not in telemetry.scanned and not store.path(sid, '.deleted').exists():
            result.append(sid)
    return result


def backfill_next(store, telemetry):
    """Extract telemetry from one kept source not scanned yet. Read-only for audio and sources."""
    pending = pending_sources(store, telemetry)
    if not pending:
        return {'done': True, 'remaining': 0}
    sid = pending[0]
    try:
        raw_pages = source_pages(store, sid)
    except (StorageError, OSError, ValueError):
        raw_pages = []  # Unreadable here; marked scanned so it is never retried in a loop.
    items = [(page_key(raw), page_telemetry(raw, index)) for index, raw in raw_pages]
    added = telemetry.merge(items, [sid])
    telemetry.save()
    return {'done': len(pending) == 1, 'remaining': len(pending) - 1, 'sessionId': sid,
            'pages': len(raw_pages), 'added': added}


# Firmware errors from the microphone path. On 2026-11-27 the pendant logged a
# burst of these (frame alloc -12, PDM read -61) and then saved no audio for
# days while still reporting RECORDING; only a restart brought the mic back.
MIC_FAULT = re.compile(r'<err>\s*(?:omni_mic|pdm_mic|audio):')
BOOT_TOLERANCE_MS = 60_000  # bootMs = page clock - time since boot; clock syncs move it a little


def _boot_at(resets, page):
    """bootMs of the newest reset record at or before ``page`` (None if unknown)."""
    best = None
    for x in resets:
        p, boot = x.get('pageIndex'), x.get('bootMs')
        if type(p) is int and type(boot) is int and p <= page and (best is None or p >= best[0]):
            best = (p, boot)
    return None if best is None else best[1]


def _newest_ms(items):
    return max((x['epochMs'] for x in items if type(x.get('epochMs')) is int), default=None)


def activity(data):
    """Pendant-clock times of the newest page seen and of the newest recording or storage event.

    The pendant starts and stops recording with speech. ``quietMs`` is how long
    it had been quiet when its newest copied page was written (None if unknown).
    """
    newest = max((v for v in (_newest_ms(data.get(name) or []) for name in ('logs', 'battery', 'resets', 'recording', 'storage')) if v is not None), default=None)
    last = max((v for v in (_newest_ms(data.get(name) or []) for name in ('recording', 'storage')) if v is not None), default=None)
    quiet = None if newest is None or last is None else max(0, newest - last)
    return {'newestMs': newest, 'lastActivityMs': last, 'quietMs': quiet}


def _latest(items):
    dated = [x for x in items or [] if type(x.get('epochMs')) is int]
    return max(dated, key=lambda x: x['epochMs']) if dated else None


def vitals(data, day_ms=24 * 3600 * 1000):
    """What the pendant last said about itself, for the "is it alive" line: battery,
    recording state and restarts, each with the pendant-clock time it was written.

    Known only up to the newest copied page, so every value carries its own time.
    """
    out = {}
    battery = _latest(data.get('battery'))
    if battery is not None and type(battery.get('soc')) is int and 0 <= battery['soc'] <= 100:
        out['battery'] = {'soc': battery['soc'], 'epochMs': battery['epochMs'],
                          'charging': battery.get('usb') == 'connected' if battery.get('usb') in ('connected', 'disconnected') else None}
    recording = _latest(data.get('recording'))
    if recording is not None and recording.get('state') in ('recording', 'not_recording'):
        out['recording'] = {'on': recording['state'] == 'recording', 'epochMs': recording['epochMs']}
    boots = sorted({x['bootMs'] for x in data.get('resets') or [] if type(x.get('bootMs')) is int})
    if boots:
        merged = [boots[0]]
        for boot in boots[1:]:
            if boot - merged[-1] > BOOT_MATCH_MS:
                merged.append(boot)
        newest = activity(data)['newestMs'] or merged[-1]
        out['restarts'] = {'lastBootMs': merged[-1], 'lastDay': sum(1 for b in merged if newest - day_ms < b <= newest)}
    return out


def mic_status(data):
    """Mic fault state (see ``_mic_fault``) plus recent recording activity and vitals."""
    return {**_mic_fault(data), **activity(data), 'vitals': vitals(data)}


def _mic_fault(data):
    """Whether the pendant's microphone is in a fault it has not recovered from.

    A fault is the newest firmware log line from the mic path. It is cleared by
    evidence that recording works again after it: a storage or recording event
    on a later page (the fault page and the one after it can still carry the
    events that triggered the failure), or a restart (a different boot time).
    """
    errors = [x for x in data.get('logs') or [] if type(x.get('pageIndex')) is int and MIC_FAULT.search(x.get('line') or '')]
    if not errors:
        return {'fault': False}
    page = max(x['pageIndex'] for x in errors)
    burst = [x for x in errors if x['pageIndex'] >= page - 1]
    at = max((x.get('epochMs') for x in burst if type(x.get('epochMs')) is int), default=None)
    for name in ('storage', 'recording'):
        if any(type(x.get('pageIndex')) is int and x['pageIndex'] > page + 1 for x in data.get(name) or []):
            return {'fault': False, 'recoveredAfterPage': page}
    resets = data.get('resets') or []
    before = _boot_at(resets, page)
    if before is not None and any(type(x.get('pageIndex')) is int and x['pageIndex'] > page and type(x.get('bootMs')) is int
                                  and abs(x['bootMs'] - before) > BOOT_TOLERANCE_MS for x in resets):
        return {'fault': False, 'recoveredAfterPage': page}
    return {'fault': True, 'pageIndex': page, 'epochMs': at, 'errors': len(burst),
            'line': (burst[-1].get('line') or '')[:200]}
