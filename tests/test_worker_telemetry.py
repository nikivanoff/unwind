"""Pendant telemetry from stored pages: parsing, redaction, dedup, bounds, copy and backfill."""
import asyncio
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import main
import protocol as p
import telemetry
from storage import AudioStore
from sync import load_encrypted
from telemetry import TelemetryStore, page_key, page_telemetry
import test_worker_release as release_fixture
from test_worker_status_pages import buffer_payload, status_payload_page
from test_worker_sync import HAS_RUNTIME, PACKETS, bytes_field, page_payload, status_payload

CLOCK = 1_760_000_000_000
MAC = b'C0:FF:EE:12:34:56'


def varint_signed(value):
    return value + (1 << 64) if value < 0 else value


def chunk(field, body, offset=None):
    return bytes_field(3, (p.int_field(1, varint_signed(offset)) if offset is not None else b'') + bytes_field(field, body))


def rich_page(clock=CLOCK, uptime=7_000, extra=b''):
    battery = (p.int_field(1, 1) + p.int_field(2, 3871) + p.int_field(3, varint_signed(-42)) +
               p.int_field(4, 29) + p.int_field(5, 63) + p.int_field(7, 1) + p.int_field(9, 1))
    runtime = p.int_field(1, 7) + p.int_field(3, 1000) + p.int_field(8, 0)
    recording = p.int_field(1, 1) + p.int_field(2, 1) + p.int_field(3, 4)
    ble = p.int_field(1, 2) + p.int_field(2, varint_signed(-67)) + p.int_field(4, 0)
    button = p.int_field(1, 1) + p.int_field(6, CLOCK + 5)
    log = (b'\x1b[1;32m[01:06:30.646,636] <inf> storage: Session num:169 started with err:0\x1b[0m\n'
           b'[01:06:31.000,000] <wrn> ble: peer ' + MAC + b' (random) key 00112233445566778899aabbccddeeff\n')
    return (p.int_field(1, clock) + p.int_field(2, uptime) +
            chunk(6, battery, offset=10) + chunk(11, runtime) + chunk(9, recording) +
            chunk(12, p.int_field(1, 1)) + chunk(12, p.int_field(2, 1), offset=-5) + chunk(5, ble) +
            chunk(3, button) + chunk(10, bytes_field(1, log)) + chunk(8, b'') + extra)


class PageTelemetryTests(unittest.TestCase):
    def test_every_status_kind_is_parsed_with_signed_values_and_named_enums(self):
        t = page_telemetry(rich_page(), 42)
        at = {'uptimeMs': None, 'pageIndex': 42}
        self.assertEqual(t['battery'], [{'epochMs': CLOCK + 10, **at, 'soc': 63, 'voltageMv': 3871,
                                         'currentMa': -42, 'temperature': 29, 'state': 'charging', 'usb': 'connected',
                                         'overTemperature': True, 'underTemperature': False}])
        self.assertEqual(t['resets'], [{'epochMs': CLOCK, **at, 'resetSource': 'power_on', 'bootMs': CLOCK - 7_000,
                                        'sinceBootMs': 7_000, 'lastPageIndex': 42, 'lastSinceBootMs': 7_000}])
        self.assertEqual(t['recording'], [{'epochMs': CLOCK, **at, 'state': 'recording', 'source': 'ambient_sound', 'vadLevel': 4}])
        self.assertEqual([(x['event'], x['epochMs']) for x in t['storage']], [('start', CLOCK), ('stop', CLOCK - 5)])
        self.assertEqual(t['ble'], [{'epochMs': CLOCK, **at, 'state': 'connected', 'rssi': -67, 'error': 0}])
        self.assertEqual(t['button'], [{'epochMs': CLOCK, **at, 'event': 'short_press', 'buttonEventAbsoluteTimestampMs': CLOCK + 5}])

    def test_log_lines_lose_ansi_codes_and_never_keep_addresses_or_long_hex(self):
        logs = page_telemetry(rich_page())['logs']
        self.assertEqual([x['level'] for x in logs], ['info', 'warning'])
        self.assertEqual(logs[0]['line'], '[01:06:30.646,636] <inf> storage: Session num:169 started with err:0')
        self.assertEqual(logs[1]['line'], '[01:06:31.000,000] <wrn> ble: peer [address] (random) key [hex]')
        self.assertEqual({x['epochMs'] for x in logs}, {CLOCK}, 'log lines carry the page time')
        text = json.dumps(logs)
        self.assertNotIn('\x1b', text)
        self.assertNotIn('C0:FF:EE', text.upper())
        for mac in ('aa-bb-cc-dd-ee-ff', 'AA:BB:CC:DD:EE:FF'):
            self.assertEqual(telemetry.clean_log_line('addr ' + mac + ' ok'), 'addr [address] ok')
        self.assertEqual(telemetry.clean_log_line('t [01:06:30.646,636] x'), 't [01:06:30.646,636] x', 'timestamps are not addresses')
        self.assertEqual(len(telemetry.clean_log_line('x' * 1000)), telemetry.MAX_LOG_LINE)

    def test_pages_from_before_the_clock_was_set_keep_boot_uptime_not_a_fake_date(self):
        t = page_telemetry(rich_page(clock=86_400_000, uptime=9_000))
        self.assertEqual((t['battery'][0]['epochMs'], t['battery'][0]['uptimeMs']), (None, 9_010))
        self.assertEqual((t['logs'][0]['epochMs'], t['logs'][0]['uptimeMs']), (None, 9_000))
        self.assertNotIn('bootMs', t['resets'][0])

    def test_audio_and_malformed_content_yield_no_telemetry_and_never_raise(self):
        audio = bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[0])))
        self.assertEqual(sum(len(v) for v in page_telemetry(audio).values()), 0)
        self.assertEqual(sum(len(v) for v in page_telemetry(b'\xff\xff').values()), 0)
        broken = rich_page(extra=bytes_field(3, bytes_field(6, b'\xff')))
        self.assertEqual(len(page_telemetry(broken)['battery']), 1, 'one malformed status message loses only itself')


class TelemetryStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AudioStore(self.temp.name, bytes(range(32)))

    def test_pages_are_counted_once_across_flushes_and_reloads(self):
        ts = TelemetryStore(self.store)
        ts.note_page(rich_page())
        ts.note_page(rich_page())
        self.assertEqual(ts.flush(), 1)
        again = TelemetryStore(self.store)
        again.note_page(rich_page())
        self.assertEqual(again.flush(), 0)
        self.assertEqual(again.merge([(page_key(rich_page()), page_telemetry(rich_page()))]), 0, 'backfill of the same page adds nothing')
        self.assertEqual(again.read()['counts']['battery'], 1)
        self.assertEqual(again.read()['counts']['logs'], 2)

    def test_file_is_encrypted_and_holds_no_address(self):
        ts = TelemetryStore(self.store)
        ts.note_page(rich_page())
        ts.flush()
        raw = (self.store.directory / '.telemetry.enc').read_bytes()
        self.assertTrue(raw.startswith(telemetry.TELEMETRY_MAGIC))
        self.assertNotIn(b'Session num', raw)
        body = json.dumps(load_encrypted(self.store, self.store.directory / '.telemetry.enc', telemetry.TELEMETRY_MAGIC, telemetry.TELEMETRY_AAD))
        self.assertIn('Session num:169', body)
        self.assertNotIn('C0:FF:EE', body.upper())

    def test_series_and_logs_are_bounded_keeping_the_newest(self):
        ts = TelemetryStore(self.store)
        with patch.object(telemetry, 'MAX_SAMPLES', 3), patch.object(telemetry, 'MAX_LOG_LINES', 4), patch.object(telemetry, 'MAX_SEEN_PAGES', 5):
            for i in range(8):
                ts.note_page(rich_page(clock=CLOCK + i * 60_000, uptime=7_000 + i * 60_000))
            ts.flush()
            data = ts.load()
        self.assertEqual([x['epochMs'] for x in data['battery']], [CLOCK + i * 60_000 + 10 for i in (5, 6, 7)])
        self.assertEqual(len(data['logs']), 4)
        self.assertEqual(data['logs'][-1]['epochMs'], CLOCK + 7 * 60_000)
        self.assertEqual(len(data['pages']), 5)

    def test_runtime_samples_of_one_boot_are_one_reset(self):
        ts = TelemetryStore(self.store)
        for i in range(4):  # Same boot: clock and uptime advance together.
            ts.note_page(rich_page(clock=CLOCK + i * 1000, uptime=7_000 + i * 1000))
        ts.note_page(rich_page(clock=CLOCK + 3_600_000, uptime=2_000))  # A later boot.
        ts.flush()
        self.assertEqual([r['bootMs'] for r in ts.load()['resets']], [CLOCK - 7_000, CLOCK + 3_598_000])

    def test_read_pages_logs_newest_first_with_text_and_level_filters(self):
        ts = TelemetryStore(self.store)
        for i in range(5):
            ts.note_page(rich_page(clock=CLOCK + i * 60_000))
        ts.flush()
        first = ts.read(log_limit=4)
        self.assertEqual(first['logs']['total'], 10)
        # The cursor is the id of the last line returned (stable while lines are added).
        self.assertEqual(first['logs']['nextCursor'], first['logs']['lines'][-1]['id'])
        self.assertEqual(first['logs']['lines'][0]['epochMs'], CLOCK + 4 * 60_000)
        middle = ts.read(log_cursor=first['logs']['nextCursor'], log_limit=4)
        last = ts.read(log_cursor=middle['logs']['nextCursor'], log_limit=4)
        self.assertEqual((len(last['logs']['lines']), last['logs']['nextCursor']), (2, None))
        ids = [x['id'] for page in (first, middle, last) for x in page['logs']['lines']]
        self.assertEqual(len(set(ids)), 10, 'every line exactly once')
        self.assertEqual(ts.read(level='warning')['logs']['total'], 5)
        self.assertEqual(ts.read(text='SESSION NUM')['logs']['total'], 5)
        self.assertEqual(ts.read(series=['battery'], sample_limit=2)['series'], {'battery': ts.load()['battery'][-2:]})

    def test_a_version_1_file_is_discarded_so_the_backfill_rebuilds_it_with_page_order(self):
        from sync import atomic_encrypted
        v1 = {'version': 1, 'pages': ['x'], 'sources': ['y'], 'logs': [{'epochMs': None, 'uptimeMs': 1, 'level': None, 'line': 'l'}],
              **{name: [] for name in telemetry.SERIES}}
        atomic_encrypted(self.store, self.store.directory / '.telemetry.enc', v1, telemetry.TELEMETRY_MAGIC, telemetry.TELEMETRY_AAD)
        ts = TelemetryStore(self.store)
        self.assertEqual(ts.read()['counts']['pages'], 0)
        self.assertEqual(ts.scanned, set(), 'every kept source is scanned again')

    def test_unreadable_file_is_rebuilt_rather_than_trusted(self):
        (self.store.directory / '.telemetry.enc').write_bytes(b'PLOCT1' + b'\x00' * 40)
        ts = TelemetryStore(self.store)
        self.assertEqual(ts.read()['counts']['pages'], 0)


