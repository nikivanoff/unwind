'use strict';
const phases=new Set(['client_creation','connect_and_services','pairing','service_validation','notification_setup','complete']);
const categories=new Set(['bluetooth_error','pairing_rejected','pairing_unsupported','pairing_failed','timeout','access_denied','device_not_found','unreachable','gatt_protocol','validation_failed','native_error','process_timeout','connected','starting']);
const kinds=new Set(['TimeoutError','PermissionError','OSError','ConnectionError','BleakError','BleakDeviceNotFoundError','BleakGATTProtocolError','WorkerError','ImportError','ModuleNotFoundError','BluetoothError']);
const statuses=new Set(['PAIRED','NOT_READY_TO_PAIR','NOT_PAIRED','ALREADY_PAIRED','CONNECTION_REJECTED','TOO_MANY_CONNECTIONS','HARDWARE_FAILURE','AUTHENTICATION_TIMEOUT','AUTHENTICATION_NOT_ALLOWED','AUTHENTICATION_FAILURE','NO_SUPPORTED_PROFILES','PROTECTION_LEVEL_COULD_NOT_BE_MET','ACCESS_DENIED','INVALID_CEREMONY_DATA','PAIRING_CANCELED','OPERATION_ALREADY_IN_PROGRESS','REQUIRED_HANDLER_NOT_REGISTERED','REJECTED_BY_HANDLER','REMOTE_DEVICE_HAS_ASSOCIATION','FAILED']);
function safeBluetoothRecord(value){
 if(!value||typeof value!=='object'||!phases.has(value.phase)||!categories.has(value.category))return null;
 const result={phase:value.phase,category:value.category};
 if(kinds.has(value.kind))result.kind=value.kind;
 if(statuses.has(value.pairingStatus))result.pairingStatus=value.pairingStatus;
 if(Number.isInteger(value.winerror)&&value.winerror>=-2147483648&&value.winerror<=4294967295)result.winerror=value.winerror;
 return result;
}
function scanSummary(rows){
 const devices=Array.isArray(rows)?rows:[];
 return {receivedDevices:devices.length,recognizedCandidates:devices.filter(d=>d?.compatible===true).length,durationSeconds:6};
}
function safeCaptureRecord(value){
 if(!value||typeof value!=='object')return null;
 const result={};
 for(const field of ['notifications','notificationBytes','messages','parserErrors','audioPackets','decodeErrors','frames','gaps','pages','copiedPages','duplicatePages','rangePages','missingPages','unsupportedPages','unreadablePages','statusOnlyPages','encryptedPages','telemetryPages','missingAfterLastPage']){
  if(Number.isInteger(value[field])&&value[field]>=0&&value[field]<=2147483647)result[field]=value[field];
 }
 if(Number.isFinite(value.seconds)&&value.seconds>=0&&value.seconds<=(value.mode==='stored'?Number.MAX_SAFE_INTEGER:600))result.seconds=value.seconds;
 if(Number.isInteger(value.partIndex)&&value.partIndex>=1&&value.partIndex<=1000000)result.partIndex=value.partIndex;
 if(typeof value.coverageVerified==='boolean')result.coverageVerified=value.coverageVerified;
 if(value.mode==='stored'||value.mode==='live')result.mode=value.mode;
 return Object.keys(result).length?result:null;
}
function safeStorageRecord(value){
 if(!value||typeof value!=='object')return null;
 const result={};
 for(const field of ['oldest','newest','currentSession','freePages','totalPages']){
  if(!Number.isInteger(value[field])||value[field]<0||value[field]>4294967295)return null;
  result[field]=value[field];
 }
 if(result.totalPages===0||result.freePages>result.totalPages)return null;
 if(Number.isInteger(value.ledBrightness)&&value.ledBrightness>=0&&value.ledBrightness<=100)result.ledBrightness=value.ledBrightness;
 return result;
}
module.exports={safeBluetoothRecord,scanSummary,safeCaptureRecord,safeStorageRecord};
