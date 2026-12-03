"""PyAV decode/resample entirely in RAM; faster-whisper never receives a URL."""
import gc
import io
import os
from pathlib import Path
import re
import struct
import threading
import wave

RATE = 16000
MAX_CAPTURE_SECONDS = 600
MAX_IMPORT_SECONDS = 7200

# One model only, never audio or generators. Serialize the whole inference so
# direct callers also cannot replace an in-use model or construct duplicates.
_model_lock = threading.Lock()
_cached_model = None
# The app's private data directory (set by the worker at initialize): the
# consented CUDA runtime download lives beside it (model_tiers.cuda_dir).
RUNTIME_ROOT = None
_hardware_cache = None
_cuda_failed = False
# Decoding settings measured on real pendant recordings: silence filtering and
# no conditioning on the previous chunk stop invented sentences and repetition
# loops, and doubled Tiny's speed; the temperature fallback retries a chunk
# whose text is too repetitive (compression ratio) or too unlikely.
DECODE_OPTIONS = {'beam_size': 5, 'vad_filter': True, 'condition_on_previous_text': False,
                  'temperature': (0.0, 0.2, 0.4, 0.6, 0.8, 1.0), 'compression_ratio_threshold': 2.4,
                  'log_prob_threshold': -1.0, 'no_speech_threshold': 0.6, 'word_timestamps': False}
_MODEL_FILES = ('model.bin', 'config.json', 'tokenizer.json', 'vocabulary.txt',
                'vocabulary.json', 'preprocessor_config.json')


class AudioError(ValueError):
    pass


class TranscriptionCancelled(AudioError):
    pass


def check_cancel(cancel):
    if cancel is not None and cancel.is_set():
        raise TranscriptionCancelled('Transcription cancelled')


class OpusDecoder:
    def __init__(self, max_seconds=None):
        import av
        if max_seconds is not None and (type(max_seconds) not in (int, float) or not 0 < max_seconds <= MAX_IMPORT_SECONDS):
            raise AudioError('Invalid decoder memory bound')
        self.max_seconds = max_seconds
        self.av = av
        self.codec = av.CodecContext.create('opus', 'r')
        # The observed pendant frames are mono Opus, decoded on the 48k Opus
        # clock; resample to 16k, not an assumed fixed packet duration.
        self.codec.extradata = b'OpusHead' + bytes((1, 1)) + struct.pack('<HIhB', 0, 48000, 0, 0)
        self.codec.sample_rate = 48000
        self.codec.layout = 'mono'
        self.resampler = av.AudioResampler(format='s16', layout='mono', rate=RATE)
        self.pcm = bytearray()
        self.finished = False

    @property
    def duration(self):
        return len(self.pcm) / (RATE * 2)

    def _convert(self, frames):
        for frame in frames:
            frame.pts = None
            for converted in self.resampler.resample(frame):
                self._append(converted)

    def _append(self, frame):
        # A packed mono s16 plane may have alignment padding; trim to samples.
        data = bytes(frame.planes[0])[:frame.samples * 2]
        limit = MAX_CAPTURE_SECONDS if self.max_seconds is None else self.max_seconds
        remaining = int(limit * RATE * 2) - len(self.pcm)
        if len(data) > remaining:
            raise AudioError('Decoded audio exceeds the per-part memory bound; no samples were silently discarded')
        self.pcm.extend(data)

    def feed(self, packet):
        if self.finished or not 1 <= len(packet) <= 1275:
            raise AudioError('Invalid Opus packet')
        try:
            frames = self.codec.decode(self.av.Packet(packet))
            if not frames:
                raise AudioError('Opus packet produced no audio')
            self._convert(frames)
        except AudioError:
            raise
        except Exception:
            raise AudioError('Opus decoding failed; encrypted journal retained') from None

    def finish(self):
        if not self.finished:
            try:
                self._convert(self.codec.decode(None))
                for converted in self.resampler.resample(None):
                    self._append(converted)
            except AudioError:
                raise
            except Exception:
                raise AudioError('Audio decoder finalization failed; encrypted journal retained') from None
            self.finished = True
        if not self.pcm:
            raise AudioError('No decodable audio received; encrypted journal retained')
        buffer = io.BytesIO()
        with wave.open(buffer, 'wb') as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(RATE)
            wav.writeframes(self.pcm)
        return buffer.getvalue()


