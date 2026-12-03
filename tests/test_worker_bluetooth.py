import asyncio
import json
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
import main as m
from bluetooth_diagnostics import classify, message
from protocol import SERVICE_UUID


class BleakError(Exception):
    pass


class DiagnosticsTests(unittest.TestCase):
    def test_pairing_status_is_fixed_and_does_not_export_private_text(self):
        error = BleakError('Could not pair with device: REMOTE_DEVICE_HAS_ASSOCIATION')
        report = classify(error, 'connect_and_services')
        self.assertEqual(report['phase'], 'pairing')
        self.assertEqual(report['pairingStatus'], 'REMOTE_DEVICE_HAS_ASSOCIATION')
        self.assertIn('Windows pairing', message(report))
        self.assertNotIn('paired phone', message(report))

    def test_unknown_text_and_status_are_never_returned(self):
        secret = 'PRIVATE_KEY /private/audio.wav AA:BB:CC:DD:EE:FF'
        for error in (ValueError(secret), BleakError('Could not pair with device: '+secret)):
            output = json.dumps(classify(error, 'notification_setup')) + message(classify(error, 'notification_setup'))
            self.assertNotIn(secret, output)
            self.assertNotIn('PRIVATE_KEY', output)
            self.assertNotIn('AA:BB', output)
            self.assertNotIn('/private', output)

    def test_nested_native_code_survives_without_native_message(self):
        cause = OSError('PRIVATE_KEY C:\\Users\\Secret\\audio.wav')
        cause.winerror = -2147024891
        error = BleakError('Failure trying to pair with device!')
        error.__cause__ = cause
        report = classify(error, 'connect_and_services')
        self.assertEqual(report['phase'], 'pairing')
        self.assertEqual(report['winerror'], -2147024891)
        self.assertNotIn('PRIVATE_KEY', json.dumps(report) + message(report))

    def test_timeout_and_gatt_status_categories(self):
        self.assertEqual(classify(TimeoutError('private'), 'connect_and_services')['category'], 'timeout')
        self.assertEqual(classify(BleakError('Could not get GATT services: Access Denied'), 'connect_and_services')['category'], 'access_denied')
        self.assertEqual(classify(BleakError('Could not get GATT services: Unreachable'), 'connect_and_services')['category'], 'unreachable')
        self.assertEqual(classify(m.WorkerError('private'), 'service_validation')['category'], 'validation_failed')

    def test_pairing_unavailable_is_not_assumed_to_be_reset_requirement(self):
        report = classify(BleakError('Device does not support pairing'), 'connect_and_services')
        self.assertEqual(report['category'], 'pairing_unsupported')
        self.assertNotIn('factory reset', message(report))

    def test_invalid_codes_and_cyclic_causes_are_bounded(self):
        error = BleakError('private')
        error.__cause__ = error
        error.winerror = 'PRIVATE_KEY'
        report = classify(error, 'invented_private_phase')
        self.assertNotIn('winerror', report)
        self.assertEqual(report['phase'], 'connect_and_services')


class ScanTests(unittest.IsolatedAsyncioTestCase):
    async def test_omi_name_and_service_predicates_and_no_signal(self):
        values = [('', [SERVICE_UUID.upper()], True), ('My LIMITLESS', [], True), ('Pendant', [], True), ('Headphones', [], False), ('', [], False)]
        discovered = {}
        for index, (name, services, _) in enumerate(values):
            device = SimpleNamespace(address=f'TEST-{index}', name=name)
            adv = SimpleNamespace(local_name=name, service_uuids=services, rssi=-40-index)
            discovered[device.address] = (device, adv)
        class Scanner:
            @staticmethod
            async def discover(**kwargs):
                self.assertEqual(kwargs, {'timeout': 6.0, 'return_adv': True})
                return discovered
        module = ModuleType('bleak')
        module.BleakScanner = Scanner
        worker = m.Worker(lambda _: None)
        with patch.dict(sys.modules, {'bleak': module}):
            result = await worker.scan()
        self.assertEqual([row['compatible'] for row in result['devices']], [v[2] for v in values])
        self.assertEqual(len(worker.devices), len(values))

    async def test_scan_empty_does_not_invent_a_pendant(self):
        class Scanner:
            @staticmethod
            async def discover(**kwargs):
                return {}
        module = ModuleType('bleak')
        module.BleakScanner = Scanner
        with patch.dict(sys.modules, {'bleak': module}):
            self.assertEqual(await m.Worker(lambda _: None).scan(), {'devices': []})


if __name__ == '__main__':
    unittest.main()
