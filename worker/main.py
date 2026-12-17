"""UnWind NDJSON stdio worker. Run: python -I -u worker/main.py."""
import asyncio
import base64
import contextlib
from dataclasses import dataclass, field
import importlib
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import sys
import threading
import time
import uuid

# Isolated Python omits script directory; explicitly add only our own modules.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from audio import AudioError, OpusDecoder, TranscriptionCancelled, transcribe_local, transcription_resources, validate_model
import protocol as protocol_module
from protocol import SERVICE_UUID, TX_UUID, RX_UUID, ProtocolError, Reassembler, extract_live_audio, stream_command, time_command, fields, int_field, bytes_field, ble_wrapper, request_data
from storage import AudioStore, StorageError, UNRECOVERABLE_JOURNAL, session_id
from sync import EncryptedIndex, ReleaseLedger, Snapshot, parse_status, parse_device_info, parse_time_response, parse_ack, device_audio_key, generation_binding, device_hash_for, restart_namespaces, storage_buffers, page_audio_and_encrypted, page_clock, page_identity, page_identity_from_digest, page_status_only, verify_source_pages, validate_wav
from timeline import PartTimeline
from backfill import backfill_part
import telemetry as telemetry_module
from duplicates import find_duplicates
from evidence import prune_redundant_evidence
from health import inspect as inspect_health
import pendant_crypto
from bluetooth_diagnostics import classify as classify_bluetooth, message as bluetooth_message

VERSION = '0.3.21'
ARM_ROUNDS = 3  # SetServerPublicKey writes per connection when the GATT write fails.
LIVE_ENCRYPTED_WARNING = 'The pendant sent encrypted audio that no key on this PC can unlock'
# One request line; the same bound as the app's reply limit (electron/worker.cjs). Was 64 KB until
# 0.3.19: the cleanup request (every library id plus kept ids) outgrew it and was never answered.
MAX_LINE = 16 * 1024 * 1024
REQUEST_ID_PREFIX = re.compile(rb'^\s*\{\s*"id"\s*:\s*"([A-Za-z0-9-]{1,128})"')
MAX_CAPTURE_SECONDS = 600  # Live only; decoder also has an explicit per-part hard bound.
STORED_PART_SECONDS = 300
STORED_JOURNAL_TARGET = 32 * 1024 * 1024
MAX_STORED_BYTES = 8 * 1024 * 1024 * 1024  # Safety budget, not a recording-duration ceiling.
MAX_STORED_PARTS = 4096

ENCRYPTION_METHODS = frozenset(('encryption_status', 'encryption_prepare', 'encryption_enable', 'encryption_disable',
                                'encryption_recovery_keys', 'encryption_restore', 'encryption_resume', 'arm_encryption'))
NATIVE_PHASES = frozenset(('notification_journal', 'notification_parse', 'page_parse', 'opus_decode',
                         'rotation_budget', 'audio_finalize', 'audio_publish', 'wav_verify', 'source_verify',
                         'page_authenticate', 'index_save', 'part_begin', 'snapshot_verify', 'transfer', 'unknown'))
NATIVE_CATEGORIES = frozenset(('storage', 'protocol', 'audio', 'source_custody', 'source_wav_mismatch',
                             'index', 'safety_bound', 'queue_overflow', 'fragment_gap', 'disconnect',
                             'idle', 'incomplete', 'unknown'))
PHASE_CATEGORIES = {'notification_journal': 'storage', 'notification_parse': 'protocol', 'page_parse': 'protocol',
                    'opus_decode': 'audio', 'rotation_budget': 'safety_bound', 'audio_finalize': 'audio',
                    'audio_publish': 'storage', 'wav_verify': 'source_wav_mismatch', 'source_verify': 'source_custody',
                    'page_authenticate': 'source_wav_mismatch', 'index_save': 'index', 'part_begin': 'storage',
                    'snapshot_verify': 'source_custody'}


STORED_IDLE_SECONDS = 5      # pendant silence that ends a stored copy
CAPTURE_TICK_SECONDS = 0.5
LATE_TICK_SECONDS = 1.5      # a timer tick this late means the event loop itself was stalled
LEFTOVER_DELAY_SECONDS = 30  # start-up settles first; see resolve_leftovers
# A pendant request first waits for queued replies to be handled, under the worker lock. Unbounded, one
# stuck queue held the lock forever and stopped every check (2026-12-16); see drain_queue.
QUEUE_DRAIN_SECONDS = 15.0
FAULT_FILE_ENTRIES = 20
COPY_TRACE_COPIES = 10  # .copy-trace.json keeps the last 10 copies
COPY_TRACE_PARTS = 300  # and at most 300 parts of each
RESET_DEVICE_FIELD = 11  # ServerCommandMsg.reset_device (reboot)


class WorkerError(ValueError):
    pass


@dataclass
class Capture:
    sid: str
    journal: object
    decoder: object
    started: float = field(default_factory=time.monotonic)
    frames: int = 0
    gaps: int = 0
    reassembly_seen: int = 0
    notifications: int = 0
    notification_bytes: int = 0
    messages: int = 0
    parser_errors: int = 0
    audio_packets: int = 0
    decode_errors: int = 0
    failure: str = ''
    parser: object = field(default_factory=Reassembler)
    timer: object = None
    last_event: float = 0.0
    mode: str = 'live'
    status_future: object = None
    snapshot: object = None
    index: object = None
    device_hash: str = ''
    page_hashes: dict = field(default_factory=dict)
    page_identities: set = field(default_factory=set)
    verified_identities: set = field(default_factory=set)
    started_batch: bool = False
    generation: object = None
    page_refs: dict = field(default_factory=dict)
    # Earlier storage runs of this pendant (see sync.restart_namespaces): pages
    # copied before a pendant restart are found there instead of copied again.
    restart_namespaces: list = field(default_factory=list)
    # page index -> this copy's identity, for pages whose reference is from an earlier run.
    restart_identities: dict = field(default_factory=dict)
    last_notification: float = field(default_factory=time.monotonic)
    # When on_notification last ran for this copy (the BLE library posts it to the event loop):
    # earlier than last_notification, which is when consume() got round to processing one.
    last_arrival: float = field(default_factory=time.monotonic)
    part_sid: str = ''
    part_index: int = 1
    part_frames: int = 0
    part_gaps: int = 0
    part_source_pages: int = 0  # sync_page records in this part's journal (playable or not)
    part_unsupported: int = 0  # io_error/mismatched pages and unparsable stored messages in this part
    part_status_pages: int = 0  # status-only pages journaled in this part (held once its source proves them)
    part_finalized: bool = False
    part_timeline: object = field(default_factory=PartTimeline)
    completed_duration: float = 0.0
    parts: list = field(default_factory=list)
    evidence_parts: list = field(default_factory=list)
    discarded_parts: int = 0  # audio-free parts that held no page of their own, deleted instead of sealed
    native_phase: str = 'transfer'
    # Live PC stream: pendant keys for decrypting opt-in encrypted audio, and
    # pages whose encrypted audio no key on this PC could unlock (not saved).
    keyring: object = None
    encrypted_unreadable: int = 0
    damaged_chunks: int = 0  # encrypted chunks damaged on the pendant, skipped (see page_audio_and_encrypted)
    # This PC has ever saved a pendant key: unreadable encrypted pages may be
    # ours (key file unreadable, key not restored), so the UI points to restore.
    encryption_enrolled: bool = False
    failure_reason: dict = field(default_factory=dict)
    queue_overflows: int = 0
    queue_high_water: int = 0
    verification_ms: int = 0
    # Per-part transfer trace (.copy-trace.json): counts and times only.
    trace_parts: list = field(default_factory=list)
    trace_part: dict = field(default_factory=dict)
    trace_marks: tuple = (0, 0)  # gaps and overflows already attributed to a traced part
    # Snapshot pages deduplicated only against copies whose source lost
    # transport fragments: held, but never provable for release.
    transport_loss_pages: set = field(default_factory=set)
    # partIndex -> [first, last] snapshot page index received while that part
    # was current (playable, deduplicated, encrypted/no-audio, io_error or
    # conflicting pages alike). Only indexes above every earlier part's last
    # page count, so a re-sent earlier page never stretches a later part.
    # attribute_missing turns these into contiguous spans (see there).
    part_spans: dict = field(default_factory=dict)
    # Highest page index attributed to any part before the current one.
    part_span_floor: int = -1
    # Opt-in encryption evidence: the recent key pushes new pages are judged
    # against, the pushed key alone, and the most telling evidence so far per
    # push (pushedAt -> page_evidence).
    evidence_push: object = None
    evidence_ring: object = None
    evidence: dict = field(default_factory=dict)


@dataclass(frozen=True)
class ControlReceipt:
    future: object
    client: object
    connection_epoch: int


