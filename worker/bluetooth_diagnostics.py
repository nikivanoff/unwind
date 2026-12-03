"""Fixed-label Bluetooth diagnostics; never return raw native exception text."""
import re

PHASES = frozenset(('client_creation', 'connect_and_services', 'pairing', 'service_validation', 'notification_setup', 'complete'))
PAIRING_STATUSES = frozenset(('PAIRED', 'NOT_READY_TO_PAIR', 'NOT_PAIRED', 'ALREADY_PAIRED', 'CONNECTION_REJECTED', 'TOO_MANY_CONNECTIONS', 'HARDWARE_FAILURE', 'AUTHENTICATION_TIMEOUT', 'AUTHENTICATION_NOT_ALLOWED', 'AUTHENTICATION_FAILURE', 'NO_SUPPORTED_PROFILES', 'PROTECTION_LEVEL_COULD_NOT_BE_MET', 'ACCESS_DENIED', 'INVALID_CEREMONY_DATA', 'PAIRING_CANCELED', 'OPERATION_ALREADY_IN_PROGRESS', 'REQUIRED_HANDLER_NOT_REGISTERED', 'REJECTED_BY_HANDLER', 'REMOTE_DEVICE_HAS_ASSOCIATION', 'FAILED'))
KINDS = frozenset(('TimeoutError', 'PermissionError', 'OSError', 'ConnectionError', 'BleakError', 'BleakDeviceNotFoundError', 'BleakGATTProtocolError', 'WorkerError', 'ImportError', 'ModuleNotFoundError'))


def classify(error, phase):
    """Inspect bounded cause chains, retaining only known labels and integer codes."""
    result = {'phase': phase if phase in PHASES else 'connect_and_services', 'category': 'bluetooth_error', 'kind': type(error).__name__ if type(error).__name__ in KINDS else 'BluetoothError'}
    current, seen = error, set()
    for _ in range(5):
        if current is None or id(current) in seen:
            break
        seen.add(id(current))
        text = str(current)
        status = re.fullmatch(r'Could not pair with device: ([A-Z_]+)', text)
        if status and status.group(1) in PAIRING_STATUSES:
            result.update(phase='pairing', category='pairing_rejected', pairingStatus=status.group(1))
        elif text == 'Device does not support pairing':
            result.update(phase='pairing', category='pairing_unsupported')
        elif text == 'Failure trying to pair with device!':
            result.update(phase='pairing', category='pairing_failed')
        elif result['category'] == 'bluetooth_error':
            if isinstance(current, TimeoutError):
                result['category'] = 'timeout'
            elif isinstance(current, PermissionError) or text.endswith(': Access Denied'):
                result['category'] = 'access_denied'
            elif type(current).__name__ == 'BleakDeviceNotFoundError':
                result['category'] = 'device_not_found'
            elif text.endswith(': Unreachable') or text == 'disconnected':
                result['category'] = 'unreachable'
            elif type(current).__name__ == 'BleakGATTProtocolError':
                result['category'] = 'gatt_protocol'
            elif type(current).__name__ == 'WorkerError' and result['phase'] in ('service_validation', 'notification_setup'):
                result['category'] = 'validation_failed'
        value = getattr(current, 'winerror', None)
        if value is None:
            value = getattr(current, 'hresult', None)
        if isinstance(value, int) and not isinstance(value, bool) and -(1 << 31) <= value <= (1 << 32) - 1:
            result.setdefault('winerror', value)
            if result['category'] == 'bluetooth_error':
                result['category'] = 'access_denied' if value in (5, -2147024891, 2147942405) else 'native_error'
        current = current.__cause__ if current.__cause__ is not None else current.__context__
    return result


def message(record):
    phase = {'client_creation': 'Bluetooth client creation', 'connect_and_services': 'connection / GATT discovery', 'pairing': 'Windows pairing', 'service_validation': 'Limitless service validation', 'notification_setup': 'audio notification setup', 'complete': 'connection'}.get(record['phase'], 'connection')
    reason = record.get('pairingStatus') or {'timeout': 'timed out', 'access_denied': 'access denied', 'unreachable': 'device unreachable or disconnected', 'device_not_found': 'device no longer found', 'pairing_unsupported': 'Windows reports pairing unavailable', 'pairing_failed': 'pairing operation failed', 'validation_failed': 'required service or notification behavior did not validate', 'gatt_protocol': 'GATT protocol error', 'native_error': 'native Bluetooth error', 'bluetooth_error': 'Bluetooth operation failed'}.get(record['category'], 'operation rejected')
    code = f"; Windows code {record['winerror']}" if 'winerror' in record else ''
    return f'Pendant connection failed at {phase}: {reason}{code}. Copy safe connection diagnostics for details. No device reset or unpair was attempted.'
