"""Since 0.2.11 an incomplete copy may prove the unbroken run of pages from the
oldest up: a release proof may exist, but never reaches a page with a problem."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from sync import EncryptedIndex, ReleaseLedger


def assert_release_stops_before(test, store, page):
    ledger = ReleaseLedger(store)
    candidate = ledger.load()
    if candidate is None:
        return
    test.assertLess(candidate['snapshot']['newest'], page, 'a release proof never reaches the first problem page')
    test.assertTrue(ledger.verified(candidate, EncryptedIndex(store)), 'and what it covers is proven')
