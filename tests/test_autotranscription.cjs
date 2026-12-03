'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Vault}=require('../electron/core.cjs');
const {AutoTranscription,enrollCapture,enrollPart,hasTranscript}=require('../electron/autotranscription.cjs');
const {upsertPart}=require('../electron/refinements.cjs');
const sid=()=>crypto.randomUUID();
function item(id=sid()){return {id,title:'Stored',source:'pendant',captureMode:'stored',duration:1,bytes:32044,status:'ready',segments:[],userEdited:false};}
function part(s,partIndex=1){return {sessionId:s.id,partIndex,duration:1,bytes:32044,audioFormat:'wav',frames:50,gaps:0};}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function mainHarness(library,vault,native){
 const vm=require('node:vm'),{createRequire}=require('node:module'),filename=path.resolve(__dirname,'../electron/main.cjs'),localRequire=createRequire(filename);
 const electron={app:{isPackaged:false,setAppUserModelId(){},requestSingleInstanceLock(){return true;},on(){},whenReady(){return new Promise(()=>{});},getVersion(){return 'test';}},clipboard:{writeText(){}},dialog:{showMessageBox:async()=>({response:1})}};
 const sandbox={require:n=>n==='electron'?electron:localRequire(n),__dirname:path.dirname(filename),process:{platform:'linux',env:{},arch:process.arch},Buffer,console,setTimeout,clearTimeout,structuredClone};
 const h=vm.runInNewContext(fs.readFileSync(filename,'utf8')+`\n({setup(l,v,n){library=l;vault=v;worker={call:async()=>({})};sttWorker=n;runtime={...runtime,ready:true,capabilities:{storage:true,ble:true,capture:true,transcription:true}};autoTranscription=new AutoTranscription({library:()=>library,hasAudio:s=>vault.hasAudio(s),persist,blocked:autoTranscriptionBlocked,run:s=>beginTranscription(s,true),cancel:cancelInference});},operations,snapshot,applyCapture,beginTranscription,cancelInference,completion(){return inferenceDone;},setCapture(c){capture=c;},queue(){return autoTranscription;},pollingContext,sttPriority})`,sandbox,{filename});
 h.setup(library,vault,native);return h;
}
function store(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-auto-unit-')),vault=new Vault(dir,crypto.randomBytes(32));return {vault,cleanup:()=>fs.rmSync(dir,{recursive:true,force:true})};}
function nativeFixture(){const jobs=[],drain=deferred();let active=0,max=0;return {jobs,drain,get active(){return active;},get max(){return max;},call(method,args){if(method==='cancel_transcription'){jobs.at(-1).reject(new Error('Transcription cancelled'));return Promise.resolve({});}if(method==='drain_transcription')return drain.promise.then(()=>({idle:true}));assert.equal(method,'transcribe');active++;max=Math.max(max,active);const job=deferred();jobs.push({...job,args});return job.promise.finally(()=>{active--;});}};}

test('only new enrolled finalized stored parts are queued; historical/import/live/evidence and completed silence are excluded',()=>{
 const root=item(),child=item(),library={settings:{},sessions:[root,child],tombstones:[]};child.groupId=root.id;
 assert.equal(enrollPart(library,root.id,part(root),()=>true),false);enrollCapture(root);
 assert.equal(enrollPart(library,root.id,part(root),()=>true),true);assert.equal(root.autoTranscription.finalized,true);
 assert.equal(enrollPart(library,root.id,part(root),()=>true),false);
 for(const changes of [{source:'import'},{captureMode:'live'},{evidenceOnly:true},{alreadyCopied:true},{emptyDevice:true},{userEdited:true},{originalTranscript:{segments:[]}},{segments:[{text:'existing'}]},{audioValidationError:'tampered'}]){
   Object.assign(child,item(child.id),changes);delete child.autoTranscription;
   assert.equal(enrollPart(library,root.id,part(child,2),()=>true),false,JSON.stringify(changes));
 }
 assert.equal(hasTranscript({originalTranscript:{segments:[]}}),true);
 delete child.originalTranscript;delete child.audioValidationError;delete child.evidenceOnly;delete child.alreadyCopied;delete child.emptyDevice;Object.assign(child,item(child.id));
 assert.equal(enrollPart(library,root.id,part(child,2),()=>false),false);
 library.tombstones.push(root.id);assert.equal(enrollPart(library,root.id,part(child,2),()=>true),false);
});

test('queue markers are authenticated encrypted metadata; only running markers reset on restart and orphan parts inherit new capture intent',()=>{
 const {vault,cleanup}=store();try{const root=item(),child=item(),old=item(),library={settings:{autoTranscribe:false},sessions:[root,old],tombstones:[]};enrollCapture(root);
 upsertPart(library,root.id,part(root));enrollPart(library,root.id,part(root),()=>true);root.autoTranscription.state='running';
 upsertPart(library,root.id,part(child,2));assert.equal(enrollPart(library,root.id,part(child,2),()=>true),true);
 upsertPart(library,old.id,part(old));assert.equal(enrollPart(library,old.id,part(old),()=>true),false);
 vault.save(library);assert.equal(fs.readFileSync(vault.file).includes(Buffer.from('autoTranscription')),false);
 const restored=vault.load(),q=new AutoTranscription({library:()=>restored,hasAudio:()=>true,persist:()=>vault.save(restored),blocked:()=>'',run:async()=>({state:'done'}),cancel:async()=>{}});q.recover();
 assert.equal(restored.sessions.find(s=>s.id===root.id).autoTranscription.state,'queued');assert.equal(q.snapshot().queued,2);assert.equal(q.snapshot().enabled,false);q.kick();assert.equal(q.timer,null);
 }finally{cleanup();}
});

test('runtime unavailable and opt-out never spin; bounded invalid queue entries skip without inference',async()=>{
 let blocked='Runtime unavailable',timers=0,calls=0;const sessions=Array.from({length:130},()=>({...item(),autoTranscription:{state:'queued',finalized:true},userEdited:true})),library={settings:{},sessions,tombstones:[]};
 const q=new AutoTranscription({library:()=>library,hasAudio:()=>true,persist:()=>{},blocked:()=>blocked,run:async()=>{calls++;},cancel:async()=>{},setTimer:()=>{timers++;return 1;},clearTimer:()=>{}});
 q.kick();assert.equal(timers,0);blocked='';await q.pump();assert.equal(calls,0);assert.equal(sessions.filter(s=>s.autoTranscription.state==='skipped').length,64);assert.equal(timers,1);
 await q.stop();q.kick();assert.equal(timers,1);
});

test('auto first root overlaps stored capture; final apply/upsert cannot replace busy state or erase capture integrity',async()=>{
 const {vault,cleanup}=store();try{const root=item(),library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[root],tombstones:[]};enrollCapture(root);vault.writeAudio(root.id,Buffer.from('fixture'));enrollPart(library,root.id,part(root),()=>true);
 root.captureWarning='Original source warning';root.captureInterrupted=true;root.syncComplete=false;const native=nativeFixture(),h=mainHarness(library,vault,native);h.setCapture({active:true,mode:'stored',sessionId:root.id,autoSyncOrigin:true});
 const running=h.queue().pump();await delay(0);assert.equal(native.jobs.length,1);assert.equal(native.jobs[0].args.resourceProfile,'background');assert.equal(h.snapshot().capture.active,true);assert.equal(h.snapshot().transcription.automatic,true);assert.equal(h.pollingContext().inference,false);
 upsertPart(library,root.id,part(root),true);assert.equal(root.status,'transcribing');h.applyCapture({sessionId:root.id,mode:'stored',parts:[part(root)],frames:50,duration:1,complete:false});assert.equal(root.status,'transcribing');assert.equal(root.syncComplete,false);const warning=root.captureWarning;
 native.jobs[0].resolve({segments:[],duration:1,model:'tiny'});await running;assert.equal(root.status,'interrupted');assert.equal(root.captureWarning,warning);assert.equal(root.syncComplete,false);assert.equal(root.autoTranscription.state,'done');assert.ok(root.originalTranscript);h.queue().kick();assert.equal(native.jobs.length,1);await h.queue().stop();
 }finally{cleanup();}
});

