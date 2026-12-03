import asyncio
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
import main
import telemetry
from protocol import fields

BOOT = 1795841841333
ERRORS = ['[00:55:55.637,573] <err> omni_mic: Omni mic frame alloc failed: -12',
          '[00:55:56.494,781] <err> audio: PDM mic read failed: -61']


def log(page, line, at=1795845208586):
    return {'pageIndex': page, 'epochMs': at, 'level': 'error' if '<err>' in line else 'info', 'line': line}


def data(**extra):
    base = {'logs': [log(100, '[00:55:32.050] <inf> storage: Session num:3006 started with err:0')],
            'resets': [{'pageIndex': 90, 'bootMs': BOOT}], 'storage': [{'pageIndex': 99, 'event': 'start'}],
            'recording': [{'pageIndex': 99, 'state': 'recording'}]}
    base.update(extra)
    return base


class MicStatusTests(unittest.TestCase):
    def test_no_mic_errors_is_no_fault(self):
        self.assertEqual(telemetry._mic_fault(data()), {'fault': False})

    def test_a_mic_error_burst_with_nothing_recorded_after_is_a_fault(self):
        d = data()
        d['logs'] += [log(101, ERRORS[0]), log(102, ERRORS[1]), log(102, '[00:55:56.497] <inf> scheduler_ble: Recording state set to RECORDING')]
        d['storage'].append({'pageIndex': 102, 'event': 'start'})  # the restart of recording that produced nothing
        d['resets'] += [{'pageIndex': 400, 'bootMs': BOOT + 40}]  # the same boot, later pages: status only
        status = telemetry._mic_fault(d)
        self.assertTrue(status['fault'])
        self.assertEqual(status['pageIndex'], 102)
        self.assertEqual(status['errors'], 2)
        self.assertIn('PDM mic read failed', status['line'])

    def test_recording_again_on_a_later_page_clears_the_fault(self):
        d = data(logs=[log(101, ERRORS[0])])
        d['recording'].append({'pageIndex': 140, 'state': 'not_recording'})
        self.assertEqual(telemetry._mic_fault(d), {'fault': False, 'recoveredAfterPage': 101})

    def test_a_restart_clears_the_fault(self):
        d = data(logs=[log(101, ERRORS[0])])
        d['resets'].append({'pageIndex': 500, 'bootMs': BOOT + 208_000_000})
        self.assertEqual(telemetry._mic_fault(d), {'fault': False, 'recoveredAfterPage': 101})

    def test_other_firmware_errors_are_not_mic_faults(self):
        d = data(logs=[log(101, '[12:20:06.492] <err> bluetooth: Failed to update connection parameters: -120')])
        self.assertEqual(telemetry._mic_fault(d), {'fault': False})


class ActivityTests(unittest.TestCase):
    def test_quiet_time_is_measured_on_the_pendant_clock(self):
        d = {'logs': [{'pageIndex': 5, 'epochMs': 1_000_000, 'line': 'x'}], 'battery': [{'pageIndex': 6, 'epochMs': 1_400_000}],
             'recording': [{'pageIndex': 4, 'epochMs': 900_000, 'state': 'not_recording'}], 'storage': []}
        status = telemetry.mic_status(d)
        self.assertFalse(status['fault'])
        self.assertEqual((status['newestMs'], status['lastActivityMs'], status['quietMs']), (1_400_000, 900_000, 500_000))

    def test_unknown_activity_has_no_quiet_time(self):
        self.assertIsNone(telemetry.mic_status({'logs': []})['quietMs'])


class RestartCommandTests(unittest.TestCase):
    def test_restart_sends_only_reset_device_and_never_factory_reset(self):
        sent = []

        class Client:
            is_connected = True

            async def write_gatt_char(self, char, data, response=False):
                sent.append(data)

        class Tx:
            properties = ['write']

        async def scenario():
            worker = main.Worker(lambda m: None)
            worker.client, worker.tx = Client(), Tx()
            return await worker.restart_device()

        self.assertEqual(asyncio.run(scenario()), {'sent': True})
        self.assertEqual(len(sent), 1)
        wrapper = list(fields(sent[0]))
        inner = list(fields(wrapper[3][2]))
        self.assertEqual([n for n, _, _ in inner], [11, 30])
        self.assertEqual(inner[0][2], b'')

    def test_restart_waits_for_a_copy_and_needs_a_connection(self):
        async def scenario(capture):
            worker = main.Worker(lambda m: None)
            worker.capture = capture
            return await worker.restart_device()

        with self.assertRaisesRegex(main.WorkerError, 'Connect the pendant'):
            asyncio.run(scenario(None))
        with self.assertRaisesRegex(main.WorkerError, 'current copy'):
            asyncio.run(scenario(object()))


if __name__ == '__main__':
    unittest.main()
