'use strict';
// Consented download of the better transcription model, run in the actual controller.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

function harness(){
 const vm=require('node:vm'),{createRequire}=require('node:module'),filename=path.resolve(__dirname,'../electron/main.cjs'),localRequire=createRequire(filename);
 const electron={app:{isPackaged:false,setAppUserModelId(){},requestSingleInstanceLock(){return true;},on(){},whenReady(){return new Promise(()=>{});},getVersion(){return 'test';}},dialog:{showMessageBox:async()=>h.dialog()}};
 const sandbox={require:name=>name==='electron'?electron:localRequire(name),__dirname:path.dirname(filename),process:{platform:'linux',env:{},arch:process.arch},Buffer,console,setTimeout,clearTimeout,structuredClone};
 const h=vm.runInNewContext(fs.readFileSync(filename,'utf8')+`\n({setup(l,v){library=l;vault=v;runtime={...runtime,ready:true,capabilities:{storage:true,ble:true,capture:true,transcription:true}};},setStt(w){sttWorker=w;},setHardware(x){transcriptionHardware=safeHardware(x);},operations,snapshot})`,sandbox,{filename});
 h.dialog=()=>({response:0});
 return h;
}
const vault={save(){},hasAudio(){return false;},hasJournal(){return false;}};
const plain=v=>JSON.parse(JSON.stringify(v));

test('the better model downloads only with consent, in the background, then becomes the model',async()=>{
 let finish;const done=new Promise(r=>{finish=r;});
 const stt={calls:[],async call(method,params){stt.calls.push([method,params]);if(method==='install_model'){await done;return {path:'C:\\data\\models\\large-v3-turbo',downloaded:true,hardware:{tier:'best',possible:'best',gpuUsable:true,cudaRuntime:true,turboInstalled:true}};}return {};}};
 const lib={settings:{modelPath:'C:\\app\\resources\\models\\tiny'},sessions:[],tombstones:[]},h=harness();h.setup(lib,vault);h.setStt(stt);
 h.setHardware({tier:'basic',possible:'best',turboBytes:1621665983,gpu:{name:'NVIDIA GeForce RTX 5060 Laptop GPU',vramMb:8151},gpuUsable:true,cudaRuntime:false,turboInstalled:false,secret:'x'});
 assert.equal(h.snapshot().transcriptionHardware.secret,undefined,'only known fields reach the window');
 await h.operations.installTranscriptionModel({kind:'turbo'});
 assert.equal(stt.calls.length,0,'declined: nothing is downloaded');
 let asked=false;h.dialog=()=>{asked=true;return {response:1};};
 const state=await h.operations.installTranscriptionModel({kind:'turbo'});
 assert.ok(asked);
 assert.deepEqual(plain(stt.calls.at(-1)),['install_model',{kind:'turbo'}]);
 assert.equal(state.modelInstall.kind,'turbo','the operation returns at once while the download runs');
 await assert.rejects(h.operations.installTranscriptionModel({kind:'turbo'}),/already running/);
 assert.equal(lib.settings.modelPath,'C:\\app\\resources\\models\\tiny','not switched before the download is verified');
 finish();await new Promise(r=>setTimeout(r,10));
 assert.equal(lib.settings.modelPath,'C:\\data\\models\\large-v3-turbo');
 assert.equal(h.snapshot().modelInstall,null);
 assert.equal(h.snapshot().transcriptionHardware.tier,'best');
 await assert.rejects(h.operations.installTranscriptionModel({kind:'cloud'}),/Unknown download/);
});

test('a failed download keeps the current model and shows why',async()=>{
 const stt={async call(method){if(method==='install_model')throw new Error('Downloaded file failed its integrity check; nothing was installed');return {};}};
 const lib={settings:{modelPath:'C:\\app\\resources\\models\\tiny'},sessions:[],tombstones:[]},h=harness();h.setup(lib,vault);h.setStt(stt);
 h.dialog=()=>({response:1});
 await h.operations.installTranscriptionModel({kind:'cuda'});
 await new Promise(r=>setTimeout(r,10));
 assert.match(h.snapshot().modelInstall.error,/integrity check/);
 assert.equal(lib.settings.modelPath,'C:\\app\\resources\\models\\tiny');
});