test('manual preemption waits native thread drain even after cancel RPC rejects; canceled auto requeues, manual never overlaps',async()=>{
 const {vault,cleanup}=store();try{const root=item(),manual={...item(),source:'import',captureMode:undefined},library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[root,manual],tombstones:[]};enrollCapture(root);for(const s of library.sessions)vault.writeAudio(s.id,Buffer.from('fixture'));enrollPart(library,root.id,part(root),()=>true);
 const native=nativeFixture(),h=mainHarness(library,vault,native);void h.queue().pump();await delay(0);
 const requested=h.operations.transcribe({sessionId:manual.id});await delay(20);assert.equal(native.jobs.length,1,'Manual must wait beyond early canceled RPC');assert.equal(h.queue().active.sessionId,root.id);
 native.drain.resolve();await requested;assert.equal(native.jobs.length,2);assert.equal(native.jobs[1].args.resourceProfile,undefined);assert.equal(root.autoTranscription.state,'queued');assert.equal(native.max,1);
 native.jobs[1].resolve({segments:[],duration:1,model:'tiny'});await delay(0);await h.queue().stop();
 }finally{cleanup();}
});

test('explicit auto cancel is terminal, optout/suspension requeue safely, user edits and deletions fence queued work',async()=>{
 for(const action of ['user','disabled','suspend','shutdown']){const {vault,cleanup}=store();try{const root=item(),library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[root],tombstones:[]};enrollCapture(root);vault.writeAudio(root.id,Buffer.from('fixture'));enrollPart(library,root.id,part(root),()=>true);const native=nativeFixture(),h=mainHarness(library,vault,native);void h.queue().pump();await delay(0);
 let p;if(action==='user')p=h.operations.cancelTranscription();else if(action==='disabled')p=h.operations.setSettings({autoTranscribe:false});else if(action==='suspend')p=h.queue().suspend();else p=h.queue().stop();await delay(0);native.drain.resolve();await p;
 assert.equal(root.autoTranscription.state,action==='user'?'canceled':'queued');assert.equal(root.originalTranscript,undefined);assert.equal(h.snapshot().transcription.busy,false);await h.queue().stop();
 if(action==='disabled'){await h.operations.updateSession({sessionId:root.id,segments:[]});assert.equal(root.autoTranscription.state,'skipped');assert.equal(root.userEdited,true);}
 await assert.rejects(h.operations.setSettings({autoTranscribe:'true'}),/Invalid automatic transcription/);
 }finally{cleanup();}}
});

