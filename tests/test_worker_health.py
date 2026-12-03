import asyncio
import base64
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
import health
import main


class HealthTests(unittest.TestCase):
    def check_failure(self, failed):
        def importer(name):
            if name in failed:
                raise ImportError('DLL load failed: C:\\Users\\PrivatePerson\\secret-recording.wav API_KEY=private')
        return health.inspect(importer)

    def test_all_dependencies_available(self):
        report = health.inspect(lambda name: object())
        self.assertTrue(all(report['capabilities'].values()))
        self.assertTrue(all(d['ok'] for d in report['dependencies']))

    def test_transcription_failure_does_not_disable_ble_or_capture(self):
        for name in ('numpy', 'ctranslate2', 'faster_whisper'):
            with self.subTest(name=name):
                caps = self.check_failure({name})['capabilities']
                self.assertTrue(caps['storage'])
                self.assertTrue(caps['ble'])
                self.assertTrue(caps['capture'])
                self.assertFalse(caps['transcription'])

    def test_codec_failure_keeps_bluetooth_available(self):
        caps = self.check_failure({'av'})['capabilities']
        self.assertTrue(caps['ble'])
        self.assertFalse(caps['capture'])
        self.assertFalse(caps['transcription'])

    def test_ble_failure_does_not_disable_transcription(self):
        caps = self.check_failure({'bleak'})['capabilities']
        self.assertTrue(caps['transcription'])
        self.assertFalse(caps['ble'])
        self.assertFalse(caps['capture'])

    def test_crypto_failure_refuses_native_operations(self):
        caps = self.check_failure({health.DEPENDENCIES[0]})['capabilities']
        self.assertFalse(any(caps.values()))

    def test_raw_error_contents_are_not_reported(self):
        report = json.dumps(self.check_failure({'av'}))
        for private in ('PrivatePerson', 'secret-recording', 'API_KEY', 'C:', 'private'):
            self.assertNotIn(private, report)
        self.assertIn('native-dll', report)

    def test_missing_module_and_winerror_are_structured(self):
        error = ModuleNotFoundError('private path', name='winrt.windows.devices.bluetooth')
        record = health.safe_failure('bleak', error)
        self.assertEqual(record['missingModule'], 'winrt.windows.devices.bluetooth')
        self.assertEqual(record['category'], 'missing-package')
        error = OSError('private path')
        error.winerror = 126
        record = health.safe_failure('av', error)
        self.assertEqual(record['winerror'], 126)
        self.assertEqual(record['category'], 'native-dll')

    def test_windows_backend_failure_is_reported_separately(self):
        with patch('health.sys.platform', 'win32'):
            report = self.check_failure({'bleak.backends.winrt.scanner'})
        self.assertFalse(report['capabilities']['ble'])
        self.assertTrue(report['capabilities']['transcription'])
        self.assertTrue(any(d['name'] == 'bleak.backends.winrt.scanner' and not d['ok'] for d in report['dependencies']))

    def test_progress_reports_only_fixed_dependency_names(self):
        stages = []
        health.inspect(lambda name: object(), progress=stages.append)
        self.assertEqual(stages, list(health.DEPENDENCIES))

    def test_core_role_never_imports_numerical_libraries(self):
        names = []
        result = health.inspect(lambda name: names.append(name), role='core')
        self.assertTrue(result['capabilities']['ble'])
        self.assertTrue(result['capabilities']['capture'])
        self.assertFalse(result['capabilities']['transcription'])
        self.assertFalse(any(name in names for name in ('numpy', 'ctranslate2', 'faster_whisper')))

    def test_transcription_role_has_no_bluetooth_imports(self):
        names = []
        result = health.inspect(lambda name: names.append(name), role='transcription')
        self.assertTrue(result['capabilities']['transcription'])
        self.assertFalse(result['capabilities']['ble'])
        self.assertFalse(any(name.startswith('bleak') for name in names))
        self.assertLess(names.index('numpy'), names.index('av'))

    def test_dependency_completion_records_are_safe(self):
        records = []
        health.inspect(lambda name: object(), completed=records.append, role='core')
        self.assertTrue(all(set(record) == {'name', 'ok'} for record in records))

    def test_invalid_module_identifier_is_omitted(self):
        error = ModuleNotFoundError('private', name='C:\\Users\\Private\\recording.wav')
        self.assertNotIn('missingModule', health.safe_failure('bleak', error))