class Worker:
    def __init__(self, emit, role='all'):
        if role not in ('all', 'core', 'transcription'):
            raise WorkerError('Invalid native process role')
        self.role = role
        self.emit = emit
        self.bootstrap_health = None
        self.store = None
        self.initialized = False
        self.client = None
        self.tx = None
        self.rx = None
        self.devices = {}
        self.capture = None
        self.lock = asyncio.Lock()
        # Holds the BLE backlog that builds while a finished part is verified
        # (about 1.5k notifications per 1.2 s check on a real pendant).
        self.queue = asyncio.Queue(maxsize=8192)
        self.consumer = None
        self.lock_holder = None
        self.lock_waiting = []
        self.control_future = None
        self.control_parser = Reassembler()
        self.control_kind = 'status'
        self.control_request_id = None
        self.loop = asyncio.get_running_loop()
        self.message_index = 0
        self.request_id = 0
        self.intentional_disconnect = False
        self.connection_epoch = 0
        self.inference = None
        self.cancel_flag = None
        self.inference_epoch = 0
        self.closed = False
        self.telemetry = None
        # Opt-in pendant audio encryption (pendant_crypto). The pendant's own
        # key is read from fresh DeviceInfo on each connection; the key push is
        # repeated on every connection because the pendant forgets it on restart.
        self.keys = None
        self.device_audio_pub = None
        self.device_audio_epoch = None
        self.armed_epoch = None
        self.arm_attempted_epoch = None  # Set once this connection needs no further push attempt.
        # A push whose GATT write failed is tried again on later copies of the
        # same connection, at most ARM_ROUNDS writes in all.
        self.arm_rounds_epoch = None
        self.arm_rounds = 0
        # Firmware 1.1.x never replies to SetServerPublicKey; a reply is
        # accepted only if it arrives within this short wait after the write.
        self.arm_ack_wait = 0.25
        self.clock_epoch = None  # Connection on which the pendant clock was set to this PC's.

    def event(self, name, data):
        self.emit({'event': name, 'data': data})

    def require_initialized(self):
        if self.store is None or not self.initialized:
            raise WorkerError('Initialize the private audio vault first')

    async def dispatch(self, method, params):
        if not isinstance(params, dict):
            raise WorkerError('Parameters must be an object')
        if self.closed and method != 'shutdown':
            raise WorkerError('Worker is shutting down')
        if self.role == 'core' and method in ('transcribe', 'cancel_transcription', 'drain_transcription'):
            raise WorkerError('Transcription is isolated in its own native process')
        if self.role == 'transcription' and (method in ('sync_clock', 'scan', 'connect', 'disconnect', 'start_capture', 'start_sync', 'stop_capture', 'get_device_status', 'set_led_brightness', 'preview_release', 'release_synced', 'continue_release', 'backfill_telemetry', 'read_telemetry', 'mic_status', 'restart_device') or method in ENCRYPTION_METHODS):
            raise WorkerError('Bluetooth is not available in the transcription process')
        if method == 'transcribe':
            return await self.transcribe(params)
        if method == 'cancel_transcription':
            return self.cancel_transcription()
        if method == 'drain_transcription':
            return await self.drain_transcription()
        if method in ('transcription_hardware', 'install_model', 'cancel_model_install'):
            # Outside the worker lock: a download takes minutes and must never
            # block transcription or Bluetooth work.
            self.require_initialized()
            return await self.model_tier_call(method, params)
        if method not in ('initialize', 'scan', 'connect', 'disconnect', 'start_capture', 'start_sync', 'stop_capture', 'get_device_status', 'set_led_brightness', 'preview_release', 'release_synced', 'inspect_audio', 'list_audio_parts', 'backfill_timeline', 'backfill_telemetry', 'read_telemetry', 'mic_status', 'restart_device', 'find_duplicate_parts', 'prune_evidence', 'continue_release', 'sync_clock', 'shutdown', 'transcription_hardware', 'install_model', 'cancel_model_install') and method not in ENCRYPTION_METHODS:
            raise WorkerError('Unknown worker method')
        async with self.held(method):
            if method == 'initialize':
                return await self.initialize(params)
            if method != 'shutdown':
                self.require_initialized()
            if method == 'inspect_audio':
                return self.store.inspect_audio(session_id(params.get('sessionId')))
            if method == 'list_audio_parts':
                return self.store.list_audio_parts(params.get('cursor', 0), params.get('limit', 256))
            if method == 'prune_evidence':
                if self.capture is not None:
                    raise WorkerError('Copy streams are cleaned up only while no copy is running')
                self.require_initialized()
                return await asyncio.to_thread(prune_redundant_evidence, self.store, params.get('protect', []), params.get('skip'))
            if method == 'find_duplicate_parts':
                if self.capture is not None:
                    raise WorkerError('Duplicates are checked only while no copy is running')
                address = params.get('address')
                if address is not None and (not isinstance(address, str) or len(address) > 256):
                    raise WorkerError('Invalid pendant address')
                return await asyncio.to_thread(find_duplicates, self.store, params.get('sessionIds'), address)
            if method == 'sync_clock':
                return await self.sync_clock()
            if method == 'backfill_telemetry':
                if self.capture is not None:
                    raise WorkerError('Telemetry is recovered only while no copy is running')
                # One kept source per call, off the event loop; the lock keeps writes ordered.
                return await asyncio.to_thread(telemetry_module.backfill_next, self.store, self.telemetry_store())
            if method == 'read_telemetry':
                return self.read_telemetry(params)
            if method == 'mic_status':
                return telemetry_module.mic_status(self.telemetry_store().load())
            if method == 'restart_device':
                return await self.restart_device()
            if method in ENCRYPTION_METHODS:
                return await self.encryption(method, params)
            if method == 'backfill_timeline':
                if self.capture is not None:
                    raise WorkerError('Timelines are recovered only while no copy is running')
                sid = session_id(params.get('sessionId'))
                # Decoding runs off the event loop; the lock keeps catalog writes ordered.
                return await asyncio.to_thread(backfill_part, self.store, sid)
            if method == 'scan':
                return await self.scan()
            if method == 'connect':
                return await self.connect(params)
            if method == 'disconnect':
                return await self.disconnect()
            if method == 'start_capture':
                return await self.start_capture(params)
            if method == 'start_sync':
                return await self.start_sync(params)
            if method == 'stop_capture':
                return await self.stop_capture()
            if method == 'get_device_status':
                return await self.get_device_status()
            if method == 'set_led_brightness':
                return await self.set_led_brightness(params)
            if method == 'preview_release':
                return await self.preview_release()
            if method == 'release_synced':
                return await self.release_synced(params)
            if method == 'continue_release':
                return await self.continue_release()
            self.closed = True
            self.cancel_transcription()
            try:
                await self.disconnect()
            finally:
                if self.consumer:
                    self.consumer.cancel()
            return {}

    async def initialize(self, params):
        if self.store:
            raise WorkerError('Worker is already initialized')
        def progress(name):
            if self.role == 'transcription':
                self.event('runtime_progress', {'dependency': name})
            else:
                self.loop.call_soon_threadsafe(self.event, 'runtime_progress', {'dependency': name})
        def completed(record):
            if self.role == 'transcription':
                self.event('runtime_dependency', record)
            else:
                self.loop.call_soon_threadsafe(self.event, 'runtime_dependency', record)
        if self.role == 'transcription':
            report = self.bootstrap_health if self.bootstrap_health is not None else inspect_health(progress=progress, completed=completed, role=self.role)
        else:
            report = await asyncio.to_thread(inspect_health, progress=progress, completed=completed, role=self.role)
        base = {'version': VERSION, 'platform': 'win32' if sys.platform == 'win32' else 'linux',
                **report, 'recovered': [], 'recoveryErrors': [], 'initialized': False}
        if not report['capabilities']['storage']:
            return base
        try:
            key = base64.b64decode(params.get('key_b64', ''), validate=True)
            root = params.get('root')
            if not isinstance(root, str):
                raise ValueError()
            self.store = AudioStore(root, key)
            import audio as audio_module
            audio_module.RUNTIME_ROOT = root  # where a consented CUDA runtime download lives
        except (ValueError, TypeError):
            raise WorkerError('Initialize requires an absolute private root and a 32-byte base64 key') from None
        recovered, errors = ([], []) if self.role == 'transcription' else await asyncio.to_thread(self.store.recover, OpusDecoder)
        self.initialized = True
        if self.role != 'transcription':
            self.consumer = asyncio.create_task(self.consume())
        infos = getattr(self.store, 'recovery_info', [])
        for info in infos:
            self.event('recovery_info', info)
        for error in errors:
            self.event('recovery_error', error)
        pending = list(getattr(self.store, 'leftover_pending', []))
        if pending:
            self.leftovers = asyncio.create_task(self.resolve_leftovers(pending))
        listing = {'parts': [], 'nextCursor': None}
        if self.role != 'transcription':
            try:
                listing = self.store.list_audio_parts()
            except Exception:
                error = {'error': 'Native part metadata catalog could not be authenticated; existing audio retained'}
                errors.append(error)
                self.event('recovery_error', error)
        return {**base, 'initialized': True, 'recovered': recovered, 'recoveryErrors': errors, 'recoveryInfo': infos,
                'recoveryOmitted': getattr(self.store, 'recovery_omitted', {'recovered': 0, 'errors': 0, 'info': 0}),
                'finalizedParts': listing['parts'], 'partsCursor': listing['nextCursor']}

    async def resolve_leftovers(self, sids):
        """Settle the leftover journals start-up could not rebuild: clear one only when every
        recording in it is proven saved in another verified copy, else report it once.

        The proof reads whole copies, so it runs after start-up, off the event loop, and
        stands still while a pendant copy is running.
        """
        def wait():
            while self.capture is not None:
                time.sleep(1)
        await asyncio.sleep(LEFTOVER_DELAY_SECONDS)
        for sid in sids:
            while self.capture is not None:
                await asyncio.sleep(1)
            try:
                proven = await asyncio.to_thread(self.store.leftover_proven_redundant, sid, None, wait)
                cleared = False
                if proven:
                    # The catalog belongs to the event loop: remove the file here, between
                    # commands and with no copy running, never from the proof's thread.
                    while self.capture is not None:
                        await asyncio.sleep(1)
                    async with self.held('clear_leftover'):
                        if self.capture is not None:
                            continue  # a copy began this instant: leave it for the next start
                        cleared = self.store.clear_leftover(sid)
            except Exception:
                continue  # a passing failure decides nothing: the next start checks again
            if cleared:
                self.event('recovery_info', {'sessionId': sid, 'classification': 'redundant_journal',
                                             'info': 'A leftover file from an interrupted copy was cleared; every recording in it is saved in another verified copy'})
            elif self.store.path(sid, '.journal').exists():
                self.event('recovery_error', {'sessionId': sid, 'error': UNRECOVERABLE_JOURNAL, 'category': 'unrecoverable_journal'})

    async def scan(self):
        if self.capture:
            raise WorkerError('Stop the PC stream before scanning')
        try:
            from bleak import BleakScanner
            discovered = await BleakScanner.discover(timeout=6.0, return_adv=True)
            result = []
            self.devices = {}
            for device, advertisement in discovered.values():
                name = advertisement.local_name or device.name or ''
                services = {value.lower() for value in (advertisement.service_uuids or [])}
                compatible = SERVICE_UUID in services or any(word in name.lower() for word in ('limitless', 'pendant'))
                self.devices[device.address] = (device, compatible, name)
                result.append({'address': device.address, 'name': name, 'rssi': advertisement.rssi, 'compatible': compatible})
            return {'devices': result}
        except ImportError:
            raise WorkerError('Bluetooth runtime is unavailable') from None
        except Exception:
            raise WorkerError('Bluetooth scan failed; check Windows Bluetooth permissions and adapter') from None

    async def connect(self, params):
        if self.client:
            raise WorkerError('Disconnect the current pendant before connecting another')
        address = params.get('address')
        if not isinstance(address, str) or not 1 <= len(address) <= 256:
            raise WorkerError('Invalid Bluetooth address')
        if address not in self.devices:
            await self.scan()
        item = self.devices.get(address)
        if (not item or not item[1]) and params.get('preferred') is True:
            # The app's validated paired pendant, which Windows may already hold
            # connected at the system level after a drop: a connected device does
            # not advertise, so no scan can find it. Connect by its address; the
            # Limitless service check below still applies.
            item = (address, True, '')
        if not item or not item[1]:
            raise WorkerError('Only an advertised compatible Limitless pendant can be connected')
        client = None
        phase = 'client_creation'
        def progress(value):
            nonlocal phase
            phase = value
            self.event('bluetooth_progress', {'phase': value})
        self.intentional_disconnect = False
        try:
            progress('client_creation')
            from bleak import BleakClient
            # Omi's Limitless transport explicitly requires a bond. Do not skip
            # authentication or clear the pendant's existing bond to make a test pass.
            client = BleakClient(item[0], disconnected_callback=self.on_disconnected,
                                 pair=(sys.platform == 'win32'), timeout=30.0)
            progress('connect_and_services')
            await asyncio.wait_for(client.connect(), timeout=45.0)
            progress('service_validation')
            services = client.services
            service = services.get_service(SERVICE_UUID)
            if service is None:
                raise WorkerError('Connected device does not expose the Limitless service')
            chars = {char.uuid.lower(): char for char in service.characteristics}
            tx, rx = chars.get(TX_UUID), chars.get(RX_UUID)
            if not tx or not rx or not {'write', 'write-without-response'}.intersection(tx.properties) or not {'notify', 'indicate'}.intersection(rx.properties):
                raise WorkerError('Limitless write/notification characteristics are missing or incompatible')
            self.client, self.tx, self.rx = client, tx, rx
            self.connection_epoch += 1
            connection_epoch = self.connection_epoch
            self.message_index = 0
            progress('notification_setup')
            callback = lambda sender, data: self.on_notification(sender, data, client, connection_epoch)
            await asyncio.wait_for(client.start_notify(rx, callback), timeout=10.0)
            if not client.is_connected:
                raise WorkerError('Pendant disconnected during notification setup')
            # Connect subscribes only: neither mode change nor live stream here.
            # The pendant clock is set by the separate sync_clock request.
            progress('complete')
            self.event('bluetooth_diagnostic', {'phase': 'complete', 'category': 'connected'})
            return {'name': item[2], 'address': address}
        except Exception as error:
            diagnostic = classify_bluetooth(error, phase)
            self.event('bluetooth_diagnostic', diagnostic)
            self.intentional_disconnect = True
            try:
                if client is not None:
                    await asyncio.wait_for(client.disconnect(), timeout=10.0)
            except Exception:
                pass
            self.client = self.tx = self.rx = None
            raise WorkerError(bluetooth_message(diagnostic)) from None

    def command(self, enabled=None):
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        if enabled is None:
            return time_command(index, self.request_id, int(time.time() * 1000))
        return stream_command(index, self.request_id, enabled)

    def stored_command(self, enabled):
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        builder = getattr(protocol_module, 'batch_command', None)
        if builder:
            return builder(index, self.request_id, enabled)
        payload = bytes_field(8, int_field(1, int(bool(enabled))) + int_field(2, 0)) + request_data(self.request_id)
        return ble_wrapper(index, payload)

    def status_request(self):
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        builder = getattr(protocol_module, 'status_command', None)
        if builder:
            return builder(index, self.request_id)
        return ble_wrapper(index, bytes_field(21, b'') + request_data(self.request_id))

    async def sync_clock(self, attempts=3, timeout=2.5):
        """Set the pendant clock to this PC's UTC time, as the official app does on every connect.

        Flash pages are stamped from this clock. Sends only SetCurrentTime;
        no mode, stream, LED or storage command. Best effort: reports, never raises.
        """
        for _ in range(attempts):
            if not self.client or not self.client.is_connected:
                break
            try:
                result = await self.query_control('time', timeout)
            except WorkerError:
                continue
            clock = {'set': True, 'at': int(time.time() * 1000), **result}
            self.clock_epoch = self.connection_epoch
            self.event('clock_sync', clock)
            return clock
        clock = {'set': False, 'at': int(time.time() * 1000)}
        self.event('clock_sync', clock)
        return clock

    async def query_device_status(self):
        return await self.query_control('status', 10.0)

    async def query_device_info(self):
        return await self.query_control('info', 3.0)

    async def query_control(self, kind, timeout):
        if self.capture:
            raise WorkerError('Stop capture or stored sync before requesting device status')
        if not self.client or not self.client.is_connected:
            raise WorkerError('Connect a compatible pendant before requesting device status')
        await self.drain_queue()
        self.control_parser = Reassembler()
        self.control_future = self.loop.create_future()
        self.control_kind = kind
        try:
            if kind == 'info':
                index = self.message_index
                self.message_index = (index + 1) & 0xffffffff
                self.request_id += 1
                command = protocol_module.info_command(index, self.request_id)
            elif kind == 'time':
                command = self.command()  # SetCurrentTime with this PC's clock
            else:
                command = self.status_request()
            self.control_request_id = self.request_id
            await self.write(command)
            try:
                result = await asyncio.wait_for(self.control_future, timeout=timeout)
            except asyncio.TimeoutError:
                raise WorkerError('Fresh device information was missing required identity fields' if kind == 'info' else 'The pendant did not confirm its clock' if kind == 'time' else 'Fresh device status was missing or lacked required storage fields') from None
            return result
        finally:
            self.control_future = None
            self.control_request_id = None

    async def get_device_status(self):
        status = await self.query_device_status()
        return {'oldest': status['oldest'], 'newest': status['newest'],
               'currentSession': status['session'], 'freePages': status['free'],
               'totalPages': status['total']}

    def key_store(self):
        if self.keys is None or self.keys.store is not self.store:
            self.keys = pendant_crypto.KeyStore(self.store)
        return self.keys

    def copy_keyring(self, fresh=False):
        """Pendant audio keys for this connection (keys not yet bound use the fresh DeviceInfo key).

        ``fresh`` re-reads the key file, as release proof must: a proof is only
        as good as the keys still saved on this PC.
        """
        try:
            device = self.device_audio_pub if self.device_audio_epoch == self.connection_epoch else None
            if device is not None:
                # Save the binding of keys restored while disconnected even
                # when protection is off, so crash recovery and duplicate
                # checks (which load the keyring with no device) can use them.
                try:
                    self.key_store().adopt(device)
                except Exception:
                    pass
            if fresh:
                return pendant_crypto.load_keyring(self.store, device)
            return self.key_store().keyring(device)
        except Exception:
            return pendant_crypto.Keyring()

    def encryption_enrolled(self):
        try:
            return self.key_store().enrolled()
        except Exception:
            return False

    def encryption_status(self):
        status = self.key_store().status()
        connected = bool(self.client and getattr(self.client, 'is_connected', False))
        fresh = connected and self.device_audio_epoch == self.connection_epoch
        armed = connected and self.armed_epoch == self.connection_epoch
        # Every write attempt of this connection failed: nothing more is sent until it reconnects.
        retries_used = (connected and not armed and self.arm_rounds_epoch == self.connection_epoch
                        and self.arm_rounds >= ARM_ROUNDS)
        return {**status, 'armedThisConnection': armed, 'armRetriesUsed': retries_used,
                'pendantSupports': (self.device_audio_pub is not None) if fresh else None}

    def publish_encryption(self):
        status = self.encryption_status()
        self.event('encryption_status', status)
        return status

    async def push_server_key(self):
        """Write SetServerPublicKey (cmd 28) once; 'sent', 'armed' or 'unconfirmed'. Raises if the write fails.

        Firmware 1.1.x stores the key without any reply (its log says "Server
        public key stored successfully"), so delivery is judged from the GATT
        write: an acknowledged write-with-response that succeeds is 'sent'. A
        reply that some firmware might send is accepted only within the short
        ``arm_ack_wait`` ('armed'), so a copy is never held up for seconds.
        Without write-with-response delivery cannot be known: 'unconfirmed'.
        """
        acknowledged = 'write' in self.tx.properties
        await self.drain_queue()
        self.control_parser = Reassembler()
        self.control_future = self.loop.create_future()
        self.control_kind = 'server_key'
        try:
            index = self.message_index
            self.message_index = (index + 1) & 0xffffffff
            self.request_id += 1
            command = protocol_module.server_key_command(index, self.request_id, self.key_store().server_public())
            self.control_request_id = self.request_id
            await asyncio.wait_for(self.client.write_gatt_char(self.tx, command, response=acknowledged), timeout=10.0)
            try:
                await asyncio.wait_for(self.control_future, timeout=self.arm_ack_wait)
                return 'armed'
            except (asyncio.TimeoutError, WorkerError):
                return 'sent' if acknowledged else 'unconfirmed'
        finally:
            self.control_future = None
            self.control_request_id = None

    async def arm_encryption(self, attempts=3):
        """Push this PC's public key (SetServerPublicKey, cmd 28) to the connected pendant.

        Runs on every connection while encryption is enabled, before any copy:
        the pendant keeps the key in RAM only. Pushed once per connection (and
        again after a new or restored key); only a failed write is tried again
        before later copies. Never sends anything when encryption is off, and
        never re-keys silently: if the pendant reports a different device key
        (factory reset or another pendant) nothing is sent until the user
        confirms a new recovery key. Whether the pendant then encrypts is
        judged from the pages it records (page_evidence), not from a reply;
        the pendant's newest page just before the push places those pages.
        A failed write ('write_failed') or a missing DeviceInfo reply
        ('no_device_info') is recorded, but is not a push.
        """
        keys = self.key_store()
        if not keys.status()['enabled']:
            return self.encryption_status()
        if self.capture or not self.client or not self.client.is_connected:
            return self.encryption_status()
        if self.armed_epoch == self.connection_epoch or self.arm_attempted_epoch == self.connection_epoch:
            return self.encryption_status()
        if self.arm_rounds_epoch != self.connection_epoch:
            self.arm_rounds_epoch, self.arm_rounds = self.connection_epoch, 0
        if self.arm_rounds >= ARM_ROUNDS:
            return self.encryption_status()
        self.arm_attempted_epoch = self.connection_epoch
        for _ in range(attempts):
            if self.device_audio_epoch == self.connection_epoch or not self.client or not self.client.is_connected:
                break
            try:
                await self.query_device_info()
            except Exception:
                continue
        if self.device_audio_epoch != self.connection_epoch:
            # No DeviceInfo reply at all: nothing is known about the pendant's
            # key, so this is not "unsupported". Leave the connection's push
            # attempt unused so the next copy (which reads DeviceInfo first)
            # tries again.
            self.arm_attempted_epoch = None
            keys.note_arm('no_device_info')
            return self.publish_encryption()
        device = self.device_audio_pub
        if device is None:
            keys.note_arm('unsupported')
            return self.publish_encryption()
        if keys.bind(device) == 'changed':
            keys.note_arm('device_changed')
            return self.publish_encryption()
        if not self.client or not self.client.is_connected:
            self.arm_attempted_epoch = None
            return self.encryption_status()
        self.arm_rounds += 1
        page_index = await self.newest_page_index()
        if not self.client or not self.client.is_connected:
            self.arm_attempted_epoch = None
            return self.encryption_status()
        # Pages are stamped from the pendant clock; it matches this PC's only
        # when this connection set it (sync_clock runs before the push).
        clock_set = self.clock_epoch == self.connection_epoch
        pushed_at = int(time.time() * 1000)
        try:
            result = await self.push_server_key()
        except Exception:
            # The write failed (it may still have reached the pendant): the
            # next copy on this connection writes it again, bounded. Not a
            # push: recordings are not judged against it.
            if self.arm_rounds < ARM_ROUNDS:
                self.arm_attempted_epoch = None
            keys.note_arm('write_failed')
            return self.publish_encryption()
        self.armed_epoch = self.connection_epoch  # Written on this connection: not pushed again on it.
        keys.note_arm(result, pushed_at=pushed_at, page_clock=pushed_at if clock_set else None, page_index=page_index)
        return self.publish_encryption()

    async def newest_page_index(self):
        """The newest flash page the pendant reports just before a key push, or None (best effort).

        Pages up to it started before the push, so copied pages are placed
        before or after the push by their index, which no clock drift can
        move (pendant_crypto.page_evidence). One read-only status request.
        """
        try:
            status = await self.query_control('status', 3.0)
        except Exception:
            return None
        if status.get('empty') or type(status.get('newest')) is not int:
            return None
        return status['newest']

    def watch_evidence(self, cap):
        """Before a copy: the recent pushes its new pages are judged against, and the pushed key alone."""
        try:
            keys = self.key_store()
            cap.evidence_push = keys.evidence_watch()
            if cap.evidence_push is not None:
                device = self.device_audio_pub if self.device_audio_epoch == self.connection_epoch else None
                cap.evidence_ring = keys.current_keyring(device)
        except Exception:
            cap.evidence_push = None

    def note_evidence(self, cap, raw_page, page_index=None):
        """Judge one newly copied page (already parsed by this copy); descriptive only, never fails the copy."""
        if cap.evidence_push is None:
            return
        try:
            found = pendant_crypto.page_evidence(raw_page, cap.evidence_push, cap.evidence_ring, page_index)
            if found is not None:
                cap.evidence[found['pushedAt']] = pendant_crypto.merge_evidence(cap.evidence.get(found['pushedAt']), found)
        except Exception:
            pass

    def save_evidence(self, cap):
        """After a copy: keep what its pages showed about the pendant encrypting, and tell the app."""
        if cap.evidence_push is None or not cap.evidence:
            return
        try:
            if self.key_store().note_evidence(cap.evidence):
                self.publish_encryption()
        except Exception:
            pass

    async def encryption(self, method, params):
        keys = self.key_store()
        if method == 'encryption_status':
            return self.encryption_status()
        if method == 'arm_encryption':
            return await self.arm_encryption()
        if method == 'encryption_prepare':
            if keys.status()['unreadable']:
                raise WorkerError('The pendant key file could not be read; it was left untouched')
            return keys.prepare()
        if method == 'encryption_recovery_keys':
            if not keys.status()['hasKey']:
                raise WorkerError('No pendant key has been created on this PC')
            return {'keys': keys.recovery_keys()}
        try:
            connected = bool(self.client and self.client.is_connected) and self.device_audio_epoch == self.connection_epoch
            device = self.device_audio_pub if connected else None
            if method == 'encryption_enable':
                keys.confirm(params.get('token'), params.get('lastGroup'), device)
            elif method == 'encryption_restore':
                keys.restore(params.get('recoveryKey'), device)
            elif method == 'encryption_resume':
                keys.resume(device)
            else:  # encryption_disable
                keys.disable()
        except pendant_crypto.RecoveryKeyError as error:
            raise WorkerError(str(error)) from None
        except ValueError as error:
            raise WorkerError(str(error) or 'The pendant key could not be saved') from None
        self.armed_epoch = self.arm_attempted_epoch = self.arm_rounds_epoch = None  # A new or restored key must be pushed again.
        if method != 'encryption_disable' and not self.capture and self.client and self.client.is_connected:
            try:
                await self.arm_encryption()
            except Exception:
                pass
        return self.publish_encryption()

    async def release_proof(self):
        candidate = ReleaseLedger(self.store).load()
        if not isinstance(candidate, dict) or not candidate.get('generation'):
            return None, 'No complete copy with a verified storage-generation identity is available'
        if self.capture:
            return None, 'Stop capture or stored sync before releasing copied pages'
        try:
            # Both preview and the explicit action obtain fresh, matched info.
            generation = await self.query_device_info()
            status = self.effective_status(await self.query_device_status(), generation)
            if generation != candidate['generation']:
                return None, 'Device storage generation changed; page indexes may have been reused'
            address = getattr(self.client, 'address', '') or getattr(getattr(self.client, 'device', None), 'address', '')
            if not address:
                return None, 'Current connected device identity is unavailable'
            import hashlib
            address_hash = hashlib.sha256(str(address).encode()).hexdigest()
            current_binding = device_hash_for(generation, address_hash)
            if current_binding != candidate['deviceHash']:
                return None, 'Connected device identity changed since the verified copy'
            st = candidate['snapshot']
            # The proof may start one page after the reported oldest only when that
            # page is the one the pendant has never sent (oldest_never_sent).
            skipped_oldest = status['oldest'] == st['oldest'] - 1 and self.oldest_never_sent(generation, status['oldest'])
            # The current session advances whenever the pendant starts a new
            # recording (constantly while worn, and a full read takes minutes);
            # proven pages are already written and never change. Only a session
            # that went backwards, or moved pointers, means something else happened.
            if status['empty'] or (status['oldest'] != st['oldest'] and not skipped_oldest) or status['session'] < st['session'] or status['newest'] < st['newest']:
                return None, 'Device storage pointers or current session changed since the completed copy'
            # The same keyring as the copy: a key restored while disconnected may
            # only be bound to this pendant by the fresh DeviceInfo just read.
            if not ReleaseLedger(self.store).verified(candidate, EncryptedIndex(self.store, self.copy_keyring(fresh=True)),
                                                      also=restart_namespaces(generation, address_hash)):
                removed = any(isinstance(page, dict) and isinstance(page.get('source'), str)
                              and (self.store.path(page['source'], '.deleted').exists() or not self.store.path(page['source'], '.source').exists())
                              for page in candidate.get('pages', []))
                if removed:
                    # Not corruption: a copy the proof named was removed (e.g. as a
                    # duplicate). The next sync proves the pages from the kept copy.
                    return None, 'A copy this proof relied on was removed; sync once more to free pendant space'
                return None, 'Copied page references or encrypted source/audio could not be authenticated'
            return candidate, ''
        except Exception:
            return None, 'Fresh generation/status or the durable copied-page proof could not be verified'

    def note_release_event(self, name, value):
        """Add a preview/release outcome (page numbers and fixed reasons only) to the last check."""
        try:
            path = self.store.directory / '.last-release-check.json'
            note = json.loads(path.read_text()) if path.exists() else {}
            note[name] = {'at': int(time.time() * 1000), **value}
            path.write_text(json.dumps(note))
        except Exception:
            pass

    async def preview_release(self):
        candidate, reason = await self.release_proof()
        self.note_release_event('preview', {'canRelease': candidate is not None, 'reason': reason,
                                            'through': candidate['snapshot']['newest'] if candidate else None})
        if candidate is None:
            return {'canRelease': False, 'oldest': None, 'throughPage': None,
                    'currentSession': None, 'pages': 0, 'reason': reason}
        st = candidate['snapshot']
        return {'canRelease': True, 'oldest': st['oldest'], 'throughPage': st['newest'],
                'currentSession': st['session'], 'pages': st['expected'], 'reason': ''}

    async def continue_release(self):
        """Resend the delete for pages this PC already proved and released, if the pendant has not caught up.

        Firmware 1.1.20 erases a bounded chunk (about 4,500 pages) per
        DeleteFlashPage and reboots; until its oldest page passes the released
        page it keeps streaming the deleted pages, so every copy reads them all
        again. Only the recorded released page (``note_released``) is resent:
        those pages were proved before their first release, and page numbers
        only grow, so nothing new is touched. A cleared or reset pendant has a
        different storage identity and no record.
        """
        if self.capture:
            raise WorkerError('Pendant space is freed only while no copy is running')
        generation = await self.query_device_info()
        status = await self.query_device_status()
        released = self.released_through(generation)
        if released is None or status['empty'] or status['oldest'] > released:
            return {'sent': False, 'oldest': status['oldest'], 'releasedThrough': released}
        if 'write' not in self.tx.properties:
            raise WorkerError('Freeing pendant space requires an acknowledged GATT write')
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        command = protocol_module.release_command(index, self.request_id, released)
        await asyncio.wait_for(self.client.write_gatt_char(self.tx, command, response=True), timeout=10.0)
        self.note_release_event('continue', {'through': released, 'oldestBefore': status['oldest']})
        return {'sent': True, 'oldest': status['oldest'], 'releasedThrough': released}

    async def release_synced(self, params):
        if any(type(params.get(k)) is not int or not 0 <= params[k] <= 0xffffffff for k in ('expectedOldest', 'expectedThrough', 'expectedSession')):
            raise WorkerError('Explicit release requires the exact previewed storage boundary')
        candidate, reason = await self.release_proof()
        if candidate is None:
            raise WorkerError('Stored release is blocked: ' + reason)
        st = candidate['snapshot']
        if (params['expectedOldest'], params['expectedThrough'], params['expectedSession']) != (st['oldest'], st['newest'], st['session']):
            raise WorkerError('Stored release is blocked: the previewed boundary changed')
        if 'write' not in self.tx.properties:
            raise WorkerError('Stored release requires an acknowledged GATT write')
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        command = protocol_module.release_command(index, self.request_id, st['newest'])
        # Invalidate durably before an ambiguous timeout/disconnect can occur.
        # A failed write might still have executed on the pendant.
        ReleaseLedger(self.store).save(None)
        # Never call the generic write-without-response fallback for destruction.
        try:
            await asyncio.wait_for(self.client.write_gatt_char(self.tx, command, response=True), timeout=10.0)
        except Exception:
            raise
        else:
            self.note_released(candidate['generation'], st['newest'])
        result = {'throughPage': st['newest'], 'pages': st['expected'], 'confirmed': False}
        self.note_release_event('release', {'through': st['newest'], 'pages': st['expected']})
        try:
            fresh = await self.query_device_status()
            result.update({'confirmed': bool(fresh['oldest'] > st['newest'] or fresh['empty']),
                           'oldest': fresh['oldest'], 'newest': fresh['newest'],
                           'currentSession': fresh['session'], 'freePages': fresh['free'], 'totalPages': fresh['total']})
        except Exception:
            pass
        return result

    async def set_led_brightness(self, params):
        brightness = params.get('brightness')
        if type(brightness) is not int or not 1 <= brightness <= 100:
            raise WorkerError('Brightness must be an integer from 1 to 100')
        if self.capture:
            raise WorkerError('Stop capture or stored sync before changing the LED')
        if not self.client or not self.client.is_connected:
            raise WorkerError('Connect a compatible pendant before changing the LED')
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        builder = getattr(protocol_module, 'led_command', None)
        command = builder(index, self.request_id, brightness) if builder else ble_wrapper(index, bytes_field(26, int_field(1, brightness)) + request_data(self.request_id))
        await self.write(command)
        return {'lastSentBrightness': brightness, 'confirmed': False}

    async def restart_device(self):
        """Reboot the pendant (ResetDevice, ServerCommandMsg field 11, empty).

        Not factory reset (10), unpair (15), clear storage (25) or delete pages (7):
        a reboot keeps every stored page, the pairing and the device key, and bumps
        storage_run. The pendant drops the link a few seconds later; the app reconnects.
        """
        if self.capture:
            raise WorkerError('Wait for the current copy to finish before restarting the pendant')
        if not self.client or not self.client.is_connected:
            raise WorkerError('Connect the pendant before restarting it')
        index = self.message_index
        self.message_index = (index + 1) & 0xffffffff
        self.request_id += 1
        payload = bytes_field(RESET_DEVICE_FIELD, b'') + request_data(self.request_id)
        if payload[:2] != bytes((0x5a, 0)):  # tag (11 << 3) | 2 with an empty body; factory reset would be 0x52
            raise WorkerError('Refusing to send an unexpected restart command')
        try:
            await self.write(ble_wrapper(index, payload))
        except WorkerError:
            raise
        except Exception:
            pass  # a reboot can drop the link before the write reply
        return {'sent': True}

    async def write(self, data):
        if not self.client or not self.client.is_connected:
            raise WorkerError('Pendant is not connected')
        await asyncio.wait_for(self.client.write_gatt_char(self.tx, data, response=('write' in self.tx.properties)), timeout=10.0)

    async def start_capture(self, params):
        if self.capture:
            raise WorkerError('A live capture is already running')
        if not self.client or not self.client.is_connected:
            raise WorkerError('Connect a compatible pendant before starting a PC stream')
        sid = session_id(params.get('sessionId'))
        # Keep the live 600s trigger, with room for one complete <=120ms Opus
        # packet plus resampler drain. Never truncate that final packet's PCM.
        decoder = OpusDecoder(max_seconds=MAX_CAPTURE_SECONDS + .2)
        journal = self.store.begin(sid)  # fsync encrypted journal BEFORE any stream command.
        cap = Capture(sid, journal, decoder, keyring=self.copy_keyring(), encryption_enrolled=self.encryption_enrolled())
        self.capture = cap
        try:
            await self.write(self.command())
            await asyncio.sleep(0.4)
            if self.capture is not cap or cap.failure:
                raise WorkerError('Pendant disconnected while starting the stream')
            await self.write(self.command(True))
            cap.timer = asyncio.create_task(self.capture_timer(cap))
            self.publish_capture(cap, force=True)
            return {}
        except Exception:
            self.capture = None
            journal.close()
            try:
                await self.write(self.command(False))
            except Exception:
                pass
            raise WorkerError('PC stream start failed; encrypted journal retained for recovery') from None

    async def start_sync(self, params):
        if self.capture:
            raise WorkerError('A capture or stored sync is already running')
        if not self.client or not self.client.is_connected:
            raise WorkerError('Connect a compatible pendant before stored sync')
        sid = session_id(params.get('sessionId'))
        generation = None
        try:
            generation = await self.query_device_info()
        except Exception:
            pass  # Unsupported/missing identity must not block a copy-only sync.
        try:
            # Re-arm opt-in encryption before copying; best effort, never blocks a copy.
            await self.arm_encryption()
        except Exception:
            pass
        ReleaseLedger(self.store).save(None)
        address = getattr(self.client, 'address', '') or getattr(getattr(self.client, 'device', None), 'address', '') or ''
        import hashlib
        # A missing transport address must not collapse unrelated copy-only
        # devices into the SHA256(empty-string) dedup namespace.
        address_hash = hashlib.sha256(str(address).encode()).hexdigest() if address else os.urandom(32).hex()
        device_hash = device_hash_for(generation, address_hash) if generation else address_hash
        index = EncryptedIndex(self.store, self.copy_keyring())
        index.tolerate_gaps = True  # each page proved on its own (see EncryptedIndex.tolerate_gaps)
        cap = Capture(sid, self.store.begin(sid), OpusDecoder(), mode='stored',
                      index=index, device_hash=device_hash, generation=generation, part_sid=sid,
                      encryption_enrolled=self.encryption_enrolled())
        cap.restart_namespaces = restart_namespaces(generation, address_hash) if generation and address else []
        self.watch_evidence(cap)
        try:
            self.begin_stored_part_records(cap)
        except Exception:
            cap.journal.close()
            raise
        self.capture = cap
        cap.status_future = self.loop.create_future()
        try:
            await self.write(self.status_request())
            status = self.effective_status(await asyncio.wait_for(cap.status_future, timeout=10.0), generation)
            cap.snapshot = Snapshot(status)
            cap.status_future = None
            if status['empty']:
                return await self.stop_capture(reason='empty')
            await self.write(self.stored_command(True))
            cap.started_batch = True
            cap.timer = asyncio.create_task(self.capture_timer(cap))
            self.publish_capture(cap, force=True)
            return {'sessionId': sid, 'mode': 'stored', 'empty': False,
                    'oldest': status['oldest'], 'newest': status['newest'],
                    'rangePages': status['expected']}
        except Exception as exc:
            if self.capture is cap:
                cap.failure = 'Stored sync could not establish a validated status snapshot; encrypted evidence retained'
                try:
                    await self.stop_capture(reason='status_error')
                except Exception:
                    cap.journal.close()
                    self.capture = None
            if isinstance(exc, WorkerError):
                raise
            raise WorkerError('Stored sync status timed out or was invalid; no pages were released') from None

    def on_notification(self, sender, data, client=None, connection_epoch=None):
        if client is not None and (self.client is not client or self.connection_epoch != connection_epoch):
            return
        cap = self.capture
        if cap is not None:
            cap.last_arrival = time.monotonic()  # seen, though not yet queued or processed
        if len(data) > 4096:
            if cap is not None:
                self.loop.call_soon_threadsafe(self.mark_gap, cap, 1)
            return
        if cap is None and self.control_future is None:
            return
        self.loop.call_soon_threadsafe(self.enqueue, cap, bytes(data), client, connection_epoch)

    def enqueue(self, cap, data, client=None, connection_epoch=None):
        if client is not None and (self.client is not client or self.connection_epoch != connection_epoch):
            return
        if cap is None:
            if self.control_future is None:
                return
        elif self.capture is not cap:
            return
        try:
            receipt = ControlReceipt(self.control_future, self.client, self.connection_epoch) if cap is None else cap
            self.queue.put_nowait((receipt, data))
            if cap is not None:
                cap.queue_high_water = max(cap.queue_high_water, self.queue.qsize())
        except asyncio.QueueFull:
            if cap is None:
                if self.control_future is not None and not self.control_future.done():
                    self.control_future.set_exception(WorkerError('Fresh control response queue overflowed'))
            else:
                cap.queue_overflows += 1
                self.mark_gap(cap, 1, category='queue_overflow')

    def mark_gap(self, cap, count, category='fragment_gap'):
        if cap is None or count <= 0 or self.capture is not cap:
            return
        if not cap.failure_reason:
            self.record_failure_reason(cap, category, phase='transfer')
        try:
            cap.journal.gap(count)
            cap.gaps += count
            cap.part_gaps += count
        except Exception:
            self.record_failure_reason(cap, 'storage', phase='notification_journal')
            cap.failure = 'Encrypted capture journal write failed; evidence retained'
            asyncio.create_task(self.automatic_stop(cap, 'storage_error'))

    def process_notification(self, cap, data):
        try:
            cap.native_phase = 'notification_journal'
            now = time.monotonic()
            cap.journal.notification(data, at=now)  # Preserve ciphertext AND replay clock before parsing.
            if cap.mode == 'stored':
                self.trace_note(cap, now)
            cap.last_notification = now
            cap.notifications += 1
            cap.notification_bytes += len(data)
            cap.native_phase = 'notification_parse'
            payload = cap.parser.push(data, now=now)
            delta = cap.parser.gaps - cap.reassembly_seen
            cap.reassembly_seen = cap.parser.gaps
            self.mark_gap(cap, delta)
            if payload is not None:
                cap.messages += 1
                if cap.mode == 'stored':
                    if not cap.parser.last_ordered:
                        # Fragments out of order could be a splice of two
                        # messages: never journal pages from it (the next sync
                        # asks for them again). Never seen on firmware 1.1.20.
                        self.mark_gap(cap, 1, category='fragment_gap')
                        self.publish_capture(cap)
                        return
                    self.process_stored_message(cap, payload)
                    # Never split a page, payload, or interleaved fragment set.
                    if not cap.parser.pending and self.stored_rotation_due(cap):
                        self.roll_stored_part(cap)
                    self.publish_capture(cap)
                    return
                packets, locked = extract_live_audio(payload, cap.keyring)
                cap.encrypted_unreadable += locked
                for packet in packets:
                    cap.native_phase = 'notification_journal'
                    cap.journal.frame(packet)  # durably stored before saved/frame accounting.
                    cap.audio_packets += 1
                    try:
                        cap.native_phase = 'opus_decode'
                        cap.decoder.feed(packet)
                    except Exception:
                        cap.decode_errors += 1
                        raise
                    cap.frames += 1
                    if cap.decoder.duration >= MAX_CAPTURE_SECONDS:
                        asyncio.create_task(self.automatic_stop(cap, 'limit'))
                        break
            self.publish_capture(cap)
        except ProtocolError as error:
            if cap.native_phase in ('notification_parse', 'page_parse'):
                cap.parser_errors += 1
                self.mark_gap(cap, 1, category='protocol')
            else:
                self.set_capture_failure(cap, error)
                asyncio.create_task(self.automatic_stop(cap, 'capture_error'))
        except Exception as error:
            self.set_capture_failure(cap, error)
            asyncio.create_task(self.automatic_stop(cap, 'capture_error'))

    def process_stored_message(self, cap, payload):
        cap.native_phase = 'page_parse'
        if cap.status_future is not None and not cap.status_future.done():
            try:
                cap.status_future.set_result(parse_status(payload))
                return
            except ProtocolError:
                pass
        try:
            buffers = list(storage_buffers(payload))
        except ProtocolError:
            cap.parser_errors += 1
            cap.part_unsupported += 1
            return
        for session, run, page_index, raw_page, io_error in buffers:
            if cap.snapshot is not None and not cap.snapshot.status['oldest'] <= page_index <= cap.snapshot.status['newest']:
                continue  # Later pages, including error metadata, never enter this snapshot.
            if io_error or cap.snapshot is None:
                if cap.snapshot is not None:
                    cap.snapshot.unsupported.add(page_index)
                    cap.part_unsupported += 1
                    self.snapshot_received(cap, page_index)
                else:
                    cap.parser_errors += 1
                    self.mark_gap(cap, 1)
                continue
            st = cap.snapshot.status
            if not st['oldest'] <= page_index <= st['newest']:
                continue
            identity, raw_hash = page_identity(cap.device_hash, session, run, page_index, raw_page)
            previous_ref = cap.page_refs.get(page_index)
            if previous_ref is not None and cap.restart_identities.get(page_index, previous_ref['identity']) != identity:
                cap.snapshot.unsupported.add(page_index)
                cap.part_unsupported += 1
                self.snapshot_received(cap, page_index)
                continue  # One identity per snapshot page also bounds metadata.
            previous_hash = cap.page_hashes.get(page_index)
            if previous_hash is not None and previous_hash != raw_hash:
                cap.snapshot.unsupported.add(page_index)
                cap.part_unsupported += 1
                self.snapshot_received(cap, page_index)
                continue
            cap.page_hashes[page_index] = raw_hash
            if identity not in cap.page_identities:
                self.note_telemetry(cap, raw_page, page_index)
            if identity in cap.page_identities:
                cap.snapshot.duplicates.add(page_index)
                cap.snapshot.pages.add(page_index)
                self.snapshot_received(cap, page_index)
                continue
            reference, strict = cap.index.lookup(identity, cap.device_hash, cap.generation)
            restart_hit = False
            if not strict and cap.restart_namespaces:
                # Copied before a pendant restart: the same bytes at the same
                # session/run/index, under an earlier storage run's namespace.
                # A strict copy anywhere beats a copy that lost Bluetooth
                # fragments (which can never support release); the first
                # tolerant one found is kept only if no run has a strict one.
                for alt_hash, alt_generation in cap.restart_namespaces:
                    alt_identity = page_identity_from_digest(alt_hash, session, run, page_index, raw_hash)
                    if not cap.index.has_identity(alt_identity):
                        continue
                    alt_reference, alt_strict = cap.index.lookup(alt_identity, alt_hash, alt_generation)
                    if alt_reference is not None and (alt_strict or reference is None):
                        reference, strict, restart_hit = alt_reference, alt_strict, True
                        if strict:
                            break
            if reference is not None:
                if restart_hit:
                    cap.restart_identities[page_index] = identity
                if not strict:
                    cap.transport_loss_pages.add(page_index)
                cap.page_identities.add(identity)
                cap.page_refs[page_index] = {'pageIndex': page_index, 'session': session, 'run': run, **reference}
                cap.snapshot.duplicates.add(page_index)
                cap.snapshot.pages.add(page_index)
                self.snapshot_received(cap, page_index)
                continue
            cap.journal.append({'kind': 'sync_page', 'identity': identity, 'rawHash': raw_hash,
                                'session': session, 'run': run, 'pageIndex': page_index})
            cap.part_source_pages += 1
            self.note_evidence(cap, raw_page, page_index)
            cap.native_phase = 'page_parse'
            damage = []
            frames, encrypted = page_audio_and_encrypted(raw_page, cap.index.keyring, damage)
            cap.damaged_chunks += sum(damage)
            # A page whose only audio was damaged on the pendant is held like a status page.
            if not encrypted and not frames and (page_status_only(raw_page) or sum(damage)):
                # Status-only page (no audio chunk at all): its exact bytes are in
                # this part's source, so it is held and counted as copied like an
                # audio page. It is indexed only after the part's source proves it
                # byte-for-byte (authenticate_stored_part / index_evidence_part).
                cap.page_identities.add(identity)
                cap.verified_identities.add(identity)
                cap.part_status_pages += 1
                cap.page_refs[page_index] = {'pageIndex': page_index, 'session': session, 'run': run,
                                             'identity': identity, 'rawHash': raw_hash}
                cap.snapshot.status_only.add(page_index)
                cap.snapshot.pages.add(page_index)
                self.snapshot_received(cap, page_index)
                continue
            if encrypted or not frames:
                # Received but unplayable (encrypted audio, or an audio chunk with
                # no playable packet): never coverage, but not "not received" either.
                cap.snapshot.unsupported.add(page_index)
                if encrypted:
                    cap.snapshot.encrypted.add(page_index)
                self.snapshot_received(cap, page_index)
                continue
            page_offset = cap.decoder.duration
            try:
                for packet in frames:
                    cap.native_phase = 'notification_journal'
                    cap.journal.frame(packet)
                    cap.audio_packets += 1
                    cap.native_phase = 'opus_decode'
                    cap.decoder.feed(packet)
                    cap.frames += 1
                    cap.part_frames += 1
            except Exception:
                cap.decode_errors += 1
                cap.snapshot.unsupported.add(page_index)
                raise
            cap.page_identities.add(identity)
            cap.verified_identities.add(identity)
            cap.part_timeline.note(page_offset, page_clock(raw_page)[0])
            cap.page_refs[page_index] = {'pageIndex': page_index, 'session': session, 'run': run,
                                         'identity': identity, 'rawHash': raw_hash}
            cap.snapshot.pages.add(page_index)
            self.snapshot_received(cap, page_index)

    def telemetry_store(self):
        if self.telemetry is None or self.telemetry.store is not self.store:
            self.telemetry = telemetry_module.TelemetryStore(self.store)
        return self.telemetry

    def note_telemetry(self, cap, raw_page, page_index=None):
        """Queue a received page's status chunks; descriptive only, never fails the copy."""
        try:
            if self.telemetry_store().note_page(raw_page, page_index):
                self.telemetry.flush()
        except Exception:
            pass

    def flush_telemetry(self, cap):
        """Save what this copy extracted and mark its sealed parts scanned for the backfill."""
        try:
            sids = [p['sessionId'] for p in cap.parts] + [e['sessionId'] for e in cap.evidence_parts]
            self.telemetry_store().flush([sid for sid in sids if self.store.path(sid, '.source').exists()])
        except Exception:
            pass

    def read_telemetry(self, params):
        series = params.get('series')
        if series is not None and (not isinstance(series, list) or len(series) > len(telemetry_module.SERIES)
                                   or any(x not in telemetry_module.SERIES for x in series)):
            raise WorkerError('Telemetry series must be a list of known series names')
        sample_limit = params.get('sampleLimit', 2000)
        log_cursor = params.get('logCursor', 0)
        log_limit = params.get('logLimit', 200)
        text = params.get('filter', '')
        level = params.get('level')
        if type(sample_limit) is not int or not 0 <= sample_limit <= 5000:
            raise WorkerError('Telemetry sample limit must be an integer from 0 to 5000')
        if type(log_cursor) is not int or not 0 <= log_cursor <= telemetry_module.MAX_CURSOR:
            raise WorkerError('Telemetry log cursor is out of range')
        if type(log_limit) is not int or not 1 <= log_limit <= 500:
            raise WorkerError('Telemetry log limit must be an integer from 1 to 500')
        if not isinstance(text, str) or len(text) > 200:
            raise WorkerError('Telemetry filter text must be at most 200 characters')
        if level is not None and level not in telemetry_module.LEVEL_RANK:
            raise WorkerError('Telemetry level must be error, warning, info or debug')
        return self.telemetry_store().read(series, sample_limit, log_cursor, log_limit, text, level)

    def snapshot_received(self, cap, page_index):
        """Attribute a received snapshot page to the current part and stop once nothing is left to wait for.

        'covered' (every page playable or held, none unsupported) is the only
        stop reason that can lead to a complete copy. 'received' means every
        index arrived but some are encrypted/unreadable: finish_stored never
        treats it as complete, coverage stays false and nothing is released.
        """
        span = cap.part_spans.get(cap.part_index)
        if span is None:
            # First page of a new part: every span so far belongs to earlier parts.
            cap.part_span_floor = max((last for _, last in cap.part_spans.values()), default=-1)
        if page_index > cap.part_span_floor:
            cap.part_spans[cap.part_index] = [page_index, page_index] if span is None else [min(span[0], page_index), max(span[1], page_index)]
        snap = cap.snapshot
        if snap.covered() and not snap.unsupported:
            asyncio.create_task(self.automatic_stop(cap, 'covered'))
        elif snap.all_received():
            asyncio.create_task(self.automatic_stop(cap, 'received'))

    def attribute_missing(self, cap, parts):
        """Copy each part with its page span and the truly-missing indexes inside it.

        Pages arrive in order and a part rolls only after a whole message, so a
        page lost between two parts would have been the first page of the
        following part. Spans are therefore contiguous: the first part (in part
        order) starts at the snapshot's oldest index, each later part starts just
        after the previous part's last received page, and each ends at its own
        last received page. Indexes after the last received page are the run's
        missingAfterLastPage, never any part's. Spans are computed over every
        part that received a page, including audio-free parts not listed here.
        A listed part that received no new page index has no span and reports
        missingInside 0.
        """
        import bisect
        snap = cap.snapshot
        missing = snap.missing_indexes() if snap else []
        spans, previous = {}, None
        for index in sorted(cap.part_spans):
            last = cap.part_spans[index][1]
            first = snap.status['oldest'] if previous is None and snap else (previous + 1 if previous is not None else cap.part_spans[index][0])
            spans[index] = (first, last)
            previous = last
        attributed = []
        for part in parts:
            span = spans.get(part.get('partIndex'))
            if span is None:
                attributed.append({**part, 'missingInside': 0})
                continue
            first, last = span
            inside = bisect.bisect_right(missing, last) - bisect.bisect_left(missing, first)
            attributed.append({**part, 'firstPage': first, 'lastPage': last, 'missingInside': inside})
        return attributed

    def note_fault(self, where, error=None):
        """Record an unexpected worker fault, content-free (place, exception type, file:line, time), last 20 kept."""
        try:
            frame = None
            tb = getattr(error, '__traceback__', None)
            while tb is not None:
                frame, tb = tb, tb.tb_next
            entry = {'at': int(time.time() * 1000), 'where': where, 'type': type(error).__name__ if error is not None else None,
                     'line': f'{Path(frame.tb_frame.f_code.co_filename).name}:{frame.tb_lineno}' if frame else None}
            path = self.store.directory / '.worker-faults.json'
            entries = json.loads(path.read_text()) if path.exists() else []
            if not isinstance(entries, list):
                entries = []
            path.write_text(json.dumps((entries + [entry])[-FAULT_FILE_ENTRIES:]))
        except Exception:
            pass

    @contextlib.asynccontextmanager
    async def held(self, name):
        """Take the worker lock, recording which request holds it and which wait (names only) in
        .worker-busy.json, so a stalled sync shows its culprit (2026-12-16: hours with no clue)."""
        self.lock_waiting.append(name)
        self.note_lock()
        try:
            await self.lock.acquire()
        finally:
            self.lock_waiting.remove(name)
        self.lock_holder = (name, int(time.time() * 1000))
        self.note_lock()
        try:
            yield
        finally:
            self.lock_holder = None
            self.lock.release()
            self.note_lock()

    def note_lock(self):
        try:
            holder, since = self.lock_holder or (None, None)
            path = self.store.directory / '.worker-busy.json'
            path.write_text(json.dumps({'at': int(time.time() * 1000), 'holder': holder, 'since': since,
                                        'waiting': list(self.lock_waiting)}))
        except Exception:
            pass

    async def drain_queue(self):
        """Wait, bounded, until queued replies are handled; restart a reader that has stopped."""
        if self.consumer is not None and self.consumer.done():
            error = None if self.consumer.cancelled() else self.consumer.exception()
            self.note_fault('consumer_restarted', error)
            self.consumer = asyncio.create_task(self.consume())
        try:
            await asyncio.wait_for(self.queue.join(), timeout=QUEUE_DRAIN_SECONDS)
        except asyncio.TimeoutError as error:
            self.note_fault('queue_drain', error)
            raise WorkerError('Earlier pendant replies are still being handled. Try again in a moment.') from None

    async def consume(self):
        while True:
            cap, data = await self.queue.get()
            try:
                self.consume_item(cap, data)
            except Exception as error:
                # One bad item must not end the reader: a stopped reader held the worker lock forever (2026-12-16).
                self.note_fault('consume', error)
            finally:
                self.queue.task_done()
            await asyncio.sleep(0)

    def consume_item(self, cap, data):
        if isinstance(cap, ControlReceipt):
            if self.control_future is not cap.future or self.client is not cap.client or self.connection_epoch != cap.connection_epoch:
                return
            try:
                payload = self.control_parser.push(data)
                if payload is not None and not self.control_future.done():
                    if self.control_parser.gaps:
                        raise ProtocolError('Fresh control response had fragment gaps')
                    parser = {'info': parse_device_info, 'time': parse_time_response, 'server_key': parse_ack}.get(self.control_kind)
                    result = parser(payload, self.control_request_id) if parser else parse_status(payload)
                    if self.control_kind == 'info':
                        # Same fresh, matched response: the pendant's audio key (field 15).
                        self.device_audio_pub = device_audio_key(payload)
                        self.device_audio_epoch = self.connection_epoch
                    self.control_future.set_result(result)
            except (ProtocolError, ValueError):
                pass
            except Exception:
                # Unexpected: end this request now rather than at its timeout; consume() records the fault.
                if self.control_future is not None and not self.control_future.done():
                    self.control_future.set_exception(WorkerError('The pendant reply could not be read'))
                raise
        elif cap is not None and self.capture is cap and not cap.failure:
            self.process_notification(cap, data)

    def publish_capture(self, cap, force=False):
        now = time.monotonic()
        if force or now - cap.last_event >= 0.5:
            cap.last_event = now
            extra = {'mode': cap.mode}
            if cap.mode == 'stored':
                extra['partIndex'] = cap.part_index
            if cap.mode == 'stored' and cap.snapshot:
                extra.update(cap.snapshot.counts())
                extra['coverageVerified'] = bool(extra['coverageVerified'] and not cap.gaps and not cap.parser_errors and not cap.failure)
            self.event('capture', {'sessionId': cap.sid, 'frames': cap.frames,
                                  'seconds': self.capture_duration(cap), 'gaps': cap.gaps,
                                  **self.capture_diagnostics(cap), **extra})

    def capture_diagnostics(self, cap):
        return {'notifications': cap.notifications, 'notificationBytes': cap.notification_bytes,
                'messages': cap.messages, 'parserErrors': cap.parser_errors,
                'audioPackets': cap.audio_packets, 'decodeErrors': cap.decode_errors,
                'queueOverflows': cap.queue_overflows, 'queueHighWater': cap.queue_high_water,
                'verificationMs': cap.verification_ms,
                **({'encryptedUnreadable': cap.encrypted_unreadable} if cap.encrypted_unreadable else {}),
                **({'damagedChunks': cap.damaged_chunks} if cap.damaged_chunks else {}),
                **({'encryptionEnrolled': True} if cap.encryption_enrolled else {}),
                **({'failureReason': dict(cap.failure_reason)} if cap.failure_reason else {})}

    def record_failure_reason(self, cap, category=None, phase=None):
        phase = phase or cap.native_phase
        phase = phase if phase in NATIVE_PHASES else 'unknown'
        category = category or PHASE_CATEGORIES.get(phase, 'unknown')
        category = category if category in NATIVE_CATEGORIES else 'unknown'
        cap.failure_reason = {'phase': phase, 'category': category, 'partIndex': cap.part_index}

    def set_capture_failure(self, cap, error):
        cap.failure = safe_error(error)
        self.record_failure_reason(cap)

    async def capture_timer(self, cap):
        # A stored copy ends as 'idle' only after STORED_IDLE_SECONDS of the PENDANT's silence.
        # The clock used to be the last notification PROCESSED: sealing a 5-minute part (several
        # seconds on a busy PC) stalled this loop, the timer woke first, saw "5 s without a
        # notification" and stopped a copy the pendant was still sending (2026-12-08: every
        # copy of an 8,000-page backlog ended 0-4 s into a new part, e.g. 499 of 2,882 pages).
        # Notifications reach this loop as posted callbacks, so while the loop is stalled none is
        # seen at all. The quiet clock therefore restarts whenever this loop was itself stalled (a
        # late tick, or a slow tick body) or notifications still wait in the queue, and silence
        # must hold on two ticks in a row: by the second, every callback that was already waiting
        # in the loop has run and stamped last_arrival.
        quiet_from = previous = time.monotonic()
        quiet_ticks = 0
        while self.capture is cap:
            await asyncio.sleep(CAPTURE_TICK_SECONDS)
            woke = time.monotonic()
            if woke - previous > LATE_TICK_SECONDS or not self.queue.empty():
                quiet_from = woke
            previous = woke
            cap.parser.expire()
            delta = cap.parser.gaps - cap.reassembly_seen
            cap.reassembly_seen = cap.parser.gaps
            self.mark_gap(cap, delta)
            self.publish_capture(cap)
            now = time.monotonic()
            if now - woke > LATE_TICK_SECONDS:
                quiet_from = now  # this tick's own work stalled the loop
            quiet_from = max(quiet_from, cap.last_notification, cap.last_arrival)
            quiet = cap.mode == 'stored' and self.queue.empty() and now - quiet_from >= STORED_IDLE_SECONDS
            quiet_ticks = quiet_ticks + 1 if quiet else 0
            if quiet_ticks >= 2:
                await self.automatic_stop(cap, 'idle')
                return
            if cap.mode == 'live' and time.monotonic() - cap.started >= MAX_CAPTURE_SECONDS:
                await self.automatic_stop(cap, 'limit')
                return

    async def automatic_stop(self, cap, reason):
        async with self.held('automatic_stop:' + reason):
            if self.capture is not cap:
                return
            try:
                await self.stop_capture(reason=reason)
            except Exception as error:
                self.set_capture_failure(cap, error)
                self.report_capture_failure(cap)

    async def stop_capture(self, reason='user'):
        cap = self.capture
        if not cap:
            raise WorkerError('No live capture is running')
        # Drain already queued notifications before stream disable/finalization.
        while not self.queue.empty():
            queued_cap, data = self.queue.get_nowait()
            try:
                if queued_cap is cap and not cap.failure and (cap.mode == 'stored' or cap.decoder.duration < MAX_CAPTURE_SECONDS):
                    self.process_notification(cap, data)
            finally:
                self.queue.task_done()
        cap.parser.flush()
        delta = cap.parser.gaps - cap.reassembly_seen
        self.mark_gap(cap, delta)
        self.capture = None  # New/late notifications cannot write into this session.
        final_counts = cap.snapshot.counts() if cap.mode == 'stored' and cap.snapshot else {}
        if final_counts:
            final_counts['coverageVerified'] = bool(final_counts['coverageVerified'] and not cap.gaps and not cap.parser_errors and not cap.failure)
        self.event('capture_diagnostic', {**self.capture_diagnostics(cap), **final_counts, 'mode': cap.mode, 'frames': cap.frames,
                                         'seconds': self.capture_duration(cap), 'gaps': cap.gaps})
        if cap.timer and cap.timer is not asyncio.current_task():
            cap.timer.cancel()
        stream_disabled = False
        try:
            if cap.mode == 'stored':
                if cap.started_batch:
                    await self.write(self.stored_command(False))
                stream_disabled = True
            else:
                await self.write(self.command(False))
            stream_disabled = True
        except Exception:
            pass  # BLE loss cannot prevent durable audio finalization.
        try:
            if cap.failure:
                if cap.mode == 'stored' and self.preserved_parts(cap):
                    return self.report_capture_failure(cap)
                raise WorkerError(cap.failure)
            if cap.mode == 'stored':
                result = self.finish_stored(cap, reason, stream_disabled)
                self.event('capture_stopped', result)
                return result
            if cap.encrypted_unreadable and not cap.frames:
                raise WorkerError(LIVE_ENCRYPTED_WARNING + '; nothing playable was saved. The encrypted Bluetooth data is kept on this PC')
            wav = cap.decoder.finish()
            cap.journal.close()
            size = self.store.finalize(cap.sid, wav)
            result = {'sessionId': cap.sid, 'duration': cap.decoder.duration, 'frames': cap.frames,
                      'gaps': cap.gaps, 'audioFormat': 'wav', 'bytes': size, 'reason': reason,
                      'interrupted': reason == 'disconnect', 'streamDisabled': stream_disabled}
            if cap.encrypted_unreadable:
                result.update({'encryptedUnreadable': cap.encrypted_unreadable,
                               'warning': LIVE_ENCRYPTED_WARNING + '; that audio is missing from this recording'})
            self.event('capture_stopped', result)
            return result
        finally:
            cap.journal.close()
            if cap.mode == 'stored':
                self.flush_telemetry(cap)
                self.save_evidence(cap)

    def capture_duration(self, cap):
        return cap.completed_duration + (0 if cap.part_finalized else cap.decoder.duration)

    def begin_stored_part_records(self, cap):
        cap.native_phase = 'part_begin'
        cap.journal.append({'kind': 'capture_part', 'rootSessionId': cap.sid, 'partIndex': cap.part_index})
        self.store.record_part(cap.part_sid or cap.sid, cap.sid, cap.part_index)
        # The raw source starts here, but the transport's duplicate-suppression
        # state continues across files. Only completed indexes/times are copied;
        # pending sets, raw payloads and decoder state are never split or seeded.
        cap.journal.append(cap.parser.checkpoint())
        if cap.generation:
            cap.journal.append({'kind': 'sync_generation', 'version': 1, 'generation': cap.generation,
                                'binding': generation_binding(cap.generation), 'deviceHash': cap.device_hash})
        else:
            cap.journal.append({'kind': 'sync_binding', 'version': 1, 'deviceHash': cap.device_hash})

    def stored_rotation_due(self, cap):
        cap.native_phase = 'rotation_budget'
        if cap.notification_bytes > MAX_STORED_BYTES:
            raise StorageError('Stored transfer safety byte budget reached; encrypted evidence retained')
        return cap.decoder.duration >= STORED_PART_SECONDS or cap.journal.file.tell() >= STORED_JOURNAL_TARGET

    def finalize_stored_part(self, cap):
        sid = cap.part_sid or cap.sid
        cap.native_phase = 'audio_finalize'
        if not cap.part_frames:
            if self.discard_redundant_part(cap):
                return None
            self.retain_audio_free_part(cap)
            self.index_evidence_part(cap)
            return None
        wav = cap.decoder.finish()
        cap.native_phase = 'audio_publish'
        recorded = cap.part_timeline.metadata(cap.decoder.duration)
        self.store.record_part(sid, cap.sid, cap.part_index,
                               {'duration': cap.decoder.duration, 'audioFormat': 'wav', 'bytes': len(wav) + 33,
                                'frames': cap.part_frames, 'gaps': cap.part_gaps, **recorded}, pending=True)
        cap.journal.close()
        size = self.store.finalize(sid, wav)
        # Publish playable metadata even when the subsequent custody/index proof
        # fails. Never stamp aggregate duration onto the first part's file.
        metadata = self.store.inspect_audio(sid)
        # Per-part loss counts: encrypted/no-audio pages are not losses inside this part's audio,
        # but io_error/mismatched pages and unparsable stored messages are (see part_unsupported).
        part = {**metadata, **recorded, 'partIndex': cap.part_index, 'frames': cap.part_frames, 'gaps': cap.part_gaps,
                'unsupported': cap.part_unsupported}
        cap.parts.append(part)
        cap.completed_duration += part['duration']
        cap.part_finalized = True
        self.store.record_part(sid, cap.sid, cap.part_index, part)
        self.event('capture_segment', {'sessionId': cap.sid, 'part': dict(part), 'complete': False})
        verification_started = time.perf_counter()
        try:
            return self.authenticate_stored_part(cap, sid, wav, part)
        finally:
            cap.verification_ms = max(cap.verification_ms, int((time.perf_counter() - verification_started) * 1000))

    def discard_redundant_part(self, cap):
        """Delete an audio-free part that holds no page of its own; True when deleted.

        Every sync streams the whole pendant. A part in which every received
        page was already held (or out of this snapshot) journals no
        ``sync_page``: its notifications are only bytes of pages another part
        holds, or fragments of lost messages that can never rebuild a page.
        Sealing those kept ~75 MB per idle sync forever. A part with any
        journaled page (status-only, encrypted, unplayable) or any io_error /
        unparsable message keeps the full evidence path.
        """
        if cap.snapshot is None or cap.part_source_pages or cap.part_unsupported or cap.part_status_pages:
            return False
        cap.native_phase = 'audio_finalize'
        try:
            self.store.discard_journal(cap.journal)
        except Exception:
            # Could not delete (the journal may already be closed): leave it for
            # startup recovery, which seals an audio-free journal exactly as
            # before. A complete copy never turns into a worker error over this.
            return True
        cap.discarded_parts += 1
        return True

    def retain_audio_free_part(self, cap):
        """Seal a part that holds no playable audio as immutable evidence, never a fake WAVE.

        Covers empty and duplicate parts and parts whose pages were status-only,
        encrypted or lost fragments. The raw pages stay in the encrypted .source.
        Only its status-only pages are indexed afterwards (index_evidence_part),
        each after a byte-for-byte rebuild; encrypted and damaged pages are never
        indexed and keep blocking coverage. Leaving the journal for startup
        recovery could never yield audio and only re-reported a failure on every
        launch.
        """
        sid = cap.part_sid or cap.sid
        cap.native_phase = 'audio_finalize'
        snap = cap.snapshot
        # Lost fragments, unparsable messages or unplayable/io_error pages in this part never claim empty/duplicate.
        classification = 'no_audio' if cap.part_gaps or cap.part_source_pages or cap.part_unsupported else 'empty' if snap and snap.status['empty'] else 'duplicate' if snap and snap.duplicates else 'no_audio'
        cap.journal.append({'kind': 'sync_evidence', 'classification': classification})
        self.store.retain_evidence(cap.journal)
        self.store.record_part(sid, cap.sid, cap.part_index, evidence=True)
        cap.evidence_parts.append({'sessionId': sid, 'partIndex': cap.part_index, 'classification': classification})

    def index_evidence_part(self, cap):
        """Hold the status-only pages of a sealed audio-free part like audio pages.

        Each page must rebuild byte-for-byte from the sealed .source and pass the
        same independent authentication the release proof uses; only then does
        it enter the dedup index. A failure raises: the evidence is already
        sealed, and the copy then reports a custody failure instead of claiming
        pages it cannot prove.
        """
        if not cap.part_status_pages or cap.snapshot is None:
            return
        sid = cap.part_sid or cap.sid
        cap.native_phase = 'source_verify'
        source = self.store.path(sid, '.source')
        records, torn = self.store.records_path(source)
        if torn or not verify_source_pages(records, cap.device_hash, tolerate_gaps=True):
            raise StorageError('Stored status-page source is incomplete; encrypted evidence retained')
        import hashlib
        source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
        additions = []
        for record in records:
            if record.get('kind') == 'sync_page' and record['identity'] in cap.verified_identities:
                page = cap.page_refs.get(record['pageIndex'])
                if page is None or page['identity'] != record['identity']:
                    continue
                entry = {'identity': record['identity'], 'rawHash': record['rawHash'], 'source': sid, 'sourceHash': source_hash}
                cap.native_phase = 'page_authenticate'
                if not cap.index.authenticated(entry, cap.device_hash, cap.generation, expected_page=page):
                    raise StorageError('Stored status pages failed independent source authentication; encrypted evidence retained')
                additions.append((record, entry))
        for record, entry in additions:
            cap.index.add(record['identity'], record['rawHash'], sid, source_hash, persist=False)
            cap.page_refs[record['pageIndex']].update({'source': sid, 'sourceHash': source_hash})
        if additions:
            cap.native_phase = 'index_save'
            cap.index.save()

    def authenticate_stored_part(self, cap, sid, wav, part):
        cap.native_phase = 'wav_verify'
        reopened = self.store.read_audio(sid)
        validate_wav(reopened)
        if reopened != wav:
            raise StorageError('Stored derivative differs from decoded source')
        cap.native_phase = 'source_verify'
        records, torn = self.store.records_path(self.store.path(sid, '.source'))
        # Each accepted page must replay exactly from the source; fragments lost
        # in transit (never accepted as pages) no longer void the whole part.
        if torn or not verify_source_pages(records, cap.device_hash, tolerate_gaps=True):
            raise StorageError('Stored source journal is incomplete; playable audio preserved')
        import hashlib
        source_hash = hashlib.sha256(self.store.path(sid, '.source').read_bytes()).hexdigest()
        additions = []
        for record in records:
            if record.get('kind') == 'sync_page' and record['identity'] in cap.verified_identities:
                entry = {'identity': record['identity'], 'rawHash': record['rawHash'], 'source': sid, 'sourceHash': source_hash}
                page = cap.page_refs[record['pageIndex']]
                cap.native_phase = 'page_authenticate'
                if not cap.index.authenticated(entry, cap.device_hash, cap.generation, expected_page=page):
                    raise StorageError('Stored part failed independent source/WAVE authentication; playable audio preserved')
                additions.append((record, entry))
        if not additions:
            raise StorageError('Stored part has no independently authenticated pages')
        for record, entry in additions:
            cap.index.add(record['identity'], record['rawHash'], sid, source_hash, persist=False)
            cap.page_refs[record['pageIndex']].update({'source': sid, 'sourceHash': source_hash})
        cap.native_phase = 'index_save'
        cap.index.save()
        return part

    def roll_stored_part(self, cap):
        cap.native_phase = 'rotation_budget'
        if cap.parser.pending:
            raise StorageError('Cannot roll a stored source with pending fragments')
        if cap.part_index >= MAX_STORED_PARTS:
            raise StorageError('Stored part-count safety bound reached; encrypted evidence retained')
        self.trace_close_part(cap)
        self.finalize_stored_part(cap)
        cap.part_index += 1
        cap.part_sid = str(uuid.uuid4())  # Root stays user supplied; children never are.
        cap.native_phase = 'part_begin'
        cap.journal = self.store.begin(cap.part_sid)
        cap.decoder = OpusDecoder()
        cap.part_frames = cap.part_gaps = cap.part_source_pages = cap.part_unsupported = cap.part_status_pages = 0
        cap.part_timeline = PartTimeline()
        cap.part_finalized = False
        self.begin_stored_part_records(cap)
        cap.native_phase = 'transfer'

    def preserved_parts(self, cap):
        parts = list(cap.parts)
        sid = cap.part_sid or cap.sid
        if not any(p['sessionId'] == sid for p in parts):
            try:
                recorded = cap.part_timeline.metadata(cap.decoder.duration) if cap.mode == 'stored' else {}
                parts.append({**self.store.inspect_audio(sid), **recorded, 'partIndex': cap.part_index,
                              'frames': cap.part_frames if cap.mode == 'stored' else cap.frames,
                              'gaps': cap.part_gaps if cap.mode == 'stored' else cap.gaps,
                              **({'unsupported': cap.part_unsupported} if cap.mode == 'stored' else {})})
            except Exception:
                pass
        return parts

    def report_capture_failure(self, cap):
        parts = self.preserved_parts(cap)
        self.event('capture_error', {'sessionId': cap.sid,
                   'error': 'Playable audio preserved; custody/integrity verification failed' if parts else cap.failure or 'No decodable audio saved; encrypted journal retained',
                   'complete': False, 'partial': True, 'parts': parts, 'cause': cap.failure,
                   **({'failureReason': dict(cap.failure_reason)} if cap.failure_reason else {})})
        if parts:
            result = {'sessionId': cap.sid, 'mode': cap.mode, 'complete': False,
                      'partial': True, 'parts': parts, 'duration': sum(p['duration'] for p in parts),
                      'frames': sum(p['frames'] for p in parts), 'gaps': cap.gaps,
                      'warning': 'Playable audio preserved; source custody/integrity verification failed',
                      **({'failureReason': dict(cap.failure_reason)} if cap.failure_reason else {})}
            self.event('capture_stopped', result)
            return result

    def finish_stored(self, cap, reason, batch_disabled):
        self.trace_close_part(cap)
        try:
            return self.finish_stored_inner(cap, reason, batch_disabled)
        finally:
            self.note_copy_trace(cap, reason)

    def trace_note(self, cap, now):
        """Count one received notification for the part being copied (never its content)."""
        part = cap.trace_part
        if not part:
            part = cap.trace_part = {'first': now, 'last': now, 'startMs': int(time.time() * 1000), 'notes': 0, 'maxWait': 0.0,
                                     'stalls': 0}
        wait = now - part['last']
        if wait > part['maxWait']:
            part['maxWait'] = wait
        if wait >= 1.0:
            part['stalls'] += 1
        part['last'] = now
        part['notes'] += 1

    def trace_close_part(self, cap):
        # Losses since the previous close belong to this part, including those marked while the
        # previous part was being sealed (the loop was busy: that is when overflows happen).
        part, cap.trace_part = cap.trace_part, {}
        lost, overflows = cap.gaps - cap.trace_marks[0], cap.queue_overflows - cap.trace_marks[1]
        if (not part and not lost and not overflows) or len(cap.trace_parts) >= COPY_TRACE_PARTS:
            return
        cap.trace_marks = (cap.gaps, cap.queue_overflows)
        seconds = part['last'] - part['first'] if part else 0.0
        cap.trace_parts.append({'part': cap.part_index, 'startMs': part.get('startMs', int(time.time() * 1000)), 'seconds': round(seconds, 2),
                                'notes': part.get('notes', 0), 'rate': round(part['notes'] / seconds, 1) if seconds > 0 else None,
                                'lost': lost, 'overflows': overflows,
                                'maxWait': round(part.get('maxWait', 0.0), 2), 'stalls': part.get('stalls', 0)})

    def note_copy_trace(self, cap, reason):
        """Append this copy's per-part transfer trace to .copy-trace.json (last COPY_TRACE_COPIES copies).
        Times, counts and rates only, so a lossy copy shows when losses began (2026-12-16)."""
        try:
            path = self.store.directory / '.copy-trace.json'
            try:
                copies = json.loads(path.read_text())
                copies = copies if isinstance(copies, list) else []
            except Exception:
                copies = []
            copies.append({'at': int(time.time() * 1000), 'reason': reason, 'notes': cap.notifications, 'lost': cap.gaps,
                           'overflows': cap.queue_overflows, 'queueHighWater': cap.queue_high_water,
                           'verificationMs': cap.verification_ms, 'parts': cap.trace_parts})
            path.write_text(json.dumps(copies[-COPY_TRACE_COPIES:]))
        except Exception:
            pass

    def finish_stored_inner(self, cap, reason, batch_disabled):
        snap = cap.snapshot
        if snap is None:
            # No snapshot means no page was accepted into this journal: seal it too.
            try:
                self.retain_audio_free_part(cap)
            except Exception:
                pass  # The journal stays for recovery; the error below still reports.
            raise WorkerError('Stored sync did not receive a validated snapshot; evidence retained')
        # A failed proof after writing a WAVE is not a failed audio save.
        integrity_warning = ''
        if cap.part_frames:
            try:
                self.finalize_stored_part(cap)
            except Exception as error:
                self.set_capture_failure(cap, error)
                if not self.preserved_parts(cap):
                    raise
                integrity_warning = 'Playable audio preserved; source custody/integrity verification failed'
        else:
            # Seal the final audio-free part exactly as a rolled one is sealed.
            # A terminal empty journal following rolled audio is not an audio error.
            if not self.discard_redundant_part(cap):
                self.retain_audio_free_part(cap)
                try:
                    self.index_evidence_part(cap)
                except Exception as error:
                    # Sealed evidence stays; unproved status pages make the copy partial.
                    self.set_capture_failure(cap, error)
        counts = snap.counts()
        coverage = snap.covered() and not snap.unsupported and cap.gaps == 0 and cap.parser_errors == 0 and not cap.failure
        complete = bool(coverage and batch_disabled and reason in ('covered', 'empty'))
        counts['coverageVerified'] = bool(coverage)
        parts = self.attribute_missing(cap, self.preserved_parts(cap))
        result = {'sessionId': cap.sid, 'mode': 'stored', 'duration': sum(p['duration'] for p in parts),
                  'frames': cap.frames, 'gaps': cap.gaps, 'reason': reason, 'parts': parts,
                  'complete': complete, 'partial': not complete, 'batchDisabled': batch_disabled, **counts}
        # The pendant's newest page is the one it is still writing: a copy often
        # ends without it (2026-11-30: the only missing page of every copy). Say
        # so when it is the ONLY shortfall. complete stays False and release
        # proof is unchanged (it stops before that page); the app treats the
        # copy as a successful sync and the next copy reads the page.
        if (not complete and not snap.status['empty'] and snap.status['expected'] > 1 and not snap.unsupported
                and cap.gaps == 0 and cap.parser_errors == 0 and not cap.failure
                and snap.missing_indexes() == [snap.status['newest']]):
            result['openPageOnly'] = snap.status['newest']
        if cap.encryption_enrolled:
            result['encryptionEnrolled'] = True
        if parts:
            # Compatibility only: root bytes describes root, NEVER all parts.
            root_part = next((p for p in parts if p['sessionId'] == cap.sid), None)
            if root_part:
                result.update({'audioFormat': 'wav', 'bytes': root_part['bytes']})
            result['warning'] = integrity_warning or ('' if complete else 'Stored copy is partial; the pendant copy was not released')
        else:
            result['warning'] = 'No verified playable audio; encrypted source journal retained'
            if snap.status['empty']:
                result.update({'empty': True, 'started': False, 'warning': ''})
            elif complete and len(snap.duplicates) == snap.status['expected']:
                result.update({'unchanged': True, 'started': False, 'warning': ''})
            elif complete:
                # Every page is held, but none had audio: the pendant only wrote
                # status pages (firmware logs, battery, sessions) since the last copy.
                result.update({'telemetryOnly': True, 'warning': ''})
        if cap.evidence_parts:
            result['evidenceParts'] = list(cap.evidence_parts)
        if cap.discarded_parts:
            result['discardedParts'] = cap.discarded_parts
        if cap.transport_loss_pages:
            result['transportLossPages'] = len(cap.transport_loss_pages)
        if complete and not snap.status['empty'] and cap.generation and cap.transport_loss_pages:
            # Every page is held locally, but some only by an earlier copy whose
            # source lost Bluetooth fragments. Strict release proof can never
            # accept those, and copying them again would only add duplicates.
            # Copy-only devices (no generation) could never release, so they
            # keep their plain complete result.
            result.update({'complete': False, 'partial': True, 'releaseEligible': False, 'unchanged': False,
                           'warning': 'All pages are saved, but some are held only by earlier copies with Bluetooth transport losses; the pendant copy was not released'})
            self.record_failure_reason(cap, 'fragment_gap', phase='snapshot_verify')
        elif complete and not snap.status['empty'] and cap.generation:
            cap.native_phase = 'snapshot_verify'
            candidate = {'kind': 'sync_complete', 'version': 1, 'generation': cap.generation,
                         'binding': generation_binding(cap.generation), 'deviceHash': cap.device_hash,
                         'snapshot': snap.status, 'pages': [cap.page_refs[i] for i in range(snap.status['oldest'], snap.status['newest'] + 1)]}
            ledger = ReleaseLedger(self.store)
            if ledger.verified(candidate, EncryptedIndex(self.store, self.copy_keyring(fresh=True)), also=cap.restart_namespaces):
                ledger.save(candidate)
            else:
                # Never advertise full integrity if any rolled/prior part has
                # changed, disappeared or failed its independent authentication.
                result.update({'complete': False, 'partial': True, 'coverageVerified': False,
                               'warning': 'Playable audio preserved; full snapshot custody/integrity verification failed'})
                self.record_failure_reason(cap)
        elif not snap.status['empty'] and cap.generation and not cap.failure:
            self.note_absent_oldest(cap, snap)
            self.prove_release_prefix(cap, snap, result)
        self.note_release_check(cap, snap, result)
        if not result['complete']:
            if not cap.failure_reason:
                self.record_failure_reason(cap, reason if reason in ('disconnect', 'idle') else 'incomplete', phase='transfer')
            result['failureReason'] = dict(cap.failure_reason)
        return result

    ABSENT_OLDEST_MISSES = 3

    def absent_key(self, generation, index):
        import hashlib
        g = {k: generation[k] for k in ('deviceId', 'storageInstance', 'factoryResetId')}
        return hashlib.sha256((json.dumps(g, sort_keys=True) + ':' + str(index)).encode()).hexdigest()

    def absent_oldest(self):
        try:
            data = json.loads((self.store.directory / '.absent-oldest.json').read_text())
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def released_through(self, generation):
        """The highest page this PC's own release deleted on this pendant storage, or None."""
        try:
            data = json.loads((self.store.directory / '.released-through.json').read_text())
            value = data.get(self.absent_key(generation, 'released')) if generation else None
            return value if type(value) is int else None
        except Exception:
            return None

    def note_released(self, generation, through):
        try:
            path = self.store.directory / '.released-through.json'
            data = json.loads(path.read_text()) if path.exists() else {}
            key = self.absent_key(generation, 'released')
            data[key] = max(through, data.get(key, -1) if type(data.get(key)) is int else -1)
            path.write_text(json.dumps(dict(list(data.items())[-64:])))
        except Exception:
            pass

    def effective_status(self, status, generation):
        """Storage status with pages this PC already released moved out of range.

        After a release the pendant still reports its old oldest page for a long
        time (it seems to erase flash gradually) but no longer sends the deleted
        pages, so every copy waited for ~19,000 pages that are gone and could
        never complete. The Limitless app likewise tracked the oldest page from
        its own deletion index. Only pages <= our own sent release are skipped.
        """
        released = self.released_through(generation)
        if released is None or status.get('empty') or released < status['oldest']:
            return status
        oldest = released + 1
        if oldest > status['newest']:
            return {**status, 'oldest': oldest, 'expected': 0, 'empty': True}
        return {**status, 'oldest': oldest, 'expected': status['newest'] - oldest + 1}

    def note_absent_oldest(self, cap, snap):
        """Count full reads that skipped the reported oldest page yet delivered the next one.

        Firmware 1.1.20 reports oldest page 0 but has never sent a page 0 (53 full
        reads checked): it holds no recording. Pages arrive in ascending order, so a
        read that delivered oldest+1 without oldest has passed it.
        """
        try:
            st = snap.status
            if not cap.generation or st['empty'] or st['oldest'] in snap.pages or st['oldest'] + 1 not in snap.pages:
                return
            data = {k: v for k, v in self.absent_oldest().items() if isinstance(v, int)}
            key = self.absent_key(cap.generation, st['oldest'])
            data[key] = min(1000, data.get(key, 0) + 1)
            (self.store.directory / '.absent-oldest.json').write_text(json.dumps(dict(list(data.items())[-64:])))
        except Exception:
            pass

    def oldest_never_sent(self, generation, index):
        """True once ABSENT_OLDEST_MISSES full reads passed the reported oldest page without it."""
        try:
            return bool(generation) and self.absent_oldest().get(self.absent_key(generation, index), 0) >= self.ABSENT_OLDEST_MISSES
        except Exception:
            return False

    def note_release_check(self, cap, snap, result):
        """Page numbers only: why this copy did or did not let pendant pages be freed."""
        try:
            st = snap.status
            first = next((i for i in range(st['oldest'], st['newest'] + 1)
                          if i not in cap.page_refs or i not in snap.pages or i in snap.unsupported), None)
            reasons = []
            if first is not None:
                reasons.append('not received' if first not in snap.pages else 'unreadable' if first in snap.unsupported else 'no reference')
            note = {'at': int(time.time() * 1000), 'oldest': st['oldest'], 'newest': st['newest'], 'complete': bool(result.get('complete')),
                    'firstUnproven': first, 'firstUnprovenWhy': reasons[0] if reasons else None,
                    'missing': sorted(i for i in range(st['oldest'], st['newest'] + 1) if i not in snap.pages)[:20],
                    'unsupported': sorted(snap.unsupported)[:20], 'generation': bool(cap.generation), 'failure': bool(cap.failure),
                    'transportLoss': len(cap.transport_loss_pages), 'releasableThrough': result.get('releasableThrough'),
                    'ledgerSaved': ReleaseLedger(self.store).load() is not None,
                    'note': getattr(cap, 'release_note', None)}
            path = self.store.directory / '.last-release-check.json'
            path.write_text(json.dumps(note))
        except Exception:
            pass

    def prove_release_prefix(self, cap, snap, result):
        """Prove the unbroken run of held pages from the oldest page up, after an incomplete copy.

        Each sync streams the whole pendant and Bluetooth drops a page or two
        of ~15,000 almost every time, so a perfect copy (needed to free the
        whole pendant) is rare while the pendant is full. Pages oldest..N, each
        held and proved byte for byte, can still be freed: the release deletes
        only pages <= N, and the first page this copy did not hold, and every
        later one, stays on the pendant for the next sync.
        """
        st = snap.status
        start = st['oldest']
        if start not in snap.pages and start + 1 in snap.pages and self.oldest_never_sent(cap.generation, start):
            start += 1  # the pendant's reported oldest page that it never sends (see note_absent_oldest)
        last = start - 1
        while (last + 1 <= st['newest'] and last + 1 in cap.page_refs and last + 1 in snap.pages
               and last + 1 not in snap.unsupported and last + 1 not in cap.transport_loss_pages):
            last += 1
        if last < start:
            return
        prefix = {**st, 'oldest': start, 'newest': last, 'expected': last - start + 1}
        candidate = {'kind': 'sync_complete', 'version': 1, 'generation': cap.generation,
                     'binding': generation_binding(cap.generation), 'deviceHash': cap.device_hash,
                     'snapshot': prefix, 'pages': [cap.page_refs[i] for i in range(start, last + 1)]}
        try:
            cap.native_phase = 'snapshot_verify'
            ledger = ReleaseLedger(self.store)
            if ledger.verified(candidate, EncryptedIndex(self.store, self.copy_keyring(fresh=True)), also=cap.restart_namespaces):
                ledger.save(candidate)
                result.update({'releasablePages': prefix['expected'], 'releasableThrough': last})
            else:
                cap.release_note = 'prefix proof did not verify'
        except Exception as error:
            cap.release_note = 'prefix proof failed: ' + type(error).__name__  # nothing proved: nothing will be freed

    def on_disconnected(self, client):
        if not self.intentional_disconnect:
            self.loop.call_soon_threadsafe(lambda: asyncio.create_task(self.device_lost(client)))

    async def device_lost(self, client):
        async with self.held('device_lost'):
            if self.client is not client:
                return
            self.event('device_lost', {'error': 'Bluetooth connection lost; the PC stream is interrupted'})
            if self.capture:
                cap = self.capture
                try:
                    await self.stop_capture(reason='disconnect')
                except Exception:
                    self.report_capture_failure(cap)
            self.client = self.tx = self.rx = None
            self.publish_disconnected_encryption()
            # Release the dropped client's Windows GATT session. Left open, it
            # kept Windows "connected" to the pendant (so it stopped advertising)
            # and every later connect from this process collided with it until
            # the app restarted.
            await self.release_client(client)

    async def release_client(self, client):
        try:
            await asyncio.wait_for(client.disconnect(), timeout=10.0)
        except Exception:
            pass

    async def disconnect(self):
        failure = None
        if self.capture:
            try:
                await self.stop_capture(reason='disconnect')
            except Exception as error:
                failure = error
        client = self.client
        self.intentional_disconnect = True
        try:
            if client:
                try:
                    await asyncio.wait_for(client.stop_notify(self.rx), timeout=5.0)
                except Exception:
                    pass
                await asyncio.wait_for(client.disconnect(), timeout=10.0)
        finally:
            self.client = self.tx = self.rx = None
            self.publish_disconnected_encryption()
        if failure:
            raise failure
        return {}

    def publish_disconnected_encryption(self):
        """After a disconnect the key is no longer 'sent on this connection': tell the app (best effort)."""
        try:
            if self.store is not None and self.initialized and self.role != 'transcription':
                self.publish_encryption()
        except Exception:
            pass

    def cancel_transcription(self):
        self.inference_epoch += 1
        if self.cancel_flag:
            self.cancel_flag.set()
        return {}

    async def drain_transcription(self):
        while True:
            task = self.inference
            if task is None:
                return {'idle': True}
            try:
                # Cancelling this RPC must not detach the to_thread native work.
                await asyncio.shield(task)
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
            except Exception:
                pass  # Draining reports only idleness, never native error text.
            # Another transcription may have started while this one completed.
            # No await between this check and return: the idle report is atomic.
            if self.inference is task and task.done():
                return {'idle': True}

    async def model_tier_call(self, method, params):
        import model_tiers
        root = str(self.store.root) if hasattr(self.store, 'root') else str(self.store.directory.parent)
        if method == 'transcription_hardware':
            return await asyncio.to_thread(model_tiers.hardware, root)
        if method == 'cancel_model_install':
            flag = getattr(self, 'install_cancel', None)
            if flag is not None:
                flag.set()
            return {'cancelled': flag is not None}
        kind = params.get('kind')
        if kind not in ('turbo', 'cuda'):
            raise WorkerError('Unknown model download')
        if getattr(self, 'install_task', None) is not None and not self.install_task.done():
            raise WorkerError('A model download is already running')
        cancel = self.install_cancel = threading.Event()
        def progress(done, total):
            def publish():
                self.event('model_install', {'kind': kind, 'done': done, 'total': total})
            if not self.loop.is_closed():
                self.loop.call_soon_threadsafe(publish)
        install = model_tiers.install_turbo if kind == 'turbo' else model_tiers.install_cuda
        self.install_task = asyncio.ensure_future(asyncio.to_thread(install, root, progress, cancel))
        try:
            result = await self.install_task
        except model_tiers.InstallError as error:
            raise WorkerError(str(error)) from None
        except OSError:
            raise WorkerError('The download could not be saved or reached; nothing was installed') from None
        finally:
            self.install_cancel = None
        if kind == 'cuda':
            import audio as audio_module
            audio_module._hardware_cache = None  # probe the GPU again with the new runtime
        return {**result, 'hardware': await asyncio.to_thread(model_tiers.hardware, root)}

    async def transcribe(self, params):
        self.require_initialized()
        if self.inference is not None and not self.inference.done():
            raise WorkerError('Previous local inference is still finishing; please wait before starting another')
        resource_profile = params.get('resourceProfile', 'manual')
        transcription_resources(resource_profile)  # Validate before reading private audio or starting a thread.
        sid = session_id(params.get('sessionId'))
        if self.capture and self.capture.sid == sid:
            raise WorkerError('Stop capture before transcribing this session')
        path = validate_model(params.get('modelPath'))
        language = params.get('language', '')
        audio_path = self.store.path(sid)
        stat = audio_path.stat()
        fingerprint = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)
        data = self.store.read_audio(sid)
        self.inference_epoch += 1
        epoch = self.inference_epoch
        cancel = self.cancel_flag = threading.Event()
        def progress(value):
            def publish():
                if self.inference_epoch == epoch and not cancel.is_set():
                    self.event('transcription', {'sessionId': sid, 'progress': value})
            if not self.loop.is_closed():
                self.loop.call_soon_threadsafe(publish)
        args = (data, str(path), language, cancel, progress)
        engine = transcribe_local
        if params.get('channels') == 'split':
            # PC meeting part: microphone and other apps are separate channels (meeting_audio).
            import functools
            from meeting_audio import transcribe_split
            engine = functools.partial(transcribe_split, transcribe=transcribe_local)
        # Preserve the existing five-argument manual call for callers/mocks.
        if resource_profile == 'background':
            self.inference = asyncio.create_task(asyncio.to_thread(engine, *args, resource_profile='background'))
        else:
            self.inference = asyncio.create_task(asyncio.to_thread(engine, *args))
        task = self.inference
        # Retrieve exceptions even if a cancellation response already detached.
        def retrieve(future):
            if not future.cancelled():
                future.exception()
        task.add_done_callback(retrieve)
        while not task.done():
            if cancel.is_set() or epoch != self.inference_epoch:
                raise TranscriptionCancelled('Transcription cancelled; no partial result was returned')
            await asyncio.sleep(0.05)
        check = audio_path.stat() if audio_path.exists() else None
        if cancel.is_set() or epoch != self.inference_epoch or check is None or self.store.path(sid, '.deleted').exists() or fingerprint != (check.st_dev, check.st_ino, check.st_size, check.st_mtime_ns):
            cancel.set()
            raise TranscriptionCancelled('Transcription cancelled or session deleted; no result was returned')
        return task.result()


