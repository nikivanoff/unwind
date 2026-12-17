"""Pendant simulator: randomized copies with Bluetooth faults, one invariant.

A real pendant is hard to replace, and pairing it is fragile, so the
copy-and-free path is exercised here against a simulated pendant instead. Each run
picks a range of pages and a fault plan (lost notifications, truncated
notifications, duplicates, swapped order, a disconnect part-way), copies, then
tries to free pages on the pendant.

The invariant: nothing is freed on the pendant beyond a
page that did not arrive whole. A run with no faults must free its whole range,
so the check is never vacuous.

UNWIND_SIM_RUNS sets the number of runs (default 40); UNWIND_SIM_SEED the first seed.
"""
import asyncio
import os
from pathlib import Path
import random
import sys
import json
import tempfile
from types import SimpleNamespace
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'worker'))
import main
import protocol as p
from storage import AudioStore
from test_worker_release import RespondingClient
from test_worker_sync import HAS_RUNTIME, page_payload, status_payload

FAULTS = ('lost', 'truncated', 'duplicate', 'swap')


class SimPendant(RespondingClient):
    """Answers identity and status queries; after a free its oldest page moves past the freed range."""
    after_free = None

    async def write_gatt_char(self, char, data, response):
        await super().write_gatt_char(char, data, response)
        if self.writes[-1] == 7 and self.confirm_release and self.after_free is not None:
            self.status = self.after_free


def plan(rng, oldest, newest):
    """The notifications to send, and the pages that arrive whole at least once."""
    pages = list(range(oldest, newest + 1))
    clean = rng.random() < 0.25
    steps, i = [], 0
    while i < len(pages):
        page = pages[i]
        fault = None if clean or rng.random() < 0.7 else rng.choice(FAULTS)
        if fault == 'swap' and i + 1 < len(pages):
            steps += [('ok', pages[i + 1]), ('ok', page)]
            i += 2
            continue
        steps.append((fault or 'ok', page))
        if fault == 'duplicate':
            steps.append(('ok', page))
        i += 1
    cut = None if clean or rng.random() < 0.7 else rng.randrange(len(steps) + 1)
    if cut is not None:
        steps = steps[:cut]
    whole = {page for kind, page in steps if kind in ('ok', 'duplicate', 'swap')}
    return steps, whole, clean, cut is not None


