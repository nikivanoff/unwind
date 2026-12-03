"""Transcription tiers: resources per model and hardware, GPU fallback, and verified consented downloads."""
import gc
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import threading
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import audio
import model_tiers


def model_dir(root, name, size):
    path = Path(root) / name
    path.mkdir()
    with open(path / 'model.bin', 'wb') as f:
        f.truncate(size)  # sparse: only the size matters to the tier choice
    for extra in ('config.json', 'tokenizer.json'):
        (path / extra).write_bytes(b'local-test-only')
    return path


class ResourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.tiny = model_dir(self.temp.name, 'tiny', 1000)
        self.turbo = model_dir(self.temp.name, 'large-v3-turbo', model_tiers.LARGE_MODEL_BYTES)
        audio._hardware_cache = None
        audio._cuda_failed = False

    def tearDown(self):
        audio._hardware_cache = None
        audio._cuda_failed = False
        self.temp.cleanup()

    def test_tiny_keeps_the_low_resource_cpu_contract(self):
        with patch('audio._gpu_ready', return_value=True), patch('audio.os.cpu_count', return_value=24):
            self.assertEqual(audio.transcription_resources('manual', str(self.tiny))['device'], 'cpu')
            self.assertEqual(audio.transcription_resources('manual', str(self.tiny))['cpuThreads'], 4)
            self.assertEqual(audio.transcription_resources('background', str(self.tiny))['cpuThreads'], 1)

    def test_large_model_uses_the_gpu_when_it_is_ready(self):
        with patch('audio._gpu_ready', return_value=True):
            r = audio.transcription_resources('background', str(self.turbo))
        self.assertEqual((r['device'], r['computeType']), ('cuda', 'float16'))

    def test_large_model_on_the_cpu_uses_enough_threads(self):
        with patch('audio._gpu_ready', return_value=False):
            for cores, manual, background in ((24, 8, 4), (8, 8, 2), (4, 4, 2), (None, 1, 2)):
                with self.subTest(cores=cores), patch('audio.os.cpu_count', return_value=cores):
                    self.assertEqual(audio.transcription_resources('manual', str(self.turbo))['cpuThreads'], manual)
                    r = audio.transcription_resources('background', str(self.turbo))
                    self.assertEqual((r['device'], r['computeType'], r['cpuThreads']), ('cpu', 'int8', background))

    def test_a_failed_gpu_is_not_tried_again(self):
        audio._cuda_failed = True
        with patch('audio._gpu_ready', return_value=True):
            self.assertEqual(audio.transcription_resources('manual', str(self.turbo))['device'], 'cpu')


