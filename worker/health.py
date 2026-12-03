"""Role-specific runtime health; diagnostics omit raw exceptions, paths and secrets."""
import importlib
import re
import sys

CRYPTO = 'cryptography.hazmat.primitives.ciphers.aead'
DEPENDENCIES = (CRYPTO, 'bleak', 'av', 'numpy', 'ctranslate2', 'faster_whisper')
WINDOWS_BLE = ('bleak.backends.winrt.scanner', 'bleak.backends.winrt.client')


def safe_failure(name, error):
    record = {'name': name, 'ok': False, 'kind': type(error).__name__}
    missing = getattr(error, 'name', None)
    if isinstance(missing, str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.]{0,120}', missing):
        record['missingModule'] = missing
    winerror = getattr(error, 'winerror', None)
    if isinstance(winerror, int):
        record['winerror'] = winerror
    text = str(error).lower()
    if 'dll load failed' in text or 'specified module could not be found' in text or winerror in (126, 127, 193):
        record['category'] = 'native-dll'
    elif isinstance(error, ModuleNotFoundError):
        record['category'] = 'missing-package'
    else:
        record['category'] = 'import-failed'
    return record


def inspect(importer=importlib.import_module, progress=None, completed=None, role='all'):
    if role not in ('all', 'core', 'transcription'):
        raise ValueError('Invalid native process role')
    if role == 'transcription':
        # Fresh process: load NumPy before the other numerical/native libraries,
        # on its main thread. BLE/WinRT is never imported in this process.
        dependencies = (CRYPTO, 'numpy', 'av', 'ctranslate2', 'faster_whisper')
    else:
        dependencies = (CRYPTO, 'bleak') + (WINDOWS_BLE if sys.platform == 'win32' else ()) + ('av',)
        if role == 'all':
            dependencies += ('numpy', 'ctranslate2', 'faster_whisper')
    records = []
    for name in dependencies:
        if progress:
            progress(name)
        try:
            importer(name)
            record = {'name': name, 'ok': True}
        except Exception as error:
            record = safe_failure(name, error)
        records.append(record)
        if completed:
            completed(dict(record))
    available = {record['name']: record['ok'] for record in records}
    crypto = available.get(CRYPTO, False)
    ble = crypto and role != 'transcription' and available.get('bleak', False) and all(available.get(name, True) for name in WINDOWS_BLE)
    capture = ble and available.get('av', False)
    transcription = crypto and role != 'core' and all(available.get(name, False) for name in ('av', 'numpy', 'ctranslate2', 'faster_whisper'))
    return {'capabilities': {'storage': crypto, 'ble': ble, 'capture': capture, 'transcription': transcription},
            'dependencies': records, 'role': role}