def validate_model(model_path):
    if not isinstance(model_path, str) or not model_path:
        raise AudioError('Choose an installed local faster-whisper model directory')
    path = Path(model_path)
    if not path.is_absolute() or not path.is_dir():
        raise AudioError('Model must be an existing absolute local directory; downloads are disabled')
    for name in ('model.bin', 'config.json', 'tokenizer.json'):
        if not (path / name).is_file() or (path / name).stat().st_size == 0:
            raise AudioError('Model directory requires model.bin, config.json and tokenizer.json')
    return path.resolve()


def decode_media(data, cancel=None):
    import av
    import numpy as np
    parts = []
    total = 0
    resampler = av.AudioResampler(format='s16', layout='mono', rate=RATE)
    try:
        with av.open(io.BytesIO(data), mode='r') as container:
            if not container.streams.audio:
                raise AudioError('File has no audio stream')
            stream = container.streams.audio[0]
            for frame in container.decode(stream):
                check_cancel(cancel)
                frame.pts = None
                for converted in resampler.resample(frame):
                    total += converted.samples
                    if total > MAX_IMPORT_SECONDS * RATE:
                        raise AudioError('Imported audio exceeds the two-hour inference memory limit')
                    parts.append(np.frombuffer(bytes(converted.planes[0])[:converted.samples * 2], dtype='<i2').copy())
            for converted in resampler.resample(None):
                total += converted.samples
                if total > MAX_IMPORT_SECONDS * RATE:
                    raise AudioError('Imported audio exceeds the two-hour inference memory limit')
                parts.append(np.frombuffer(bytes(converted.planes[0])[:converted.samples * 2], dtype='<i2').copy())
        check_cancel(cancel)
        if not total:
            raise AudioError('File contains no decodable audio')
        samples = np.concatenate(parts).astype(np.float32) / 32768.0
        return samples
    except (AudioError, TranscriptionCancelled):
        raise
    except Exception:
        raise AudioError('Local audio decoding failed') from None


def _gpu_ready():
    """Probe once per process: an NVIDIA GPU with enough memory and a CUDA runtime that loads."""
    global _hardware_cache
    if _hardware_cache is None:
        try:
            import model_tiers
            gpu = model_tiers.nvidia_gpu()
            _hardware_cache = bool(gpu) and gpu['vramMb'] >= model_tiers.MIN_GPU_VRAM_MB and model_tiers.cuda_runtime_ready(RUNTIME_ROOT)
        except Exception:
            _hardware_cache = False
    return _hardware_cache


def transcription_resources(resource_profile='manual', model_path=None):
    if not isinstance(resource_profile, str) or resource_profile not in ('manual', 'background'):
        raise AudioError('Resource profile must be manual or background')
    cores = os.cpu_count() or 1
    large = False
    if model_path is not None:
        try:
            import model_tiers
            large = model_tiers.model_is_large(model_path)
        except Exception:
            large = False
    if large and not _cuda_failed and _gpu_ready():
        # Best tier: the GPU does the work, so background jobs need no CPU limit.
        return {'resourceProfile': resource_profile, 'device': 'cuda', 'computeType': 'float16',
                'cpuThreads': 1, 'numWorkers': 1, 'beamSize': 5}
    if large:
        # Good tier: INT8 on the CPU. One thread would take longer than the audio
        # itself, so background work keeps a few; manual work uses up to eight.
        import model_tiers
        threads = model_tiers.background_threads(cores) if resource_profile == 'background' else max(1, min(8, cores))
        return {'resourceProfile': resource_profile, 'device': 'cpu', 'computeType': 'int8',
                'cpuThreads': threads, 'numWorkers': 1, 'beamSize': 5}
    return {'resourceProfile': resource_profile, 'device': 'cpu', 'computeType': 'int8',
            'cpuThreads': 1 if resource_profile == 'background' else max(1, min(4, cores)),
            'numWorkers': 1, 'beamSize': 5}