test('failure remains terminal with capture warnings, missing audio skipped, priority setter tolerates missing process',async()=>{
 const {vault,cleanup}=store();try{const root=item(),library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[root],tombstones:[]};enrollCapture(root);vault.writeAudio(root.id,Buffer.from('fixture'));enrollPart(library,root.id,part(root),()=>true);root.captureWarning='Custody warning';root.syncComplete=false;const native=nativeFixture(),h=mainHarness(library,vault,native);const p=h.queue().pump();await delay(0);native.jobs[0].reject(new Error('Invalid WAV'));await p;assert.equal(root.autoTranscription.state,'failed');assert.equal(root.captureWarning,'Custody warning');assert.equal(root.syncComplete,false);h.queue().kick();assert.equal(native.jobs.length,1);h.sttPriority({},true);h.sttPriority({child:{pid:-1}},true);
 const missing=item();missing.autoTranscription={state:'queued',finalized:true};library.sessions.push(missing);await h.queue().pump();assert.equal(missing.autoTranscription.state,'skipped');assert.equal(missing.autoTranscription.reason,'missing_audio');await h.queue().stop();
 }finally{cleanup();}
});

test('actual main deletion drains in-flight auto, persists tombstone, removes evidence, and late edit fence prevents overwrite',async()=>{
 const {vault,cleanup}=store();try{const root=item(),library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[root],tombstones:[]};enrollCapture(root);vault.writeAudio(root.id,Buffer.from('fixture'));enrollPart(library,root.id,part(root),()=>true);const native=nativeFixture(),h=mainHarness(library,vault,native);void h.queue().pump();await delay(0);
 const deleting=h.operations.deleteSession({sessionId:root.id});await delay(10);assert.equal(library.sessions.length,1,'Deletion waits actual native drain');native.drain.resolve();await deleting;assert.equal(library.sessions.length,0);assert.ok(library.tombstones.includes(root.id));assert.equal(vault.hasAudio(root.id),false);assert.ok(vault.load().tombstones.includes(root.id));assert.equal(root.originalTranscript,undefined);await h.queue().stop();
 const edited=item(),other={settings:library.settings,sessions:[edited],tombstones:[]};vault.writeAudio(edited.id,Buffer.from('fixture'));enrollCapture(edited);enrollPart(other,edited.id,part(edited),()=>true);const n=nativeFixture(),e=mainHarness(other,vault,n),p=e.queue().pump();await delay(0);edited.userEdited=true;edited.segments=[{start:0,end:1,text:'Authoritative user text'}];n.jobs[0].resolve({segments:[{start:0,end:1,text:'Must not overwrite'}],duration:1,model:'tiny'});await p;assert.equal(edited.segments[0].text,'Authoritative user text');assert.equal(edited.originalTranscript,undefined);assert.equal(edited.autoTranscription.state,'skipped');await e.queue().stop();
 }finally{cleanup();}
});

