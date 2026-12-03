'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Vault}=require('../electron/core.cjs');
const {safeCaptureRecord}=require('../electron/bluetooth.cjs');
const {preferredDevice,preferenceStatus,validatedPreferredConnection,rememberPreferred,safeCopyDiagnostics,copyFailure,partRecord,migrateIntegrity,integrityStatus,markInterrupted,repairAudioMetadata,upsertPart,ownAudioComplete,markCoverageShortfall}=require('../electron/refinements.cjs');
const connectedDiagnostic={phase:'complete',category:'connected'};
const rootId=crypto.randomUUID(),childId=crypto.randomUUID();
function session(){return {id:rootId,title:'Stored conversation',createdAt:'2026-01-01',source:'pendant',captureMode:'stored',status:'recording',duration:0,bytes:0,segments:[],userEdited:false};}
function part(sessionId=rootId,partIndex=1,duration=300){return {sessionId,partIndex,duration,bytes:Math.round(duration*32000)+44,frames:15000,gaps:0,audioFormat:'wav'};}

test('preferred requires explicit native validation and exact successful address; false opt-out survives',()=>{
 const settings={};assert.equal(preferredDevice(settings),null);
 assert.equal(rememberPreferred(settings,{address:'OTHER'},'PREFERRED'),false);assert.equal(preferredDevice(settings),null);
 assert.equal(rememberPreferred(settings,{address:'PREFERRED',name:'Limitless'},'PREFERRED',connectedDiagnostic),true);assert.equal(settings.autoConnect,true);
 settings.autoConnect=false;rememberPreferred(settings,{address:'PREFERRED',name:'Limitless'},'PREFERRED',connectedDiagnostic);assert.equal(settings.autoConnect,false);
 assert.equal(preferredDevice({preferredDevice:{address:'PREFERRED'}}),null);
 assert.equal(preferredDevice({preferredDevice:{address:'',validated:true}}),null);
});
test('preferred address and group metadata persist only inside authenticated encrypted library',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-refinements-unit-'));try{
 const vault=new Vault(dir,crypto.randomBytes(32)),library=vault.load();rememberPreferred(library.settings,{address:'PRIVATE_PREFERRED',name:'PRIVATE_NAME'},'PRIVATE_PREFERRED',connectedDiagnostic);library.sessions=[{...session(),groupId:rootId,partIndex:1}];vault.save(library);
 const stored=fs.readFileSync(vault.file);for(const plain of ['PRIVATE_PREFERRED','PRIVATE_NAME','preferredDevice','groupId'])assert.equal(stored.includes(Buffer.from(plain)),false);
 assert.deepEqual(vault.load(),library);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('stored progress is cumulative above ten minutes; live reports retain 600-second bound',()=>{
 assert.equal(safeCaptureRecord({mode:'stored',seconds:1203.4,frames:60170,partIndex:5}).seconds,1203.4);
 assert.equal(safeCaptureRecord({mode:'live',seconds:601}).seconds,undefined);
 assert.equal(safeCaptureRecord({seconds:601}),null);
 assert.equal(safeCaptureRecord({mode:'stored',seconds:Infinity}).seconds,undefined);
});
test('rolling parts stamp each own WAV metadata and first root stays recording while children are playable',()=>{
 const library={sessions:[session()],tombstones:[]};const a=upsertPart(library,rootId,part(),true),b=upsertPart(library,rootId,part(childId,2,19),true);
 assert.equal(a.status,'recording');assert.equal(b.status,'ready');assert.equal(a.duration,300);assert.equal(b.duration,19);assert.equal(a.bytes,9600044);assert.equal(b.bytes,608044);assert.equal(a.groupId,rootId);assert.equal(b.groupId,rootId);
 upsertPart(library,rootId,part(),false);assert.equal(library.sessions.find(s=>s.id===rootId).status,'ready');assert.equal(library.sessions.length,2);
 assert.equal(upsertPart(library,rootId,part(childId,1)),null);assert.equal(partRecord({...part(),partIndex:0}),null);
});
test('authenticated metadata repairs zero-byte false no-audio wording without claiming source completion',()=>{
 const s={...session(),status:'interrupted',syncComplete:false,error:'No decodable audio saved; encrypted journal retained'};migrateIntegrity(s);
 assert.equal(repairAudioMetadata(s,{sessionId:rootId,duration:600,audioFormat:'wav',bytes:19200044}),true);
 assert.equal(s.duration,600);assert.equal(s.bytes,19200044);assert.equal(s.syncComplete,false);assert.equal(s.captureInterrupted,true);assert.equal(s.status,'interrupted');assert.match(s.captureWarning,/Authenticated playable audio/);assert.doesNotMatch(s.captureWarning,/No decodable audio saved/);assert.equal(s.error,'');
});
test('inspection cannot promote invalid WAV, another session, empty audio, or source evidence',()=>{
 const s={...session(),status:'interrupted',syncComplete:false};for(const result of [{sessionId:childId,duration:600,audioFormat:'wav',bytes:19200044},{sessionId:rootId,duration:0,audioFormat:'wav',bytes:44},{sessionId:rootId,duration:600,audioFormat:'source',bytes:19200044}])assert.equal(repairAudioMetadata(s,result),false);
 assert.equal(s.duration,0);assert.equal(s.bytes,0);assert.equal(s.syncComplete,false);
});
test('capture gap and interruption warning survives transcription success, failure, and cancel statuses',()=>{
 const s={...session(),captureMode:undefined,status:'interrupted',error:'Capture was interrupted or packet gaps were detected. Audio may be incomplete.'};migrateIntegrity(s);const warning=s.captureWarning;
 s.status='transcribing';s.error='';s.status=integrityStatus(s);assert.equal(s.status,'interrupted');assert.equal(s.captureWarning,warning);
 s.status='error';s.error='Local transcription failed';assert.equal(s.captureWarning,warning);s.status=integrityStatus(s);s.error='Transcription canceled.';assert.equal(s.captureWarning,warning);
 markInterrupted(s,'Source verification failed.');repairAudioMetadata(s,{sessionId:rootId,duration:19,audioFormat:'wav',bytes:608044});assert.equal(s.captureWarning,'Source verification failed.');
});

test('restoring part metadata never replaces an existing source-integrity warning with a generic gap warning',()=>{
 const root={...session(),status:'interrupted',captureInterrupted:true,syncComplete:false,captureWarning:'Stored copy is incomplete. Source custody could not be verified.'};
 const library={sessions:[root],tombstones:[]};upsertPart(library,rootId,{...part(),gaps:1});
 assert.equal(root.captureWarning,'Stored copy is incomplete. Source custody could not be verified.');assert.equal(root.syncComplete,false);assert.equal(root.status,'interrupted');
});

test('an audio-free automatic group header survives with playable children, without inventing audio or interruption on restart',()=>{
 const {automaticEvidenceOnly}=require('../electron/refinements.cjs');
 const parent={...session(),autoSyncOrigin:true,status:'ready',syncComplete:true,groupEvidence:true,evidenceOnly:true,error:'Playable audio is stored in linked parts. This entry retains transfer evidence only.'};
 const library={sessions:[parent],tombstones:[],settings:{}};
 const child=upsertPart(library,rootId,part(childId,2,19));child.syncComplete=true;
 const available=sid=>sid===childId;
 assert.deepEqual(automaticEvidenceOnly(library.sessions,available),[]);
 assert.deepEqual(automaticEvidenceOnly([parent],()=>false),[parent]);
 assert.deepEqual(automaticEvidenceOnly([{...parent,autoSyncOrigin:false}],()=>false),[]);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-evidence-group-'));try{
  const vault=new Vault(dir,crypto.randomBytes(32));vault.save(library);const restored=vault.load();
  const restoredRoot=restored.sessions.find(s=>s.id===rootId);migrateIntegrity(restoredRoot);
  upsertPart(restored,rootId,part(childId,2,19));
  assert.equal(restoredRoot.duration,0);assert.equal(restoredRoot.bytes,0);assert.equal(restoredRoot.syncComplete,true);assert.equal(restoredRoot.captureInterrupted,undefined);
  assert.equal(restored.sessions.find(s=>s.id===childId).syncComplete,true);assert.equal(restored.sessions.find(s=>s.id===childId).status,'ready');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('legacy first launch has no inferred preferred pendant; invalid preference differs from missing',()=>{
 const legacy={modelPath:'',autoSync:true};assert.equal(preferenceStatus(legacy),'missing');assert.equal(preferredDevice(legacy),null);
 for(const preferredDevice of [null,{address:'PRIVATE'},{address:'',validated:true},{address:'PRIVATE',validated:false}])assert.equal(preferenceStatus({preferredDevice}),'invalid');
 assert.equal(preferenceStatus({preferredDevice:{address:'EXACT',validated:true}}),'validated');
});
test('neither advertisements nor incomplete connected diagnostics can save or replace a preference',()=>{
 const settings={preferredDevice:{address:'EXACT',name:'saved',validated:true},autoConnect:false},before=structuredClone(settings);
 for(const [result,address,diagnostic] of [[{address:'EXACT'},'EXACT',null],[{address:'EXACT'},'EXACT',{phase:'service_validation',category:'connected'}],[{address:'EXACT'},'EXACT',{phase:'complete',category:'validation_failed'}],[{address:'OTHER'},'EXACT',connectedDiagnostic],[{address:'EXACT '},'EXACT',connectedDiagnostic]]){
  assert.equal(validatedPreferredConnection(result,address,diagnostic),false);assert.equal(rememberPreferred(settings,result,address,diagnostic),false);assert.deepEqual(settings,before);
 }
 assert.equal(rememberPreferred(settings,{address:'EXACT',name:'new'},'EXACT',connectedDiagnostic),true);assert.equal(settings.autoConnect,false);
});
test('copy diagnostics retain bounded counters, booleans and finite outcomes without raw data',()=>{
 const privateData={address:'PRIVATE_ADDRESS',sessionId:rootId,path:'/PRIVATE_PATH/audio.wav',payload:'PRIVATE_PAYLOAD',audio:'PRIVATE_AUDIO',error:'PRIVATE_ERROR',cause:'PRIVATE_CAUSE',warning:'PRIVATE_WARNING',name:'PRIVATE_NAME'};
 const report=safeCopyDiagnostics({...privateData,mode:'stored',seconds:301,frames:15050,phase:'source_validation',category:'source_auth_failed',complete:false,partial:true,coverageVerified:false,reason:'idle',parts:[{...privateData}],missingPages:3,decodeErrors:1});
 assert.deepEqual(report,{frames:15050,decodeErrors:1,missingPages:3,seconds:301,coverageVerified:false,mode:'stored',phase:'source_validation',category:'source_auth_failed',complete:false,partial:true,stopReason:'idle',finalizedParts:1});
 const text=JSON.stringify(report);assert.doesNotMatch(text,/PRIVATE|audio.wav/);assert.equal(text.includes(rootId),false);
 assert.equal(safeCopyDiagnostics({...privateData,phase:'PRIVATE_PHASE',category:'PRIVATE_CATEGORY',reason:'PRIVATE_REASON',frames:Infinity,seconds:NaN,missingPages:-1}),null);
});
test('safe polling failure prefers typed native cause and preserves source integrity over a generic partial result',()=>{
 const failure=copyFailure({phase:'source_validation',category:'source_auth_failed',message:'PRIVATE_ADDRESS /PRIVATE/audio.wav',diagnostics:{mode:'stored',seconds:301,missingPages:0,coverageVerified:false}});
 assert.equal(failure.category,'source_auth_failed');assert.equal(failure.phase,'source_validation');assert.match(failure.reason,/source integrity/);assert.match(failure.action,/do not free/);assert.doesNotMatch(JSON.stringify(failure),/PRIVATE/);
 assert.equal(copyFailure({warning:'Playable audio preserved; custody/integrity verification failed',complete:false}).category,'source_auth_failed');
 assert.equal(copyFailure({missingPages:1,complete:false}).category,'missing_pages');assert.equal(copyFailure({decodeErrors:1,gaps:1}).category,'decode_error');
 assert.equal(copyFailure(Error('get device status timed out. PRIVATE'), 'status').category,'status_timeout');
 assert.equal(copyFailure(Error('PRIVATE /PRIVATE/audio.wav')).category,'native_error');
 assert.equal(copyFailure({phase:'PRIVATE',category:'PRIVATE',reason:'PRIVATE',action:'PRIVATE'},'PRIVATE').phase,'check');
});

// Run the actual main-process controller with only Electron/native I/O replaced.
// This catches startup/IPC preference regressions that a helper-only test cannot.
function mainHarness(library={settings:{},sessions:[],tombstones:[]},vault=null){
 const vm=require('node:vm'),{createRequire}=require('node:module');const filename=path.resolve(__dirname,'../electron/main.cjs'),localRequire=createRequire(filename);let report='';
 const electron={app:{isPackaged:false,setAppUserModelId(){},requestSingleInstanceLock(){return true;},on(){},whenReady(){return new Promise(()=>{});},getVersion(){return 'test';}},clipboard:{writeText(text){report=text;}}};
 const sandbox={require:name=>name==='electron'?electron:localRequire(name),__dirname:path.dirname(filename),process:{platform:'linux',env:{},arch:process.arch},Buffer,console,setTimeout,clearTimeout,structuredClone};
 const controller=vm.runInNewContext(fs.readFileSync(filename,'utf8')+`\n({setup(value,native,store){library=value;worker=native;vault=store;runtime={...runtime,ready:true,capabilities:{storage:true,ble:true,capture:true}};},reconnect:startupReconnect,operations,snapshot,diagnostic(value){bluetooth.lastConnection=value;},getDevice(){return device;},setPolling(value){polling=value;},suppress(){reconnectSuppressed=true;}})`,sandbox,{filename});
 controller.setup(library,null,vault);return {...controller,clipboard:()=>report};
}
test('actual main startup explains legacy missing preference without scanning or pairing',async()=>{
 const controller=mainHarness(),calls=[];controller.setup({settings:{},sessions:[],tombstones:[]},{call:async method=>{calls.push(method);return {};}},null);
 assert.equal(await controller.reconnect(),false);assert.deepEqual(calls,[]);assert.equal(controller.getDevice().autoConnectReason,'no_preference');assert.match(controller.getDevice().autoConnectSummary,/No preferred pendant is saved yet/);assert.equal(controller.snapshot().settings.preferredDeviceStatus,'missing');
});
test('actual main remembers manual validated connection durably and reconnects only that exact device after reload',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-main-preference-'));try{
  const key=crypto.randomBytes(32),vault=new Vault(dir,key),library=vault.load();library.settings.autoSync=false;const controller=mainHarness(library,vault),calls=[];
  const native={call:async(method,args)=>{calls.push([method,args]);if(method==='connect'){controller.diagnostic(connectedDiagnostic);return {address:args.address,name:'PRIVATE_NAME'};}if(method==='get_device_status')return {oldest:0,newest:0,currentSession:0,freePages:100,totalPages:100};return {};}};
  controller.setup(library,native,vault);await controller.operations.connect({address:'EXACT_PRIVATE'});
  assert.equal(vault.load().settings.preferredDevice.address,'EXACT_PRIVATE');assert.equal(fs.readFileSync(vault.file).includes(Buffer.from('EXACT_PRIVATE')),false);assert.equal(controller.snapshot().settings.preferredDevice,undefined);
  const restored=new Vault(dir,key).load(),reopened=mainHarness(restored,vault),reconnectCalls=[];
  const reconnectNative={call:async(method,args)=>{reconnectCalls.push([method,args]);if(method==='scan')return {devices:[{address:'OTHER_PRIVATE',compatible:true},{address:'EXACT_PRIVATE',compatible:true}]};if(method==='connect'){reopened.diagnostic(connectedDiagnostic);return {address:args.address};}if(method==='get_device_status')return {oldest:0,newest:0,currentSession:0,freePages:100,totalPages:100};return {};}};
  reopened.setup(restored,reconnectNative,vault);assert.equal(await reopened.reconnect(),true);assert.deepEqual(reconnectCalls.filter(([method])=>method==='connect').map(([,args])=>args.address),['EXACT_PRIVATE']);assert.ok(reconnectCalls.every(([method])=>['scan','connect','sync_clock','get_device_status'].includes(method)));assert.deepEqual(reconnectCalls.map(([method])=>method).filter(m=>m!=='scan'),['connect','sync_clock','get_device_status'],'the clock is set once, right after connecting');assert.deepEqual(calls.map(([method])=>method),['connect','sync_clock','get_device_status']);
  await reopened.operations.copyRuntimeDiagnostics();assert.doesNotMatch(reopened.clipboard(),/EXACT_PRIVATE|OTHER_PRIVATE|PRIVATE_NAME/);assert.equal(JSON.parse(reopened.clipboard()).bluetooth.reconnect.preferenceStatus,'validated');
  await reopened.operations.disconnect();const before=reconnectCalls.length;assert.equal(await reopened.reconnect(true),false);assert.equal(reconnectCalls.length,before);assert.equal(reopened.getDevice().autoConnectReason,'manual_disconnect');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('actual main quiet absence never substitutes another pendant or saves a failed preference',async()=>{
 const library={settings:{preferredDevice:{address:'EXACT_PRIVATE',validated:true}},sessions:[],tombstones:[]},controller=mainHarness(library),calls=[];
 controller.setup(library,{call:async(method)=>{calls.push(method);return {devices:[{address:'OTHER_PRIVATE',compatible:true},{address:'EXACT_PRIVATE',compatible:false}]};}},null);
 assert.equal(await controller.reconnect(),false);assert.deepEqual(calls,['scan']);assert.equal(controller.getDevice().error,'');assert.equal(controller.getDevice().autoConnectReason,'absent');assert.equal(library.settings.preferredDevice.address,'EXACT_PRIVATE');
 const invalid=mainHarness(),failedCalls=[];invalid.setup({settings:{},sessions:[],tombstones:[]},{call:async(method,args)=>{failedCalls.push(method);return {address:args?.address};}},null);
 await assert.rejects(invalid.operations.connect({address:'EXACT_PRIVATE'}),/No preference was saved/);assert.equal(invalid.snapshot().settings.hasPreferredDevice,false);assert.deepEqual(failedCalls,['connect','disconnect']);
});

test('native failureReason and queue/verification counters survive safely with exact finite phase',()=>{
 const report=safeCopyDiagnostics({mode:'stored',failureReason:{phase:'page_authenticate',category:'source_wav_mismatch',partIndex:2,address:'PRIVATE_ADDRESS',message:'PRIVATE'},queueOverflows:3,queueHighWater:1024,verificationMs:4300,rawHash:'PRIVATE_HASH'});
 assert.deepEqual(report,{mode:'stored',queueOverflows:3,queueHighWater:1024,verificationMs:4300,failureReason:{phase:'page_authenticate',category:'source_wav_mismatch',partIndex:2}});assert.doesNotMatch(JSON.stringify(report),/PRIVATE/);
 const failure=copyFailure({...report,warning:'PRIVATE_GENERIC',complete:false});assert.equal(failure.phase,'page_authenticate');assert.equal(failure.category,'source_auth_failed');assert.equal(failure.diagnostics.queueOverflows,3);
 assert.equal(copyFailure({failureReason:{phase:'wav_verify',category:'source_wav_mismatch',partIndex:1}}).category,'wav_validation_failed');
 assert.equal(copyFailure({failureReason:{phase:'transfer',category:'idle'},missingPages:5,complete:false}).category,'missing_pages');
 assert.equal(copyFailure({failureReason:{phase:'transfer',category:'queue_overflow'},queueOverflows:1}).category,'queue_overflow');
 assert.equal(safeCopyDiagnostics({failureReason:{phase:'PRIVATE',category:'source_custody'},queueOverflows:Infinity,verificationMs:-1}),null);
});
test('a part checked complete during a short run stays ready until real damage is found',()=>{
 const s={...session(),id:childId,status:'ready',groupId:rootId,partIndex:2,audioFormat:'wav',duration:300,bytes:9600044,gaps:0};
 assert.equal(ownAudioComplete(s,()=>true),true);assert.equal(ownAudioComplete(s,()=>false),false,'no saved audio');
 for(const bad of [{gaps:1},{captureInterrupted:true},{audioValidationError:'x'},{evidenceOnly:true},{duration:0},{captureMode:'live'}])assert.equal(ownAudioComplete({...s,...bad},()=>true),false,JSON.stringify(bad));
 markCoverageShortfall(s,'Copied 5 of 9 stored pages; 4 were not received');
 assert.equal(s.syncComplete,false);assert.equal(s.partComplete,true);assert.equal(integrityStatus(s),'ready');
 migrateIntegrity(s,()=>true);assert.equal(s.captureInterrupted,false,'startup migration keeps it ready');assert.equal(integrityStatus(s),'ready');
 markInterrupted(s,'Saved audio could not be authenticated.');
 assert.equal(s.partComplete,undefined);assert.equal(s.status,'interrupted');assert.equal(integrityStatus(s),'interrupted');
 const plain={...session(),status:'ready',syncComplete:false};assert.equal(integrityStatus(plain),'interrupted','an unchecked incomplete copy is still interrupted');
});

test('a paired pendant that does not advertise (Windows holds it connected) is tried directly, at most every 6 minutes',async()=>{
 const library={settings:{preferredDevice:{address:'EXACT_PRIVATE',validated:true,name:'Pendant'}},sessions:[],tombstones:[]},controller=mainHarness(library),calls=[];
 controller.setup(library,{call:async(method,args)=>{calls.push([method,args]);if(method==='scan')return {devices:[]};if(method==='connect')throw new Error('not reachable');return {};}},null);
 assert.equal(await controller.reconnect(),false);
 assert.deepEqual(calls.map(([m])=>m),['scan','connect']);
 assert.deepEqual(JSON.parse(JSON.stringify(calls[1][1])),{address:'EXACT_PRIVATE',preferred:true});
 assert.equal(controller.getDevice().autoConnectReason,'absent');
});
