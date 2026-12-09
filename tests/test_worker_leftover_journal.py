"""A leftover journal that cannot be rebuilt is cleared once it holds nothing unique, and kept otherwise.

Incident 2026-12-07 (0.3.9): a copy was killed 60 frames into the 72 frames of its last page. At
every start the leftover journal failed recovery ("Stored Opus records differ from original raw
pages") and the person saw "Audio recovery failed; encrypted custody evidence retained" again,
although every one of its 593 pages had long been saved by other verified copies.
"""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
sys.path.insert(0, str(ROOT / 'tests'))
import storage
from storage import AudioStore
from sync import EncryptedIndex
import test_worker_parts as parts
from test_worker_sync import HAS_RUNTIME, PACKETS

PACKETS_50 = [PACKETS[i % len(PACKETS)] for i in range(50)]


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class LeftoverJournalTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = parts.StoredPartTests.asyncSetUp
    asyncTearDown = parts.StoredPartTests.asyncTearDown
    begin = parts.StoredPartTests.begin
    push = parts.StoredPartTests.push
    wait_stop = parts.StoredPartTests.wait_stop

    async def killed_mid_page(self):
        """Pages 10 and 11 are journaled, but the process dies 10 frames into page 11's audio."""
        await self.begin(10, 12)
        cap = self.worker.capture
        written = cap.journal.frame
        count = [0]
        def frame(packet):
            count[0] += 1
            if count[0] <= 60:
                written(packet)
        cap.journal.frame = frame
        await self.push(parts.multi_page(10, PACKETS_50))
        await self.push(parts.multi_page(11, PACKETS_50))
        self.assertGreater(count[0], 60, 'the fixture must cut inside page 11')
        self.worker.capture = None
        cap.timer.cancel()
        cap.journal.close()
        return cap.journal.sid

    async def full_copy(self, oldest, newest, prior_stops=0):
        await self.begin(oldest, newest)
        for page in range(oldest, newest + 1):
            await self.push(parts.multi_page(page, PACKETS_50))
        result = await self.wait_stop(prior_stops)
        self.assertTrue(result['complete'], result)

    def restart(self):
        from audio import OpusDecoder
        store = AudioStore(self.temp.name, bytes(range(32)))
        recovered, errors = store.recover(OpusDecoder)
        # Start-up only notes candidates; the worker settles each one afterwards (resolve_leftovers).
        store.cleared = [sid for sid in store.leftover_pending if store.resolve_leftover(sid)]
        kept = [sid for sid in store.leftover_pending if sid not in store.cleared]
        return store, recovered, errors + [{'sessionId': sid, 'error': storage.UNRECOVERABLE_JOURNAL, 'category': 'unrecoverable_journal'} for sid in kept]

    async def test_leftover_whose_pages_are_all_saved_by_a_verified_copy_is_cleared_without_a_notice(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            held = {e['identity'] for e in EncryptedIndex(self.worker.store).entries}
            self.assertEqual(len(held), 3)
            store, recovered, errors = self.restart()
        self.assertEqual(errors, [], 'nothing is reported to the person')
        self.assertEqual(store.cleared, [leftover])
        self.assertFalse(store.path(leftover, '.journal').exists(), 'the leftover file is gone')
        self.assertEqual({e['identity'] for e in EncryptedIndex(store).entries}, held, 'the verified copy still holds every page')
        _, _, again = self.restart()
        self.assertEqual(again, [], 'and the next start is quiet too')

    async def test_leftover_with_no_other_copy_is_kept_and_explained_in_plain_words(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            store, recovered, errors = self.restart()
        self.assertEqual(errors, [{'sessionId': leftover, 'error': storage.UNRECOVERABLE_JOURNAL, 'category': 'unrecoverable_journal'}])
        self.assertTrue(store.path(leftover, '.journal').exists(), 'nothing unique is ever cleared')
        self.assertEqual(store.cleared, [])
        self.assertNotRegex(storage.UNRECOVERABLE_JOURNAL, r'custody|evidence|journal|integrity')

    async def test_leftover_with_one_page_no_other_copy_holds_is_kept(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 10)   # page 11 is saved nowhere else
            store, recovered, errors = self.restart()
        self.assertEqual([e.get('category') for e in errors if e['sessionId'] == leftover], ['unrecoverable_journal'])
        self.assertTrue(store.path(leftover, '.journal').exists())

    async def test_a_page_the_journal_holds_without_a_page_record_still_has_to_be_saved_elsewhere(self):
        """A page is journaled before its sync_page record: one message carried pages 11 and 12
        and the process died inside page 11's audio, so no record names page 12."""
        class Kill(BaseException):
            pass
        other = [PACKETS[(i + 1) % len(PACKETS)] for i in range(50)]
        with patch('storage.os.fsync', return_value=None):
            await self.begin(10, 12)
            cap = self.worker.capture
            written = cap.journal.frame
            count = [0]
            def frame(packet):
                count[0] += 1
                if count[0] > 60:
                    raise Kill()
                written(packet)
            cap.journal.frame = frame
            await self.push(parts.multi_page(10, PACKETS_50))
            with self.assertRaises(Kill):
                await self.push(parts.multi_page(11, PACKETS_50) + parts.multi_page(12, other))
            self.worker.capture = None
            cap.timer.cancel()
            cap.journal.close()
            leftover = cap.journal.sid
            records, _ = self.worker.store.records(leftover)
            self.assertEqual([r['pageIndex'] for r in records if r['kind'] == 'sync_page'], [10, 11])
            await self.full_copy(10, 11)   # page 12 is saved nowhere else
            store, recovered, errors = self.restart()
        self.assertEqual([e.get('category') for e in errors if e['sessionId'] == leftover], ['unrecoverable_journal'])
        self.assertTrue(store.path(leftover, '.journal').exists(), 'page 12 exists only in this file')

    async def test_saved_audio_or_a_sealed_source_beside_the_leftover_is_never_removed(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
        for suffix in ('.enc', '.source'):
            with self.subTest(suffix=suffix), patch('storage.os.fsync', return_value=None):
                beside = self.worker.store.path(leftover, suffix)
                beside.write_bytes(b'PLOC1' + b'x' * 100)   # present, but it does not open
                store, recovered, errors = self.restart()
                self.assertTrue(beside.exists(), 'a file that may hold a recording is left alone')
                self.assertTrue(store.path(leftover, '.journal').exists())
                self.assertFalse(store.path(leftover, '.deleted').exists())
                self.assertIn(leftover, [e['sessionId'] for e in errors])
                beside.unlink()

    async def test_the_clearing_step_itself_refuses_a_journal_that_does_not_stand_alone(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            store = self.worker.store
            for suffix in ('.enc', '.enc.tmp', '.source', '.deleted'):
                with self.subTest(suffix=suffix):
                    beside = store.path(leftover, suffix)
                    beside.write_bytes(b'x')
                    self.assertFalse(store.resolve_leftover(leftover))
                    self.assertFalse(store.clear_leftover(leftover))
                    self.assertTrue(beside.exists() and store.path(leftover, '.journal').exists())
                    beside.unlink()
            # A file that appears while the slow proof runs is seen by the final check too.
            appeared = store.path(leftover, '.source')
            self.assertTrue(store.leftover_proven_redundant(leftover, None, lambda: None))
            appeared.write_bytes(b'x')
            self.assertFalse(store.clear_leftover(leftover))
            appeared.unlink()
            catalog = set(store.catalog())
            self.assertTrue(store.resolve_leftover(leftover))
            self.assertEqual(set(store.catalog()), catalog - {leftover}, 'only the leftover leaves the catalog')

    async def test_a_journal_that_is_not_a_pendant_copy_is_never_redundant(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            store = self.worker.store
            records, torn = store.records(leftover)
            without = [r for r in records if r.get('kind') != 'sync_generation']
            self.assertLess(len(without), len(records))
            with patch.object(store, 'records', return_value=(without, torn)):
                self.assertFalse(store.journal_is_redundant(leftover))
                self.assertFalse(store.leftover_may_be_redundant(store.path(leftover, '.journal')))
            with patch.object(store, 'records', return_value=([r for r in records if r.get('kind') != 'notification'], torn)):
                self.assertFalse(store.journal_is_redundant(leftover), 'pages named but not rebuilt')

    async def test_the_fixture_fails_recovery_for_the_reason_seen_in_the_field(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            store = AudioStore(self.temp.name, bytes(range(32)))
            seen = []
            original = store.leftover_may_be_redundant
            def spy(path, keyring=None):
                import sys as _sys
                seen.append(str(_sys.exc_info()[1]))
                return original(path, keyring)
            store.leftover_may_be_redundant = spy
            from audio import OpusDecoder
            store.recover(OpusDecoder)
        self.assertEqual(seen, ['Stored Opus records differ from original raw pages'])

    async def test_start_up_only_notes_the_candidate_and_the_worker_settles_it_afterwards(self):
        import main
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            from audio import OpusDecoder
            store = AudioStore(self.temp.name, bytes(range(32)))
            with patch.object(AudioStore, 'journal_is_redundant', side_effect=AssertionError('the slow proof must not run during start-up')):
                recovered, errors = store.recover(OpusDecoder)
            self.assertEqual((errors, store.leftover_pending), ([], [leftover]))
            self.assertTrue(store.path(leftover, '.journal').exists())
            self.worker.store = store
            self.events.clear()
            with patch.object(main, 'LEFTOVER_DELAY_SECONDS', 0):
                await self.worker.resolve_leftovers([leftover])
        self.assertEqual([(e['event'], e['data']['classification']) for e in self.events if e['data'].get('sessionId') == leftover], [('recovery_info', 'redundant_journal')])
        self.assertFalse(store.path(leftover, '.journal').exists())

    async def test_the_check_stands_still_while_a_pendant_copy_is_running(self):
        import asyncio
        import main
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            self.events.clear()
            self.worker.capture = object()   # a copy is running
            with patch.object(main, 'LEFTOVER_DELAY_SECONDS', 0):
                task = asyncio.create_task(self.worker.resolve_leftovers([leftover]))
                await asyncio.sleep(0.3)
                self.assertTrue(self.worker.store.path(leftover, '.journal').exists())
                self.assertEqual(self.events, [])
                self.worker.capture = None
                await asyncio.wait_for(task, 10)
        self.assertFalse(self.worker.store.path(leftover, '.journal').exists())

    async def test_the_worker_reports_a_leftover_it_cannot_prove_redundant_and_keeps_it(self):
        import main
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            holder = next(e['source'] for e in EncryptedIndex(self.worker.store).entries)
            self.worker.store.path(holder).unlink()
            self.events.clear()
            with patch.object(main, 'LEFTOVER_DELAY_SECONDS', 0):
                await self.worker.resolve_leftovers([leftover])
        self.assertEqual([(e['event'], e['data'].get('category'), e['data'].get('error')) for e in self.events if e['data'].get('sessionId') == leftover],
                         [('recovery_error', 'unrecoverable_journal', storage.UNRECOVERABLE_JOURNAL)])
        self.assertTrue(self.worker.store.path(leftover, '.journal').exists())

    async def test_a_copy_whose_audio_no_longer_verifies_does_not_make_the_leftover_redundant(self):
        with patch('storage.os.fsync', return_value=None):
            leftover = await self.killed_mid_page()
            await self.full_copy(10, 12)
            holder = next(e['source'] for e in EncryptedIndex(self.worker.store).entries)
            self.worker.store.path(holder).unlink()   # the other copy's saved audio is lost
            store, recovered, errors = self.restart()
        self.assertIn(leftover, [e['sessionId'] for e in errors])
        self.assertTrue(store.path(leftover, '.journal').exists())


if __name__ == '__main__':
    unittest.main()