test('explicit user cancel remains terminal when suspend races the native drain',async()=>{
 const {vault,cleanup}=store();try{const root=item(),library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[root],tombstones:[]};enrollCapture(root);vault.writeAudio(root.id,Buffer.from('fixture'));enrollPart(library,root.id,part(root),()=>true);const native=nativeFixture(),h=mainHarness(library,vault,native);void h.queue().pump();await delay(0);
 const user=h.operations.cancelTranscription(),suspend=h.queue().suspend();await delay(0);assert.equal(h.snapshot().transcription.busy,true);native.drain.resolve();await Promise.all([user,suspend]);assert.equal(root.autoTranscription.state,'canceled');h.queue().resume();assert.equal(h.queue().timer,null);await h.queue().stop();
 }finally{cleanup();}
});
for(const empty of [false,true])test(`explicit manual rerun replaces an unchanged ${empty?'empty':'nonempty'} completed transcript and preserves revisions`,async()=>{
 const {vault,cleanup}=store();try{
  const oldSegments=empty?[]:[{start:0,end:1,text:'Prior machine text'}],oldTime='2026-01-01T00:00:00.000Z';
  const s={...item(),segments:structuredClone(oldSegments),originalTranscript:{segments:structuredClone(oldSegments),model:'old-model',createdAt:oldTime},transcriptionCompletedAt:oldTime,model:'old-model',revisions:[{segments:[],savedAt:oldTime,userEdited:false}],autoTranscription:{state:'done',finalized:true,completedAt:oldTime}};
  const library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[s],tombstones:[]};vault.writeAudio(s.id,Buffer.from('fixture'));
  const native=nativeFixture(),h=mainHarness(library,vault,native),revisions=structuredClone(s.revisions),prior=structuredClone(s.originalTranscript);
  await h.queue().pump();assert.equal(native.jobs.length,0,'Completed transcript must not automatically repeat');
  const state=await h.operations.transcribe({sessionId:s.id}),completion=h.completion();assert.equal(state.transcription.busy,true);assert.equal(state.transcription.automatic,false);assert.equal(native.jobs.length,1);assert.equal(native.jobs[0].args.resourceProfile,undefined);assert.deepEqual(s.originalTranscript,prior,'Previous result remains while rerun is running');
  const replacement=[{start:0,end:1,text:'Explicit fresh machine text'}];native.jobs[0].resolve({segments:replacement,duration:2,model:'fresh-model'});assert.equal((await completion).state,'done');
  assert.deepEqual(s.segments,replacement);assert.deepEqual(s.originalTranscript.segments,replacement);assert.notEqual(s.originalTranscript.segments,s.segments,'Original is a distinct snapshot');assert.equal(s.originalTranscript.model,'fresh-model');assert.notEqual(s.transcriptionCompletedAt,oldTime);assert.equal(s.originalTranscript.createdAt,s.transcriptionCompletedAt);assert.equal(s.model,'fresh-model');assert.equal(s.duration,2);assert.equal(s.userEdited,false);assert.deepEqual(s.revisions,revisions,'v0.1.6 manual reruns do not add or discard revisions');assert.equal(s.autoTranscription.state,'done');assert.equal(s.status,'ready');assert.equal(h.snapshot().transcription.busy,false);assert.deepEqual(vault.load().sessions[0].segments,replacement);
  await h.queue().pump();assert.equal(native.jobs.length,1,'Manual completion must not trigger an automatic repeat');await h.queue().stop();
 }finally{cleanup();}
});