class GpuFallbackTests(unittest.TestCase):
    """A broken CUDA runtime or driver must never lose a transcription."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.turbo = model_dir(self.temp.name, 'large-v3-turbo', model_tiers.LARGE_MODEL_BYTES)
        audio._cached_model = None
        audio._hardware_cache = None
        audio._cuda_failed = False
        self.devices = []
        owner = self

        class Model:
            def __init__(self, path, device, **kwargs):
                owner.devices.append(device)
                self.device = device

            def transcribe(self, samples, **kwargs):
                if self.device == 'cuda':
                    raise RuntimeError('Library cublas64_12.dll is not found or cannot be loaded')
                return iter([SimpleNamespace(start=0.0, end=0.5, text=' hello ')]), None

        module = ModuleType('faster_whisper')
        module.WhisperModel = Model
        self.modules = patch.dict(sys.modules, {'faster_whisper': module})
        self.modules.start()
        self.decoder = patch('audio.decode_media', return_value=[0.0] * audio.RATE)
        self.decoder.start()

    def tearDown(self):
        self.decoder.stop()
        self.modules.stop()
        audio._cached_model = None
        audio._cuda_failed = False
        audio._hardware_cache = None
        gc.collect()
        self.temp.cleanup()

    def test_cuda_failure_finishes_on_the_cpu_and_stops_using_the_gpu(self):
        with patch('audio._gpu_ready', return_value=True):
            result = audio.transcribe_local(b'audio', str(self.turbo), 'en', threading.Event(), lambda v: None)
            self.assertEqual(self.devices, ['cuda', 'cpu'])
            self.assertEqual(result['segments'][0]['text'], 'hello')
            self.assertEqual(result['resources']['device'], 'cpu')
            audio.transcribe_local(b'audio', str(self.turbo), 'en', threading.Event(), lambda v: None)
        self.assertEqual(self.devices, ['cuda', 'cpu'], 'the GPU is not tried again in this process')


class HardwareTierTests(unittest.TestCase):
    def tier(self, gpu, ram, cuda, installed):
        with patch('model_tiers.nvidia_gpu', return_value=gpu), patch('model_tiers.ram_gb', return_value=ram), \
                patch('model_tiers.cuda_runtime_ready', return_value=cuda), patch('model_tiers.turbo_installed', return_value=installed):
            return model_tiers.hardware('C:/data/private')

    def test_tiers(self):
        rtx = {'name': 'NVIDIA GeForce RTX 5060 Laptop GPU', 'vramMb': 8151}
        small_gpu = {'name': 'NVIDIA GeForce MX450', 'vramMb': 2048}
        cases = [
            (rtx, 64, True, True, 'best', 'best'),
            (rtx, 64, False, True, 'good', 'best'),     # no CUDA runtime yet: CPU until it is downloaded
            (rtx, 64, True, False, 'basic', 'best'),    # model not downloaded yet
            (small_gpu, 16, True, True, 'good', 'good'),  # too little graphics memory
            (None, 15.7, False, True, 'good', 'good'),  # a typical 16 GB laptop
            (None, 8, False, True, 'basic', 'basic'),   # below the 16 GB requirement
        ]
        for gpu, ram, cuda, installed, tier, possible in cases:
            with self.subTest(gpu=gpu and gpu['name'], ram=ram, cuda=cuda, installed=installed):
                h = self.tier(gpu, ram, cuda, installed)
                self.assertEqual((h['tier'], h['possible']), (tier, possible))

    def test_downloads_go_beside_the_private_data_never_into_the_install(self):
        root = Path(tempfile.gettempdir()) / 'PendantLocalTest' / 'private'
        self.assertEqual(model_tiers.turbo_dir(root), root.resolve().parent / 'models' / 'large-v3-turbo')
        self.assertEqual(model_tiers.cuda_dir(root), root.resolve().parent / 'runtime' / 'cuda')


class FakeHttp:
    def __init__(self, files):
        self.files = files
        self.urls = []

    def __call__(self, request, timeout=None):
        url = request.full_url if hasattr(request, 'full_url') else request
        self.urls.append(url)
        for key, data in self.files.items():
            if key in url:
                return io.BytesIO(data)
        raise OSError('not found')


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / 'private'
        self.root.mkdir()
        self.blobs = {'config.json': b'{"a": 1}', 'tokenizer.json': b'tok' * 100, 'model.bin': b'weights' * 1000}
        self.manifest = {**model_tiers.TURBO, 'files': [
            {'name': n, 'bytes': len(d), 'sha256': hashlib.sha256(d).hexdigest()} for n, d in self.blobs.items()]}

    def tearDown(self):
        self.temp.cleanup()

    def test_turbo_is_verified_then_moved_into_place_from_the_pinned_revision(self):
        http = FakeHttp({f'/{n}?': d for n, d in self.blobs.items()})
        seen = []
        with patch.dict(model_tiers.TURBO, self.manifest), patch('model_tiers.urllib.request.urlopen', http):
            result = model_tiers.install_turbo(str(self.root), lambda done, total: seen.append((done, total)))
        target = model_tiers.turbo_dir(self.root)
        self.assertEqual(Path(result['path']), target)
        self.assertEqual((target / 'model.bin').read_bytes(), self.blobs['model.bin'])
        self.assertTrue(all(model_tiers.TURBO['revision'] in url for url in http.urls))
        self.assertEqual(seen[-1][0], seen[-1][1])
        self.assertEqual([p.name for p in target.parent.iterdir()], ['large-v3-turbo'], 'no staging left behind')

    def test_a_corrupted_download_installs_nothing(self):
        bad = {**self.blobs, 'model.bin': b'tampered' * 875}
        http = FakeHttp({f'/{n}?': d for n, d in bad.items()})
        with patch.dict(model_tiers.TURBO, self.manifest), patch('model_tiers.urllib.request.urlopen', http):
            with self.assertRaises(model_tiers.InstallError):
                model_tiers.install_turbo(str(self.root), lambda d, t: None)
        self.assertFalse(model_tiers.turbo_dir(self.root).exists())
        self.assertEqual(list(model_tiers.turbo_dir(self.root).parent.iterdir()), [])

    def test_cancel_installs_nothing(self):
        http = FakeHttp({f'/{n}?': d for n, d in self.blobs.items()})
        cancel = threading.Event()
        cancel.set()
        with patch.dict(model_tiers.TURBO, self.manifest), patch('model_tiers.urllib.request.urlopen', http):
            with self.assertRaises(model_tiers.InstallError):
                model_tiers.install_turbo(str(self.root), lambda d, t: None, cancel)
        self.assertFalse(model_tiers.turbo_dir(self.root).exists())

    def test_cuda_runtime_extracts_only_the_runtime_dlls(self):
        def wheel(prefix, names):
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, 'w') as z:
                for name in names:
                    z.writestr(prefix + name, b'dll:' + name.encode())
                z.writestr('nvidia/cublas/include/cublas.h', b'header')
                z.writestr(prefix + 'nested/evil.dll', b'x')
            return buffer.getvalue()
        cublas = wheel('nvidia/cublas/bin/', ['cublas64_12.dll', 'cublasLt64_12.dll'])
        cudnn = wheel('nvidia/cudnn/bin/', ['cudnn64_9.dll', 'cudnn_ops64_9.dll', 'cudnn_cnn64_9.dll'])
        wheels = [
            {**model_tiers.CUDA_WHEELS[0], 'url': 'https://files/cublas.whl', 'bytes': len(cublas), 'sha256': hashlib.sha256(cublas).hexdigest()},
            {**model_tiers.CUDA_WHEELS[1], 'url': 'https://files/cudnn.whl', 'bytes': len(cudnn), 'sha256': hashlib.sha256(cudnn).hexdigest()},
        ]
        http = FakeHttp({'cublas.whl': cublas, 'cudnn.whl': cudnn})
        with patch.object(model_tiers, 'CUDA_WHEELS', wheels), patch('model_tiers.urllib.request.urlopen', http):
            result = model_tiers.install_cuda(str(self.root), lambda d, t: None)
        names = sorted(p.name for p in Path(result['path']).iterdir())
        self.assertEqual(names, sorted(['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll', 'cudnn_ops64_9.dll', 'cudnn_cnn64_9.dll']))


class CpuEstimateTests(unittest.TestCase):
    """Measured turbo INT8 on real recordings: 2 threads 27, 4 threads 19, 8 threads 10 min per hour."""
    def test_measured_points_and_interpolation(self):
        f = model_tiers.turbo_cpu_minutes_per_hour
        self.assertEqual([f(1), f(2), f(3), f(4), f(6), f(8), f(16)], [27, 27, 23, 19, 14, 10, 10])

    def test_estimate_uses_the_threads_background_work_gets(self):
        self.assertEqual([model_tiers.background_threads(c) for c in (1, 4, 8, 12, 16, 24)], [2, 2, 2, 3, 4, 4])
        import audio
        with patch('audio.os.cpu_count', return_value=24), patch('model_tiers.model_is_large', return_value=True), \
                patch('audio._gpu_ready', return_value=False):
            self.assertEqual(audio.transcription_resources('background', 'x')['cpuThreads'], 4)
        with patch('model_tiers.os.cpu_count', return_value=24), patch('model_tiers.nvidia_gpu', return_value=None), \
                patch('model_tiers.ram_gb', return_value=16):
            self.assertEqual(model_tiers.hardware(None)['turboCpuMinutesPerHour'], 19)
        with patch('model_tiers.os.cpu_count', return_value=8), patch('model_tiers.nvidia_gpu', return_value=None), \
                patch('model_tiers.ram_gb', return_value=16):
            self.assertEqual(model_tiers.hardware(None)['turboCpuMinutesPerHour'], 27)


if __name__ == '__main__':
    unittest.main()
