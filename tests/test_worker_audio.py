import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import audio
from protocol import bytes_field, extract_live_opus

HAS_AV = importlib.util.find_spec('av') is not None
HAS_WHISPER = importlib.util.find_spec('faster_whisper') is not None
PACKETS = [bytes.fromhex(value) for value in json.loads((ROOT / 'tests/fixtures/synthetic_opus.json').read_text())['packets']]


class ModelValidationTests(unittest.TestCase):
    def test_installed_directory_only(self):
        for value in ('tiny', 'https://example.com/model', 'openai/whisper-tiny', '', None):
            with self.assertRaises(audio.AudioError):
                audio.validate_model(value)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            with self.assertRaises(audio.AudioError):
                audio.validate_model(str(path))
            for name in ('model.bin', 'config.json', 'tokenizer.json'):
                (path / name).write_bytes(b'local-test-only')
            self.assertEqual(audio.validate_model(str(path)), path.resolve())

    def test_cancel_flag(self):
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(audio.TranscriptionCancelled):
            audio.check_cancel(cancel)


@unittest.skipUnless(HAS_AV, 'PyAV is not installed')
class AudioTests(unittest.TestCase):
    def decode(self):
        decoder = audio.OpusDecoder()
        for packet in PACKETS:
            # End-to-end actual live payload shape -> real Opus -> PCM/WAV.
            payload = bytes_field(3, bytes_field(2, bytes_field(1, packet)))
            self.assertEqual(extract_live_opus(payload), [packet])
            decoder.feed(packet)
        return decoder, decoder.finish()

    def test_real_synthetic_opus_to_16k_mono_wav(self):
        decoder, data = self.decode()
        with wave.open(io.BytesIO(data), 'rb') as wav:
            self.assertEqual((wav.getnchannels(), wav.getframerate(), wav.getsampwidth()), (1, 16000, 2))
            self.assertEqual(wav.getnframes(), int(decoder.duration * 16000))
            self.assertAlmostEqual(decoder.duration, len(PACKETS) * .02, places=3)
            self.assertNotEqual(wav.readframes(wav.getnframes()), b'\x00' * (wav.getnframes() * 2))
        self.assertEqual(decoder.finish(), data)
        with self.assertRaises(audio.AudioError):
            decoder.feed(PACKETS[0])

    def test_invalid_opus_and_empty(self):
        for packet in (b'', b'x' * 1276, b'\xff', b'\x03'):
            with self.subTest(packet=packet[:10]):
                decoder = audio.OpusDecoder()
                with self.assertRaises(audio.AudioError):
                    decoder.feed(packet)
        with self.assertRaises(audio.AudioError):
            audio.OpusDecoder().finish()

    def test_decode_media_resamples_stereo_import_and_cancel(self):
        import numpy as np
        buffer = io.BytesIO()
        with wave.open(buffer, 'wb') as wav:
            wav.setnchannels(2)
            wav.setsampwidth(2)
            wav.setframerate(48000)
            wav.writeframes(np.tile(np.array([1000, -500], dtype='<i2'), 4800).tobytes())
        samples = audio.decode_media(buffer.getvalue())
        self.assertEqual(samples.dtype, np.float32)
        self.assertEqual(len(samples), 1600)
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(audio.TranscriptionCancelled):
            audio.decode_media(buffer.getvalue(), cancel)
        with self.assertRaises(audio.AudioError):
            audio.decode_media(b'not-audio')

    def test_capture_memory_cap_fails_explicitly_without_truncating(self):
        with patch('audio.MAX_CAPTURE_SECONDS', 0.04):
            decoder = audio.OpusDecoder()
            with self.assertRaisesRegex(audio.AudioError, 'no samples were silently discarded'):
                for packet in PACKETS:
                    decoder.feed(packet)
            self.assertLessEqual(decoder.duration, 0.04)
            # Only complete resampler frames have been appended.
            self.assertEqual(len(decoder.pcm) % 2, 0)

    def test_import_decoded_memory_bound(self):
        _, wav = self.decode()
        with patch('audio.MAX_IMPORT_SECONDS', 0.01):
            with self.assertRaises(audio.AudioError):
                audio.decode_media(wav)

    @unittest.skipUnless(HAS_WHISPER and (ROOT / 'runtime/models/tiny/model.bin').is_file(), 'Installed local tiny model is unavailable')
    def test_real_installed_model_cpu_int8_offline(self):
        _, data = self.decode()
        progress = []
        # No test asserts a fake transcript or treats a synthetic tone as speech.
        # A real local inference pass must complete without download functions.
        with patch('huggingface_hub.snapshot_download', side_effect=AssertionError('Network model download forbidden')):
            result = audio.transcribe_local(data, str(ROOT / 'runtime/models/tiny'), 'en', threading.Event(), progress.append)
        self.assertIsInstance(result['segments'], list)
        self.assertAlmostEqual(result['duration'], .22, places=3)
        self.assertEqual(result['model'], 'tiny')
        self.assertEqual(progress[-1], 1.0)


if __name__ == '__main__':
    unittest.main()