def _local_model(path, resources, cancel):
    """Called only under _model_lock; revalidate even when a cache hit is likely."""
    global _cached_model
    check_cancel(cancel)
    path = validate_model(str(path))
    signatures = []
    for name in _MODEL_FILES:
        file = path / name
        if file.is_file():
            stat = file.stat()
            signatures.append((name, stat.st_dev, stat.st_ino, stat.st_size,
                               stat.st_mtime_ns, stat.st_ctime_ns))
        else:
            signatures.append((name, None))
    key = (str(path), tuple(signatures), tuple(sorted(resources.items())))
    if _cached_model is not None and _cached_model[0] == key:
        check_cancel(cancel)
        return _cached_model[1]
    # Release the previous model BEFORE constructing its replacement. In
    # particular, never use an LRU that retains one model per path/profile.
    if _cached_model is not None:
        _cached_model = None
        gc.collect()
    check_cancel(cancel)
    try:
        from faster_whisper import WhisperModel
        check_cancel(cancel)
        model = WhisperModel(str(path), device=resources['device'],
                             compute_type=resources['computeType'], local_files_only=True,
                             cpu_threads=resources['cpuThreads'], num_workers=resources['numWorkers'])
    except AudioError:
        raise
    except Exception:
        raise AudioError('Installed local transcription model could not be loaded; downloads are disabled') from None
    _cached_model = (key, model)
    return model


def transcribe_local(data, model_path, language, cancel, progress, resource_profile='manual'):
    check_cancel(cancel)
    path = validate_model(model_path)
    if not isinstance(language, str) or (language and not re.fullmatch(r'[a-z]{2,3}', language)):
        raise AudioError('Language must be an ISO language code or empty for automatic detection')
    resources = transcription_resources(resource_profile, str(path))
    check_cancel(cancel)
    while not _model_lock.acquire(timeout=0.05):
        check_cancel(cancel)
    samples = model = generator = None
    try:
        check_cancel(cancel)
        samples = decode_media(data, cancel)
        duration = len(samples) / RATE
        progress(0.05)
        check_cancel(cancel)
        try:
            model = _local_model(path, resources, cancel)
            check_cancel(cancel)
            generator, _ = model.transcribe(samples, language=language or None, **DECODE_OPTIONS)
            segments = _collect(generator, duration, cancel, progress)
        except TranscriptionCancelled:
            raise
        except Exception:
            if resources['device'] != 'cuda':
                raise
            # The GPU path failed (driver, CUDA DLLs, memory): never lose the
            # transcription, finish it on the CPU and stop trying the GPU.
            _close(generator)
            model = generator = None
            _disable_cuda()
            resources = transcription_resources(resource_profile, str(path))
            check_cancel(cancel)
            model = _local_model(path, resources, cancel)
            check_cancel(cancel)
            generator, _ = model.transcribe(samples, language=language or None, **DECODE_OPTIONS)
            segments = _collect(generator, duration, cancel, progress)
        check_cancel(cancel)
        progress(1.0)
        check_cancel(cancel)
        return {'segments': segments, 'duration': duration, 'model': path.name, 'resources': resources}
    except AudioError:
        raise
    except Exception:
        raise AudioError('Local transcription failed; no partial result was returned') from None
    finally:
        try:
            _close(generator)
        finally:
            # Do not retain decoded audio in a cancelled task's traceback or
            # in the process cache; only the model survives between parts.
            data = samples = model = generator = None
            _model_lock.release()


def _close(generator):
    try:
        close = getattr(generator, 'close', None)
        if close:
            close()
    except Exception:
        pass


def _disable_cuda():
    global _cuda_failed, _cached_model
    _cuda_failed = True
    _cached_model = None
    gc.collect()


def _collect(generator, duration, cancel, progress):
    segments = []
    while True:
        # Check BEFORE advancing the lazy native generator as well as after
        # it returns: cancellation must not feed another segment of audio.
        check_cancel(cancel)
        try:
            segment = next(generator)
        except StopIteration:
            break
        check_cancel(cancel)
        segments.append({'start': float(segment.start), 'end': float(segment.end), 'text': segment.text.strip()})
        progress(min(0.99, max(0.05, float(segment.end) / duration)))
    return segments