@unittest.skipUnless(HAS_RUNTIME, 'cryptography and PyAV are required')
class PendantSimulatorTests(unittest.IsolatedAsyncioTestCase):
    async def run_once(self, seed):
        rng = random.Random(seed)
        oldest = rng.randrange(10, 40)
        newest = oldest + rng.randrange(0, 7)
        steps, whole, clean, cut = plan(rng, oldest, newest)
        with tempfile.TemporaryDirectory() as temp:
            events = []
            worker = main.Worker(events.append)
            worker.store = AudioStore(temp, bytes(range(32)))
            worker.initialized = True
            worker.tx = SimpleNamespace(properties=['write'])
            client = worker.client = SimPendant(worker)
            client.status = status_payload(oldest, newest)
            worker.consumer = asyncio.create_task(worker.consume())
            try:
                await worker.dispatch('start_sync', {'sessionId': str(uuid.uuid4())})
                for kind, page in steps:
                    client.rx_index += 1
                    if kind == 'lost':
                        continue  # the notification never reached the PC; its sequence number is used up
                    raw = p.ble_wrapper(client.rx_index, page_payload(page))
                    if kind == 'truncated':
                        raw = raw[:rng.randrange(3, len(raw) - 1)]
                    worker.on_notification(None, raw)
                    await worker.queue.join()
                if not cut:  # a copy that received its whole range finishes by itself
                    for _ in range(60):
                        if worker.capture is None:
                            break
                        await asyncio.sleep(.01)
                if worker.capture:
                    await worker.stop_capture('disconnect' if cut else 'idle')

                # The per-copy transfer trace: one entry, counts that match what was sent, no content.
                trace = json.loads((worker.store.directory / '.copy-trace.json').read_text())
                self.assertEqual(len(trace), 1, f'seed {seed}')
                sent = sum(1 for kind, _ in steps if kind != 'lost')
                reported = max([e.get('data', {}).get('notifications', 0) for e in events if isinstance(e, dict) and isinstance(e.get('data'), dict)] + [0])
                self.assertGreaterEqual(trace[0]['notes'], reported, f'seed {seed}: trace counts every processed notification')
                self.assertLessEqual(trace[0]['notes'], sent + 1, f'seed {seed}: trace counts only what arrived (pages plus the status reply)')
                self.assertEqual(sum(part['notes'] for part in trace[0]['parts']), trace[0]['notes'], f'seed {seed}: parts add up')
                stopped = [e['data'] for e in events if isinstance(e, dict) and e.get('event') == 'capture_stopped']
                if stopped:
                    self.assertEqual(trace[0]['lost'], stopped[-1].get('gaps', 0), f'seed {seed}: trace losses equal the copy\'s gaps')
                self.assertEqual(sum(part['lost'] for part in trace[0]['parts']), trace[0]['lost'], f'seed {seed}: part losses add up')
                self.assertEqual(set(trace[0]['parts'][0]) if trace[0]['parts'] else set(),
                                 set() if not trace[0]['parts'] else {'part', 'startMs', 'seconds', 'notes', 'rate', 'lost', 'overflows', 'maxWait', 'stalls'})
                missing = [page for page in range(oldest, newest + 1) if page not in whole]
                first_bad = missing[0] if missing else None
                if first_bad is not None:
                    with self.assertRaises(main.WorkerError, msg=f'seed {seed}: freeing the whole range must be refused'):
                        await worker.dispatch('release_synced', {'expectedOldest': oldest, 'expectedThrough': newest, 'expectedSession': 7})
                    self.assertNotIn(7, client.writes, f'seed {seed}: nothing freed after a refused release')
                preview = await worker.dispatch('preview_release', {})
                freed = None
                if preview['canRelease']:
                    client.after_free = status_payload(preview['throughPage'] + 1, newest + 1)
                    result = await worker.dispatch('release_synced', {'expectedOldest': preview['oldest'], 'expectedThrough': preview['throughPage'], 'expectedSession': preview['currentSession']})
                    self.assertTrue(result['confirmed'])
                    freed = result['throughPage']
                    if first_bad is not None:
                        self.assertLess(freed, first_bad, f'seed {seed}: freed page {freed}, but page {first_bad} never arrived whole ({steps})')
                    self.assertTrue(all(page in whole for page in range(oldest, freed + 1)), f'seed {seed}: freed a page that never arrived whole')
                else:
                    self.assertNotIn(7, client.writes, f'seed {seed}: release written without a proof')
                if clean and not cut:
                    self.assertEqual(freed, newest, f'seed {seed}: a clean copy frees its whole range ({preview})')
                return 'clean' if clean and not cut else 'freed' if freed is not None else 'held'
            finally:
                if worker.capture:
                    try:
                        await worker.stop_capture('test')
                    except Exception:
                        pass
                worker.consumer.cancel()
                try:
                    await worker.consumer
                except asyncio.CancelledError:
                    pass

    async def test_randomized_faulty_copies_never_free_a_page_that_did_not_arrive_whole(self):
        runs = int(os.environ.get('UNWIND_SIM_RUNS', '40'))
        first = int(os.environ.get('UNWIND_SIM_SEED', '1'))
        outcomes = {}
        for seed in range(first, first + runs):
            outcome = await self.run_once(seed)
            outcomes[outcome] = outcomes.get(outcome, 0) + 1
        # Every kind of outcome happened, so the invariant was exercised both ways.
        self.assertGreater(outcomes.get('clean', 0), 0, outcomes)
        self.assertGreater(outcomes.get('held', 0) + outcomes.get('freed', 0), 0, outcomes)
        print(f'pendant simulator: {runs} runs from seed {first}: {outcomes}', file=sys.stderr)


if __name__ == '__main__':
    unittest.main()