test('manual reruns support legacy transcript markers and can replace prior speech with completed silence',async()=>{
 const oldTime='2026-01-01T00:00:00.000Z';
 for(const previous of [{segments:[{start:0,end:1,text:'Legacy speech'}]},{originalTranscript:{segments:[],model:'old-model'}},{transcriptionCompletedAt:oldTime},{model:'old-model'}]){
  const {vault,cleanup}=store();try{
   const s={...item(),...previous},library={settings:{autoTranscribe:false,modelPath:__dirname,language:''},sessions:[s],tombstones:[]};vault.writeAudio(s.id,Buffer.from('fixture'));const native=nativeFixture(),h=mainHarness(library,vault,native);
   assert.equal(hasTranscript(s),true);await h.operations.transcribe({sessionId:s.id});const completion=h.completion();native.jobs[0].resolve({segments:[],duration:1,model:'tiny'});assert.equal((await completion).state,'done');assert.deepEqual(s.segments,[]);assert.deepEqual(s.originalTranscript.segments,[]);assert.ok(s.transcriptionCompletedAt);assert.equal(s.userEdited,false);await h.queue().stop();
  }finally{cleanup();}
 }
});

test('manual completed rerun never overwrites late transcript mutations, replacement completion markers, or user edits',async()=>{
 const changes=[
  ['original transcript changed in place',s=>{s.originalTranscript.segments[0].text='Later authoritative original';}],
  ['empty original replaced',s=>{s.originalTranscript={segments:[],model:'later-model',createdAt:'2026-02-01T00:00:00.000Z'};}],
  ['completion timestamp changed',s=>{s.transcriptionCompletedAt='2026-02-01T00:00:00.000Z';}],
  ['completion timestamp removed',s=>{delete s.transcriptionCompletedAt;}],
  ['segments changed in place',s=>{s.segments[0].text='Later authoritative text';}],
  ['segments replaced by silence',s=>{s.segments=[];}],
  ['model changed',s=>{s.model='later-model';}],
  ['user edited flag set',s=>{s.userEdited=true;s.segments=[{start:0,end:1,text:'Authoritative user edit'}];}]
 ];
 for(const [label,change] of changes){const {vault,cleanup}=store();try{
  const s={...item(),segments:[{start:0,end:1,text:'Prior machine text'}],originalTranscript:{segments:[{start:0,end:1,text:'Prior original text'}],model:'old-model'},transcriptionCompletedAt:'2026-01-01T00:00:00.000Z',model:'old-model',autoTranscription:{state:'done',finalized:true}},library={settings:{autoTranscribe:false,modelPath:__dirname,language:''},sessions:[s],tombstones:[]};vault.writeAudio(s.id,Buffer.from('fixture'));const native=nativeFixture(),h=mainHarness(library,vault,native);
  await h.operations.transcribe({sessionId:s.id});const completion=h.completion();change(s);const authoritative=JSON.stringify({segments:s.segments,originalTranscript:s.originalTranscript,transcriptionCompletedAt:s.transcriptionCompletedAt,model:s.model,userEdited:s.userEdited});native.jobs[0].resolve({segments:[{start:0,end:1,text:'Must not overwrite'}],duration:99,model:'stale-inference'});
  const outcome=await completion;assert.equal(outcome.state,'skipped',label);assert.equal(outcome.reason,s.userEdited?'edited':'transcript_changed',label);assert.equal(JSON.stringify({segments:s.segments,originalTranscript:s.originalTranscript,transcriptionCompletedAt:s.transcriptionCompletedAt,model:s.model,userEdited:s.userEdited}),authoritative,label);assert.equal(s.duration,1,label);assert.equal(s.autoTranscription.state,'done');assert.equal(h.snapshot().transcription.busy,false);await h.queue().stop();
 }finally{cleanup();}}
});

