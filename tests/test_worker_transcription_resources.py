"""Low-resource local STT contract, single-model residency, and real offline Tiny."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import gc
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid
import weakref

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import audio
import main


class Samples:
    def __len__(self):
        return audio.RATE


class SegmentGenerator:
    def __init__(self, samples, cancel=None, on_next=None):
        self.samples = samples
        self.cancel = cancel
        self.on_next = on_next
        self.next_calls = 0
        self.closed = False

    def __next__(self):
        self.next_calls += 1
        if self.on_next:
            self.on_next()
        if self.next_calls > 1:
            raise StopIteration
        if self.cancel:
            self.cancel.set()
        return SimpleNamespace(start=0, end=.5, text=' test-only segment ')

    def close(self):
        self.closed = True
        self.samples = None


class ResourceCacheTests(unittest.TestCase):
    def setUp(self):
        audio._cached_model = None
        gc.collect()
        self.temp = tempfile.TemporaryDirectory()
        self.paths = [Path(self.temp.name) / name for name in ('one', 'two')]
        for path in self.paths:
            path.mkdir()
            for name in ('model.bin', 'config.json', 'tokenizer.json'):
                (path / name).write_bytes(b'local-test-only')
        self.constructors = []
        self.model_refs = []
        self.sample_refs = []
        self.generator_refs = []
        self.feed_options = []
        self.cancel = threading.Event()
        self.progress = []
        self.on_construct = None
        self.on_feed = None
        self.on_next = None
        owner = self

        class FakeModel:
            def __init__(self, path, **kwargs):
                # A replacement must not coexist with a previous cached model.
                owner.assertFalse(any(ref() is not None for ref in owner.model_refs))
                owner.constructors.append((path, kwargs))
                owner.model_refs.append(weakref.ref(self))
                if owner.on_construct:
                    owner.on_construct()

            def transcribe(self, samples, **kwargs):
                owner.feed_options.append(kwargs)
                generator = SegmentGenerator(samples, on_next=owner.on_next)
                owner.generator_refs.append(weakref.ref(generator))
                if owner.on_feed:
                    owner.on_feed(generator)
                return generator, None

        module = ModuleType('faster_whisper')
        module.WhisperModel = FakeModel
        self.modules = patch.dict(sys.modules, {'faster_whisper': module})
        self.modules.start()
        self.decoder = patch('audio.decode_media', side_effect=self.decode)
        self.decode_mock = self.decoder.start()

    def tearDown(self):
        self.decoder.stop()
        self.modules.stop()
        audio._cached_model = None
        gc.collect()
        self.temp.cleanup()

    def decode(self, data, cancel):
        audio.check_cancel(cancel)
        samples = Samples()
        self.sample_refs.append(weakref.ref(samples))
        return samples

    def transcribe(self, profile='background', path=None, progress=None, cancel=None):
        return audio.transcribe_local(b'private-test-audio', str(path or self.paths[0]), 'en',
                                      cancel or self.cancel, progress or self.progress.append, profile)

    def test_profiles_validate_and_manual_cpu_count_is_unchanged(self):
        with patch('audio.os.cpu_count', return_value=12):
            self.assertEqual(audio.transcription_resources()['cpuThreads'], 4)
            self.assertEqual(audio.transcription_resources('background')['cpuThreads'], 1)
        with patch('audio.os.cpu_count', return_value=None):
            self.assertEqual(audio.transcription_resources()['cpuThreads'], 1)
        for value in (None, True, 1, [], {}, '', 'Background', 'cloud', '/private/model'):
            with self.subTest(profile=value), self.assertRaisesRegex(audio.AudioError, '^Resource profile must be manual or background$'):
                self.transcribe(value)
        self.decode_mock.assert_not_called()
        self.assertEqual(self.constructors, [])

    def test_background_constructor_quality_offline_options_and_safe_resources(self):
        result = self.transcribe()
        self.assertEqual(self.constructors, [(str(self.paths[0].resolve()), {
            'device': 'cpu', 'compute_type': 'int8', 'local_files_only': True,
            'cpu_threads': 1, 'num_workers': 1})])
        # Measured on real pendant recordings: silence filtering and no
        # conditioning on the previous chunk stop invented sentences and loops.
        self.assertEqual(self.feed_options, [{'language': 'en', **audio.DECODE_OPTIONS}])
        self.assertTrue(audio.DECODE_OPTIONS['vad_filter'])
        self.assertFalse(audio.DECODE_OPTIONS['condition_on_previous_text'])
        self.assertEqual(result['resources'], {'resourceProfile': 'background', 'device': 'cpu',
                                              'computeType': 'int8', 'cpuThreads': 1,
                                              'numWorkers': 1, 'beamSize': 5})
        self.assertNotIn(self.temp.name, json.dumps(result['resources']))
        self.assertEqual(self.progress[-1], 1.0)

    def test_default_five_argument_call_keeps_manual_threads(self):
        with patch('audio.os.cpu_count', return_value=3):
            result = audio.transcribe_local(b'audio', str(self.paths[0]), '', self.cancel, self.progress.append)
        self.assertEqual(result['resources']['resourceProfile'], 'manual')
        self.assertEqual(self.constructors[0][1]['cpu_threads'], 3)
        self.assertIsNone(self.feed_options[0]['language'])

    def test_same_absolute_model_reuses_once_and_cache_contains_no_audio(self):
        self.transcribe()
        alias = self.paths[0] / '..' / self.paths[0].name
        self.transcribe(path=alias)
        gc.collect()
        self.assertEqual(len(self.constructors), 1)
        self.assertEqual(sum(ref() is not None for ref in self.model_refs), 1)
        self.assertTrue(all(ref() is None for ref in self.sample_refs))
        self.assertTrue(all(ref() is None for ref in self.generator_refs))
        self.assertEqual(len(audio._cached_model), 2)

    def test_profile_and_thread_count_changes_replace_not_accumulate(self):
        with patch('audio.os.cpu_count', return_value=4):
            self.transcribe()
            self.transcribe()
            self.transcribe('manual')
            self.transcribe('manual')
        with patch('audio.os.cpu_count', return_value=2):
            self.transcribe('manual')
        self.transcribe()
        self.assertEqual([kwargs['cpu_threads'] for _, kwargs in self.constructors], [1, 4, 2, 1])
        self.assertEqual(sum(ref() is not None for ref in self.model_refs), 1)

    def test_profile_identity_still_reloads_when_manual_also_has_one_thread(self):
        with patch('audio.os.cpu_count', return_value=1):
            self.transcribe()
            self.transcribe('manual')
        self.assertEqual(len(self.constructors), 2)

    def test_model_path_change_drops_old_before_loading_new(self):
        self.transcribe()
        self.transcribe(path=self.paths[1])
        self.transcribe(path=self.paths[0])
        self.assertEqual(len(self.constructors), 3)
        self.assertEqual(sum(ref() is not None for ref in self.model_refs), 1)

    def test_model_and_configuration_replacements_invalidate_same_path(self):
        self.transcribe()
        for name in ('model.bin', 'config.json', 'tokenizer.json', 'vocabulary.txt', 'preprocessor_config.json'):
            (self.paths[0] / name).write_bytes(b'changed-test-configuration')
            self.transcribe()
        self.assertEqual(len(self.constructors), 6)

    def test_cache_hit_does_not_bypass_model_validation(self):
        with patch('audio.validate_model', wraps=audio.validate_model) as validate:
            self.transcribe()
            self.transcribe()
            self.assertGreaterEqual(validate.call_count, 4)
        (self.paths[0] / 'model.bin').unlink()
        with self.assertRaises(audio.AudioError):
            self.transcribe()
        self.assertEqual(len(self.constructors), 1)
        self.assertEqual(len(self.feed_options), 2)

    def test_model_validation_repeats_after_decode_before_cache_hit(self):
        self.transcribe()
        def remove_during_decode(data, cancel):
            (self.paths[0] / 'config.json').unlink()
            return self.decode(data, cancel)
        with patch('audio.decode_media', side_effect=remove_during_decode):
            with self.assertRaises(audio.AudioError):
                self.transcribe()
        self.assertEqual(len(self.feed_options), 1)

    def test_cancel_before_decode_and_before_load(self):
        self.cancel.set()
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe()
        self.decode_mock.assert_not_called()
        self.cancel.clear()
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe(progress=lambda value: self.cancel.set())
        self.assertEqual(self.constructors, [])

    def test_cancel_during_constructor_prevents_feed_and_can_reuse_model(self):
        self.on_construct = self.cancel.set
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe()
        self.assertEqual(self.feed_options, [])
        self.cancel.clear()
        self.on_construct = None
        self.transcribe()
        self.assertEqual(len(self.constructors), 1)

    def test_cancel_after_cache_hit_before_feed(self):
        self.transcribe()
        original = audio._local_model
        def cancelled_hit(*args):
            model = original(*args)
            self.cancel.set()
            return model
        with patch('audio._local_model', side_effect=cancelled_hit):
            with self.assertRaises(audio.TranscriptionCancelled):
                self.transcribe()
        self.assertEqual(len(self.feed_options), 1)

    def test_cancel_after_feed_before_first_generator_advance_closes_generator(self):
        generators = []
        def cancel_on_feed(generator):
            generators.append(generator)
            self.cancel.set()
        self.on_feed = cancel_on_feed
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe()
        self.assertEqual(generators[0].next_calls, 0)
        self.assertTrue(generators[0].closed)
        self.assertIsNone(generators[0].samples)

    def test_cancel_inside_generator_returns_no_partial_result(self):
        generators = []
        self.on_feed = generators.append
        self.on_next = self.cancel.set
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe()
        self.assertEqual(generators[0].next_calls, 1)
        self.assertTrue(generators[0].closed)
        self.assertEqual(self.progress, [.05])

    def test_progress_cancellation_prevents_next_generator_advance(self):
        generators = []
        self.on_feed = generators.append
        def progress(value):
            if value > .05:
                self.cancel.set()
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe(progress=progress)
        self.assertEqual(generators[0].next_calls, 1)
        self.assertTrue(generators[0].closed)

    def test_cancellation_at_completion_still_returns_no_result(self):
        def progress(value):
            if value == 1:
                self.cancel.set()
        with self.assertRaises(audio.TranscriptionCancelled):
            self.transcribe(progress=progress)

    def test_failed_replacement_has_empty_cache_and_sanitized_error(self):
        self.transcribe()
        self.on_construct = lambda: (_ for _ in ()).throw(RuntimeError('/private/model API_KEY=secret'))
        with self.assertRaisesRegex(audio.AudioError, '^Installed local transcription model could not be loaded; downloads are disabled$'):
            self.transcribe(path=self.paths[1])
        self.assertIsNone(audio._cached_model)
        self.on_construct = None
        gc.collect()
        self.transcribe()
        self.assertEqual(len(self.constructors), 3)

    def test_generator_exception_is_sanitized_and_lock_released(self):
        self.on_next = lambda: (_ for _ in ()).throw(RuntimeError('/private/audio API_KEY=secret'))
        with self.assertRaisesRegex(audio.AudioError, '^Local transcription failed; no partial result was returned$'):
            self.transcribe()
        self.on_next = None
        self.transcribe()
        self.assertEqual(len(self.constructors), 1)

    def test_concurrent_callers_share_one_model_and_decode_only_when_active(self):
        started, release = threading.Event(), threading.Event()
        def block():
            started.set()
            if not release.wait(5):
                raise AssertionError('Test generator release timed out')
        self.on_next = block
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.transcribe)
            try:
                self.assertTrue(started.wait(2))
                second = pool.submit(self.transcribe)
                time.sleep(.1)
                self.assertEqual(self.decode_mock.call_count, 1)
                self.assertEqual(len(self.constructors), 1)
                release.set()
                first.result(timeout=5)
                second.result(timeout=5)
            finally:
                release.set()
        self.assertEqual(len(self.constructors), 1)
        self.assertEqual(self.decode_mock.call_count, 2)

    def test_waiting_for_active_model_is_cancellable_without_decoding(self):
        started, release = threading.Event(), threading.Event()
        waiting_cancel = threading.Event()
        def block():
            started.set()
            if not release.wait(5):
                raise AssertionError('Test generator release timed out')
        self.on_next = block
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.transcribe)
            try:
                self.assertTrue(started.wait(2))
                second = pool.submit(self.transcribe, cancel=waiting_cancel)
                waiting_cancel.set()
                with self.assertRaises(audio.TranscriptionCancelled):
                    second.result(timeout=.5)
                self.assertEqual(self.decode_mock.call_count, 1)
            finally:
                release.set()
                first.result(timeout=5)


class NativeDispatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.worker = main.Worker(lambda event: None, role='transcription')
        self.worker.initialized = True
        self.model = Path(self.temp.name) / 'model'
        self.model.mkdir()
        for name in ('model.bin', 'config.json', 'tokenizer.json'):
            (self.model / name).write_bytes(b'test-only')
        self.audio_path = Path(self.temp.name) / 'audio.enc'
        self.audio_path.write_bytes(b'encrypted-test-only')
        self.worker.store = SimpleNamespace(path=lambda sid, suffix=None: self.audio_path if suffix is None else Path(self.temp.name) / ('audio' + suffix),
                                            read_audio=Mock(return_value=b'private-test-audio'))
        self.params = {'sessionId': str(uuid.uuid4()), 'modelPath': str(self.model), 'language': 'en'}

    async def asyncTearDown(self):
        self.worker.cancel_transcription()
        if self.worker.inference:
            try:
                await self.worker.inference
            except Exception:
                pass
        self.temp.cleanup()

    async def test_manual_omitted_and_explicit_keep_five_positional_args(self):
        def manual(data, model, language, cancel, progress):
            self.assertNotEqual(threading.current_thread(), threading.main_thread())
            return {'segments': [], 'duration': 1, 'model': 'test-only'}
        with patch('main.transcribe_local', side_effect=manual) as transcribe:
            await self.worker.dispatch('transcribe', self.params)
            await self.worker.dispatch('transcribe', {**self.params, 'resourceProfile': 'manual'})
        self.assertEqual(transcribe.call_count, 2)
        self.assertTrue(all(len(call.args) == 5 and not call.kwargs for call in transcribe.call_args_list))

    async def test_background_dispatch_passes_optional_sixth_parameter(self):
        def background(data, model, language, cancel, progress, resource_profile='manual'):
            self.assertEqual(resource_profile, 'background')
            return {'segments': [], 'duration': 1, 'model': 'test-only'}
        with patch('main.transcribe_local', side_effect=background) as transcribe:
            await self.worker.dispatch('transcribe', {**self.params, 'resourceProfile': 'background'})
        self.assertEqual(len(transcribe.call_args.args), 5)
        self.assertEqual(transcribe.call_args.kwargs, {'resource_profile': 'background'})

    async def test_invalid_profile_rejected_before_private_audio_read_or_thread(self):
        with patch('main.transcribe_local') as transcribe:
            for value in (None, 1, False, {}, [], 'default', ''):
                with self.subTest(profile=value), self.assertRaises(audio.AudioError):
                    await self.worker.dispatch('transcribe', {**self.params, 'resourceProfile': value})
        transcribe.assert_not_called()
        self.worker.store.read_audio.assert_not_called()
        self.assertIsNone(self.worker.inference)

    async def test_background_keeps_single_active_native_guard_and_cancel_fence(self):
        started, release = threading.Event(), threading.Event()
        def background(data, model, language, cancel, progress, resource_profile='manual'):
            started.set()
            release.wait(5)
            progress(1)
            return {'segments': [{'text': 'late-private-test-only'}], 'duration': 1, 'model': 'test'}
        params = {**self.params, 'resourceProfile': 'background'}
        try:
            with patch('main.transcribe_local', side_effect=background):
                task = asyncio.create_task(self.worker.dispatch('transcribe', params))
                while not started.is_set():
                    await asyncio.sleep(.01)
                await self.worker.dispatch('cancel_transcription', {})
                with self.assertRaises(audio.TranscriptionCancelled):
                    await asyncio.wait_for(task, .3)
                with self.assertRaises(main.WorkerError):
                    await self.worker.dispatch('transcribe', params)
                release.set()
                await self.worker.inference
        finally:
            release.set()

    async def test_core_role_rejects_background_without_loading_numerical_runtime(self):
        self.worker.role = 'core'
        with patch('main.transcribe_local') as transcribe:
            with self.assertRaises(main.WorkerError):
                await self.worker.dispatch('transcribe', {**self.params, 'resourceProfile': 'background'})
        transcribe.assert_not_called()
        self.worker.store.read_audio.assert_not_called()


class ActualRuntimeTests(unittest.TestCase):
    def test_core_process_never_imports_numpy_ct2_or_whisper(self):
        script = "import sys\nsys.path.insert(0," + repr(str(ROOT / 'worker')) + ")\nimport main,health\nhealth.inspect(role='core')\nassert not any(n in sys.modules for n in ('numpy','ctranslate2','faster_whisper'))\n"
        result = subprocess.run([sys.executable, '-I', '-c', script], text=True, capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')

    @unittest.skipUnless((ROOT / 'runtime/models/tiny').is_dir(),
                         'needs the Tiny model: python scripts/prepare_model.py (a fresh clone has none)')
    def test_actual_tiny_background_cpu_one_offline_no_skips(self):
        # Required test environment has PyAV, faster-whisper and bundled Tiny.
        # Synthetic tone verifies actual inference, not a fabricated transcript.
        audio._cached_model = None
        gc.collect()
        packets = json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets']
        decoder = audio.OpusDecoder()
        for value in packets:
            decoder.feed(bytes.fromhex(value))
        progress = []
        def blocked(*args, **kwargs):
            raise AssertionError('Outbound model/audio request forbidden')
        try:
            with patch.dict(os.environ, {'HF_HUB_OFFLINE': '1', 'HF_HUB_DISABLE_TELEMETRY': '1'}), \
                 patch.object(socket.socket, 'connect', blocked), \
                 patch.object(socket.socket, 'connect_ex', blocked), \
                 patch.object(socket, 'create_connection', blocked), \
                 patch('huggingface_hub.snapshot_download', side_effect=blocked), \
                 patch('faster_whisper.utils.download_model', side_effect=blocked):
                result = audio.transcribe_local(decoder.finish(), str(ROOT / 'runtime/models/tiny'), 'en',
                                                threading.Event(), progress.append, 'background')
            self.assertIsInstance(result['segments'], list)
            self.assertAlmostEqual(result['duration'], .22, places=3)
            self.assertEqual(result['model'], 'tiny')
            self.assertEqual(result['resources']['cpuThreads'], 1)
            self.assertEqual(result['resources']['numWorkers'], 1)
            self.assertEqual(result['resources']['computeType'], 'int8')
            self.assertEqual(result['resources']['beamSize'], 5)
            self.assertEqual(progress[-1], 1)
            import ctranslate2
            self.assertIsInstance(audio._cached_model[1].model, ctranslate2.models.Whisper)
        finally:
            audio._cached_model = None
            gc.collect()


if __name__ == '__main__':
    unittest.main()
