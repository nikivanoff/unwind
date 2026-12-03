"""PC meeting parts: stereo WAVE, microphone left ("You"), other apps right ("Others")."""
import io
from pathlib import Path
import struct
import sys
import unittest
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
from meeting_audio import split_channels, transcribe_split


def stereo(left, right, rate=16000):
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as out:
        out.setnchannels(2); out.setsampwidth(2); out.setframerate(rate)
        out.writeframes(b''.join(struct.pack('<hh', l, r) for l, r in zip(left, right)))
    return buffer.getvalue()


def samples(data):
    with wave.open(io.BytesIO(data)) as source:
        assert source.getnchannels() == 1 and source.getframerate() == 16000
        raw = source.readframes(source.getnframes())
    return list(struct.unpack('<%dh' % (len(raw) // 2), raw))


class SplitTests(unittest.TestCase):
    def test_channels_become_two_mono_waves(self):
        mic, others = split_channels(stereo([1, 2, -3, 32767], [-32768, 5, 6, 7]))
        self.assertEqual(samples(mic), [1, 2, -3, 32767])
        self.assertEqual(samples(others), [-32768, 5, 6, 7])

    def test_anything_but_16_bit_stereo_is_not_split(self):
        buffer = io.BytesIO()
        with wave.open(buffer, 'wb') as out:
            out.setnchannels(1); out.setsampwidth(2); out.setframerate(16000); out.writeframes(b'\x00\x00' * 4)
        self.assertIsNone(split_channels(buffer.getvalue()))
        self.assertIsNone(split_channels(b'not a wave'))

    def test_segments_are_labelled_and_merged_by_time(self):
        calls = []
        def fake(data, model, language, cancel, progress, **kwargs):
            calls.append((samples(data)[0], kwargs))
            progress(0.5)
            first = samples(data)[0] == 1
            return {'segments': [{'start': 0.5 if first else 0.0, 'end': 1.0, 'text': 'mine' if first else 'theirs'},
                                 {'start': 2.0 if first else 3.0, 'end': 2.5 if first else 3.5, 'text': 'again' if first else 'reply'}],
                    'duration': 4.0, 'model': 'turbo', 'resources': {}}
        seen = []
        result = transcribe_split(stereo([1] * 8, [2] * 8), 'model', 'en', None, seen.append, transcribe=fake, resource_profile='background')
        self.assertEqual([(s['speaker'], s['text']) for s in result['segments']],
                         [('Others', 'theirs'), ('You', 'mine'), ('You', 'again'), ('Others', 'reply')])
        self.assertEqual([c[0] for c in calls], [1, 2], 'microphone first, then the other apps')
        self.assertTrue(all(c[1] == {'resource_profile': 'background'} for c in calls))
        self.assertEqual(seen, [0.25, 0.75, 1.0], 'progress covers both channels')
        self.assertEqual(result['model'], 'turbo')

    def test_mono_audio_is_transcribed_normally(self):
        buffer = io.BytesIO()
        with wave.open(buffer, 'wb') as out:
            out.setnchannels(1); out.setsampwidth(2); out.setframerate(16000); out.writeframes(b'\x01\x00' * 4)
        plain = {'segments': [{'start': 0, 'end': 1, 'text': 'hi'}], 'duration': 1, 'model': 'tiny', 'resources': {}}
        result = transcribe_split(buffer.getvalue(), 'm', '', None, lambda v: None, transcribe=lambda *a, **k: plain)
        self.assertIs(result, plain)


class WorkerHookTests(unittest.IsolatedAsyncioTestCase):
    async def test_split_channels_reach_the_engine_only_when_asked(self):
        import asyncio, tempfile, uuid
        from unittest.mock import patch
        import main
        from storage import AudioStore
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        worker = main.Worker(lambda m: None); worker.loop = asyncio.get_running_loop()
        worker.store = AudioStore(temp.name, bytes(range(32))); worker.initialized = True
        sid = str(uuid.uuid4())
        worker.store.path(sid).write_bytes(b'sealed part')  # read_audio is patched below
        model = Path(temp.name) / 'model'; model.mkdir()
        for name in ('model.bin', 'config.json', 'tokenizer.json'):
            (model / name).write_bytes(b'x')
        seen = []
        def fake(data, path, language, cancel, progress, **kwargs):
            seen.append(len(data))
            return {'segments': [{'start': 0, 'end': 1, 'text': 't'}], 'duration': 1, 'model': 'm', 'resources': {}}
        with patch.object(main, 'transcribe_local', fake), patch.object(main, 'validate_model', lambda p: model), \
             patch.object(worker.store, 'read_audio', lambda s: stereo([1] * 8, [2] * 8)):
            plain = await worker.transcribe({'sessionId': sid, 'modelPath': str(model)})
            split = await worker.transcribe({'sessionId': sid, 'modelPath': str(model), 'channels': 'split'})
        self.assertNotIn('speaker', plain['segments'][0])
        self.assertEqual([s['speaker'] for s in split['segments']], ['You', 'Others'])


if __name__ == '__main__':
    unittest.main()
