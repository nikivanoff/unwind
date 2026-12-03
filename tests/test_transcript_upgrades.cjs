'use strict';
// Re-transcription with a better model: user-triggered, low priority, never over edits.
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Vault}=require('../electron/core.cjs');
const {AutoTranscription,enrollUpgrade,upgradeIneligible}=require('../electron/autotranscription.cjs');
const sid=()=>crypto.randomUUID();
function item(id=sid()){return {id,title:'Stored',source:'pendant',captureMode:'stored',duration:1,bytes:32044,status:'ready',segments:[],userEdited:false};}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function mainHarness(library,vault,native){
 const vm=require('node:vm'),{createRequire}=require('node:module'),filename=path.resolve(__dirname,'../electron/main.cjs'),localRequire=createRequire(filename);
 const electron={app:{isPackaged:false,setAppUserModelId(){},requestSingleInstanceLock(){return true;},on(){},whenReady(){return new Promise(()=>{});},getVersion(){return 'test';}},clipboard:{writeText(){}},dialog:{showMessageBox:async()=>({response:1})}};
 const sandbox={require:n=>n==='electron'?electron:localRequire(n),__dirname:path.dirname(filename),process:{platform:'linux',env:{},arch:process.arch},Buffer,console,setTimeout,clearTimeout,structuredClone};
 // The same queue wiring as the real app (run passes the re-transcription flag).
 const h=vm.runInNewContext(fs.readFileSync(filename,'utf8')+`\n({setup(l,v,n){library=l;vault=v;worker={call:async()=>({})};sttWorker=n;runtime={...runtime,ready:true,capabilities:{storage:true,ble:true,capture:true,transcription:true}};autoTranscription=new AutoTranscription({library:()=>library,hasAudio:s=>vault.hasAudio(s),persist,blocked:autoTranscriptionBlocked,run:s=>beginTranscription(s,true,s.autoTranscription?.upgrade===true),cancel:cancelInference});},operations,snapshot,queue(){return autoTranscription;}})`,sandbox,{filename});
 h.setup(library,vault,native);return h;
}
function store(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-upgrade-unit-')),vault=new Vault(dir,crypto.randomBytes(32));return {vault,cleanup:()=>fs.rmSync(dir,{recursive:true,force:true})};}
function nativeFixture(){const jobs=[];return {jobs,call(method,args){if(method==='cancel_transcription'){jobs.at(-1)?.reject(new Error('Transcription cancelled'));return Promise.resolve({});}if(method==='drain_transcription')return Promise.resolve({idle:true});assert.equal(method,'transcribe');const job=deferred();jobs.push({...job,args});return job.promise;}};}
// A "large" model folder: model.bin of 500 MB or more (sparse, nothing is written).
function bigModel(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-model-')),model=path.join(dir,'large-v3-turbo');fs.mkdirSync(model);const fd=fs.openSync(path.join(model,'model.bin'),'w');fs.ftruncateSync(fd,600_000_000);fs.closeSync(fd);return {model,cleanup:()=>fs.rmSync(dir,{recursive:true,force:true})};}
const transcribed=(extra={})=>({...item(),segments:[{start:0,end:1,text:'Tiny guess'}],originalTranscript:{segments:[{start:0,end:1,text:'Tiny guess'}],model:'tiny'},transcriptionCompletedAt:'2026-11-01T00:00:00.000Z',model:'tiny',...extra});

test('only unedited recordings with audio and a transcript from another model can be re-transcribed',()=>{
 const library={settings:{},sessions:[],tombstones:[]},ok=transcribed();
 assert.equal(upgradeIneligible(ok,library,()=>true,'large-v3-turbo'),'');
 assert.equal(upgradeIneligible(transcribed({userEdited:true}),library,()=>true,'large-v3-turbo'),'edited');
 assert.equal(upgradeIneligible(item(),library,()=>true,'large-v3-turbo'),'no_transcript');
 assert.equal(upgradeIneligible(transcribed({model:'large-v3-turbo'}),library,()=>true,'large-v3-turbo'),'already_current');
 assert.equal(upgradeIneligible(ok,library,()=>false,'large-v3-turbo'),'missing_audio');
 assert.equal(upgradeIneligible(transcribed({evidenceOnly:true}),library,()=>true,'large-v3-turbo'),'evidence_only');
 const gone=transcribed();library.tombstones.push(gone.id);assert.equal(upgradeIneligible(gone,library,()=>true,'large-v3-turbo'),'deleted');
 const running=transcribed({autoTranscription:{state:'running',finalized:true}});
 assert.equal(enrollUpgrade(library,running,()=>true,'large-v3-turbo','b1'),false,'a running job is never re-enrolled');
 assert.equal(enrollUpgrade(library,ok,()=>true,'large-v3-turbo','b1'),true);
 assert.deepEqual([ok.autoTranscription.state,ok.autoTranscription.upgrade,ok.autoTranscription.previousModel,ok.autoTranscription.batch],['queued',true,'tiny','b1']);
});

test('new parts go before re-transcriptions, which run even with automatic transcription off, and can be canceled',async()=>{
 const fresh=item(),old=transcribed(),library={settings:{autoTranscribe:false},sessions:[old,fresh],tombstones:[]};
 fresh.autoTranscription={state:'queued',finalized:true,enrolledAt:'x'};
 enrollUpgrade(library,old,()=>true,'large-v3-turbo','b1');
 const ran=[];const q=new AutoTranscription({library:()=>library,hasAudio:()=>true,persist(){},blocked:()=>'',run:async s=>{ran.push(s.id);return {state:'done'};},cancel:async()=>{}});
 await q.pump();
 assert.deepEqual(ran,[old.id],'auto off: only the requested re-transcription runs');
 library.settings.autoTranscribe=true;old.autoTranscription.state='queued';ran.length=0;
 await q.pump();await q.pump();
 assert.deepEqual(ran,[fresh.id,old.id],'new parts first');
 const another=transcribed();library.sessions.push(another);enrollUpgrade(library,another,()=>true,'large-v3-turbo','b2');
 assert.equal(q.snapshot().upgrade.queued,1);
 await q.cancelUpgrades();
 assert.equal(another.autoTranscription.state,'canceled');
 const {batch,...counts}=q.snapshot().upgrade;
 assert.equal(batch,'b2');assert.deepEqual(counts,{total:1,queued:0,done:0,skipped:0,failed:0,canceled:1});
 q.stopped=true;
});

test('a re-transcription replaces the machine transcript, keeps the previous one, and never touches edits made meanwhile',async()=>{
 const {model,cleanup:dropModel}=bigModel();
 try{for(const editDuringRun of [false,true]){const {vault,cleanup}=store();try{
  const s=transcribed(),library={settings:{autoTranscribe:true,modelPath:model,language:''},sessions:[s],tombstones:[]};vault.writeAudio(s.id,Buffer.from('fixture'));
  const native=nativeFixture(),h=mainHarness(library,vault,native);
  assert.equal(h.snapshot().settings.betterModel,'large-v3-turbo');
  await h.operations.upgradeTranscripts({sessionId:s.id});
  assert.equal(s.autoTranscription.upgrade,true);
  for(let i=0;i<200&&!native.jobs.length;i++)await delay(5);
  assert.equal(native.jobs.length,1,'the queue started the re-transcription');
  assert.equal(native.jobs[0].args.resourceProfile,'background');
  if(editDuringRun){s.userEdited=true;s.segments=[{start:0,end:1,text:'My own words'}];}
  native.jobs[0].resolve({segments:[{start:0,end:1,text:'Better words'}],duration:1,model:'large-v3-turbo'});
  for(let i=0;i<200&&s.autoTranscription.state==='running';i++)await delay(5);
  if(editDuringRun){assert.equal(s.segments[0].text,'My own words');assert.equal(s.model,'tiny');assert.equal(s.previousTranscript,undefined);assert.equal(s.autoTranscription.state,'skipped');}
  else{assert.equal(s.segments[0].text,'Better words');assert.equal(s.model,'large-v3-turbo');assert.equal(s.previousTranscript.segments[0].text,'Tiny guess');assert.equal(s.previousTranscript.model,'tiny');assert.equal(s.autoTranscription.state,'done');}
  await h.queue().stop();
 }finally{cleanup();}}}finally{dropModel();}
});

test('re-transcription is refused until a large model is selected, and bulk enrollment skips what does not need it',async()=>{
 const {vault,cleanup}=store();try{
  const now=Date.now(),old=transcribed({recordedStart:now-2*86400000}),ancient=transcribed({recordedStart:now-60*86400000}),edited=transcribed({userEdited:true,recordedStart:now}),current=transcribed({model:'large-v3-turbo',recordedStart:now});
  const library={settings:{autoTranscribe:false,modelPath:__dirname,language:''},sessions:[old,ancient,edited,current],tombstones:[]};
  for(const s of library.sessions)vault.writeAudio(s.id,Buffer.from('fixture'));
  const native=nativeFixture(),h=mainHarness(library,vault,native);
  await assert.rejects(h.operations.upgradeTranscripts({all:true}),/more accurate transcription model first/);
  const {model,cleanup:dropModel}=bigModel();try{
   library.settings.modelPath=model;
   await h.operations.upgradeTranscripts({days:30});
   assert.equal(old.autoTranscription?.upgrade,true);
   assert.equal(ancient.autoTranscription,undefined,'outside the chosen range');
   assert.equal(edited.autoTranscription,undefined);assert.equal(current.autoTranscription,undefined);
   await h.operations.upgradeTranscripts({all:true});assert.equal(ancient.autoTranscription?.upgrade,true);
   await assert.rejects(h.operations.upgradeTranscripts({days:0}),/how many days/);
   await h.operations.cancelTranscriptUpgrades();
   await h.queue().stop();
  }finally{dropModel();}
 }finally{cleanup();}
});