def log_page(text, clock=CLOCK, uptime=7_000, runtime=False):
    body = p.int_field(1, clock) + p.int_field(2, uptime)
    if runtime:
        body += chunk(11, p.int_field(1, uptime) + p.int_field(8, 0))
    for piece in ([text] if isinstance(text, bytes) else text):
        body += chunk(10, bytes_field(1, piece))
    return body


class RedactionTests(unittest.TestCase):
    def test_addresses_touching_separators_or_without_separators_are_redacted(self):
        clean = telemetry.clean_log_line
        cases = {
            'peer:AA:BB:CC:DD:EE:FF': 'peer:[address]',
            'Connected: AA:BB:CC:DD:EE:FF:': 'Connected: [address]:',
            'peer AA:BB:CC:DD:EE:FF: connected': 'peer [address]: connected',
            'mac AA:BB:CC:DD:EE:FF-1': 'mac [address]-1',
            'x-AA-BB-CC-DD-EE-FF': 'x-[address]',
            'addr:aa:bb:cc:dd:ee:ff': 'addr:[address]',
            'id AABBCCDDEEFF ok': 'id [address] ok',
            'id 0xAABBCCDDEEFF': 'id [address]',
            'id=aabbccddeeff,': 'id=[address],',
            'Identity: AA:BB:CC:DD:EE:FF (random)': 'Identity: [address] (random)',
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(clean(raw), expected)
        for kept in ('[01:06:30.646,636] <inf> storage: Session num:169 started with err:0', 'heap 12345 used 678', 'v1.1.20'):
            self.assertEqual(clean(kept), kept)

    def test_space_dot_and_underscore_separated_hex_runs_are_redacted(self):
        clean = telemetry.clean_log_line
        cases = {
            '<dbg> bt_hci: ff ee dd cc bb aa': '<dbg> bt_hci: [hex]',
            'dump: 01 02 03 04 05 06 07 08 09 0a 0b 0c end': 'dump: [hex] end',
            'peer ff.ee.dd.cc.bb.aa ok': 'peer [address] ok',
            'peer ff_ee_dd_cc_bb_aa': 'peer [address]',
            'key 00_11_22_33_44_55_66_77': 'key [hex]',
            'cisco aabb.ccdd.eeff (random)': 'cisco [address] (random)',
            'mac=AABB.CCDD.EEFF,': 'mac=[address],',
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(clean(raw), expected)
        for kept in ('[01:06:30.646,636] <inf> scheduler_ble: Recording while charging, LED alternating colors',
                     'be ad be fed cafe face', 'ab cd ef 12 34', 'at 12:34:56 on 2026.11.26', 'fw 1.10.2 ok',
                     'Setting charge LED (GREEN)', 'a deed added to bead'):
            with self.subTest(kept=kept):
                self.assertEqual(clean(kept), kept)

    def test_older_stored_telemetry_is_rebuilt_so_lines_are_redacted_again(self):
        self.assertGreaterEqual(telemetry.TELEMETRY_VERSION, 4, "v3 kept halves of separated addresses split across pages")

    def test_usb_status_chunks_are_kept_as_the_usb_power_series(self):
        page = p.int_field(1, CLOCK) + p.int_field(2, 7_000) + chunk(7, p.int_field(1, 1), offset=3) + chunk(7, b'', offset=9)
        t = page_telemetry(page, 5)
        self.assertEqual(t['usb'], [{'epochMs': CLOCK + 3, 'uptimeMs': None, 'pageIndex': 5, 'state': 'connected'},
                                    {'epochMs': CLOCK + 9, 'uptimeMs': None, 'pageIndex': 5, 'state': 'disconnected'}])
        self.assertIn('usb', telemetry.SERIES)

    def test_a_line_split_across_log_chunks_of_one_page_is_rejoined_before_redaction(self):
        logs = page_telemetry(log_page([b'[01:00:00.000,000] <inf> bt: peer AA:BB:CC', b':DD:EE:FF (random)\n']))['logs']
        self.assertEqual([x['line'] for x in logs], ['[01:00:00.000,000] <inf> bt: peer [address] (random)'])
        self.assertEqual(logs[0]['level'], 'info')

    def test_a_line_split_across_pages_never_keeps_either_half_of_an_address(self):
        head = page_telemetry(log_page(b'[01:00:00.000,000] <inf> ok\n[01:00:01.000,000] <inf> bt: peer AA:BB:CC'))['logs']
        tail = page_telemetry(log_page(b':DD:EE:FF (random)\n[01:00:02.000,000] <inf> next\n'))['logs']
        text = json.dumps([x['line'] for x in head + tail]).upper()
        for fragment in ('AA:BB', 'BB:CC', 'DD:EE', 'EE:FF'):
            self.assertNotIn(fragment, text)
        self.assertEqual(head[0]['line'], '[01:00:00.000,000] <inf> ok', 'whole lines are untouched')
        self.assertEqual(tail[-1]['line'], '[01:00:02.000,000] <inf> next')
        bare = page_telemetry(log_page(b'EEFF ok\n'))['logs']
        self.assertEqual(bare[0]['line'], '[address] ok')


    def test_separated_and_dotted_halves_split_across_pages_are_not_kept(self):
        clean = telemetry.clean_log_line
        cases = [
            (('addr ff ee dd', False, True), 'addr [address]'),
            (('cc bb aa connected', True, False), '[address] connected'),
            (('mac aabb.ccdd', False, True), 'mac [address]'),
            (('.eeff ok', True, False), '[address] ok'),
            (('peer ff_ee_dd', False, True), 'peer [address]'),
            (('_cc_bb_aa (random)', True, False), '[address] (random)'),
            (('dump 01 02 03 04 05 06 07 08  09 0a', False, True), 'dump [hex]'),
        ]
        for (raw, head, tail), expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(clean(raw, head=head, tail=tail), expected)
        self.assertEqual(clean('[01:00:00.000,000] <inf> ok', head=True, tail=True), '[01:00:00.000,000] <inf> ok')

    def test_hexdump_groups_after_a_double_space_are_redacted_with_the_run(self):
        clean = telemetry.clean_log_line
        self.assertEqual(clean('data 01 02 03 04 05 06 07 08  09 0a 0b 0c'), 'data [hex]')
        self.assertEqual(clean('data 01 02 03 04 05 06 07 08  09 0a 0b 0c 0d 0e 0f 10 end'), 'data [hex] end')

class OrderingAndResetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AudioStore(self.temp.name, bytes(range(32)))

    def test_runtime_samples_on_unclocked_pages_of_one_boot_are_one_reset(self):
        ts = TelemetryStore(self.store)
        for i, up in enumerate((1000, 2000, 3000)):
            ts.note_page(log_page(b'x\n', clock=0, uptime=up, runtime=True), 100 + i)
        ts.note_page(log_page(b'x\n', clock=CLOCK, uptime=4000, runtime=True), 103)
        ts.flush()
        resets = ts.load()['resets']
        self.assertEqual(len(resets), 1, resets)
        self.assertEqual(resets[0]['bootMs'], CLOCK - 4000, 'the boot learns its time from a clocked sample')

    def test_a_clock_correction_within_one_boot_is_not_a_second_reset(self):
        ts = TelemetryStore(self.store)
        ts.note_page(log_page(b'x\n', clock=CLOCK, uptime=10_000, runtime=True), 10)
        ts.note_page(log_page(b'x\n', clock=CLOCK + 60_000 + 45_000, uptime=70_000, runtime=True), 20)  # clock moved 45 s
        ts.note_page(log_page(b'x\n', clock=CLOCK + 3_600_000, uptime=1_000, runtime=True), 30)  # a real reboot
        ts.flush()
        self.assertEqual(len(ts.load()['resets']), 2)
        # Pages merged later, even out of order, still fold into their boots.
        again = TelemetryStore(self.store)
        again.note_page(log_page(b'y\n', clock=CLOCK + 30_000, uptime=40_000, runtime=True), 15)
        again.flush()
        self.assertEqual(len(again.load()['resets']), 2)

    def test_unclocked_pages_after_a_reboot_are_ordered_and_kept_as_newest(self):
        ts = TelemetryStore(self.store)
        ts.note_page(log_page(b'old clocked line\n', clock=CLOCK, uptime=50_000), 10)
        for i, up in enumerate((1000, 2000, 3000)):
            ts.note_page(log_page(b'new unclocked boot line %d\n' % up, clock=0, uptime=up), 11 + i)
        ts.flush()
        lines = [x['line'] for x in ts.read(log_limit=10)['logs']['lines']]
        self.assertEqual(lines, ['new unclocked boot line 3000', 'new unclocked boot line 2000',
                                 'new unclocked boot line 1000', 'old clocked line'])
        with patch.object(telemetry, 'MAX_LOG_LINES', 3):
            ts.note_page(log_page(b'newest unclocked line\n', clock=0, uptime=4000), 14)
            ts.flush()
        kept = [x['line'] for x in ts.read(log_limit=10)['logs']['lines']]
        self.assertEqual(kept, ['newest unclocked line', 'new unclocked boot line 3000', 'new unclocked boot line 2000'])

    def test_log_cursor_is_stable_while_a_copy_adds_newer_lines(self):
        ts = TelemetryStore(self.store)
        for i in range(6):
            ts.note_page(log_page(b'line %d\n' % i, clock=CLOCK + i * 1000), i)
        ts.flush()
        first = ts.read(log_limit=3)['logs']
        self.assertEqual([x['line'] for x in first['lines']], ['line 5', 'line 4', 'line 3'])
        for i in range(6, 9):  # a running copy flushes newer pages between two requests
            ts.note_page(log_page(b'line %d\n' % i, clock=CLOCK + i * 1000), i)
        ts.flush()
        second = ts.read(log_cursor=first['nextCursor'], log_limit=3)['logs']
        self.assertEqual([x['line'] for x in second['lines']], ['line 2', 'line 1', 'line 0'])
        self.assertIsNone(second['nextCursor'])
        with patch.object(telemetry, 'MAX_LOG_LINES', 4):  # trimming past the cursor ends the listing
            ts.note_page(log_page(b'line 9\n', clock=CLOCK + 9000), 9)
            ts.flush()
        self.assertEqual(ts.read(log_cursor=first['nextCursor'], log_limit=3)['logs']['lines'], [])


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class CopyAndBackfillTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release_fixture.ReleaseTests.asyncSetUp
    asyncTearDown = release_fixture.ReleaseTests.asyncTearDown
    copy = __import__('test_worker_status_pages').StatusPageCopyTests.copy

    def audio_with_status(self, index):
        raw = bytes_field(3, bytes_field(2, bytes_field(4, PACKETS[0]))) + chunk(6, p.int_field(5, 70))
        return buffer_payload(index, p.int_field(1, CLOCK + index) + raw)

    async def read(self, **params):
        return await self.worker.dispatch('read_telemetry', params)

    async def test_copy_extracts_telemetry_from_every_page_once(self):
        sid, result = await self.copy([self.audio_with_status(10), status_payload_page(11)])
        self.assertTrue(result['complete'])
        data = await self.read()
        self.assertEqual([x['soc'] for x in data['series']['battery']], [81, 70], 'ordered by page time')
        self.assertEqual(data['counts']['battery'], 2, 'the audio page\'s status chunk counts too')
        self.assertEqual(data['counts']['logs'], 1)
        self.assertEqual(data['counts']['storage'], 1)
        # A later copy that receives the same pages adds nothing.
        await self.copy([self.audio_with_status(10), status_payload_page(11)])
        self.assertEqual((await self.read())['counts']['battery'], 2)
        # The copy marked its part scanned: the backfill has nothing left to do.
        self.assertEqual(await self.worker.dispatch('backfill_telemetry', {}), {'done': True, 'remaining': 0})

    async def test_backfill_recovers_kept_sources_one_at_a_time_without_double_counting(self):
        first, _ = await self.copy([status_payload_page(10), status_payload_page(11, clock=CLOCK + 1)])
        second, _ = await self.copy([self.audio_with_status(12)], oldest=12)
        expected = (await self.read())['counts']
        copied_battery = (await self.read())['series']['battery']
        self.assertTrue(copied_battery and {x['pageIndex'] for x in copied_battery} <= {10, 11, 12}, 'the copy records each page index')
        # A store from before telemetry existed: no telemetry file at all.
        (self.worker.store.directory / '.telemetry.enc').unlink()
        self.worker.telemetry = None
        sources_before = {x.name: x.read_bytes() for x in self.worker.store.directory.glob('*.source')}
        steps = []
        for _ in range(5):
            step = await self.worker.dispatch('backfill_telemetry', {})
            steps.append(step)
            if step['done']:
                break
        self.assertEqual(len(steps), 2, 'one source per call')
        self.assertEqual(sorted(s['sessionId'] for s in steps), sorted([first, second]))
        self.assertEqual((await self.read())['counts'], expected)
        self.assertEqual((await self.read())['series']['battery'], copied_battery, 'the backfill keeps each page index')
        self.assertEqual(await self.worker.dispatch('backfill_telemetry', {}), {'done': True, 'remaining': 0})
        self.assertEqual((await self.read())['counts'], expected, 'a second pass never double counts')
        self.assertEqual({x.name: x.read_bytes() for x in self.worker.store.directory.glob('*.source')}, sources_before, 'read-only for sources')

    async def test_backfill_never_runs_during_a_copy_and_reads_are_validated(self):
        self.client.status = status_payload(10, 11)
        await self.worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
        with self.assertRaisesRegex(main.WorkerError, 'only while no copy is running'):
            await self.worker.dispatch('backfill_telemetry', {})
        await self.worker.dispatch('stop_capture', {})
        for bad in ({'series': ['secret']}, {'sampleLimit': 5001}, {'logLimit': 0}, {'logCursor': -1},
                    {'logCursor': 1 << 53}, {'filter': 'x' * 201}, {'level': 'trace'}):
            with self.subTest(params=bad), self.assertRaises(main.WorkerError):
                await self.read(**bad)
        # A cursor is a line id, not an offset, so it may exceed the line bound.
        self.assertEqual((await self.read(logCursor=telemetry.MAX_LOG_LINES + 1))['logs']['lines'], [])

    async def test_transcription_process_has_no_telemetry_access(self):
        worker = main.Worker(lambda _: None, role='transcription')
        for method in ('read_telemetry', 'backfill_telemetry'):
            with self.assertRaises(main.WorkerError):
                await worker.dispatch(method, {})


if __name__ == '__main__':
    unittest.main()
