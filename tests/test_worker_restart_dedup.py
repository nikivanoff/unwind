"""A pendant restart (storageRun bump) must not re-copy pages that are already held.

Pure mocked BLE; real encrypted files and synthetic Opus decoding.
"""
import asyncio
from pathlib import Path
import sys
import unittest
import unittest.mock
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import sync
from sync import MAX_RESTART_RUNS, device_hash_for, generation_binding, restart_namespaces
import test_worker_release as release_tests
from test_worker_release import GENERATION
from test_worker_sync import HAS_RUNTIME, PACKETS, page_payload, status_payload


class RestartNamespaceTests(unittest.TestCase):
    def test_earlier_runs_newest_first_and_only_storage_run_differs(self):
        generation = {**GENERATION, 'storageRun': 3}
        namespaces = restart_namespaces(generation, 'a' * 64)
        self.assertEqual([g['storageRun'] for _, g in namespaces], [2, 1, 0])
        for device_hash, alt in namespaces:
            self.assertEqual({k: v for k, v in alt.items() if k != 'storageRun'},
                             {k: v for k, v in generation.items() if k != 'storageRun'})
            self.assertEqual(device_hash, device_hash_for(alt, 'a' * 64))

    def test_first_run_missing_generation_or_address_has_none(self):
        self.assertEqual(restart_namespaces(GENERATION, 'a' * 64), [])  # storageRun 0
        self.assertEqual(restart_namespaces(None, 'a' * 64), [])
        self.assertEqual(restart_namespaces({**GENERATION, 'storageRun': 2}, ''), [])

    def test_search_is_bounded(self):
        namespaces = restart_namespaces({**GENERATION, 'storageRun': 100000}, 'a' * 64)
        self.assertEqual(len(namespaces), MAX_RESTART_RUNS)
        self.assertEqual(namespaces[0][1]['storageRun'], 99999)

    def test_device_hash_matches_the_existing_copy_namespace(self):
        import hashlib
        expected = hashlib.sha256((generation_binding(GENERATION) + ':' + 'b' * 64).encode()).hexdigest()
        self.assertEqual(device_hash_for(GENERATION, 'b' * 64), expected)


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class RestartDedupTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = release_tests.ReleaseTests.asyncSetUp
    asyncTearDown = release_tests.ReleaseTests.asyncTearDown
    preview = release_tests.ReleaseTests.preview
    release = release_tests.ReleaseTests.release
    assert_blocked = release_tests.ReleaseTests.assert_blocked

    async def copy(self, payloads):
        sid = str(uuid.uuid4())
        prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
        await self.worker.dispatch('start_sync', {'sessionId': sid})
        for payload in payloads:
            self.client.notify(payload)
            await asyncio.sleep(.02)
        for _ in range(200):
            stops = [e['data'] for e in self.events if e.get('event') == 'capture_stopped']
            if len(stops) > prior:
                return sid, stops[-1]
            await asyncio.sleep(.01)
        self.fail('Sync did not finalize')

    def restart(self, **changes):
        self.client.generation = {**self.client.generation, 'storageRun': self.client.generation['storageRun'] + 1, **changes}

    async def test_restart_keeps_copied_pages_and_release_stays_possible(self):
        _, first = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(first['complete'])
        self.restart()
        self.assertFalse((await self.preview())['canRelease'])  # The old proof names the old run.
        sid, second = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(second['complete'])
        self.assertTrue(second['unchanged'])
        self.assertEqual(second['frames'], 0)
        self.assertFalse(self.worker.store.path(sid).exists())  # No duplicate audio part.
        preview = await self.preview()
        self.assertTrue(preview['canRelease'], preview)
        result = await self.release()
        self.assertEqual(self.client.writes.count(7), 1)
        self.assertEqual(result['throughPage'], 11)

    async def test_two_restarts_still_find_the_first_runs_pages(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        self.restart()
        _, result = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(result['unchanged'])
        self.assertTrue((await self.preview())['canRelease'])

    async def test_new_page_after_restart_is_copied_and_old_one_is_not(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        self.client.status = status_payload(10, 12)
        sid, result = await self.copy([page_payload(10), page_payload(11), page_payload(12, PACKETS[1])])
        self.assertTrue(result['complete'], result)
        self.assertFalse(result.get('unchanged'))
        self.assertGreater(result['frames'], 0)
        self.assertTrue(self.worker.store.path(sid).exists())
        records, _ = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
        self.assertEqual([r['pageIndex'] for r in records if r.get('kind') == 'sync_page'], [12])
        self.assertTrue((await self.preview())['canRelease'])

    async def test_changed_bytes_at_the_same_index_are_copied_again(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        sid, result = await self.copy([page_payload(10), page_payload(11, PACKETS[1])])
        self.assertFalse(result.get('unchanged'))
        records, _ = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
        self.assertEqual([r['pageIndex'] for r in records if r.get('kind') == 'sync_page'], [11])

    async def test_factory_reset_or_cleared_storage_copies_everything_again(self):
        for change in ({'factoryResetId': 1}, {'storageInstance': 1}, {'deviceId': GENERATION['deviceId'] + 1}):
            with self.subTest(change=change):
                await self.copy([page_payload(10), page_payload(11)])
                self.restart(**change)
                sid, result = await self.copy([page_payload(10), page_payload(11)])
                self.assertFalse(result.get('unchanged'))
                records, _ = self.worker.store.records_path(self.worker.store.path(sid, '.source'))
                self.assertEqual(sorted(r['pageIndex'] for r in records if r.get('kind') == 'sync_page'), [10, 11])

    async def test_other_bluetooth_address_does_not_share_pages(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        self.client.address = 'OTHER-PRIVATE-ADDRESS'
        _, result = await self.copy([page_payload(10), page_payload(11)])
        self.assertFalse(result.get('unchanged'))

    async def test_missing_address_never_uses_earlier_runs(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        self.client.address = ''
        _, result = await self.copy([page_payload(10), page_payload(11)])
        self.assertFalse(result.get('unchanged'))

    async def test_page_sent_twice_in_one_copy_after_restart_is_not_unsupported(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        _, result = await self.copy([page_payload(10), page_payload(10), page_payload(11)])
        self.assertTrue(result['complete'], result)
        self.assertTrue(result['unchanged'], result)

    async def test_release_refuses_an_earlier_run_source_that_was_changed(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue((await self.preview())['canRelease'])
        for path in self.worker.store.directory.glob('*.source'):
            data = bytearray(path.read_bytes())
            data[-5] ^= 1
            path.write_bytes(bytes(data))
        await self.assert_blocked()

    async def test_release_ledger_cannot_borrow_an_unrelated_namespace(self):
        await self.copy([page_payload(10), page_payload(11)])
        self.restart()
        await self.copy([page_payload(10), page_payload(11)])
        candidate = sync.ReleaseLedger(self.worker.store).load()
        index = sync.EncryptedIndex(self.worker.store)
        self.assertTrue(sync.ReleaseLedger(self.worker.store).verified(
            candidate, index, also=restart_namespaces(candidate['generation'], self.address_hash())))
        # Without the earlier-run namespaces (or with another address's) the old pages prove nothing.
        self.assertFalse(sync.ReleaseLedger(self.worker.store).verified(candidate, sync.EncryptedIndex(self.worker.store)))
        self.assertFalse(sync.ReleaseLedger(self.worker.store).verified(
            candidate, sync.EncryptedIndex(self.worker.store), also=restart_namespaces(candidate['generation'], 'c' * 64)))

    async def test_strict_earlier_copy_beats_a_newer_copy_that_lost_fragments(self):
        """Users of the pre-fix app: run 0 copied cleanly, the restart bug re-copied
        everything under run 1 and that re-copy lost a Bluetooth fragment."""
        import protocol as p
        _, first = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(first['complete'])
        self.restart()
        with unittest.mock.patch.object(main, 'restart_namespaces', return_value=[]):  # the old behaviour
            sid = str(uuid.uuid4())
            prior = len([e for e in self.events if e.get('event') == 'capture_stopped'])
            await self.worker.dispatch('start_sync', {'sessionId': sid})
            self.client.notify(page_payload(10))
            await asyncio.sleep(.02)
            self.client.rx_index += 1  # a message whose second fragment never arrives
            self.worker.on_notification(None, p.ble_wrapper(self.client.rx_index, b'\x12\x02\x08\x01', 0, 2))
            await asyncio.sleep(.02)
            self.client.notify(page_payload(11))
            for _ in range(200):
                if len([e for e in self.events if e.get('event') == 'capture_stopped']) > prior:
                    break
                await asyncio.sleep(.01)
        self.assertTrue(self.worker.store.path(sid).exists(), 'the old behaviour re-copied the pages')
        self.restart()
        _, third = await self.copy([page_payload(10), page_payload(11)])
        self.assertTrue(third['complete'], third)
        self.assertTrue(third['unchanged'], third)
        self.assertNotIn('transportLossPages', third)
        self.assertTrue((await self.preview())['canRelease'])

    def address_hash(self):
        import hashlib
        return hashlib.sha256(self.client.address.encode()).hexdigest()


if __name__ == '__main__':
    unittest.main()
