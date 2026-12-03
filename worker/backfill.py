"""Recover recorded-time timelines for stored parts copied before timelines existed.

Each stored part keeps its encrypted ``.source`` journal: the pendant's raw BLE
notifications, a ``sync_page`` record for every accepted flash page and then
that page's Opus packets, in the order the copy processed them. Replaying it
gives each page's clock (FlashPage field 1) and, by decoding the packets with
the same decoder the copy used, the audio offset where the page begins.

Read-only for audio and source: only the descriptive timeline in the part
catalog is added. Never used for custody, dedup or release decisions.
"""

import base64
import hashlib

from audio import OpusDecoder
from protocol import ProtocolError, Reassembler
from storage import StorageError, session_id
from sync import page_clock, storage_buffers
from timeline import PartTimeline


def _raw_pages_by_hash(records):
    parser = Reassembler()
    pages = {}
    for record in records:
        kind = record.get('kind')
        try:
            if kind == 'reassembly_checkpoint':
                parser = Reassembler()
                parser.restore_checkpoint(record)
            elif kind == 'notification':
                payload = parser.push_record(record)
                if payload is not None:
                    for _session, _run, _index, raw_page, error in storage_buffers(payload):
                        if not error:
                            pages[hashlib.sha256(raw_page).hexdigest()] = raw_page
        except ProtocolError:
            continue  # A damaged record loses at most its own page's clock.
    return pages


def source_timeline(store, sid):
    """Return timeline metadata for one part, ``{}`` when it has no clocked pages, or None without a source."""
    sid = session_id(sid)
    path = store.path(sid, '.source')
    if not path.exists() or store.path(sid, '.deleted').exists():
        return None
    records, _torn = store.records_path(path)  # A torn tail only loses its last pages' clocks.
    if not any(record.get('kind') == 'sync_page' for record in records):
        return {}  # Live captures and pre-sync journals carry no flash pages.
    pages = _raw_pages_by_hash(records)
    timeline = PartTimeline()
    decoder = OpusDecoder()
    page = None
    for record in records:
        kind = record.get('kind')
        if kind == 'sync_page':
            raw = pages.get(record.get('rawHash'))
            page = (decoder.duration, page_clock(raw)[0] if raw is not None else None)
        elif kind == 'opus':
            if page is not None:
                timeline.note(*page)
                page = None
            try:
                decoder.feed(base64.b64decode(record['data'], validate=True))
            except Exception as error:
                raise StorageError('Stored source audio could not be replayed') from error
    if not timeline.anchors:
        return {}
    decoder.finish()
    return timeline.metadata(decoder.duration)


def backfill_part(store, sid):
    """Compute a part's timeline and record it in the native part catalog when listed there."""
    recorded = source_timeline(store, sid)
    if recorded is None:
        return {'sessionId': session_id(sid), 'missing': True}
    entry = store.catalog().get(session_id(sid))
    if recorded and entry and entry.get('state') == 'finalized':
        keep = {k: entry[k] for k in ('duration', 'audioFormat', 'bytes', 'frames', 'gaps') if k in entry}
        store.record_part(entry['sessionId'], entry['rootSessionId'], entry['partIndex'], {**keep, **recorded})
    return {'sessionId': session_id(sid), **recorded}
