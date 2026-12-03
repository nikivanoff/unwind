"""Native transcription drain waits for inference, not the cancelled RPC."""
import asyncio
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main


class TranscriptionDrainTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.events = []
        self.worker = main.Worker(self.events.append, role='transcription')
        self.releases = []
        self.tasks = []
        self.temp = tempfile.TemporaryDirectory()
        model = Path(self.temp.name) / 'model'
        model.mkdir()
        for name in ('model.bin', 'config.json', 'tokenizer.json'):
            (model / name).write_bytes(b'test-only')
        audio_path = Path(self.temp.name) / 'audio.enc'
        audio_path.write_bytes(b'encrypted-test-only')
        self.worker.store = SimpleNamespace(
            path=lambda sid, suffix=None: audio_path if suffix is None else Path(self.temp.name) / ('audio' + suffix),
            read_audio=Mock(return_value=b'private-test-audio'))
        self.worker.initialized = True
        self.params = {'sessionId': str(uuid.uuid4()), 'modelPath': str(model), 'language': 'en'}

    async def asyncTearDown(self):
        for release in self.releases:
            release.set()
        self.worker.cancel_transcription()
        tasks = self.tasks + ([self.worker.inference] if self.worker.inference is not None else [])
        await asyncio.gather(*tasks, return_exceptions=True)
        self.temp.cleanup()

    def delayed_native(self, error=None):
        started, release, finished = threading.Event(), threading.Event(), threading.Event()
        self.releases.append(release)

        def native(*args, **kwargs):
            started.set()
            try:
                if not release.wait(5):
                    raise AssertionError('Test native inference release timed out')
                if error is not None:
                    raise error
                return {'segments': [], 'duration': 1, 'model': 'test-only'}
            finally:
                finished.set()

        return native, started, release, finished

    def track(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.tasks.append(task)
        return task

    async def wait_started(self, started):
        async def wait():
            while not started.is_set():
                await asyncio.sleep(.01)
        await asyncio.wait_for(wait(), 2)

    async def test_active_delayed_native_drain_waits_for_true_completion(self):
        native, started, release, finished = self.delayed_native()
        with patch('main.transcribe_local', side_effect=native):
            transcribe = self.track(self.worker.dispatch('transcribe', self.params))
            await self.wait_started(started)
            inference = self.worker.inference
            epoch, cancel = self.worker.inference_epoch, self.worker.cancel_flag
            drain = self.track(self.worker.dispatch('drain_transcription', {}))
            await asyncio.sleep(.05)
            self.assertFalse(drain.done())
            self.assertFalse(finished.is_set())
            self.assertEqual(self.worker.inference_epoch, epoch)
            self.assertFalse(cancel.is_set())
            release.set()
            self.assertEqual(await asyncio.wait_for(drain, 2), {'idle': True})
            self.assertTrue(finished.is_set())
            self.assertTrue(inference.done())
            self.assertIs(self.worker.inference, inference)
            await transcribe

    async def test_cancelled_transcribe_returns_early_but_drain_still_waits(self):
        native, started, release, finished = self.delayed_native()
        with patch('main.transcribe_local', side_effect=native):
            transcribe = self.track(self.worker.dispatch('transcribe', self.params))
            await self.wait_started(started)
            await self.worker.dispatch('cancel_transcription', {})
            with self.assertRaises(main.TranscriptionCancelled):
                await asyncio.wait_for(transcribe, .3)
            self.assertFalse(self.worker.inference.done())
            drain = self.track(self.worker.dispatch('drain_transcription', {}))
            await asyncio.sleep(.05)
            self.assertFalse(drain.done())
            self.assertFalse(finished.is_set())
            with self.assertRaises(main.WorkerError):
                await self.worker.dispatch('transcribe', self.params)
            release.set()
            self.assertEqual(await asyncio.wait_for(drain, 2), {'idle': True})
            self.assertTrue(finished.is_set())
            # Draining preserves the completed task and permits the next STT call.
            await self.worker.dispatch('transcribe', self.params)

    async def test_no_inference_and_completed_inference_are_idle_for_allowed_roles(self):
        self.worker.initialized = False
        for role in ('all', 'transcription'):
            with self.subTest(role=role):
                self.worker.role = role
                self.worker.inference = None
                self.assertEqual(await self.worker.dispatch('drain_transcription', {}), {'idle': True})
                self.worker.inference = self.track(asyncio.sleep(0))
                await self.worker.inference
                self.assertEqual(await self.worker.dispatch('drain_transcription', {}), {'idle': True})
        self.worker.store.read_audio.assert_not_called()
        self.assertEqual(self.events, [])

    async def test_native_exception_is_consumed_without_error_text(self):
        native, started, release, finished = self.delayed_native(RuntimeError('/private/audio API_KEY=secret'))
        self.worker.inference = self.track(asyncio.to_thread(native))
        await self.wait_started(started)
        drain = self.track(self.worker.dispatch('drain_transcription', {}))
        await asyncio.sleep(.05)
        self.assertFalse(drain.done())
        release.set()
        self.assertEqual(await asyncio.wait_for(drain, 2), {'idle': True})
        self.assertTrue(finished.is_set())
        self.assertEqual(await self.worker.dispatch('drain_transcription', {}), {'idle': True})
        self.assertEqual(self.events, [])

    async def test_cancelled_native_inference_is_idle_after_it_exits(self):
        native, started, release, finished = self.delayed_native(asyncio.CancelledError('private-native-error'))
        self.worker.inference = self.track(asyncio.to_thread(native))
        await self.wait_started(started)
        drain = self.track(self.worker.dispatch('drain_transcription', {}))
        await asyncio.sleep(.05)
        self.assertFalse(drain.done())
        release.set()
        self.assertEqual(await asyncio.wait_for(drain, 2), {'idle': True})
        self.assertTrue(finished.is_set())
        self.assertTrue(self.worker.inference.cancelled())
        self.assertEqual(await self.worker.dispatch('drain_transcription', {}), {'idle': True})
        self.assertEqual(self.events, [])

    async def test_core_rejects_all_transcription_rpcs_without_runtime_access(self):
        self.worker.role = 'core'
        epoch = self.worker.inference_epoch
        with patch('main.transcribe_local') as native:
            for method in ('transcribe', 'cancel_transcription', 'drain_transcription'):
                with self.subTest(method=method), self.assertRaisesRegex(main.WorkerError, 'isolated in its own native process'):
                    await self.worker.dispatch(method, self.params)
        native.assert_not_called()
        self.worker.store.read_audio.assert_not_called()
        self.assertEqual(self.worker.inference_epoch, epoch)
        self.assertIsNone(self.worker.inference)

    async def test_cancelling_drain_does_not_cancel_or_detach_native_task(self):
        native, started, release, finished = self.delayed_native()
        self.worker.inference = inference = self.track(asyncio.to_thread(native))
        await self.wait_started(started)
        drain = self.track(self.worker.dispatch('drain_transcription', {}))
        await asyncio.sleep(.05)
        drain.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await drain
        self.assertIs(self.worker.inference, inference)
        self.assertFalse(inference.done())
        self.assertFalse(inference.cancelled())
        self.assertFalse(finished.is_set())
        release.set()
        self.assertEqual(await asyncio.wait_for(self.worker.dispatch('drain_transcription', {}), 2), {'idle': True})
        self.assertTrue(finished.is_set())
        self.assertFalse(inference.cancelled())

    async def test_new_inference_started_during_drain_is_also_awaited(self):
        first, started, release, finished = self.delayed_native()
        second, next_started, next_release, next_finished = self.delayed_native()
        self.worker.inference = inference = self.track(asyncio.to_thread(first))
        await self.wait_started(started)

        def replace_inference(task):
            self.worker.inference = self.track(asyncio.to_thread(second))

        # Replace before the shield waiter resumes, reproducing RPC admission
        # after the old inference is done but before drain can report idle.
        inference.add_done_callback(replace_inference)
        drain = self.track(self.worker.dispatch('drain_transcription', {}))
        await asyncio.sleep(.05)
        release.set()
        await self.wait_started(next_started)
        self.assertTrue(finished.is_set())
        self.assertIsNot(self.worker.inference, inference)
        self.assertFalse(drain.done())
        self.assertFalse(next_finished.is_set())
        next_release.set()
        self.assertEqual(await asyncio.wait_for(drain, 2), {'idle': True})
        self.assertTrue(next_finished.is_set())
        self.assertTrue(self.worker.inference.done())


if __name__ == '__main__':
    unittest.main()
