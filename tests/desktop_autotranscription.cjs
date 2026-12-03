'use strict';
const {_electron:electron}=require('playwright');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {Vault}=require('../electron/core.cjs');
const project=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-auto-desktop-'));
const python=process.env.PENDANT_PYTHON||'/tmp/pendant-local-test-venv/bin/python',wrapper=path.join(temp,'test-only-python');
// Unpublished test adapter: BLE transport + shorter rolling threshold + an
// inference delay only. Audio parsing, Opus decoding, encryption, native thread,
// local bundled Tiny inference, IPC and renderer are the real implementations.
fs.writeFileSync(wrapper,String.raw`#!${python} -I
import asyncio,json,math,os,runpy,sys,time
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,os.environ['PENDANT_TEST_PROJECT']+'/worker')
import bleak,protocol as p,main
main.STORED_PART_SECONDS=.15
PACKETS=[bytes.fromhex(x) for x in json.loads(Path(os.environ['PENDANT_TEST_PROJECT']+'/tests/fixtures/synthetic_opus.json').read_text())['packets']]
SERVICE='632de001-604c-446b-a80f-7963e950f3fb';TX='632de002-604c-446b-a80f-7963e950f3fb';RX='632de003-604c-446b-a80f-7963e950f3fb'
def log(record):
    with open(os.environ['PENDANT_TEST_AUTO_LOG'],'a') as f:f.write(json.dumps(dict(record,pid=os.getpid(),time=time.time()))+'\n')
original=main.transcribe_local
def delayed(*args,**kwargs):
    profile=kwargs.get('resource_profile','manual');log({'event':'inference_start','profile':profile})
    try:
        # Delay remains inside the actual native inference thread. Cancellation
        # RPC acknowledgement must not let another inference pass this barrier.
        time.sleep(float(os.environ.get('PENDANT_TEST_AUTO_DELAY','1.5')))
        if os.environ.get('PENDANT_TEST_AUTO_FAIL')=='1':raise main.AudioError('Test-only local inference failure')
        return original(*args,**kwargs)
    finally:log({'event':'inference_end','profile':profile})
main.transcribe_local=delayed
class Scanner:
    @staticmethod
    async def discover(**kwargs):
        d=SimpleNamespace(address='TEST_AUTO_ADDRESS',name='Limitless auto fixture')
        return {d.address:(d,SimpleNamespace(local_name=d.name,service_uuids=[SERVICE],rssi=-40))}
class Client:
    def __init__(self,*args,**kwargs):
        self.is_connected=False;self.address='TEST_AUTO_ADDRESS';self.rx_index=100
        chars=[SimpleNamespace(uuid=TX,properties=['write']),SimpleNamespace(uuid=RX,properties=['notify'])]
        self.services=SimpleNamespace(get_service=lambda uuid: SimpleNamespace(characteristics=chars) if uuid==SERVICE else None)
    async def connect(self):self.is_connected=True
    async def disconnect(self):self.is_connected=False
    async def start_notify(self,rx,callback):self.callback=callback
    async def stop_notify(self,rx):pass
    def emit(self,payload):
        self.rx_index+=1;count=math.ceil(len(payload)/400)
        for seq in range(count):self.callback(None,bytearray(p.ble_wrapper(self.rx_index,payload[seq*400:(seq+1)*400],seq,count)))
    def status(self):
        vals=(10,12,7,10,100);state=b''.join(p.int_field(i,v) for i,v in enumerate(vals,1))
        return p.bytes_field(5,p.bytes_field(5,state)+p.int_field(8,1))
    def page(self,index):
        audio=b''.join(p.bytes_field(3,p.int_field(1,i)+p.bytes_field(2,p.bytes_field(4,packet))) for i,packet in enumerate(PACKETS))
        raw=p.int_field(1,1750000000000+index)+p.int_field(2,1000)+audio
        buf=p.int_field(1,2)+p.int_field(2,7)+p.int_field(3,3)+p.int_field(4,index)+p.int_field(5,index)+p.bytes_field(6,raw)
        return p.bytes_field(2,buf)
    async def send_pages(self):
        await asyncio.sleep(.2);self.emit(self.page(10))
        remaining=float(os.environ.get('PENDANT_TEST_AUTO_TAIL','7'))
        while remaining>2:
            await asyncio.sleep(2);remaining-=2;self.emit(self.page(10))
        await asyncio.sleep(remaining)
        self.emit(self.page(11));await asyncio.sleep(.3);self.emit(self.page(12))
    async def write_gatt_char(self,tx,data,**kwargs):
        fields=p.fields(p.parse_packet(bytes(data)).payload);commands=[(n,v) for n,w,v in fields if n!=30]
        req=next(p.fields(v)[0][2] for n,w,v in fields if n==30)
        for n,v in commands:
            log({'event':'command','command':n})
            if n==21:self.emit(self.status())
            elif n==14:self.emit(p.bytes_field(1,p.int_field(1,901)+p.int_field(5,902)+p.int_field(6,3)+p.int_field(16,4))+p.bytes_field(6,p.int_field(1,req)))
            elif n==8:
                mode=dict((k,value) for k,w,value in p.fields(v))
                if mode.get(1)==1:asyncio.create_task(self.send_pages())
bleak.BleakScanner=Scanner;bleak.BleakClient=Client
# Core/transcription entry points import the already-loaded patched main module.
runpy.run_path(sys.argv[-1],run_name='__main__')
`,{mode:0o755});
let app,page,dataRoot,logPath;
const checks=[];
async function request(method,args={}){return page.evaluate(({method,args})=>window.pendant.request(method,args),{method,args});}
async function until(check,timeout=60000){const end=Date.now()+timeout;let last;while(Date.now()<end){last=await request('getState');if(check(last))return last;await page.waitForTimeout(80);}throw new Error('Automatic transcription state timed out: '+JSON.stringify({capture:last?.capture,stt:last?.transcription,queue:last?.autoTranscription,sessions:last?.sessions.map(s=>({id:s.id,title:s.title,status:s.status,auto:s.autoTranscription,error:s.error}))}));}
function logs(){return fs.existsSync(logPath)?fs.readFileSync(logPath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];}
async function launch(name,env={}){
 dataRoot=path.join(temp,name);logPath=path.join(temp,name+'.jsonl');console.log('Starting real Electron auto-transcription:',name);
 app=await electron.launch({args:['--no-sandbox',project],env:{...process.env,PENDANT_PYTHON:wrapper,PENDANT_TEST_ROOT:dataRoot,PENDANT_TEST_PROJECT:project,PENDANT_TEST_AUTO_LOG:logPath,HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',...env},timeout:60000});
 page=await app.firstWindow();await page.waitForFunction(()=>!!window.pendant);return until(s=>s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting);
}
async function close(){if(app){await app.close();app=null;}}
function wavSilence(){const data=Buffer.alloc(44+6400);data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVEfmt ',8);data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);data.writeUInt32LE(16000,24);data.writeUInt32LE(32000,28);data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(6400,40);return data;}
function seed(name,records,settings={}){
 const dir=path.join(temp,name,'private');fs.mkdirSync(dir,{recursive:true});const key=crypto.randomBytes(32);fs.writeFileSync(path.join(dir,'test-key'),key);const vault=new Vault(dir,key);
 const sessions=records.map(r=>({id:crypto.randomUUID(),title:r.title,source:'pendant',captureMode:'stored',status:'ready',duration:.2,bytes:6444,segments:[],userEdited:false,createdAt:new Date().toISOString(),...r}));
 for(const s of sessions){if(!s.missing)vault.writeAudio(s.id,wavSilence());if(s.tampered){const f=vault.audioFile(s.id),b=fs.readFileSync(f);b[30]^=1;fs.writeFileSync(f,b);}}
 vault.save({settings:{autoSync:false,autoTranscribe:false,autoConnect:false,...settings},sessions,tombstones:[]});return {sessions,vault};
}
const queued={state:'queued',finalized:true,enrolledAt:new Date().toISOString(),finalizedAt:new Date().toISOString()};
async function realOverlap(){
 let state=await launch('overlap');assert.equal(state.settings.autoTranscribe,true);assert.equal(state.autoTranscription.enabled,true);assert.equal(state.runtime.capabilities.transcription,true);
 await page.getByRole('button',{name:'Settings',exact:true}).click();const toggle=page.locator('#auto-transcribe');await toggle.waitFor();assert.equal(await toggle.isChecked(),true);await toggle.click();await until(s=>s.settings.autoTranscribe===false);assert.equal(await toggle.isChecked(),false);await toggle.click();await until(s=>s.settings.autoTranscribe===true);
 await request('setSettings',{autoSync:false});await request('scan');await request('connect',{address:'TEST_AUTO_ADDRESS'});
 await page.getByRole('button',{name:'Device',exact:true}).click();await page.getByLabel('Automatic transcription status').waitFor();
 await request('startStoredSync');state=await until(s=>s.capture.active&&s.transcription.automatic&&s.transcription.sessionId===s.capture.sessionId);const rootId=state.capture.sessionId;
 const rootPart=state.sessions.find(s=>s.id===rootId);assert.equal(rootPart.autoTranscription.state,'running');assert.equal(rootPart.status,'transcribing');assert.equal(rootPart.autoTranscription.finalized,true);assert.ok(rootPart.bytes>44);
 await assert.rejects(request('getAudio',{sessionId:rootId}),/Finish capture/);await assert.rejects(request('exportSession',{sessionId:rootId,format:'audio'}),/Finish capture/);
 state=await until(s=>s.capture.active&&s.sessions.find(x=>x.id===rootId)?.autoTranscription?.state==='done');assert.equal(state.sessions.find(s=>s.id===rootId).status,'recording');assert.ok(state.sessions.find(s=>s.id===rootId).originalTranscript);
 assert.equal(logs().filter(x=>x.event==='command'&&x.command===7).length,0);
 state=await until(s=>!s.capture.active&&!s.transcription.busy&&s.autoTranscription.queued===0,90000);const parts=state.sessions.filter(s=>s.id===rootId||s.groupId===rootId);assert.equal(parts.length,3);for(const p of parts){assert.equal(p.autoTranscription.state,'done');assert.equal(p.syncComplete,true);assert.equal(p.status,'ready');}
 const starts=logs().filter(x=>x.event==='inference_start');assert.equal(starts.length,3);assert.ok(starts.every(x=>x.profile==='background'));assert.equal(logs().filter(x=>x.event==='command'&&x.command===7).length,0);
 const encrypted=fs.readFileSync(path.join(dataRoot,'private/library.enc'));assert.equal(encrypted.includes(Buffer.from('autoTranscription')),false);
 checks.push('Real bundled Tiny starts on the first finalized root while stored transfer remains active; root playback/export stays blocked, transfer continues, three parts finish without deletion or duplicate inference');await close();
 // Simulate a crash losing one segment's library upsert, not user deletion:
 // native authenticated catalog/source survives and the NEW root intent exists.
 const vault=new Vault(path.join(temp,'overlap/private'),fs.readFileSync(path.join(temp,'overlap/private/test-key'))),saved=vault.load(),orphanId=parts.find(s=>s.id!==rootId).id;
 saved.sessions=saved.sessions.filter(s=>s.id!==orphanId);vault.save(saved);
 await launch('overlap',{PENDANT_TEST_AUTO_DELAY:'.1'});state=await until(s=>s.sessions.find(x=>x.id===orphanId)?.autoTranscription?.state==='done'&&!s.transcription.busy);const orphan=state.sessions.find(s=>s.id===orphanId);assert.equal(orphan.captureInterrupted,true);assert.equal(orphan.syncComplete,false);assert.equal(logs().filter(x=>x.event==='inference_start').length,4);
 checks.push('Lost-segment orphan is recovered from the authenticated native parts catalog only because its new capture enrollment intent persisted; recovery does not promote sync integrity');await close();
}
async function preemption(){
 const seeded=seed('priority',[{title:'Auto first',autoTranscription:{...queued}},{title:'Manual priority',autoTranscription:{...queued}},{title:'Delete queued',autoTranscription:{...queued}},{title:'Historical never enroll'}]);
 let state=await launch('priority',{PENDANT_TEST_AUTO_DELAY:'2'});assert.equal(state.autoTranscription.queued,3);assert.equal(state.settings.autoTranscribe,false);
 const deleted=seeded.sessions.find(s=>s.title==='Delete queued');await request('deleteSession',{sessionId:deleted.id});assert.equal((await request('getState')).autoTranscription.queued,2);
 await page.getByRole('button',{name:'Settings',exact:true}).click();await page.locator('#auto-transcribe').click();state=await until(s=>s.transcription.automatic);const autoId=state.transcription.sessionId;
 await page.getByRole('button',{name:'Library',exact:true}).click();const manual=seeded.sessions.find(s=>s.id!==autoId&&s.id!==deleted.id&&s.autoTranscription);await page.locator('.recording-card').filter({hasText:manual.title}).first().click();await page.getByRole('button',{name:'Transcribe audio',exact:true}).click();
 state=await until(s=>s.transcription.busy&&!s.transcription.automatic&&s.transcription.sessionId===manual.id);assert.equal(state.sessions.find(s=>s.id===autoId).autoTranscription.state,'queued');
 state=await until(s=>s.sessions.find(x=>x.id===manual.id)?.autoTranscription?.state==='done'&&s.transcription.automatic);assert.equal(state.sessions.find(s=>s.title==='Historical never enroll').autoTranscription,undefined);
 await request('playbackActivity',{sessionId:manual.id,playing:true});state=await until(s=>!s.transcription.busy);assert.equal(state.sessions.find(s=>s.id===autoId).autoTranscription.state,'queued');
 await request('setSettings',{autoTranscribe:false});await request('playbackActivity',{sessionId:manual.id,playing:false});await page.waitForTimeout(500);assert.equal((await request('getState')).transcription.busy,false);
 await request('setSettings',{autoTranscribe:true});state=await until(s=>s.transcription.automatic);await request('cancelTranscription');state=await until(s=>!s.transcription.busy);assert.equal(state.sessions.find(s=>s.id===autoId).autoTranscription.state,'canceled');await page.waitForTimeout(600);assert.equal((await request('getState')).transcription.busy,false);
 const entries=logs().filter(x=>x.event.startsWith('inference_'));let activePid=null;for(const e of entries){if(e.event==='inference_start'){if(activePid!==null){assert.notEqual(activePid,e.pid,'Same-process thread must drain before next inference');assert.throws(()=>process.kill(activePid,0),/ESRCH/,'Fallback must wait for actual old process exit');}activePid=e.pid;}else if(activePid===e.pid)activePid=null;}
 if(activePid!==null)assert.throws(()=>process.kill(activePid,0),/ESRCH/,'Canceled native process must actually exit');
 checks.push('Actual UI manual Transcribe preempts auto only after native thread drain; playback preempts, disable retains queue, explicit cancel is terminal, historical entries never enroll');await close();
}
async function restartFences(){
 const records=[{title:'Restart running silence',autoTranscription:{...queued,state:'running'}},{title:'Queued silence',autoTranscription:{...queued}},{title:'Edited',autoTranscription:{...queued},userEdited:true},{title:'Existing completed silence',autoTranscription:{...queued},originalTranscript:{segments:[],model:'tiny'}},{title:'Missing audio',autoTranscription:{...queued},missing:true},{title:'Tampered WAV',autoTranscription:{...queued},tampered:true},{title:'Old historical'},{title:'Evidence only',autoTranscription:{...queued},evidenceOnly:true}];
 seed('restart',records,{autoTranscribe:true});let state=await launch('restart',{PENDANT_TEST_AUTO_DELAY:'.1'});state=await until(s=>!s.transcription.busy&&s.autoTranscription.queued===0,90000);
 for(const title of ['Restart running silence','Queued silence']){const s=state.sessions.find(s=>s.title===title);assert.equal(s.autoTranscription.state,'done');assert.ok(Array.isArray(s.originalTranscript.segments));}
 assert.equal(state.sessions.find(s=>s.title==='Existing completed silence').originalTranscript.segments.length,0);
 for(const title of ['Edited','Existing completed silence','Missing audio','Evidence only'])assert.equal(state.sessions.find(s=>s.title===title).autoTranscription.state,'skipped');assert.equal(state.sessions.find(s=>s.title==='Tampered WAV').autoTranscription.state,'failed');assert.equal(state.sessions.find(s=>s.title==='Old historical').autoTranscription,undefined);
 const count=logs().filter(x=>x.event==='inference_start').length;await page.waitForTimeout(1000);assert.equal(logs().filter(x=>x.event==='inference_start').length,count);
 await close();state=await launch('restart',{PENDANT_TEST_AUTO_DELAY:'.1'});await page.waitForTimeout(800);assert.equal((await request('getState')).transcription.busy,false);assert.equal(logs().filter(x=>x.event==='inference_start').length,count);
 checks.push('Encrypted running marker resumes after restart; real Tiny silent input completes once automatically, existing completed empty transcript never auto-repeats; edited/existing/missing/evidence skip, tampered WAV fails terminally with no retry loop');
 const completed=state.sessions.find(s=>s.title==='Existing completed silence'),priorOriginal=JSON.stringify(completed.originalTranscript);
 await page.getByRole('button',{name:'Library',exact:true}).click();await page.locator('.recording-card').filter({hasText:completed.title}).first().click();await page.getByRole('button',{name:'Transcribe audio',exact:true}).click();
 state=await until(s=>!s.transcription.busy&&!!s.sessions.find(x=>x.id===completed.id)?.transcriptionCompletedAt);const rerun=state.sessions.find(s=>s.id===completed.id);
 assert.equal(rerun.userEdited,false);assert.equal(rerun.autoTranscription.state,'done');assert.deepEqual(rerun.originalTranscript.segments,rerun.segments);assert.notEqual(JSON.stringify(rerun.originalTranscript),priorOriginal);assert.equal(rerun.originalTranscript.createdAt,rerun.transcriptionCompletedAt);
 assert.equal(logs().filter(x=>x.event==='inference_start').length,count+1);assert.equal(logs().filter(x=>x.event==='inference_start').at(-1).profile,'manual');await page.waitForTimeout(800);assert.equal(logs().filter(x=>x.event==='inference_start').length,count+1);
 checks.push('Actual Electron IPC/UI explicitly retries an unchanged completed empty transcript once with bundled Tiny, replaces the original snapshot, and does not trigger an automatic repeat');await close();
}
async function finalRaceAndSuspend(){
 await launch('race',{PENDANT_TEST_AUTO_DELAY:'4',PENDANT_TEST_AUTO_TAIL:'.4'});await request('setSettings',{autoSync:false});await request('scan');await request('connect',{address:'TEST_AUTO_ADDRESS'});await request('startStoredSync');
 let state=await until(s=>!s.capture.active&&s.transcription.automatic);const id=state.transcription.sessionId;assert.equal(state.sessions.find(s=>s.id===id).status,'transcribing');
 await app.evaluate(({powerMonitor})=>powerMonitor.emit('suspend'));state=await until(s=>!s.transcription.busy&&!s.autoTranscription.running&&s.autoSync.suspended);assert.equal(state.sessions.find(s=>s.id===id).autoTranscription.state,'queued');const n=logs().filter(x=>x.event==='inference_start').length;await page.waitForTimeout(600);assert.equal(logs().filter(x=>x.event==='inference_start').length,n);
 await app.evaluate(({powerMonitor})=>powerMonitor.emit('resume'));state=await until(s=>s.transcription.automatic);await close();
 const vault=new Vault(path.join(temp,'race/private'),fs.readFileSync(path.join(temp,'race/private/test-key'))),saved=vault.load();assert.ok(saved.sessions.some(s=>s.autoTranscription?.state==='queued'));assert.ok(!saved.sessions.some(s=>s.autoTranscription?.state==='running'));
 checks.push('Final capture event preserves auto busy status; suspend drains and persists queued markers, no suspended scheduling; shutdown persists queued resume state');
}
(async()=>{try{await realOverlap();await preemption();await restartFences();await finalRaceAndSuspend();console.log(JSON.stringify({pass:true,platform:process.platform,hardware:false,model:'actual bundled Tiny',checks},null,2));}finally{await close();fs.rmSync(temp,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
