"""Only ciphertext is written. Audio envelopes interoperate with Electron AES-GCM."""
import base64
import io
import json
import os
from pathlib import Path
import struct
import uuid
import wave

from timeline import valid_metadata as valid_timeline

MAGIC = b'PLOC1'
AAD = b'pendant-local:audio:v1'
JOURNAL_MAGIC = b'PLOCJ1'
MAX_AUDIO_BYTES = 50 * 1024 * 1024
MAX_JOURNAL_BYTES = 64 * 1024 * 1024
MAX_RECORD = 65536
CATALOG_MAGIC = b'PLOCP1'
CATALOG_AAD = b'pendant-local:capture-parts:v1'
MAX_CATALOG_PARTS = 100000
MAX_CATALOG_BYTES = 64 * 1024 * 1024
MAX_RECOVERY_RESULTS = 256
TIMELINE_KEYS = ('recordedStart', 'recordedEnd', 'timeline')


class StorageError(ValueError):
    pass


def strip_timeline(entry):
    for key in TIMELINE_KEYS:
        entry.pop(key, None)
    return entry


def session_id(value):
    if not isinstance(value, str):
        raise StorageError('Session ID must be a UUID')
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise StorageError('Session ID must be a UUID') from None
    if str(parsed) != value.lower() or len(value) != 36:
        raise StorageError('Session ID must be a canonical UUID')
    return str(parsed)


def aes(key):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if len(key) != 32:
        raise StorageError('Vault key must have 32 bytes')
    return AESGCM(key)


def encrypt_audio(key, plaintext):
    nonce = os.urandom(12)
    return MAGIC + nonce + aes(key).encrypt(nonce, plaintext, AAD)


def decrypt_audio(key, envelope):
    if len(envelope) < 33 or not envelope.startswith(MAGIC):
        raise StorageError('Invalid encrypted audio envelope')
    try:
        return aes(key).decrypt(envelope[5:17], envelope[17:], AAD)
    except Exception:
        raise StorageError('Audio authentication failed') from None