def safe_error(error):
    if isinstance(error, (WorkerError, AudioError, StorageError, ProtocolError)):
        return str(error)
    if isinstance(error, FileNotFoundError):
        return 'Required local audio or model file does not exist'
    if isinstance(error, ImportError):
        return 'A required local runtime dependency is unavailable'
    if isinstance(error, PermissionError):
        return 'Private audio storage is not accessible'
    return 'Local operation failed; check the runtime, model files, or Bluetooth connection'


def write_output(message):
    # stderr is deliberately not used for exception content, addresses, keys,
    # audio or transcripts. Each stdout line is one protocol message only.
    sys.stdout.write(json.dumps(message, ensure_ascii=True, separators=(',', ':'), allow_nan=False) + '\n')
    sys.stdout.flush()


async def run_stdio(role='all'):
    loop = asyncio.get_running_loop()
    incoming = queue.Queue(maxsize=128)
    shutdown = asyncio.Event()
    worker = Worker(write_output, role=role)
    if role == 'transcription':
        # NumPy/OpenBLAS can interact with native stdio initialization on Windows.
        # Import on this process's main thread BEFORE any blocking stdin reader
        # starts. No recording, path, or key has been read at this point.
        worker.bootstrap_health = inspect_health(
            role=role,
            progress=lambda name: worker.event('runtime_progress', {'dependency': name}),
            completed=lambda record: worker.event('runtime_dependency', record))
        worker.event('runtime_bootstrap', {'role': role, 'beforeInputReader': True})
    requests = set()
    active_ids = set()

    def reader():
        while True:
            line = sys.stdin.buffer.readline(MAX_LINE + 1)
            if not line:
                incoming.put(None)
                return
            if len(line) > MAX_LINE:
                # The app writes the id first: refuse under it so its call fails now, not at its timeout.
                found = REQUEST_ID_PREFIX.match(line)
                while line and not line.endswith(b'\n'):
                    line = sys.stdin.buffer.readline(MAX_LINE + 1)
                value = ('too_large', found.group(1).decode('ascii') if found else None)
            else:
                value = line
            incoming.put(value)

    async def handle(raw):
        request_id = None
        method = None
        admitted = False
        try:
            if isinstance(raw, tuple):
                request_id = raw[1]
                raise WorkerError('Request is too large')
            request = json.loads(raw)
            if not isinstance(request, dict):
                raise WorkerError('Request must be an object')
            request_id = request.get('id')
            method = request.get('method')
            if not isinstance(request_id, str) or not 1 <= len(request_id) <= 128 or not isinstance(method, str) or not isinstance(request.get('params', {}), dict):
                raise WorkerError('Request requires a string id, method and object params')
            if request_id in active_ids:
                raise WorkerError('Request ID is already active')
            active_ids.add(request_id)
            admitted = True
            result = await worker.dispatch(method, request.get('params', {}))
            write_output({'id': request_id, 'ok': True, 'result': result})
        except asyncio.CancelledError:
            return
        except (json.JSONDecodeError, UnicodeDecodeError):
            write_output({'id': None, 'ok': False, 'error': 'Invalid NDJSON request'})
        except Exception as error:
            write_output({'id': request_id if isinstance(request_id, str) else None, 'ok': False, 'error': safe_error(error)})
        finally:
            if admitted:
                active_ids.discard(request_id)
            if admitted and method == 'shutdown':
                shutdown.set()

    threading.Thread(target=reader, name='ndjson-input', daemon=True).start()
    while not shutdown.is_set():
        try:
            raw = incoming.get_nowait()
        except queue.Empty:
            await asyncio.sleep(0.01)
            continue
        if raw is None:
            # Admit buffered requests, then finalize/fence before awaiting them.
            await asyncio.sleep(0)
            if worker.store:
                try:
                    await worker.dispatch('shutdown', {})
                except Exception:
                    pass
            worker.cancel_transcription()
            await asyncio.gather(*list(requests), return_exceptions=True)
            break
        if len(requests) >= 128:
            write_output({'id': None, 'ok': False, 'error': 'Too many pending requests'})
            continue
        task = asyncio.create_task(handle(raw))
        requests.add(task)
        task.add_done_callback(requests.discard)
    worker.cancel_transcription()
    for task in list(requests):
        task.cancel()
    await asyncio.gather(*list(requests), return_exceptions=True)


def run(role='all'):
    # asyncio.run waits for uninterruptible native model work on executor shutdown.
    # Run/close manually and exit ONLY after journal finalization and stdout flush.
    # This terminates remaining cancelled native inference without plaintext temp.
    event_loop = asyncio.new_event_loop()
    asyncio.set_event_loop(event_loop)
    exit_code = 0
    try:
        event_loop.run_until_complete(run_stdio(role))
    except (KeyboardInterrupt, BrokenPipeError):
        exit_code = 1
    except Exception:
        exit_code = 1
    finally:
        for pending in asyncio.all_tasks(event_loop):
            pending.cancel()
        event_loop.run_until_complete(asyncio.sleep(0))
        event_loop.close()
        try:
            sys.stdout.flush()
        except Exception:
            pass
        os._exit(exit_code)


if __name__ == '__main__':
    run()