test('a newly completed transcript arriving during first manual or automatic inference is fenced even when empty',async()=>{
 for(const automatic of [false,true])for(const empty of [false,true]){const {vault,cleanup}=store();try{
  const s=item(),library={settings:{autoTranscribe:true,modelPath:__dirname,language:''},sessions:[s],tombstones:[]};vault.writeAudio(s.id,Buffer.from('fixture'));enrollCapture(s);enrollPart(library,s.id,part(s),()=>true);const native=nativeFixture(),h=mainHarness(library,vault,native);
  let completion;if(automatic)completion=h.queue().pump();else{await h.operations.transcribe({sessionId:s.id});completion=h.completion();}
  await delay(0);const late=empty?[]:[{start:0,end:1,text:'Newly completed authoritative transcript'}];s.segments=structuredClone(late);s.originalTranscript={segments:structuredClone(late),model:'newer-result'};s.transcriptionCompletedAt='2026-02-01T00:00:00.000Z';
  native.jobs[0].resolve({segments:[{start:0,end:1,text:'Stale inference'}],duration:99,model:'stale-model'});await completion;assert.deepEqual(s.segments,late);assert.deepEqual(s.originalTranscript.segments,late);assert.equal(s.originalTranscript.model,'newer-result');assert.equal(s.transcriptionCompletedAt,'2026-02-01T00:00:00.000Z');assert.equal(s.duration,1);
  if(automatic){assert.equal(s.autoTranscription.state,'skipped');assert.equal(s.autoTranscription.reason,'transcript_exists');}await h.queue().stop();
 }finally{cleanup();}}
});

test('user-edited completed transcripts remain a hard manual block and canceled/deleted reruns retain epoch fencing',async()=>{
 for(const action of ['edited','cancel','delete']){const {vault,cleanup}=store();try{
  const s={...item(),segments:[{start:0,end:1,text:'Protected prior transcript'}],originalTranscript:{segments:[],model:'old-model'},transcriptionCompletedAt:'2026-01-01T00:00:00.000Z',userEdited:action==='edited'},library={settings:{autoTranscribe:false,modelPath:__dirname,language:''},sessions:[s],tombstones:[]};vault.writeAudio(s.id,Buffer.from('fixture'));const native=nativeFixture(),h=mainHarness(library,vault,native),prior=JSON.stringify(s.segments),original=JSON.stringify(s.originalTranscript);
  if(action==='edited'){await assert.rejects(h.operations.transcribe({sessionId:s.id}),/protect your edited transcript/);assert.equal(native.jobs.length,0);}
  else{
   // A cancellation acknowledgement may race a successful native completion.
   const call=native.call.bind(native);native.call=(method,args)=>method==='cancel_transcription'?Promise.resolve({}):call(method,args);
   await h.operations.transcribe({sessionId:s.id});const completion=h.completion(),stopping=action==='delete'?h.operations.deleteSession({sessionId:s.id}):h.operations.cancelTranscription();await delay(0);native.jobs[0].resolve({segments:[{start:0,end:1,text:'Canceled result'}],duration:99,model:'canceled-model'});native.drain.resolve();await stopping;assert.equal((await completion).state,'canceled');
   if(action==='delete'){assert.equal(library.sessions.length,0);assert.ok(library.tombstones.includes(s.id));assert.equal(vault.hasAudio(s.id),false);}else{assert.equal(library.sessions.length,1);assert.equal(vault.hasAudio(s.id),true);}
  }
  assert.equal(JSON.stringify(s.segments),prior);assert.equal(JSON.stringify(s.originalTranscript),original);assert.equal(s.transcriptionCompletedAt,'2026-01-01T00:00:00.000Z');await h.queue().stop();
 }finally{cleanup();}}
});
