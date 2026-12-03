"""Find stored parts that only repeat pendant pages already held by another part.

Before v0.2.0, a copy whose source had lost BLE fragments was rejected as a
whole, so none of its pages entered the dedup index and every retry copied the
same pages again. Before v0.2.7, every pendant restart (which only bumps the
pendant's storage run) made the next copy take the whole pendant again. Those
repeats are recognisable exactly: each ``sync_page`` in a part's encrypted
``.source`` names the page by storage session, run, page index and raw-page
hash, and the source's ``sync_generation`` record names the pendant storage
(device, storage instance, factory reset) it came from.

A part is a duplicate when every page that produced audio in it also produced
audio in a part that is kept, and every other page it journaled (status-only
telemetry pages, which are held and released like audio pages, or unplayable
pages) is also journaled by a kept part. Pages match only byte for byte, and
only within one pendant storage: a cleared or factory-reset pendant never
matches. Parts with at least one page found nowhere else are always kept.

A part that the dedup index names as the source of any page ("anchored") is
kept first and never reported, with one exception: a copy made after a pendant
restart whose every page is also held by an anchored part of an EARLIER storage
run of the same pendant, whose source replays strictly (no lost Bluetooth
fragments). Since v0.2.7 the copy finds such pages in the earlier run, so
removing the later copy neither makes the next sync copy them again nor costs
the strict proof that freeing pendant space needs. Read-only: deciding and
deleting is the caller's job.
"""

from storage import StorageError, session_id


def source_info(store, sid):
    """What one part journaled, or None without a readable source.

    ``audio``: page keys followed by their Opus records; ``other``: every
    other journaled page (status-only, encrypted or unplayable); ``storage``:
    ``(deviceId, storageInstance, factoryResetId)`` or None for a copy without
    a storage generation; ``run``: its storage run; ``strict``: every page of
    the source replays without lost fragments (what release proof requires).
    """
    path = store.path(sid, '.source')
    if not path.exists() or store.path(sid, '.deleted').exists():
        return None
    try:
        records, torn = store.records_path(path)
    except (StorageError, OSError, ValueError):
        return None
    from sync import validate_generation_record
    gens = [r for r in records if r.get('kind') == 'sync_generation']
    generation = gens[0] if len(gens) == 1 and validate_generation_record(gens[0]) else None
    storage = run = None
    if generation is not None:
        g = generation['generation']
        storage, run = (g['deviceId'], g['storageInstance'], g['factoryResetId']), g['storageRun']

    def key(record):
        identity, raw_hash = record.get('identity'), record.get('rawHash')
        if not isinstance(identity, str) or not isinstance(raw_hash, str):
            return None
        if storage is not None and all(type(record.get(k)) is int for k in ('session', 'run', 'pageIndex')):
            # The same page of the same pendant storage, whatever run copied it.
            return ('page', *storage, record['session'], record['run'], record['pageIndex'], raw_hash)
        return ('identity', identity, raw_hash)

    audio, journaled = set(), set()
    current = None
    for record in records:
        kind = record.get('kind')
        if kind == 'sync_page':
            current = key(record)
            if current is not None:
                journaled.add(current)
        elif kind == 'opus' and current is not None:
            audio.add(current)
            current = None
    strict = False
    if generation is not None and not torn:
        try:
            from sync import verify_source_pages
            strict = bool(verify_source_pages(records, generation['deviceHash']))
        except Exception:
            strict = False
    return {'audio': audio, 'other': journaled - audio, 'storage': storage, 'run': run, 'strict': strict,
            'generation': generation['generation'] if generation else None,
            'deviceHash': generation['deviceHash'] if generation else None}


def source_pages(store, sid):
    """``(audio, other)`` page keys journaled in one part, or None without a readable source."""
    info = source_info(store, sid)
    return None if info is None else (info['audio'], info['other'])


def audio_pages(store, sid):
    """Keys of the pages that produced audio in one part, or None without a readable source."""
    found = source_pages(store, sid)
    return None if found is None else found[0]


def find_duplicates(store, session_ids, address=None):
    """``session_ids`` lists candidate parts in keep-preference order (best copy first).

    ``address``: the paired pendant's Bluetooth address. A later copy is
    reported against an earlier storage run only when both were copied under
    this address's namespace, as the copy's own earlier-run search requires;
    without it no restart duplicate is reported.
    """
    if not isinstance(session_ids, list) or len(session_ids) > 10000:
        raise StorageError('Duplicate scan needs a list of at most 10000 parts')
    import hashlib
    from sync import EncryptedIndex
    address_hash = hashlib.sha256(address.encode()).hexdigest() if isinstance(address, str) and address else None
    # Parts the dedup index resolves any page to; never written to here.
    indexed = {x['source'] for x in EncryptedIndex(store).entries}
    scanned = []
    for order, value in enumerate(session_ids):
        sid = session_id(value)
        info = source_info(store, sid)
        pages = info['audio'] if info is not None else None
        anchored = bool(pages) and sid in indexed
        scanned.append((sid, info, anchored, order))
    # Anchored parts first. Among them the earliest storage run of a pendant
    # goes first (the original copy, which a restart re-copy repeats); the
    # caller's order still decides which kept part each duplicate is shown against.
    anchored_first = sorted((x for x in scanned if x[2]), key=lambda x: (x[1]['run'] if x[1]['run'] is not None else -1, x[3]))
    order_of = {sid: order for sid, _, _, order in scanned}
    owners, holders, kept_info = {}, {}, {}  # page -> kept parts with it as audio / journaled at all
    duplicates, unreadable, kept = [], [], 0
    for sid, info, anchored, _ in anchored_first + [x for x in scanned if not x[2]]:
        pages = info['audio'] if info is not None else None
        if not pages:
            unreadable.append(sid)
            continue
        other = info['other']
        if all(page in owners for page in pages) and all(page in holders for page in other):
            if anchored:
                # Every page must be held by an earlier-run strict copy, not just by any kept part.
                good = lambda h: earlier_strict_copy(info, kept_info[h], address_hash)
                audio_holders = [[h for h in owners[page] if good(h)] for page in pages]
                covered = all(audio_holders) and all(any(good(h) for h in holders[page]) for page in other)
            else:
                audio_holders = [owners[page] for page in pages]
                covered = True
            if covered:
                shown = sorted({min(hs, key=order_of.get) for hs in audio_holders})
                duplicates.append({'sessionId': sid, 'duplicateOf': shown, 'pages': len(pages)})
                continue
        kept += 1
        kept_info[sid] = {**info, 'anchored': anchored}
        for page in pages:
            owners.setdefault(page, []).append(sid)
        for page in pages | other:
            holders.setdefault(page, []).append(sid)
    return {'duplicates': duplicates, 'unreadable': unreadable, 'kept': kept}


def earlier_strict_copy(later, earlier, address_hash):
    """``earlier`` is an anchored, strictly replaying copy of an earlier run of the same
    pendant storage, and both were copied under ``address_hash``'s namespace (so the
    copy's earlier-run search finds it once ``later`` is gone)."""
    if not address_hash or later['storage'] is None or earlier['storage'] != later['storage']:
        return False
    if earlier['run'] is None or later['run'] is None or not earlier['run'] < later['run']:
        return False
    if not (earlier['strict'] and earlier.get('anchored', False)):
        return False
    from sync import device_hash_for
    try:
        return (earlier['deviceHash'] == device_hash_for(earlier['generation'], address_hash)
                and later['deviceHash'] == device_hash_for(later['generation'], address_hash))
    except Exception:
        return False
