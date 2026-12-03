"""Transcription tiers: what this PC can run, and consented one-time downloads.

Turnkey on any 16 GB Windows PC: the bundled Whisper Tiny always works (basic);
Whisper large-v3-turbo runs on the CPU at INT8 (good) and on an NVIDIA GPU at
FP16 when the CUDA runtime DLLs are present (best). Measured on real pendant
recordings: turbo is about as accurate as large-v3, 50x real time on an RTX
5060 and 6x real time on 8 CPU threads; Tiny invents whole sentences.

Downloads happen only when the user asks in Settings, from pinned public
revisions, every file checked against a SHA-256 before anything is switched.
Audio never leaves the PC: only the model and the NVIDIA runtime come in.
"""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

TURBO = {
    'name': 'large-v3-turbo',
    'repository': 'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
    'revision': '0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf',
    'license': 'MIT',
    'files': [
        {'name': 'config.json', 'bytes': 2263, 'sha256': 'b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e'},
        {'name': 'preprocessor_config.json', 'bytes': 340, 'sha256': '7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711'},
        {'name': 'tokenizer.json', 'bytes': 2710337, 'sha256': '297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd'},
        {'name': 'vocabulary.json', 'bytes': 1068114, 'sha256': 'c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1'},
        {'name': 'model.bin', 'bytes': 1617884929, 'sha256': 'e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da'},
    ],
}

# cuBLAS and cuDNN for CTranslate2 4.9 on Windows (the ctranslate2 wheel carries
# only a cuDNN stub). Only the DLLs under nvidia/*/bin are extracted.
CUDA_WHEELS = [
    {'name': 'nvidia-cublas-cu12', 'version': '12.9.2.10', 'bytes': 553162896,
     'sha256': '623f43027d40d44ceadf0043f002bd25cf353e8f13ce90b9a87057019f560661',
     'url': 'https://files.pythonhosted.org/packages/20/e2/fc9a0e985249d873150276d5afb02e39a66817fedbf1a385724393e505ed/nvidia_cublas_cu12-12.9.2.10-py3-none-win_amd64.whl',
     'prefix': 'nvidia/cublas/bin/'},
    {'name': 'nvidia-cudnn-cu12', 'version': '9.28.1.4', 'bytes': 696300805,
     'sha256': '3467aafa9b260e6adf5fbbfc0e21d180133305b42032aa1160be2d3142bb8b09',
     'url': 'https://files.pythonhosted.org/packages/c7/bd/1d6709d2223e99f04079f16005f8ae6e11a14ee16b5eab6833686cf72fe1/nvidia_cudnn_cu12-9.28.1.4-py3-none-win_amd64.whl',
     'prefix': 'nvidia/cudnn/bin/'},
]
CUDA_REQUIRED = ('cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll', 'cudnn_ops64_9.dll', 'cudnn_cnn64_9.dll')

LARGE_MODEL_BYTES = 500_000_000   # turbo / large-v3 / medium; Tiny and Base are far smaller
MIN_GPU_VRAM_MB = 6000           # turbo FP16 needs ~2 GB; leave room for the desktop
MIN_LARGE_RAM_GB = 15            # "16 GB" machines report a little under 16
TURBO_CPU_RTF = 1 / 6            # measured: 8 INT8 threads, 6x real time
# Measured on real recordings, turbo INT8: minutes of work per hour of audio by CPU threads.
TURBO_CPU_MINUTES = ((2, 27), (4, 19), (8, 10))


