"""Remove sealed copy streams that hold nothing another kept part does not.

Every sync streams the whole pendant. Before v0.2.9 a copy whose parts
journaled no page of their own (everything already held) was still sealed as
"evidence": ~75 MB of raw Bluetooth notifications per idle sync, kept forever.
Since v0.2.9 such parts are deleted as they finish (main.discard_redundant_part);
this removes the ones already on disk.

A sealed source is removed only when ALL of these hold:
  * it has no audio file, no open journal, no tombstone, and no caller-protected id;
  * no dedup-index entry and no release-ledger page names it;
  * its notifications contain no message that fails to parse and no page the
    pendant flagged with an I/O error (kept as evidence of a pendant fault);
  * every page it journaled, and every page it can still rebuild (lost
    fragments only drop that message), is journaled byte for byte by a
    KEEPER of the same pendant storage: a source with audio, or one the dedup
    index names. Keepers are never removed here, so a page's bytes always
    stay in at least one kept source.
Removal uses the store's normal delete (tombstone, then files).
"""

from storage import StorageError, session_id


def _storage_of(records):
    from sync import validate_generation_record
    gens = [r for r in records if r.get('kind') == 'sync_generation']
    if len(gens) != 1 or not validate_generation_record(gens[0]):
        return None
    g = gens[0]['generation']
    return (g['deviceId'], g['storageInstance'], g['factoryResetId'])


def _journaled(records, storage):
    return {('page', *storage, r['session'], r['run'], r['pageIndex'], r['rawHash'])
            for r in records if r.get('kind') == 'sync_page'
            and all(type(r.get(k)) is int for k in ('session', 'run', 'pageIndex')) and isinstance(r.get('rawHash'), str)}


def _streamed(records, storage):
    """Keys of every page the stream rebuilds, or None if it holds a fault worth keeping."""
    import hashlib
    from protocol import ProtocolError, Reassembler
    from sync import storage_buffers
    parser = Reassembler()
    pages = set()
    for record in records:
        if record.get('kind') == 'reassembly_checkpoint':
            parser.restore_checkpoint(record)
            continue
        if record.get('kind') != 'notification':
            continue
        try:
            payload = parser.push_record(record)
        except ProtocolError:
            continue  # a lost fragment: that message is gone, the copy counted it as a gap
        if payload is None:
            continue
        try:
            buffers = list(storage_buffers(payload))
        except ProtocolError:
            return None  # an unparsable stored message: keep
        for session, run, page_index, raw_page, error in buffers:
            if error:
                return None  # the pendant reported an I/O error for this page: keep
            pages.add(('page', *storage, session, run, page_index, hashlib.sha256(raw_page).hexdigest()))
    return pages


def prune_redundant_evidence(store, protect=(), skip=None):
    """Delete redundant sealed copy streams; ``{'removed', 'bytes', 'kept': [sids], 'indexEntries'}``.

    ``protect``: ids never removed (library items). ``skip``: ``{'ids', 'indexEntries'}``
    from an earlier result: streams already judged worth keeping are not read
    again while the dedup index is unchanged (a grown index may now hold their
    pages). When no stream needs checking nothing is decrypted at all.
    """
    if not isinstance(protect, (list, tuple)) or len(protect) > 100000:
        raise StorageError('Protected parts must be a list')
    protected = {session_id(x) for x in protect}
    from sync import EncryptedIndex, ReleaseLedger
    index_entries = EncryptedIndex(store).entries
    named = {x['source'] for x in index_entries}
    if (isinstance(skip, dict) and skip.get('indexEntries') == len(index_entries)
            and isinstance(skip.get('ids'), list) and len(skip['ids']) <= 100000):
        protected |= {session_id(x) for x in skip['ids']}
        remembered = sorted({session_id(x) for x in skip['ids']})
    else:
        remembered = []
    ledger = ReleaseLedger(store).load()
    if isinstance(ledger, dict) and isinstance(ledger.get('pages'), list):
        named |= {p.get('source') for p in ledger['pages'] if isinstance(p, dict)}
    keepers, candidates = [], []
    for path in sorted(store.directory.glob('*.source')):
        try:
            sid = session_id(path.stem)
        except Exception:
            continue
        if store.path(sid, '.deleted').exists():
            continue
        if store.path(sid).exists() or sid in named:
            keepers.append(sid)
        elif sid not in protected and not store.path(sid, '.journal').exists():
            candidates.append(sid)
    # Still-present remembered streams stay remembered while the index is unchanged.
    still = [sid for sid in remembered if store.path(sid, '.source').exists() and not store.path(sid, '.deleted').exists()]
    result = {'removed': 0, 'bytes': 0, 'kept': list(still), 'indexEntries': len(index_entries)}
    try:
        # Catalog entries of parts already removed (earlier versions never dropped them).
        store.forget_parts(store.orphan_parts())
    except (StorageError, OSError, ValueError):
        pass
    if not candidates:
        return result
    held = {}  # storage -> page keys journaled by keepers (audio or index-named sources)
    for sid in keepers:
        try:
            records, _torn = store.records_path(store.path(sid, '.source'))
        except (StorageError, OSError, ValueError):
            continue
        storage = _storage_of(records)
        if storage is not None:
            held.setdefault(storage, set()).update(_journaled(records, storage))
    for sid in candidates:  # one stream in memory at a time
        path = store.path(sid, '.source')
        try:
            size = path.stat().st_size
            records, torn = store.records_path(path)
        except (StorageError, OSError, ValueError):
            result['kept'].append(sid)
            continue
        storage = None if torn else _storage_of(records)
        pages = None if storage is None else _streamed(records, storage)
        if pages is None or not (pages | _journaled(records, storage)) <= held.get(storage, set()):
            result['kept'].append(sid)
            continue
        if store.path(sid).exists() or store.path(sid, '.journal').exists():
            result['kept'].append(sid)  # changed while checking
            continue
        store.delete(sid)
        result['removed'] += 1
        result['bytes'] += size
    result['kept'] = sorted(set(result['kept']))
    if result['removed']:
        try:
            store.forget_parts(store.orphan_parts())
        except (StorageError, OSError, ValueError):
            pass
    return result
