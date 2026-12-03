'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {safeBluetoothRecord,scanSummary,safeCaptureRecord,safeStorageRecord}=require('../electron/bluetooth.cjs');
test('Bluetooth diagnostic allowlist omits names, addresses, paths and unknown labels',()=>{
 const input={phase:'pairing',category:'pairing_rejected',kind:'BleakError',pairingStatus:'REMOTE_DEVICE_HAS_ASSOCIATION',winerror:-2147024891,address:'AA:BB:CC:DD:EE:FF',name:'PRIVATE_DEVICE',error:'PRIVATE_KEY /private/audio.wav'};
 assert.deepEqual(safeBluetoothRecord(input),{phase:'pairing',category:'pairing_rejected',kind:'BleakError',pairingStatus:'REMOTE_DEVICE_HAS_ASSOCIATION',winerror:-2147024891});
 assert.equal(safeBluetoothRecord({phase:'PRIVATE_KEY',category:'starting'}),null);
 assert.equal(safeBluetoothRecord({phase:'pairing',category:'PRIVATE_KEY'}),null);
 assert.deepEqual(safeBluetoothRecord({phase:'pairing',category:'pairing_rejected',kind:'PRIVATE_KEY',pairingStatus:'PRIVATE_DEVICE',winerror:'PRIVATE_KEY'}),{phase:'pairing',category:'pairing_rejected'});
});
test('Bluetooth scan diagnostic contains counts only',()=>{
 const report=scanSummary([{address:'PRIVATE_ADDRESS',name:'PRIVATE_DEVICE',compatible:true},{compatible:false}]);
 assert.deepEqual(report,{receivedDevices:2,recognizedCandidates:1,durationSeconds:6});
 assert.equal(JSON.stringify(report).includes('PRIVATE_'),false);
});
test('Bluetooth native numeric codes are bounded',()=>{
 assert.equal(safeBluetoothRecord({phase:'pairing',category:'native_error',winerror:4294967296}).winerror,undefined);
 assert.equal(safeBluetoothRecord({phase:'pairing',category:'native_error',winerror:-2147483649}).winerror,undefined);
});

test('capture diagnostics allow bounded counts only, never raw notifications or identifiers',()=>{assert.deepEqual(safeCaptureRecord({notifications:5,notificationBytes:100,messages:2,parserErrors:1,audioPackets:0,decodeErrors:0,frames:0,seconds:0,gaps:1,sessionId:'PRIVATE_ID',name:'PRIVATE_DEVICE',data:'PRIVATE_AUDIO',key:'PRIVATE_KEY'}),{notifications:5,notificationBytes:100,messages:2,parserErrors:1,audioPackets:0,decodeErrors:0,frames:0,gaps:1,seconds:0});assert.equal(safeCaptureRecord({notifications:-1,frames:'PRIVATE_KEY',seconds:NaN,notificationBytes:2147483648}),null);});

test('stored diagnostics preserve boolean coverage and fixed modes only',()=>{
 assert.deepEqual(safeCaptureRecord({mode:'stored',pages:2,rangePages:2,coverageVerified:true,deviceId:'PRIVATE_DEVICE'}),{pages:2,rangePages:2,coverageVerified:true,mode:'stored'});
 assert.equal(safeCaptureRecord({coverageVerified:1,mode:'PRIVATE_DEVICE'}),null);
});
test('capacity requires all bounded counters and never treats missing status as empty',()=>{
 const status={oldest:0,newest:0,currentSession:7,freePages:100,totalPages:100,address:'PRIVATE_DEVICE'};
 assert.deepEqual(safeStorageRecord(status),{oldest:0,newest:0,currentSession:7,freePages:100,totalPages:100});
 for(const invalid of [{...status,freePages:101},{...status,totalPages:0},{...status,currentSession:undefined},{...status,newest:-1},{...status,freePages:true}])assert.equal(safeStorageRecord(invalid),null);
});