def background_threads(cores):
    """CPU threads a background transcription uses (audio.transcription_resources, large model)."""
    return max(2, min(4, (cores or 1) // 4))


def turbo_cpu_minutes_per_hour(threads):
    """Interpolated from TURBO_CPU_MINUTES; clamped outside the measured range."""
    points = TURBO_CPU_MINUTES
    if threads <= points[0][0]:
        return points[0][1]
    for (t0, m0), (t1, m1) in zip(points, points[1:]):
        if threads <= t1:
            return round(m0 + (m1 - m0) * (threads - t0) / (t1 - t0))
    return points[-1][1]


class InstallError(ValueError):
    pass


def user_data(store_root):
    """``store_root`` is the app's ``private`` directory; downloads go beside it, never in the install."""
    return Path(store_root).resolve().parent


def turbo_dir(store_root):
    return user_data(store_root) / 'models' / TURBO['name']


def cuda_dir(store_root):
    return user_data(store_root) / 'runtime' / 'cuda'


def ram_gb():
    try:
        if sys.platform == 'win32':
            class Status(ctypes.Structure):
                _fields_ = [('dwLength', ctypes.c_ulong), ('dwMemoryLoad', ctypes.c_ulong),
                            ('ullTotalPhys', ctypes.c_ulonglong), ('ullAvailPhys', ctypes.c_ulonglong),
                            ('ullTotalPageFile', ctypes.c_ulonglong), ('ullAvailPageFile', ctypes.c_ulonglong),
                            ('ullTotalVirtual', ctypes.c_ulonglong), ('ullAvailVirtual', ctypes.c_ulonglong),
                            ('ullAvailExtendedVirtual', ctypes.c_ulonglong)]
            status = Status()
            status.dwLength = ctypes.sizeof(Status)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return round(status.ullTotalPhys / 2**30, 1)
            return None
        return round(os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 2**30, 1)
    except Exception:
        return None


def nvidia_gpu():
    """``{'name', 'vramMb'}`` of the first NVIDIA GPU, or None (no driver, no GPU)."""
    try:
        flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
        out = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
                             capture_output=True, text=True, timeout=8, creationflags=flags)
        line = out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else ''
        name, vram = [x.strip() for x in line.rsplit(',', 1)]
        return {'name': name[:80], 'vramMb': int(float(vram))}
    except Exception:
        return None


def cuda_dll_dirs(store_root=None):
    """Directories that may hold the CUDA runtime: the app's own download, then pip wheels (development)."""
    dirs = []
    if store_root:
        dirs.append(cuda_dir(store_root))
    for base in sys.path:
        for sub in ('nvidia/cublas/bin', 'nvidia/cudnn/bin'):
            candidate = Path(base) / sub
            if candidate.is_dir():
                dirs.append(candidate)
    return [d for d in dirs if d.is_dir()]


_dll_handles = []


def cuda_runtime_ready(store_root=None):
    """True when the CUDA DLLs CTranslate2 needs load and a CUDA device is visible."""
    if sys.platform != 'win32':
        return False
    try:
        for d in cuda_dll_dirs(store_root):
            if str(d) not in os.environ.get('PATH', ''):
                _dll_handles.append(os.add_dll_directory(str(d)))
                os.environ['PATH'] = str(d) + os.pathsep + os.environ.get('PATH', '')
        for name in CUDA_REQUIRED:
            ctypes.WinDLL(name)
        import ctranslate2
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def model_is_large(model_path):
    try:
        return (Path(model_path) / 'model.bin').stat().st_size >= LARGE_MODEL_BYTES
    except OSError:
        return False


def turbo_installed(store_root):
    return verified_files(turbo_dir(store_root), TURBO['files'], quick=True)


def verified_files(directory, files, quick=False):
    """All files present with the right size; with ``quick=False`` also the right SHA-256."""
    directory = Path(directory)
    for record in files:
        path = directory / record['name']
        try:
            if path.stat().st_size != record['bytes']:
                return False
        except OSError:
            return False
        if not quick and sha256_file(path) != record['sha256']:
            return False
    return True


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as source:
        while block := source.read(4 * 2**20):
            digest.update(block)
    return digest.hexdigest()


def hardware(store_root=None):
    """What this PC can run, for the Settings card (no identifiers beyond the GPU model name)."""
    gpu = nvidia_gpu()
    ram = ram_gb()
    cuda = bool(gpu) and cuda_runtime_ready(store_root)
    gpu_ok = bool(gpu) and gpu['vramMb'] >= MIN_GPU_VRAM_MB
    large_ok = ram is None or ram >= MIN_LARGE_RAM_GB
    installed = bool(store_root) and turbo_installed(store_root)
    if installed and gpu_ok and cuda:
        tier = 'best'
    elif installed and large_ok:
        tier = 'good'
    else:
        tier = 'basic'
    possible = 'best' if gpu_ok and large_ok else 'good' if large_ok else 'basic'
    return {'tier': tier, 'possible': possible, 'ramGb': ram, 'cpuThreads': os.cpu_count() or 1,
            'gpu': gpu, 'gpuUsable': gpu_ok, 'cudaRuntime': cuda, 'turboInstalled': installed,
            'turboBytes': sum(f['bytes'] for f in TURBO['files']),
            'cudaBytes': sum(w['bytes'] for w in CUDA_WHEELS),
            'turboCpuMinutesPerHour': turbo_cpu_minutes_per_hour(background_threads(os.cpu_count() or 1))}


def _download(url, dest, expected_bytes, expected_sha256, progress, done_before, total, cancel=None):
    digest = hashlib.sha256()
    got = 0
    request = urllib.request.Request(url, headers={'User-Agent': 'UnWind-model-installer'})
    with urllib.request.urlopen(request, timeout=60) as source, open(dest, 'wb') as target:
        while True:
            if cancel and cancel.is_set():
                raise InstallError('Download cancelled')
            block = source.read(2**20)
            if not block:
                break
            target.write(block)
            digest.update(block)
            got += len(block)
            if got > expected_bytes:
                raise InstallError('Downloaded file is larger than expected')
            progress(done_before + got, total)
    if got != expected_bytes or digest.hexdigest() != expected_sha256:
        raise InstallError('Downloaded file failed its integrity check; nothing was installed')


def install_turbo(store_root, progress, cancel=None):
    """Download large-v3-turbo into a temporary folder, verify every file, then move it into place."""
    target = turbo_dir(store_root)
    if verified_files(target, TURBO['files']):
        return {'path': str(target), 'downloaded': False}
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix='.turbo-', dir=target.parent))
    total = sum(f['bytes'] for f in TURBO['files'])
    done = 0
    try:
        for record in TURBO['files']:
            url = f"https://huggingface.co/{TURBO['repository']}/resolve/{TURBO['revision']}/{record['name']}?download=true"
            _download(url, staging / record['name'], record['bytes'], record['sha256'], progress, done, total, cancel)
            done += record['bytes']
        (staging / 'MODEL_MANIFEST.json').write_text(json.dumps({k: TURBO[k] for k in ('repository', 'revision', 'license', 'files')}, indent=2))
        if target.exists():
            shutil.rmtree(target)
        os.replace(staging, target)
        return {'path': str(target), 'downloaded': True}
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def install_cuda(store_root, progress, cancel=None):
    """Download the two NVIDIA wheels, verify them, and extract only their runtime DLLs."""
    target = cuda_dir(store_root)
    if all((target / name).is_file() for name in CUDA_REQUIRED):
        return {'path': str(target), 'downloaded': False}
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix='.cuda-', dir=target.parent))
    total = sum(w['bytes'] for w in CUDA_WHEELS)
    done = 0
    try:
        for wheel in CUDA_WHEELS:
            archive = staging / (wheel['name'] + '.whl')
            _download(wheel['url'], archive, wheel['bytes'], wheel['sha256'], progress, done, total, cancel)
            done += wheel['bytes']
            with zipfile.ZipFile(archive) as bundle:
                for member in bundle.namelist():
                    if member.startswith(wheel['prefix']) and member.lower().endswith('.dll') and '/' not in member[len(wheel['prefix']):]:
                        with bundle.open(member) as source, open(staging / Path(member).name, 'wb') as out:
                            shutil.copyfileobj(source, out, 4 * 2**20)
            archive.unlink()
        missing = [name for name in CUDA_REQUIRED if not (staging / name).is_file()]
        if missing:
            raise InstallError('The NVIDIA runtime download was incomplete; nothing was installed')
        if target.exists():
            shutil.rmtree(target)
        os.replace(staging, target)
        return {'path': str(target), 'downloaded': True}
    finally:
        shutil.rmtree(staging, ignore_errors=True)