def fsync_directory(path):
    # Windows has no portable directory fsync; file fsync still precedes rename.
    if os.name != 'nt':
        fd = os.open(str(path), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class Journal:
    def __init__(self, store, sid):
        self.store = store
        self.sid = session_id(sid)
        self.path = store.path(self.sid, '.journal')
        if store.path(self.sid, '.enc').exists() or store.path(self.sid, '.source').exists() or store.path(self.sid, '.deleted').exists():
            raise StorageError('Session already exists or was deleted')
        self.header = JOURNAL_MAGIC + uuid.UUID(self.sid).bytes + os.urandom(16)
        self.seq = 0
        self.previous = b'\x00' * 16
        self.file = self.path.open('xb')
        self.file.write(self.header)
        self.file.flush()
        os.fsync(self.file.fileno())
        self.identity = os.fstat(self.file.fileno())
        fsync_directory(store.directory)
        self.append({'kind': 'begin', 'version': 1})

    def present(self):
        try:
            stat = self.path.stat()
            return (stat.st_dev, stat.st_ino) == (self.identity.st_dev, self.identity.st_ino) and not self.store.path(self.sid, '.deleted').exists()
        except FileNotFoundError:
            return False

    def append(self, record):
        if not self.present():
            raise StorageError('Session was deleted')
        body = json.dumps(record, separators=(',', ':'), allow_nan=False).encode('utf-8')
        nonce = os.urandom(12)
        aad = self.header + struct.pack('>Q', self.seq) + self.previous
        encrypted = nonce + aes(self.store.key).encrypt(nonce, body, aad)
        if len(encrypted) > MAX_RECORD or self.file.tell() + 4 + len(encrypted) > MAX_JOURNAL_BYTES:
            raise StorageError('Journal limit reached')
        self.file.write(struct.pack('>I', len(encrypted)) + encrypted)
        self.file.flush()
        os.fsync(self.file.fileno())
        self.seq += 1
        self.previous = encrypted[-16:]

    def frame(self, packet):
        self.append({'kind': 'opus', 'data': base64.b64encode(packet).decode('ascii')})

    def notification(self, data, at=None):
        if not isinstance(data, bytes) or not 1 <= len(data) <= 4096:
            raise StorageError('Invalid notification journal record')
        record = {'kind': 'notification', 'data': base64.b64encode(data).decode('ascii')}
        if at is not None:
            from protocol import Reassembler
            if not Reassembler.valid_record_time(at):
                raise StorageError('Invalid notification journal clock')
            record['at'] = at
        self.append(record)

    def gap(self, count):
        if count:
            self.append({'kind': 'gap', 'count': int(count)})

    def close(self):
        if not self.file.closed:
            self.file.close()


# Shown to the person (electron/main.cjs rewords the count): plain words, and what happens next.
UNRECOVERABLE_JOURNAL = ('An interrupted recording left a file that could not be turned into audio. '
                         'The file is kept, and anything still on the pendant is copied again at the next sync')


class AudioStore:
    def __init__(self, root, key):
        root = Path(root)
        if not root.is_absolute():
            raise StorageError('Private storage root must be absolute')
        aes(key)
        self.key = key
        self.directory = root / 'audio'
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.part_catalog = None

    def path(self, sid, suffix='.enc'):
        return self.directory / (session_id(sid) + suffix)

    def read_audio(self, sid):
        path = self.path(sid)
        if self.path(sid, '.deleted').exists():
            raise StorageError('Session was deleted')
        with path.open('rb') as file:
            envelope = file.read(MAX_AUDIO_BYTES + 34)
        if len(envelope) > MAX_AUDIO_BYTES + 33:
            raise StorageError('Audio exceeds 50 MiB limit')
        result = decrypt_audio(self.key, envelope)
        if self.path(sid, '.deleted').exists():
            raise StorageError('Session was deleted')
        return result

    def inspect_audio(self, sid):
        """Authenticate the bounded envelope, then inspect WAVE, not source proof.

        AES-GCM requires the whole bounded ciphertext to authenticate its header.
        This method deliberately never indexes pages or grants release authority.
        """
        sid = session_id(sid)
        data = self.read_audio(sid)
        try:
            with wave.open(io.BytesIO(data), 'rb') as reader:
                samples = reader.getnframes()
                if (reader.getcomptype(), reader.getnchannels(), reader.getsampwidth(), reader.getframerate()) != ('NONE', 1, 2, 16000) or samples <= 0:
                    raise ValueError()
                if len(reader.readframes(samples)) != samples * 2:
                    raise ValueError()
        except Exception:
            raise StorageError('Authenticated audio has an invalid or truncated WAVE header') from None
        return {'sessionId': sid, 'duration': samples / 16000, 'audioFormat': 'wav', 'bytes': len(data) + 33}

    def catalog(self):
        if self.part_catalog is not None:
            return self.part_catalog
        path = self.directory / '.capture-parts.enc'
        if not path.exists():
            self.part_catalog = {}
            return self.part_catalog
        from sync import load_encrypted
        if path.stat().st_size > MAX_CATALOG_BYTES:
            raise StorageError('Native part catalog exceeds metadata safety bound')
        entries = load_encrypted(self, path, CATALOG_MAGIC, CATALOG_AAD)
        if not isinstance(entries, dict) or len(entries) > MAX_CATALOG_PARTS:
            raise StorageError('Invalid native part catalog')
        for sid, entry in entries.items():
            if not isinstance(entry, dict) or entry.get('sessionId') != session_id(sid) or type(entry.get('partIndex')) is not int or not 1 <= entry['partIndex'] <= 4096:
                raise StorageError('Invalid native part catalog record')
            session_id(entry.get('rootSessionId'))
            if entry.get('state') not in ('pending', 'finalized', 'evidence'):
                raise StorageError('Invalid native part catalog state')
            if entry['state'] == 'finalized' or 'duration' in entry:
                if type(entry.get('duration')) not in (float, int) or not 0 < entry['duration'] <= 600 or entry.get('audioFormat') != 'wav' or type(entry.get('bytes')) is not int or not 77 <= entry['bytes'] <= MAX_AUDIO_BYTES + 33:
                    raise StorageError('Invalid native part catalog audio metadata')
                if any(type(entry[k]) is not int or not 0 <= entry[k] <= 1000000000 for k in ('frames', 'gaps') if k in entry):
                    raise StorageError('Invalid native part catalog counts')
            if not valid_timeline(entry):
                # Descriptive metadata only: one bad timeline (e.g. written
                # before a pendant clock jump was handled) loses its timeline,
                # never the whole catalog.
                strip_timeline(entry)
        self.part_catalog = entries
        return entries

    def record_part(self, sid, root_sid, part_index, metadata=None, evidence=False, pending=False):
        from sync import atomic_encrypted
        entries = self.catalog()
        sid, root_sid = session_id(sid), session_id(root_sid)
        if sid not in entries and len(entries) >= MAX_CATALOG_PARTS:
            raise StorageError('Native part catalog reached metadata safety bound')
        entry = {'sessionId': sid, 'rootSessionId': root_sid, 'partIndex': part_index,
                 'state': 'evidence' if evidence else 'finalized' if metadata and not pending else 'pending'}
        if metadata:
            entry.update({k: metadata[k] for k in ('duration', 'audioFormat', 'bytes', 'frames', 'gaps', 'recordedStart', 'recordedEnd', 'timeline') if k in metadata})
            if not valid_timeline(entry):
                strip_timeline(entry)  # catalog() would otherwise reject it on the next start
        entries[sid] = entry
        atomic_encrypted(self, self.directory / '.capture-parts.enc', entries, CATALOG_MAGIC, CATALOG_AAD)

    def forget_parts(self, sids):
        """Drop catalog entries of parts whose files are gone; returns how many were dropped."""
        from sync import atomic_encrypted
        entries = self.catalog()
        gone = [sid for sid in {session_id(x) for x in sids} if sid in entries]
        for sid in gone:
            del entries[sid]
        if gone:
            atomic_encrypted(self, self.directory / '.capture-parts.enc', entries, CATALOG_MAGIC, CATALOG_AAD)
        return len(gone)

    def orphan_parts(self):
        """Catalog entries with no audio, source or open journal left (or tombstoned)."""
        return [sid for sid in self.catalog()
                if self.path(sid, '.deleted').exists()
                or not (self.path(sid).exists() or self.path(sid, '.source').exists() or self.path(sid, '.journal').exists())]

    def list_audio_parts(self, cursor=0, limit=256):
        if type(cursor) is not int or cursor < 0 or type(limit) is not int or not 1 <= limit <= 256:
            raise StorageError('Native part listing requires a nonnegative cursor and a limit from 1 to 256')
        # Cursor walks a bounded catalog, not an unbounded scan/decode of WAVE.
        entries = list(self.catalog().values())
        if cursor > len(entries):
            raise StorageError('Native part listing cursor is out of range')
        result = []
        end = min(len(entries), cursor + limit)
        for entry in entries[cursor:end]:
            sid = entry['sessionId']
            if self.path(sid, '.deleted').exists() or not self.path(sid).exists():
                continue
            if entry['state'] == 'pending':
                # Only interrupted finalization needs envelope authentication.
                # Existing finalized catalog entries need no startup WAVE read.
                try:
                    meta = self.inspect_audio(sid)
                    meta.update({k: entry[k] for k in ('frames', 'gaps', 'recordedStart', 'recordedEnd', 'timeline') if k in entry})
                    self.record_part(sid, entry['rootSessionId'], entry['partIndex'], meta)
                    entry = self.catalog()[sid]
                except Exception:
                    continue
            if entry['state'] == 'finalized':
                result.append({k: v for k, v in entry.items() if k != 'state'})
        return {'parts': result, 'nextCursor': end if end < len(entries) else None}

    def begin(self, sid):
        return Journal(self, sid)

    def delete(self, sid):
        # Optional internal durable fence; main owns its metadata tombstone too.
        tombstone = self.path(sid, '.deleted')
        with tombstone.open('wb') as file:
            file.write(b'deleted\n')
            file.flush()
            os.fsync(file.fileno())
        for suffix in ('.enc', '.journal', '.enc.tmp', '.source'):
            self.path(sid, suffix).unlink(missing_ok=True)
        fsync_directory(self.directory)

    def finalize(self, sid, wav, journal_path=None):
        path = self.path(sid)
        journal_path = journal_path or self.path(sid, '.journal')
        if self.path(sid, '.deleted').exists() or not journal_path.exists():
            raise StorageError('Session was deleted')
        if path.exists() or self.path(sid, '.source').exists():
            raise StorageError('Existing audio or immutable source will not be overwritten')
        if len(wav) > MAX_AUDIO_BYTES:
            raise StorageError('Audio exceeds 50 MiB limit')
        encrypted = encrypt_audio(self.key, wav)
        temp = self.path(sid, '.enc.tmp')
        try:
            with temp.open('wb') as file:
                file.write(encrypted)
                file.flush()
                os.fsync(file.fileno())
            if self.path(sid, '.deleted').exists() or not journal_path.exists():
                raise StorageError('Session was deleted')
            if path.exists() or self.path(sid, '.source').exists():
                raise StorageError('Existing audio or immutable source will not be overwritten')
            os.replace(temp, path)
            fsync_directory(self.directory)
            # Keep the authenticated original compressed packets/notifications.
            # .source is not scanned for recovery and is removed only on deletion.
            os.replace(journal_path, self.path(sid, '.source'))
            fsync_directory(self.directory)
        finally:
            temp.unlink(missing_ok=True)
        return len(encrypted)

    def retain_evidence(self, journal):
        """Seal an intentionally audio-free part without creating a fake WAVE."""
        if not journal.present() or self.path(journal.sid, '.source').exists():
            raise StorageError('Evidence session was deleted or already sealed')
        journal.close()
        os.replace(journal.path, self.path(journal.sid, '.source'))
        fsync_directory(self.directory)

    def discard_journal(self, journal):
        """Delete a part journal that holds nothing worth keeping (the caller decides)."""
        if not journal.present() or self.path(journal.sid, '.source').exists():
            raise StorageError('Journal was deleted or already sealed')
        journal.close()
        journal.path.unlink()
        fsync_directory(self.directory)
        self.forget_parts([journal.sid])

    def retain_recovered_evidence(self, sid, journal_path):
        """Recovery's counterpart of retain_evidence: same .source form, never overwritten."""
        if self.path(sid, '.deleted').exists() or self.path(sid, '.source').exists():
            raise StorageError('Evidence session was deleted or already sealed')
        os.replace(journal_path, self.path(sid, '.source'))
        fsync_directory(self.directory)

    def records(self, sid):
        path = self.path(sid, '.journal')
        return self.records_path(path)

    def records_path(self, path):
        path = Path(path)
        if path.stat().st_size > MAX_JOURNAL_BYTES:
            raise StorageError('Journal exceeds limit')
        header_size = len(JOURNAL_MAGIC) + 32
        records = []
        previous = b'\x00' * 16
        torn = False
        with path.open('rb') as file:
            header = file.read(header_size)
            try:
                expected_sid = uuid.UUID(session_id(path.stem)).bytes
            except Exception:
                raise StorageError('Invalid journal session') from None
            if len(header) != header_size or header[:6] != JOURNAL_MAGIC or header[6:22] != expected_sid:
                raise StorageError('Invalid journal header')
            while True:
                length_bytes = file.read(4)
                if not length_bytes:
                    break
                if len(length_bytes) != 4:
                    torn = True
                    break
                length = struct.unpack('>I', length_bytes)[0]
                if not 28 <= length <= MAX_RECORD:
                    raise StorageError('Invalid journal record size')
                encrypted = file.read(length)
                if len(encrypted) != length:
                    torn = True
                    break
                try:
                    aad = header + struct.pack('>Q', len(records)) + previous
                    body = aes(self.key).decrypt(encrypted[:12], encrypted[12:], aad)
                    record = json.loads(body)
                    if not isinstance(record, dict):
                        raise ValueError()
                except Exception:
                    raise StorageError('Journal authentication failed; evidence retained') from None
                records.append(record)
                previous = encrypted[-16:]
        if not records or records[0] != {'kind': 'begin', 'version': 1}:
            raise StorageError('Journal has no valid beginning')
        return records, torn

    def recover(self, decoder_factory):
        recovered, errors = [], []
        self.recovery_info = []
        self.leftover_pending = []
        self.recovery_omitted = {'recovered': 0, 'errors': 0, 'info': 0}
        keyring = None
        def report(bucket, record, kind):
            if len(bucket) < MAX_RECOVERY_RESULTS:
                bucket.append(record)
            else:
                self.recovery_omitted[kind] += 1
        for path in sorted(self.directory.glob('*.journal')):
            preserved = None
            try:
                sid = session_id(path.stem)
                if self.path(sid, '.deleted').exists():
                    path.unlink(missing_ok=True)
                    continue
                if self.path(sid).exists():
                    preserved = self.inspect_audio(sid)
                records, torn = self.records(sid)
                from protocol import ProtocolError, Reassembler, fields
                from sync import validate_generation_record, is_hash, source_raw_pages, page_audio_and_encrypted, page_status_only
                if keyring is None:
                    from pendant_crypto import load_keyring
                    keyring = load_keyring(self)  # Opt-in pendant keys; empty when never enabled.
                parser = Reassembler()
                frames = gaps = parse_errors = 0
                packets = []
                generation = None
                copy_binding = None
                classification = None
                part = {}
                for record in records[1:]:
                    kind = record.get('kind')
                    if kind == 'notification':
                        # As the live copy did: a malformed notification drops only its own message.
                        # Pages and Opus records below must still reproduce exactly.
                        try:
                            payload = parser.push_record(record)
                            if payload is not None:
                                fields(payload)  # A valid wrapper cannot bless malformed contents.
                        except ProtocolError:
                            parse_errors += 1
                    elif kind == 'reassembly_checkpoint':
                        parser.restore_checkpoint(record)
                    elif kind == 'opus':
                        packet = base64.b64decode(record['data'], validate=True)
                        if not 1 <= len(packet) <= 1275:
                            raise StorageError('Invalid Opus journal record')
                        packets.append(packet)
                        frames += 1
                    elif kind == 'gap' and type(record.get('count')) is int and 0 < record['count'] <= 1000000:
                        gaps += record['count']
                    elif kind == 'sync_page' and is_hash(record.get('identity')) and is_hash(record.get('rawHash')) and all(type(record.get(k)) is int and 0 <= record[k] <= 0xffffffff for k in ('session', 'run', 'pageIndex')):
                        pass
                    elif kind == 'sync_generation':
                        if generation is not None or copy_binding is not None or not validate_generation_record(record):
                            raise StorageError('Invalid stored generation journal record')
                        generation = record
                    elif kind == 'sync_binding' and set(record) == {'kind', 'version', 'deviceHash'} and record['version'] == 1 and is_hash(record['deviceHash']) and copy_binding is None and generation is None:
                        copy_binding = record['deviceHash']
                    elif kind == 'capture_part' and not part and set(record) == {'kind', 'rootSessionId', 'partIndex'} and type(record['partIndex']) is int and 1 <= record['partIndex'] <= 4096:
                        part = {'rootSessionId': session_id(record['rootSessionId']), 'partIndex': record['partIndex']}
                    elif kind == 'sync_evidence' and classification is None and set(record) == {'kind', 'classification'} and record['classification'] in ('empty', 'duplicate', 'no_audio'):
                        classification = record['classification']
                    else:
                        raise StorageError('Invalid journal content')
                parser.flush()
                if not frames:
                    # Lost fragments, parse errors and unplayable (e.g. encrypted)
                    # pages cannot yield audio on any later start, so an intact,
                    # authenticated audio-free journal is sealed as retained
                    # evidence once instead of failing every launch. It is never
                    # indexed, so it grants no dedup or release authority. A torn
                    # journal, or an empty/duplicate marker that would bless
                    # incomplete data, stays an error.
                    source_pages = [r for r in records if r.get('kind') == 'sync_page']
                    incomplete = bool(gaps or parse_errors or parser.gaps or source_pages)
                    if torn or incomplete and classification not in (None, 'no_audio'):
                        raise StorageError('Audio-free journal has incomplete or unsupported custody')
                    if source_pages:
                        # The live copy journals sync_page before that page's Opus, so a
                        # crash between them leaves a playable page with no Opus records.
                        # Seal only when every page rebuilds and is provably unplayable
                        # (encrypted or audio-free); otherwise keep the journal for inspection.
                        binding = generation['deviceHash'] if generation else copy_binding
                        if not binding:
                            raise StorageError('Stored source lacks a durable device binding; playable recovery requires inspection')
                        raw = source_raw_pages(records, binding, tolerate_gaps=True)
                        for page in source_pages:
                            entry = raw.get((page['identity'], page['rawHash']))
                            if entry is None or entry[:3] != (page['session'], page['run'], page['pageIndex']):
                                raise StorageError('Stored source page could not be reconstructed')
                            audio, encrypted = page_audio_and_encrypted(entry[3], keyring)
                            if audio and not encrypted:
                                raise StorageError('Audio-free journal holds a playable page; recovery requires inspection')
                    if preserved is not None:
                        raise StorageError('Existing audio has no matching decoded source')
                    self.retain_recovered_evidence(sid, path)
                    if part:
                        self.record_part(sid, part['rootSessionId'], part['partIndex'], evidence=True)
                    report(self.recovery_info, {'sessionId': sid, 'classification': classification or 'no_audio',
                                               'info': 'Audio-free encrypted evidence retained',
                                               **({'incompleteCustody': True} if incomplete else {}), **part}, 'info')
                    continue
                if classification is not None:
                    raise StorageError('Audio evidence was incorrectly classified as audio-free')
                pages = [r for r in records if r.get('kind') == 'sync_page']
                if pages:
                    # Lost or malformed transport fragments (counted in gaps) only
                    # cost the messages they belonged to; every accepted page must
                    # still rebuild byte-for-byte and its Opus must match exactly.
                    # Recovery never grants release authority either way.
                    binding = generation['deviceHash'] if generation else copy_binding
                    if binding:
                        raw = source_raw_pages(records, binding, tolerate_gaps=True)
                        expected_packets = []
                        for page in pages:
                            entry = raw.get((page['identity'], page['rawHash']))
                            if entry is None or entry[:3] != (page['session'], page['run'], page['pageIndex']):
                                raise StorageError('Stored source page could not be reconstructed')
                            damage = []
                            audio, encrypted = page_audio_and_encrypted(entry[3], keyring, damage)
                            if not encrypted and not audio and (page_status_only(entry[3]) or damage):
                                continue  # A status-only (or damaged-audio) page has no Opus of its own; its bytes rebuilt above.
                            if encrypted or not audio:
                                raise StorageError('Stored source page is not independently playable')
                            expected_packets.extend(audio)
                        if expected_packets != packets:
                            raise StorageError('Stored Opus records differ from original raw pages')
                    else:
                        # No durable identity can be invented during recovery.
                        raise StorageError('Stored source lacks a durable device binding; playable recovery requires inspection')
                decoder = decoder_factory()
                for packet in packets:
                    decoder.feed(packet)
                wav = decoder.finish()
                if preserved is not None:
                    if self.read_audio(sid) != wav:
                        raise StorageError('Preserved audio differs from decoded source')
                    meta = {**preserved, 'frames': frames, 'gaps': gaps + parse_errors + parser.gaps + int(torn), **part,
                            'warning': 'Existing playable audio preserved; retained journal does not grant release authority'}
                    self.record_part(sid, part.get('rootSessionId', sid), part.get('partIndex', 1), meta)
                    report(recovered, meta, 'recovered')
                    continue
                size = self.finalize(sid, wav, path)
                meta = {'sessionId': sid, 'duration': decoder.duration, 'frames': frames,
                        'gaps': gaps + parse_errors + parser.gaps + int(torn), 'audioFormat': 'wav', 'bytes': size, **part}
                self.record_part(sid, part.get('rootSessionId', sid), part.get('partIndex', 1), meta)
                report(recovered, meta, 'recovered')
            except Exception:
                if preserved is None:
                    try:
                        preserved = self.inspect_audio(path.stem)
                    except Exception:
                        pass
                # A leftover journal that cannot be rebuilt (2026-12-07: a copy killed 60 frames
                # into its last page failed the exact-match check at every start) may hold
                # nothing another verified copy lacks. Proving that reads every such copy
                # (minutes on a big library), so start-up only notes the candidate; the
                # worker settles it afterwards with resolve_leftover and reports then.
                if preserved is None:
                    try:
                        if self.leftover_may_be_redundant(path, keyring):
                            self.leftover_pending.append(path.stem)
                            continue
                    except Exception:
                        pass  # not a candidate: keep it and report below
                warning = UNRECOVERABLE_JOURNAL
                if preserved is not None:
                    report(recovered, {**preserved, 'warning': 'Playable audio preserved; source custody/integrity verification failed'}, 'recovered')
                    warning = 'Playable audio preserved; source custody/integrity verification failed'
                report(errors, {'sessionId': path.stem, 'error': warning,
                                **({'category': 'unrecoverable_journal'} if warning == UNRECOVERABLE_JOURNAL else {})}, 'errors')
        return recovered, errors

    def leftover_alone(self, sid):
        """A journal with no saved audio, sealed source or tombstone beside it."""
        return self.path(sid, '.journal').exists() and not any(
            self.path(sid, suffix).exists() for suffix in ('.enc', '.enc.tmp', '.source', '.deleted'))

    def leftover_pages(self, sid):
        """(generation record, every complete page as (identity, rawHash)) or None when this
        journal is not a pendant copy that could be redundant.

        The pages are rebuilt from the journaled notifications, not read from its sync_page
        records: a page is journaled before its sync_page record is written, so a copy that
        died in between holds pages no record names.
        """
        from sync import source_raw_pages
        records, _torn = self.records(sid)
        generation = next((r for r in records if r.get('kind') == 'sync_generation'), None)
        if generation is None:
            return None
        held = set(source_raw_pages(records, generation['deviceHash'], tolerate_gaps=True))
        named = {(r.get('identity'), r.get('rawHash')) for r in records if r.get('kind') == 'sync_page'}
        if not held or not named <= held:
            return None
        return generation, held

    def leftover_may_be_redundant(self, path, keyring=None):
        """Cheap start-up test: the journal stands alone and every page in it is listed, with
        the same bytes, by another copy. Nothing is verified and nothing is removed here."""
        from sync import EncryptedIndex
        sid = session_id(path.stem)
        if not self.leftover_alone(sid):
            return False
        found = self.leftover_pages(sid)
        if found is None:
            return False
        index = EncryptedIndex(self, keyring)
        return all(any(x['rawHash'] == raw_hash and x['source'] != sid for x in index.candidates(identity))
                   for identity, raw_hash in found[1])

    def journal_is_redundant(self, sid, keyring=None, wait=None):
        """True only when EVERY complete page in this journal is held, byte for byte, by another
        copy whose source and audio verify right now (EncryptedIndex.lookup): the same proof
        that lets pendant pages be freed. Then the journal holds nothing unique.

        A journal that is not a pendant copy (no generation), holds no page, or holds one page
        that is not held elsewhere with the same bytes is never redundant. Slow: it reads
        and decodes every copy involved. ``wait`` is called between pages (the worker blocks
        in it while a pendant copy runs).
        """
        from sync import EncryptedIndex
        if keyring is None:
            from pendant_crypto import load_keyring
            keyring = load_keyring(self)
        found = self.leftover_pages(sid)
        if found is None:
            return False
        generation, held = found
        index = EncryptedIndex(self, keyring)
        for identity, raw_hash in held:
            if wait is not None:
                wait()
            entry = index.reference(identity, generation['deviceHash'], generation['generation'])
            if entry is None or entry['rawHash'] != raw_hash or entry['source'] == sid:
                return False
        return True

    def resolve_leftover(self, sid, keyring=None, wait=None):
        """Settle one start-up candidate: remove the journal when it stands alone and is
        proven redundant. Only the journal file is ever removed. True when it was removed."""
        return self.leftover_proven_redundant(sid, keyring, wait) and self.clear_leftover(sid)

    def leftover_proven_redundant(self, sid, keyring=None, wait=None):
        """The slow, read-only half: stands alone and every page is proven held elsewhere."""
        sid = session_id(sid)
        return self.leftover_alone(sid) and self.journal_is_redundant(sid, keyring, wait)

    def clear_leftover(self, sid):
        """The writing half, for the caller that owns the catalog (the worker's event loop):
        remove the journal file, and nothing else, if it still stands alone."""
        sid = session_id(sid)
        if not self.leftover_alone(sid):
            return False
        self.path(sid, '.journal').unlink()
        fsync_directory(self.directory)
        self.forget_parts([sid])
        return True