class InitializeHealthTests(unittest.IsolatedAsyncioTestCase):
    async def test_storage_failure_leaves_existing_data_untouched(self):
        worker = main.Worker(lambda message: None)
        report = health.inspect(lambda name: (_ for _ in ()).throw(ImportError('private')))
        with tempfile.TemporaryDirectory() as temp:
            sentinel = Path(temp) / 'keep.enc'
            sentinel.write_bytes(b'encrypted-existing-data')
            with patch('main.inspect_health', return_value=report):
                result = await worker.initialize({'root': temp, 'key_b64': base64.b64encode(bytes(32)).decode()})
            self.assertFalse(result['initialized'])
            self.assertIsNone(worker.store)
            self.assertEqual(sentinel.read_bytes(), b'encrypted-existing-data')
            self.assertEqual(list(Path(temp).iterdir()), [sentinel])

    async def test_initialized_with_stt_unavailable(self):
        worker = main.Worker(lambda message: None)
        report = health.inspect(lambda name: object())
        report['capabilities']['transcription'] = False
        with tempfile.TemporaryDirectory() as temp:
            with patch('main.inspect_health', return_value=report):
                result = await worker.initialize({'root': temp, 'key_b64': base64.b64encode(bytes(32)).decode()})
            self.assertTrue(result['initialized'])
            self.assertTrue(result['capabilities']['ble'])
            self.assertFalse(result['capabilities']['transcription'])
            await worker.dispatch('shutdown', {})
            await asyncio.sleep(0)
    async def test_transcription_role_does_not_recover_or_change_capture_journal(self):
        worker = main.Worker(lambda message: None, role='transcription')
        worker.bootstrap_health = health.inspect(lambda name: object(), role='transcription')
        with tempfile.TemporaryDirectory() as temp:
            audio = Path(temp) / 'audio'
            audio.mkdir()
            evidence = audio / '00000000-0000-4000-8000-000000000001.journal'
            evidence.write_bytes(b'keep-encrypted-capture-evidence')
            with patch('main.AudioStore.recover', side_effect=AssertionError('must not recover')):
                result = await worker.initialize({'root': temp, 'key_b64': base64.b64encode(bytes(32)).decode()})
            self.assertTrue(result['initialized'])
            self.assertIsNone(worker.consumer)
            self.assertEqual(evidence.read_bytes(), b'keep-encrypted-capture-evidence')
            with self.assertRaises(main.WorkerError):
                await worker.dispatch('scan', {})
            await worker.dispatch('shutdown', {})


class BootstrapOrderTests(unittest.TestCase):
    def test_stt_imports_on_main_thread_before_any_input_reader(self):
        import subprocess
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / 'test_bootstrap.py'
            worker_dir = str(Path(main.__file__).parent)
            script.write_text("import sys,threading\nsys.path.insert(0," + repr(worker_dir) + ")\nimport main,health\ndef probe(**kwargs):\n def importer(name):\n  assert threading.current_thread() is threading.main_thread()\n  assert not any(t.name == 'ndjson-input' for t in threading.enumerate())\n return health.inspect(importer=importer,**kwargs)\nmain.inspect_health=probe\nmain.run('transcription')\n")
            requests = [{'id': 'init', 'method': 'initialize', 'params': {'root': temp, 'key_b64': base64.b64encode(bytes(32)).decode()}}, {'id': 'stop', 'method': 'shutdown', 'params': {}}]
            result = subprocess.run([sys.executable, '-I', '-u', str(script)], input=''.join(json.dumps(r)+'\n' for r in requests), text=True, capture_output=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            messages = [json.loads(line) for line in result.stdout.splitlines()]
            boot = next(i for i,m in enumerate(messages) if m.get('event') == 'runtime_bootstrap')
            init = next(i for i,m in enumerate(messages) if m.get('id') == 'init')
            self.assertLess(boot, init)
            self.assertTrue(messages[init]['ok'])
            self.assertTrue(messages[boot]['data']['beforeInputReader'])


if __name__ == '__main__':
    unittest.main()
