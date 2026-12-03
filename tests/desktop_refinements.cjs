'use strict';
const {_electron:electron}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {Vault,atomicWrite}=require('../electron/core.cjs');
const project=path.resolve(__dirname,'..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-refinements-'));
const python=process.env.PENDANT_PYTHON||'/tmp/pendant-local-test-venv/bin/python';
const wrapper=path.join(temp,'ble-only-python');
const preferred='PRIVATE_PREFERRED_PENDANT';
const checks=[];
let app,page,log;
// Only the BLE scanner/client is replaced. Runtime startup, protocol parsing,
// Opus decoding, AES-GCM, journals/source proof, Tiny, IPC and React stay real.
fs.writeFileSync(wrapper,String.raw`#!${python} -I
import asyncio,json,math,os,runpy,sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,os.environ['PENDANT_TEST_PROJECT']+'/worker')
import bleak
import protocol as p
from bleak.exc import BleakError
SERVICE='632de001-604c-446b-a80f-7963e950f3fb'
TX='632de002-604c-446b-a80f-7963e950f3fb'
RX='632de003-604c-446b-a80f-7963e950f3fb'
PREFERRED='PRIVATE_PREFERRED_PENDANT'
MODE=os.environ.get('PENDANT_TEST_REFINEMENT_MODE','present')
PACKETS=[bytes.fromhex(x) for x in json.loads(Path(os.environ['PENDANT_TEST_PROJECT']+'/tests/fixtures/synthetic_opus.json').read_text())['packets']]
def log(value):
    with open(os.environ['PENDANT_TEST_WRITES'],'a') as f:
        f.write(json.dumps(value)+'\n')
class Scanner:
    @staticmethod
    async def discover(**kwargs):
        log({'kind':'scan'})
        if MODE=='slow':
            await asyncio.sleep(1)
        if MODE=='adapter':
            raise BleakError('PRIVATE_ADAPTER_ERROR')
        other=SimpleNamespace(address='PRIVATE_OTHER_PENDANT',name='Limitless other fixture')
        found={other.address:(other,SimpleNamespace(local_name=other.name,service_uuids=[SERVICE],rssi=-30))}
        if MODE!='absent':
            d=SimpleNamespace(address=PREFERRED,name='PRIVATE_UNRECOGNIZED' if MODE=='unrecognized' else 'Limitless refinement fixture')
            found[d.address]=(d,SimpleNamespace(local_name=d.name,service_uuids=[] if MODE=='unrecognized' else [SERVICE],rssi=-40))
        return found
class Client:
    def __init__(self,device,**kwargs):
        self.address=device.address
        self.is_connected=False
        self.callback=None
        self.rx_index=100
        self.batch=False
        chars=[SimpleNamespace(uuid=TX,properties=['write']),SimpleNamespace(uuid=RX,properties=['notify'])]
        service=SimpleNamespace(characteristics=chars)
        self.services=SimpleNamespace(get_service=lambda uuid: None if MODE=='invalid' else service if uuid==SERVICE else None)
        log({'kind':'client','address':self.address,'pair':kwargs.get('pair')})
    async def connect(self):
        log({'kind':'connect','address':self.address})
        if MODE=='reject':
            raise BleakError('Could not pair with device: REMOTE_DEVICE_HAS_ASSOCIATION PRIVATE_SECRET')
        self.is_connected=True
    async def disconnect(self):
        self.is_connected=False
        self.batch=False
        log({'kind':'disconnect'})
    async def start_notify(self,rx,callback):
        self.callback=callback
    async def stop_notify(self,rx):
        pass
    def emit(self,payload):
        self.rx_index+=1
        count=math.ceil(len(payload)/400)
        for seq in range(count):
            self.callback(None,bytearray(p.ble_wrapper(self.rx_index,payload[seq*400:(seq+1)*400],seq,count)))
    def status(self):
        values=(0,159,7,10,100) if MODE in ('long','partial') else (10,11,7,10,100) if MODE=='proof' else (0,0,0,100,100)
        state=b''.join(p.int_field(i,v) for i,v in enumerate(values,1))
        return p.bytes_field(5,p.bytes_field(5,state)+p.int_field(8,1))
    def page(self,index,packets):
        audio=b''.join(p.bytes_field(3,p.int_field(1,i)+p.bytes_field(2,p.bytes_field(4,packet))) for i,packet in enumerate(packets))
        raw=p.int_field(1,1750000000000+index)+p.int_field(2,1000)+audio
        buffer=p.int_field(1,2)+p.int_field(2,7)+p.int_field(3,3)+p.int_field(4,index)+p.int_field(5,index)+p.bytes_field(6,raw)
        return p.bytes_field(2,buffer)
    async def send_pages(self):
        await asyncio.sleep(.2)
        if MODE=='proof':
            self.callback(None,bytearray([0]))
            for index in (10,11):
                self.emit(self.page(index,PACKETS))
                await asyncio.sleep(.1)
            return
        for index in range(160):
            if not self.batch or not self.is_connected:
                return
            self.emit(self.page(index,PACKETS*20))
            await asyncio.sleep(.10)
            if index==140:
                log({'kind':'long_pause'})
                await asyncio.sleep(3)
    async def send_live(self):
        await asyncio.sleep(.2)
        self.callback(None,bytearray([0]))  # Real parser records an integrity gap.
        packets=PACKETS*87
        for offset in range(0,len(packets),200):
            self.emit(self.page(offset,packets[offset:offset+200]))
            await asyncio.sleep(.15)
    async def write_gatt_char(self,tx,data,**kwargs):
        fields=p.fields(p.parse_packet(bytes(data)).payload)
        req=next(p.fields(v)[0][2] for n,w,v in fields if n==30)
        for n,w,v in fields:
            if n==30:
                continue
            detail={'kind':'write','command':n,'response':kwargs.get('response')}
            if n==8:
                detail['mode']=dict((k,value) for k,wire,value in p.fields(v))
            log(detail)
            if n==21:
                self.emit(self.status())
            elif n==14:
                info=p.int_field(1,901)+p.int_field(5,902)+p.int_field(6,3)+p.int_field(16,4)
                self.emit(p.bytes_field(1,info)+p.bytes_field(6,p.int_field(1,req)))
            elif n==8:
                mode=dict((k,value) for k,wire,value in p.fields(v))
                if mode.get(1)==1:
                    self.batch=True
                    asyncio.create_task(self.send_pages())
                elif mode.get(2)==1:
                    asyncio.create_task(self.send_live())
                else:
                    self.batch=False
bleak.BleakScanner=Scanner
bleak.BleakClient=Client
runpy.run_path(sys.argv[-1],run_name='__main__')
`,{mode:0o755});
function seed(name,settings={}){
 const data=path.join(temp,name),privateRoot=path.join(data,'private');fs.mkdirSync(privateRoot,{recursive:true});
 const key=crypto.randomBytes(32);atomicWrite(path.join(privateRoot,'test-key'),key);const vault=new Vault(privateRoot,key),library=vault.load();Object.assign(library.settings,{autoSync:false,autoTranscribe:false},settings);vault.save(library);return {data,privateRoot,key,vault,library};
}
function preferredSettings(autoConnect=true){return {autoConnect,preferredDevice:{address:preferred,name:'Limitless refinement fixture',validated:true}};}
function logs(){if(!fs.existsSync(log))return [];return fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x));}
function assertNoAutomaticCommands(){const rows=logs();assert.ok(rows.filter(x=>x.kind==='write').every(x=>[21,14].includes(x.command)),'Startup may read status/info only; never stream, batch, delete, reset, clock, or LED');}
async function request(method,args={}){return page.evaluate(({method,args})=>window.pendant.request(method,args),{method,args});}
async function until(check,timeout=90000){const end=Date.now()+timeout;while(Date.now()<end){const state=await request('getState');if(check(state))return state;await page.waitForTimeout(80);}throw new Error('Refinement state timed out: '+check.toString());}
async function launch(data,mode='present',name=mode){
 console.log('Real Electron refinement:',name);log=path.join(temp,name+'-writes.jsonl');fs.rmSync(log,{force:true});
 app=await electron.launch({args:['--no-sandbox',project],env:{...process.env,PENDANT_TEST_ROOT:data,PENDANT_PYTHON:wrapper,PENDANT_TEST_PROJECT:project,PENDANT_TEST_REFINEMENT_MODE:mode,PENDANT_TEST_WRITES:log,HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1'},timeout:60000});page=await app.firstWindow();await page.waitForFunction(()=>!!window.pendant);
 if(mode==='slow'){await until(s=>s.device.status==='scanning');await assert.rejects(request('scan'),/Another desktop operation/);await assert.rejects(request('setSettings',{autoConnect:false}),/Another desktop operation/);assert.equal((await request('getState')).settings.autoConnect,true);}
 return until(s=>s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting&&!['scanning','connecting'].includes(s.device.status)&&!s.device.storageLoading);
}
async function close(){if(app){await app.close();app=null;}}
async function startupScenarios(){
 const fresh=seed('fresh');let state=await launch(fresh.data,'present','no-preferred');assert.equal(state.settings.hasPreferredDevice,false);assert.equal(logs().length,0);assert.deepEqual(state.notices,[]);checks.push('No preferred pendant: no automatic scan, connection or device command');
 await request('scan');await request('connect',{address:preferred});state=await until(s=>s.device.status==='connected'&&!s.device.storageLoading);assert.equal(state.settings.autoConnect,true);assert.equal(state.settings.hasPreferredDevice,true);assert.equal(fresh.vault.load().settings.preferredDevice.address,preferred);
 const ciphertext=fs.readFileSync(fresh.vault.file);assert.equal(ciphertext.includes(Buffer.from(preferred)),false);assert.equal(ciphertext.includes(Buffer.from('preferredDevice')),false);await close();
 state=await launch(fresh.data,'present','preferred-restart');assert.equal(state.device.address,preferred);assert.equal(logs().filter(x=>x.kind==='scan').length,1);assert.deepEqual(logs().filter(x=>x.kind==='connect').map(x=>x.address),[preferred]);assertNoAutomaticCommands();assert.equal(state.device.storage.oldest,0);assert.equal(state.device.storage.newest,0);
 await page.getByRole('button',{name:'Device',exact:true}).click();await page.getByText('Oldest page: 0',{exact:true}).waitFor();await page.getByText('Newest page: 0',{exact:true}).waitFor();await request('disconnect');await page.waitForTimeout(300);assert.equal((await request('getState')).device.status,'disconnected');assert.equal(logs().filter(x=>x.kind==='scan').length,1);await request('retryRuntime');await until(s=>s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting);assert.equal((await request('getState')).device.status,'disconnected');assert.equal(logs().filter(x=>x.kind==='scan').length,1);checks.push('Manual successful selection is encrypted; startup scans once, reconnects exact preferred only, refreshes zero-page capacity, and never captures or changes device; manual disconnect and runtime retry never trigger another reconnect');await close();
 for(const mode of ['absent','unrecognized','reject','adapter']){
  state=await launch(fresh.data,mode,'startup-'+mode);assert.equal(state.device.status,'disconnected');assert.equal(state.device.error,'');assert.deepEqual(state.notices,[]);assert.ok(state.device.autoConnectSummary);assert.equal(logs().filter(x=>x.kind==='scan').length,1);assertNoAutomaticCommands();
  if(mode==='absent'||mode==='unrecognized'||mode==='adapter')assert.equal(logs().filter(x=>x.kind==='connect').length,0);
  await page.getByRole('button',{name:'Device',exact:true}).click();assert.equal(await page.locator('.banner.error').count(),0);assert.equal(await page.locator('.banner.notice').count(),0);assert.ok(!(await page.locator('body').innerText()).includes('PRIVATE_SECRET'));assert.equal(fresh.vault.load().settings.preferredDevice.address,preferred);await close();
 }
 checks.push('Absent/unrecognized exact address never falls back to another compatible pendant; rejected reconnect and adapter failure are quiet safe Device summaries');
 const optout=seed('opt-out',{autoConnect:false});state=await launch(optout.data,'present','optout-manual');assert.equal(logs().length,0);await request('scan');await request('connect',{address:preferred});assert.equal((await request('getState')).settings.autoConnect,false);assert.equal(optout.vault.load().settings.autoConnect,false);await close();state=await launch(optout.data,'present','optout-restart');assert.equal(logs().length,0);assert.equal(state.settings.hasPreferredDevice,true);await request('setSettings',{forgetPreferred:true});assert.equal(optout.vault.load().settings.preferredDevice,undefined);await close();checks.push('Explicit autoConnect=false survives successful manual connection and restart; forget removes only private preference');
 const slow=seed('slow-startup',preferredSettings());state=await launch(slow.data,'slow','startup-ipc-exclusivity');assert.equal(state.device.address,preferred);assert.equal(logs().filter(x=>x.kind==='scan').length,1);assertNoAutomaticCommands();await close();checks.push('Startup reconnect holds the shared desktop operation lock: concurrent manual scan/settings IPC cannot race it, while read-only state remains available');
 const invalid=seed('invalid');await launch(invalid.data,'invalid','failed-validation');await request('scan');await assert.rejects(request('connect',{address:preferred}),/service|validat/i);assert.equal(invalid.vault.load().settings.preferredDevice,undefined);await close();checks.push('Advertised candidate failing real service validation is never remembered');
}
function wav(seconds){const count=Math.round(seconds*16000),b=Buffer.alloc(44+count*2);b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(count*2,40);return b;}
function item(id,title,extra={}){return {id,title,createdAt:new Date().toISOString(),source:'pendant',status:'interrupted',duration:0,bytes:0,audioFormat:'wav',segments:[],userEdited:false,...extra};}
async function metadataScenario(){
 const store=seed('metadata'),sid=crypto.randomUUID(),bad=crypto.randomUUID(),empty=crypto.randomUUID();store.vault.writeAudio(sid,wav(600));store.vault.writeAudio(bad,wav(19));const badfile=store.vault.audioFile(bad),tampered=fs.readFileSync(badfile);tampered[100]^=1;fs.writeFileSync(badfile,tampered);
 store.library.sessions=[item(sid,'Legacy zero-byte playable ten minutes',{captureMode:'stored',syncComplete:false,error:'No decodable audio saved; encrypted journal retained'}),item(bad,'Tampered recording'),item(empty,'Quiet retained empty journal')];store.vault.save(store.library);
 execFileSync(python,['-c',"import sys;sys.path.insert(0,sys.argv[1]);from storage import AudioStore;from pathlib import Path;store=AudioStore(sys.argv[2],Path(sys.argv[2]+'/test-key').read_bytes());store.begin(sys.argv[3]).close()",path.join(project,'worker'),store.privateRoot,empty]);
 let state=await launch(store.data,'absent','local-metadata-repair');const repaired=state.sessions.find(s=>s.id===sid),corrupt=state.sessions.find(s=>s.id===bad),retained=state.sessions.find(s=>s.id===empty);
 assert.equal(logs().length,0,'Local inspection and recovery do not need Bluetooth');assert.equal(repaired.duration,600);assert.ok(repaired.bytes>19200000);assert.equal(repaired.audioAvailable,true);assert.equal(repaired.syncComplete,false);assert.equal(repaired.captureInterrupted,true);assert.match(repaired.captureWarning,/Authenticated playable audio/);assert.doesNotMatch(repaired.captureWarning,/No decodable audio saved/);assert.equal(corrupt.bytes,0);assert.equal(corrupt.audioAvailable,false);assert.ok(corrupt.audioValidationError);assert.equal(retained.journalRetained,true);assert.equal(retained.audioAvailable,false);assert.deepEqual(state.notices,[]);
 await page.getByRole('button',{name:/Legacy zero-byte playable ten minutes/}).click();await page.getByRole('button',{name:'Play audio',exact:true}).waitFor();assert.ok(!(await page.locator('.detail-panel').innerText()).includes('0 B'));assert.ok(!(await page.locator('.detail-panel').innerText()).includes('No decodable audio saved'));await page.getByText(/Incomplete stored copy/).waitFor();await close();
 state=await launch(store.data,'absent','metadata-restart');assert.equal(state.sessions.find(s=>s.id===sid).duration,600);assert.equal(state.sessions.find(s=>s.id===sid).syncComplete,false);assert.equal(logs().length,0);assert.deepEqual(state.notices,[]);await close();checks.push('Startup authenticates real existing ten-minute WAV and repairs 0-duration/0-byte UI, keeps incomplete source warning, rejects tampering, and retains empty journal quietly without BLE');
}
async function multipartScenario(mode){
 const store=seed('multipart-'+mode,preferredSettings());await launch(store.data,mode,'multipart-'+mode);assertNoAutomaticCommands();await request('startStoredSync');let state=await until(s=>s.capture.active&&s.capture.seconds>610,180000);const sid=state.capture.sessionId;assert.ok(state.capture.frames>30000);assert.ok(state.capture.partIndex>=3);const children=state.sessions.filter(s=>s.groupId===sid&&s.id!==sid);assert.ok(children.some(s=>s.status==='ready'&&s.audioAvailable));const root=state.sessions.find(s=>s.id===sid);assert.equal(root.status,'recording');assert.ok(root.duration>=300&&root.duration<310);
 await page.getByRole('button',{name:'Device',exact:true}).click();const progress=await page.locator('.stored-progress').innerText();assert.ok(!progress.includes('10:00'));assert.ok(!(await page.locator('.capture-timer').innerText()).includes('10:00'));await page.getByRole('button',{name:'Library',exact:true}).click();assert.ok(!(await page.locator('.capture-strip').innerText()).includes('10:00'));
 const child=children.find(s=>s.status==='ready');const audio=await request('getAudio',{sessionId:child.id});assert.equal(Buffer.from(audio.dataUrl.split(',')[1],'base64').subarray(0,4).toString(),'RIFF');await page.locator('.recording-card').filter({hasText:'Part '+child.partIndex}).first().click();await page.getByRole('button',{name:'Play audio',exact:true}).waitFor();await page.getByLabel('Stored copy parts').waitFor();
 if(mode==='partial')await request('stopCapture');state=await until(s=>!s.capture.active&&s.sessions.find(x=>x.id===sid)?.status!=='recording',180000);const parts=state.sessions.filter(s=>s.groupId===sid).sort((a,b)=>a.partIndex-b.partIndex);assert.ok(parts.length>=3);assert.equal(parts[0].id,sid);assert.ok(parts[0].duration<310);assert.ok(parts.reduce((sum,s)=>sum+s.duration,0)>610);for(const part of parts){assert.ok(part.duration>0&&part.duration<310);assert.ok(part.bytes>44);assert.equal(part.syncComplete,mode==='long');if(mode==='partial'){assert.equal(part.captureInterrupted,true);assert.ok(part.captureWarning);}}
 assert.equal(logs().filter(x=>x.kind==='write'&&[7,6,26].includes(x.command)).length,0);const original=parts.map(s=>({id:s.id,duration:s.duration,bytes:s.bytes,partIndex:s.partIndex,syncComplete:s.syncComplete}));await close();
 state=await launch(store.data,'absent','multipart-'+mode+'-restart');const restored=state.sessions.filter(s=>s.groupId===sid).sort((a,b)=>a.partIndex-b.partIndex).map(s=>({id:s.id,duration:s.duration,bytes:s.bytes,partIndex:s.partIndex,syncComplete:s.syncComplete}));assert.deepEqual(restored,original);assert.deepEqual(state.notices,[]);assertNoAutomaticCommands();await close();checks.push(mode+': >10-minute cumulative real stored audio rolls into per-WAV metadata/group links, plays a finished child during copying, preserves '+(mode==='long'?'complete':'incomplete')+' group on restart, and sends no delete/time/LED command');
}
async function liveWarningScenario(){
 const store=seed('live-warning',preferredSettings());await launch(store.data,'live','live-warning');assertNoAutomaticCommands();await request('startCapture');let state=await until(s=>s.capture.seconds>=19&&s.capture.gaps>0);const sid=state.capture.sessionId;await request('stopCapture');state=await until(s=>!s.capture.active);let saved=state.sessions.find(s=>s.id===sid);assert.ok(saved.duration>=19&&saved.duration<20);assert.equal(saved.captureInterrupted,true);const warning=saved.captureWarning;assert.match(warning,/gaps|interrupt/i);assert.equal(saved.audioAvailable,true);
 await request('transcribe',{sessionId:sid});state=await until(s=>!s.transcription.busy,180000);saved=state.sessions.find(s=>s.id===sid);assert.ok(saved.model,'Bundled Tiny completed real local inference');assert.equal(saved.captureWarning,warning);assert.equal(saved.captureInterrupted,true);assert.equal(saved.status,'interrupted');assert.equal(saved.error,'');await page.getByRole('button',{name:'Library',exact:true}).click();await page.locator('.recording-card').first().click();await page.locator('.capture-integrity-warning').waitFor();assert.equal(await page.locator('.capture-integrity-warning').innerText(),warning);await close();
 state=await launch(store.data,'absent','live-warning-restart');saved=state.sessions.find(s=>s.id===sid);assert.equal(saved.captureWarning,warning);assert.equal(saved.captureInterrupted,true);await close();checks.push('Real ~19-second live capture with parser gap retains integrity warning after actual bundled Tiny inference and restart');
}
async function sourceProofScenario(){
 const store=seed('source-proof',preferredSettings());await launch(store.data,'proof','stored-proof-failure');assertNoAutomaticCommands();await request('startStoredSync');let state=await until(s=>s.capture.active);const sid=state.capture.sessionId;state=await until(s=>s.capture.frames>0||(!s.capture.active&&s.sessions.find(x=>x.id===sid)?.audioAvailable));if(state.capture.active)await request('stopCapture');state=await until(s=>!s.capture.active);let saved=state.sessions.find(s=>s.id===sid);assert.equal(saved.audioAvailable,true);assert.ok(saved.duration>0);assert.ok(saved.bytes>44);assert.equal(saved.syncComplete,false);assert.equal(saved.captureInterrupted,true);assert.ok(saved.captureWarning);assert.ok(!/no (?:playable|decodable).*audio/i.test(saved.captureWarning));const warning=saved.captureWarning;const audio=await request('getAudio',{sessionId:sid});assert.equal(Buffer.from(audio.dataUrl.split(',')[1],'base64').subarray(0,4).toString(),'RIFF');await request('transcribe',{sessionId:sid});state=await until(s=>!s.transcription.busy,180000);saved=state.sessions.find(s=>s.id===sid);assert.ok(saved.model);assert.equal(saved.syncComplete,false);assert.equal(saved.captureWarning,warning);assert.equal(logs().filter(x=>x.kind==='write'&&x.command===7).length,0);await close();
 state=await launch(store.data,'absent','stored-proof-restart');saved=state.sessions.find(s=>s.id===sid);assert.equal(saved.syncComplete,false);assert.equal(saved.captureWarning,warning);assert.equal(saved.audioAvailable,true);await close();checks.push('Stored custody verification failure preserves authenticated playable WAV, never promotes complete coverage or release, and keeps integrity warning after actual Tiny inference and restart');
}
(async()=>{try{await startupScenarios();if(process.env.PENDANT_TEST_STARTUP_ONLY!=='1'){await metadataScenario();await multipartScenario('long');await multipartScenario('partial');await liveWarningScenario();await sourceProofScenario();}console.log(JSON.stringify({pass:true,platform:process.platform,hardware:false,bleTransportMockOnly:true,checks},null,2));}finally{await close();fs.rmSync(temp,{recursive:true,force:true});}})().catch(error=>{console.error(error);process.exitCode=1;});
