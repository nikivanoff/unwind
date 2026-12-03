'use strict';
const {_electron:electron}=require('playwright');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const crypto=require('node:crypto');const {Vault,atomicWrite}=require('../electron/core.cjs');
const project=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-polling-')),python=process.env.PENDANT_PYTHON||'/tmp/pendant-local-test-venv/bin/python',wrapper=path.join(temp,'ble-only-python');
const preferred='PRIVATE_POLL_PENDANT',checks=[];let app,page,store,control,log,passed=false;
// Only scanner/client transport is replaced. Real Electron/IPC/React, core and
// transcription processes, protocol, Opus, encrypted journals/custody remain real.
fs.writeFileSync(wrapper,String.raw`#!${python} -I
import asyncio,json,math,os,runpy,sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,os.environ['PENDANT_TEST_PROJECT']+'/worker')
import bleak
from bleak.exc import BleakError
import protocol as p
SERVICE='632de001-604c-446b-a80f-7963e950f3fb'
TX='632de002-604c-446b-a80f-7963e950f3fb'
RX='632de003-604c-446b-a80f-7963e950f3fb'
PREFERRED='PRIVATE_POLL_PENDANT'
PACKETS=[bytes.fromhex(x) for x in json.loads(Path(os.environ['PENDANT_TEST_PROJECT']+'/tests/fixtures/synthetic_opus.json').read_text())['packets']]
def config():
    return json.loads(Path(os.environ['PENDANT_TEST_CONTROL']).read_text())
def log(value):
    with open(os.environ['PENDANT_TEST_WRITES'],'a') as f:f.write(json.dumps(value)+'\n')
class Scanner:
    @staticmethod
    async def discover(**kwargs):
        c=config();log({'kind':'scan'})
        await asyncio.sleep(c.get('scanDelay',0))
        d=SimpleNamespace(address='PRIVATE_OTHER',name='Limitless other fixture')
        rows={d.address:(d,SimpleNamespace(local_name=d.name,service_uuids=[SERVICE],rssi=-30))}
        if c.get('present',True):
            d=SimpleNamespace(address=PREFERRED,name='Limitless polling fixture')
            rows[d.address]=(d,SimpleNamespace(local_name=d.name,service_uuids=[SERVICE],rssi=-40))
        return rows
class Client:
    def __init__(self,device,**kwargs):
        self.address=device.address;self.is_connected=False;self.batch=False;self.rx_index=100;self.drop=config().get('drop',0);self.disconnected=kwargs['disconnected_callback']
        service=SimpleNamespace(characteristics=[SimpleNamespace(uuid=TX,properties=['write']),SimpleNamespace(uuid=RX,properties=['notify'])])
        self.services=SimpleNamespace(get_service=lambda uuid:service if uuid==SERVICE else None)
        log({'kind':'client','address':self.address})
    async def connect(self):
        self.is_connected=True;log({'kind':'connect','address':self.address});asyncio.create_task(self.monitor())
    async def monitor(self):
        while self.is_connected:
            await asyncio.sleep(.1)
            if config().get('drop',0)>self.drop:
                self.is_connected=False;self.batch=False;log({'kind':'lost'});self.disconnected(self)
    async def disconnect(self):
        self.is_connected=False;self.batch=False;log({'kind':'disconnect'})
    async def start_notify(self,rx,callback):self.callback=callback
    async def stop_notify(self,rx):pass
    def emit(self,payload):
        self.rx_index+=1;count=math.ceil(len(payload)/400)
        for seq in range(count):self.callback(None,bytearray(p.ble_wrapper(self.rx_index,payload[seq*400:(seq+1)*400],seq,count)))
    def status(self,c):
        vals=(c.get('oldest',10),c.get('newest',11),7,c.get('free',10),1000)
        state=b''.join(p.int_field(i,v) for i,v in enumerate(vals,1))
        return p.bytes_field(5,p.bytes_field(5,state)+p.int_field(8,1))
    def page(self,index,c):
        packets=PACKETS*c.get('repeat',1)
        audio=b''.join(p.bytes_field(3,p.int_field(1,i)+p.bytes_field(2,p.bytes_field(4,packet))) for i,packet in enumerate(packets))
        raw=p.int_field(1,1750000000000+index)+p.int_field(2,1000)+audio
        buf=p.int_field(1,2)+p.int_field(2,7)+p.int_field(3,3)+p.int_field(4,index)+p.int_field(5,index)+p.bytes_field(6,raw)
        return p.bytes_field(2,buf)
    async def pages(self,c):
        await asyncio.sleep(.2)
        indexes=list(range(c.get('oldest',10),c.get('newest',11)+1))
        if c.get('partial'):indexes=indexes[-1:]
        for index in indexes:
            if not self.batch or not self.is_connected:return
            self.emit(self.page(index,c));await asyncio.sleep(c.get('pageDelay',.04))
        if c.get('advanceDuring'):
            changed=config();changed.update(c['advanceDuring']);Path(os.environ['PENDANT_TEST_CONTROL']).write_text(json.dumps(changed))
    async def write_gatt_char(self,tx,data,**kwargs):
        fields=p.fields(p.parse_packet(bytes(data)).payload);req=next(p.fields(v)[0][2] for n,w,v in fields if n==30)
        for n,w,v in fields:
            if n==30:continue
            detail={'kind':'write','command':n}
            if n==8:detail['mode']=dict((k,value) for k,wire,value in p.fields(v))
            log(detail);c=config()
            if n==21:
                if c.get('statusError'):raise BleakError('PRIVATE_STATUS_FAILURE')
                await asyncio.sleep(c.get('statusDelay',0));self.emit(self.status(c))
            elif n==14:
                info=p.int_field(1,901)+p.int_field(5,902)+p.int_field(6,3)+p.int_field(16,4)
                self.emit(p.bytes_field(1,info)+p.bytes_field(6,p.int_field(1,req)))
            elif n==8:
                mode=dict((k,value) for k,wire,value in p.fields(v))
                self.batch=mode.get(1)==1
                if self.batch:asyncio.create_task(self.pages(c))
bleak.BleakScanner=Scanner
bleak.BleakClient=Client
runpy.run_path(sys.argv[-1],run_name='__main__')
`,{mode:0o755});
function seed(name,settings={}){const data=path.join(temp,name),privateRoot=path.join(data,'private');fs.mkdirSync(privateRoot,{recursive:true});const key=crypto.randomBytes(32);atomicWrite(path.join(privateRoot,'test-key'),key);const vault=new Vault(privateRoot,key),library=vault.load();Object.assign(library.settings,{autoConnect:true,autoTranscribe:false,preferredDevice:{address:preferred,name:'Limitless polling fixture',validated:true}},settings);vault.save(library);return {data,privateRoot,vault,library};}
function rows(){return fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)):[];}
function batches(){return rows().filter(x=>x.kind==='write'&&x.command===8&&x.mode['1']===1).length;}
function set(value){const previous=fs.existsSync(control)?JSON.parse(fs.readFileSync(control)):{};atomicWrite(control,Buffer.from(JSON.stringify({...previous,...value})));}
async function request(method,args={}){return page.evaluate(({method,args})=>window.pendant.request(method,args),{method,args});}
async function until(check,timeout=120000){const end=Date.now()+timeout;while(Date.now()<end){const state=await request('getState');if(check(state))return state;await page.waitForTimeout(80);}throw Error('Polling state timed out: '+check+'\n'+JSON.stringify(await request('getState')));}
async function openStore(){app=await electron.launch({args:['--no-sandbox',project],env:{...process.env,PENDANT_TEST_ROOT:store.data,PENDANT_PYTHON:wrapper,PENDANT_TEST_PROJECT:project,PENDANT_TEST_CONTROL:control,PENDANT_TEST_WRITES:log,PENDANT_TEST_POLL_SCALE:'20',HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1'},timeout:60000});page=await app.firstWindow();await page.waitForFunction(()=>!!window.pendant);return until(s=>s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting);}
async function launch(name,settings={},config={},setup=null){console.log('Real Electron polling:',name);store=seed(name,settings);if(setup)setup(store);control=path.join(temp,name+'-control.json');log=path.join(temp,name+'-writes.jsonl');set({present:true,oldest:10,newest:11,free:10,...config});return openStore();}
async function idle(){return until(s=>!s.capture.active&&!s.autoSync.checking&&!s.device.storageLoading&&!['scanning','connecting'].includes(s.device.status));}
async function close(){if(app){await app.close();app=null;}}
function safe(){for(const row of rows().filter(x=>x.kind==='write')){assert.ok([14,21,8].includes(row.command),'No release/reset/time/LED writes: '+JSON.stringify(row));if(row.command===8)assert.notEqual(row.mode['2'],1,'No automatic live stream');}assert.ok(rows().filter(x=>x.kind==='connect').every(x=>x.address===preferred));}
async function diagnostics(){
 await page.getByRole('button',{name:'Device',exact:true}).click();
 const button=page.getByRole('button',{name:'Copy safe sync diagnostics',exact:true});await button.waitFor();await button.click();
 const text=await app.evaluate(({clipboard})=>clipboard.readText()),report=JSON.parse(text);
 assert.ok(report.autoSync);assert.ok(report.bluetooth.reconnect);assert.doesNotMatch(text,/PRIVATE_|payload|key_b64|deviceHash|sourceHash|rawHash/);
 for(const value of [preferred,temp,project,'/private/audio.wav'])assert.equal(text.includes(value),false,value);
 const fields=new Set(['notifications','notificationBytes','messages','parserErrors','audioPackets','decodeErrors','frames','gaps','pages','copiedPages','duplicatePages','rangePages','missingPages','unsupportedPages','unreadablePages','statusOnlyPages','encryptedPages','telemetryPages','missingAfterLastPage','seconds','partIndex','coverageVerified','mode','phase','category','complete','interrupted','partial','empty','unchanged','started','batchDisabled','stopReason','finalizedParts','failureReason','queueOverflows','queueHighWater','verificationMs']);
 for(const key of Object.keys(report.capture.lastReport||{}))assert.ok(fields.has(key),'Unknown copied diagnostic field: '+key);
 if(report.autoSync.lastFailure){assert.deepEqual(Object.keys(report.autoSync.lastFailure).sort(),['action','at','category','diagnostics','phase','reason']);assert.ok(report.autoSync.lastFailure.reason.length<150);assert.ok(report.autoSync.lastFailure.action.length<200);}
 return report;
}
function wav(seconds){const count=seconds*16000,b=Buffer.alloc(44+count*2);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(count*2,40);return b;}
(async()=>{try{
 await launch('through-day',{}, {advanceDuring:{newest:12,free:9}});
 let state=await until(s=>s.autoSync.lastSuccessful&&!s.capture.active);assert.equal(state.settings.autoSync,true);assert.equal(state.settings.autoSyncMinutes,2);assert.equal(state.sessions.filter(s=>s.audioAvailable).length,1);const first=state.sessions.find(s=>s.audioAvailable);
 // Fresh status after a complete snapshot reports page 12. It must NOT cache
 // those later pages as copied: next poll creates audio for the new page.
 state=await until(s=>s.sessions.filter(x=>x.audioAvailable).length===2&&!s.capture.active);assert.equal(batches(),2);assert.ok(state.autoSync.lastChecked);assert.ok(state.autoSync.nextCheck);const ids=state.sessions.map(s=>s.id),files=fs.readdirSync(path.join(store.privateRoot,'audio'));
 const checked=state.autoSync.lastChecked;await until(s=>s.autoSync.lastChecked!==checked);await idle();assert.equal(batches(),2);assert.deepEqual((await request('getState')).sessions.map(s=>s.id),ids);assert.deepEqual(fs.readdirSync(path.join(store.privateRoot,'audio')),files);assert.deepEqual((await request('getState')).notices,[]);safe();checks.push('Default 2-minute foreground polling; pages arriving DURING a complete copy are copied later; unchanged fresh boundaries avoid batches, journals, library churn and notices');
 await page.getByRole('button',{name:'Device',exact:true}).click();await page.getByLabel('Automatic sync status').waitFor();await page.getByRole('button',{name:'Copy safe sync diagnostics',exact:true}).waitFor();await diagnostics();await page.getByRole('button',{name:'Sync now',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Copy stored recordings',exact:true}).count(),1);
 await request('setSettings',{autoSync:false});set({newest:13,free:8,advanceDuring:null});const count=batches();await page.waitForTimeout(6500);assert.equal(batches(),count);await page.getByRole('button',{name:'Sync now',exact:true}).click();state=await until(s=>s.sessions.some(x=>x.audioAvailable&&x.id!==first.id&&!ids.includes(x.id))&&!s.capture.active);assert.equal(batches(),count+1);assert.equal(state.autoSync.enabled,false);safe();checks.push('Opt-out stops automatic copies; existing primary Copy label preserved and visible Sync now immediately copies new pages manually');
 await request('setSettings',{autoSync:true,autoSyncMinutes:5});assert.equal((await request('getState')).autoSync.cadenceMinutes,5);await request('setSettings',{autoSyncMinutes:10});assert.equal((await request('getState')).autoSync.cadenceMinutes,10);await assert.rejects(request('setSettings',{autoSyncMinutes:1}),/2, 5, or 10/);await request('setSettings',{autoSyncMinutes:2});await idle();
 await close();
 checks.push('2/5/10 minute cadence validation and encrypted setting persistence');
 await launch('stop-resume',{}, {newest:80,repeat:20,pageDelay:.15});state=await until(s=>s.capture.active&&s.capture.frames>0);const stoppedSid=state.capture.sessionId;await request('stopCapture');state=await idle();assert.equal(state.autoSync.paused,true);assert.equal(state.autoSync.nextCheck,null);assert.equal(state.sessions.find(s=>s.id===stoppedSid).syncComplete,false);const pausedCount=batches();await page.waitForTimeout(6500);assert.equal(batches(),pausedCount);await page.getByRole('button',{name:'Device',exact:true}).click();await page.getByRole('button',{name:'Resume automatic sync',exact:true}).click();await until(s=>s.capture.active&&batches()>pausedCount);await request('setSettings',{autoSync:false});state=await idle();assert.equal(state.autoSync.enabled,false);safe();checks.push('Manual Stop preserves incomplete audio and pauses this run without further batches; visible Resume resumes, opt-out safely stops automatic-origin copy');await close();
 await launch('absent-return',{}, {present:false});state=await idle();assert.equal(state.device.status,'disconnected');assert.equal(batches(),0);assert.deepEqual(state.notices,[]);const scans=rows().filter(x=>x.kind==='scan').length;await until(()=>rows().filter(x=>x.kind==='scan').length>scans);set({present:true});state=await until(s=>s.device.status==='connected'&&s.autoSync.lastSuccessful&&!s.capture.active);assert.equal(batches(),1);assert.ok(rows().filter(x=>x.kind==='scan').length>=2);
 set({present:false,drop:1});await until(s=>s.device.status==='disconnected');set({present:true,newest:12,free:9});state=await until(s=>s.device.status==='connected'&&s.sessions.filter(x=>x.audioAvailable).length===2&&!s.capture.active);assert.ok(rows().filter(x=>x.kind==='connect').length>=2);await request('disconnect');const disconnectedScans=rows().filter(x=>x.kind==='scan').length;await page.waitForTimeout(6500);assert.equal(rows().filter(x=>x.kind==='scan').length,disconnectedScans);assert.equal((await request('getState')).device.status,'disconnected');safe();checks.push('Quiet absence retries exact compatible preferred pendant; real mocked BLE disconnect callback reconnects later; manual Disconnect suppresses subsequent polling reconnect');await close();
 await launch('activity-backoff',{}, {newest:11});state=await until(s=>s.autoSync.lastSuccessful&&!s.capture.active);const audioId=state.sessions.find(s=>s.audioAvailable).id;await idle();
 await assert.rejects(request('playbackActivity',{sessionId:audioId,playing:'true'}),/Invalid playback/);await assert.rejects(request('playbackActivity',{sessionId:'raw-private',playing:true}),/Invalid|identifier/);
 await request('playbackActivity',{sessionId:audioId,playing:true});set({newest:12,free:9});let before=batches();await page.waitForTimeout(6500);assert.equal(batches(),before);assert.match((await request('getState')).autoSync.status,/playback/);await request('playbackActivity',{sessionId:audioId,playing:false});state=await until(s=>batches()>before&&!s.capture.active);checks.push('Validated boolean/session playback IPC pauses future automatic copies and clears on pause; no transfer overlap');
 // Renderer playback events include selection, ended, pause and unmount cleanup.
 const anotherId=(await request('getState')).sessions.find(s=>s.audioAvailable&&s.id!==audioId).id;await request('playbackActivity',{sessionId:audioId,playing:true});await request('playbackActivity',{sessionId:anotherId,playing:true});await request('playbackActivity',{sessionId:audioId,playing:false});assert.match((await request('getState')).autoSync.status,/playback/);await request('playbackActivity',{sessionId:anotherId,playing:false});
 await page.getByRole('button',{name:'Library',exact:true}).click();await page.locator('.recording-card').first().click();await page.getByRole('button',{name:'Play audio',exact:true}).click();await page.getByRole('button',{name:'Pause audio',exact:true}).waitFor();assert.match((await request('getState')).autoSync.status,/playback/);await page.getByRole('button',{name:'Pause audio',exact:true}).click();await until(s=>!/playback/.test(s.autoSync.status));
 set({newest:14,free:7,partial:true});before=batches();state=await until(s=>s.autoSync.failures>=1&&!s.capture.active);assert.equal(state.autoSync.failures,1);assert.equal(batches(),before+1);assert.ok(state.autoSync.lastFailure);assert.ok(state.autoSync.lastFailure.diagnostics.missingPages>0);const partialReport=await diagnostics();assert.ok(partialReport.autoSync.lastFailure);assert.match(partialReport.autoSync.lastFailure.reason,/pages|copy|verification/);const checkedAt=state.autoSync.lastChecked;assert.ok(state.autoSync.nextCheck);await page.waitForTimeout(2000);assert.equal(batches(),before+1);assert.equal((await request('getState')).autoSync.lastChecked,checkedAt);set({partial:false});await request('syncNow');state=await until(s=>!s.capture.active&&s.autoSync.failures===0);assert.ok(state.sessions.some(s=>s.syncComplete===false&&s.audioAvailable));safe();checks.push('Real incomplete source coverage yields partial saved audio and bounded backoff; manual Sync now bypasses backoff and completes without deleting evidence');
 set({statusError:true});state=await until(s=>s.autoSync.failures===1);assert.doesNotMatch(state.autoSync.status,/PRIVATE_STATUS_FAILURE/);assert.equal(state.autoSync.lastFailure.phase,'status');const statusReport=await diagnostics();assert.equal(statusReport.autoSync.lastFailure.phase,'status');before=batches();await page.waitForTimeout(2000);assert.equal(batches(),before);set({statusError:false,newest:15,free:6});await request('syncNow');state=await until(s=>!s.capture.active&&s.autoSync.failures===0);checks.push('Real BLE status exception is quiet sanitized check-error backoff; Sync now clears retry delay');
 // Hold the mutation lock using a real slow capacity request; activity-only IPC
 // remains responsive independently and no automatic batch begins while busy.
 set({statusDelay:1});before=batches();const refresh=request('refreshPendantStatus');await page.waitForTimeout(100);await request('playbackActivity',{sessionId:audioId,playing:true});await assert.rejects(request('syncNow'),/Another desktop operation/);await refresh;assert.equal(batches(),before);await request('playbackActivity',{sessionId:audioId,playing:false});set({statusDelay:0});checks.push('Manual slow status/setup mutation lock rejects overlap; playback activity remains responsive independently');
 await app.evaluate(({powerMonitor})=>powerMonitor.emit('suspend'));state=await until(s=>s.autoSync.suspended);assert.equal(state.autoSync.nextCheck,null);before=batches();set({newest:16,free:5});await page.waitForTimeout(6500);assert.equal(batches(),before);await app.evaluate(({powerMonitor})=>powerMonitor.emit('resume'));await until(s=>batches()>before&&!s.capture.active);safe();const beforeQuit=rows().length;await close();const afterQuit=rows().length;await new Promise(r=>setTimeout(r,6500));assert.equal(rows().length,afterQuit);assert.ok(afterQuit>=beforeQuit);checks.push('Electron suspend stops timers and resume checks again; shutdown clears all polling and native processes (no later commands)');
 await launch('real-inference-preemption',{}, {newest:80,repeat:20,pageDelay:.12},store=>{
   const sid=crypto.randomUUID();store.inferenceId=sid;store.vault.writeAudio(sid,wav(1200));const library=store.vault.load();library.sessions.unshift({id:sid,title:'Long real local inference input',createdAt:new Date().toISOString(),source:'import',status:'ready',duration:1200,bytes:38400044,audioFormat:'wav',segments:[],userEdited:false});store.vault.save(library);
 });
 state=await until(s=>s.capture.active&&s.capture.frames>0);const autoSid=state.capture.sessionId;await request('transcribe',{sessionId:store.inferenceId});state=await until(s=>s.transcription.busy&&!s.capture.active);assert.equal(state.autoSync.paused,false);assert.equal(state.sessions.find(s=>s.id===autoSid).syncComplete,false);before=batches();await assert.rejects(request('startStoredSync'),/Finish or cancel transcription/);await page.waitForTimeout(6500);assert.equal(batches(),before,'No polling batch starts during actual Tiny inference');assert.equal((await request('getState')).transcription.busy,true,'Long WAV runs actual inference across a polling cadence');await request('cancelTranscription');await request('setSettings',{autoSync:false});safe();checks.push('Manual transcription safely stops automatic-origin copy to partial saved audio, retains its warning, then actual bundled Tiny inference blocks subsequent polling batches; cancellation never starts overlapping capture');await close();
 await launch('long-auto-parts',{}, {oldest:0,newest:159,repeat:20,pageDelay:.02});state=await until(s=>s.autoSync.lastSuccessful&&!s.capture.active,180000);const parts=state.sessions.filter(s=>s.audioAvailable).sort((a,b)=>a.partIndex-b.partIndex);assert.ok(parts.length>=3);assert.ok(parts.reduce((sum,s)=>sum+s.duration,0)>610);for(const part of parts){assert.equal(part.syncComplete,true);assert.ok(part.duration>0&&part.duration<310);assert.ok(part.bytes>44);}assert.equal(batches(),1);safe();checks.push('Automatic copy uses the real codec for >610 seconds of source audio, saves at least three linked ~5-minute WAV parts, and reports native complete coverage without deleting pendant pages');await close();
 await launch('suspend-active',{}, {newest:80,repeat:20,pageDelay:.15});state=await until(s=>s.capture.active&&s.capture.frames>0);await app.evaluate(({powerMonitor})=>powerMonitor.emit('suspend'));state=await until(s=>s.autoSync.suspended&&!s.capture.active);assert.equal(state.autoSync.nextCheck,null);before=batches();await page.waitForTimeout(6500);assert.equal(batches(),before);assert.ok(state.sessions.some(s=>s.audioAvailable&&s.syncComplete===false));safe();checks.push('Suspend during automatic stored copying safely stops and preserves partial playable audio, clears timers and does not restart while suspended');await close();
 await launch('quiet-empty',{}, {oldest:0,newest:0,free:1000});state=await until(s=>s.autoSync.lastSuccessful&&!s.capture.active);assert.equal(state.sessions.length,0);assert.deepEqual(state.notices,[]);const emptyFiles=fs.readdirSync(path.join(store.privateRoot,'audio'));const emptyChecked=state.autoSync.lastChecked;await until(s=>s.autoSync.lastChecked!==emptyChecked);assert.deepEqual(fs.readdirSync(path.join(store.privateRoot,'audio')),emptyFiles);assert.equal(batches(),0);assert.equal((await request('getState')).sessions.length,0);safe();checks.push('Empty automatic check retains encrypted evidence privately, creates no playable/library entry or notices, and unchanged follow-up creates no journal churn');await close();
 await launch('no-preference',{preferredDevice:undefined});await page.waitForTimeout(6500);assert.equal(rows().length,0);assert.equal((await request('getState')).settings.hasPreferredDevice,false);assert.equal((await request('getState')).settings.preferredDeviceStatus,'missing');
 await page.getByRole('button',{name:'Device',exact:true}).click();await page.getByText('No preferred pendant is saved yet. Scan and connect successfully once; future launches can reconnect to that exact pendant. Earlier versions did not save this preference.',{exact:true}).waitFor();
 const emptyPreferenceReport=await diagnostics();assert.equal(emptyPreferenceReport.bluetooth.reconnect.preferenceStatus,'missing');
 await request('scan');await request('connect',{address:preferred});await until(s=>s.autoSync.lastSuccessful&&!s.capture.active);assert.equal(store.vault.load().settings.preferredDevice.address,preferred);assert.equal(fs.readFileSync(store.vault.file).includes(Buffer.from(preferred)),false);const manualConnections=rows().filter(x=>x.kind==='connect').length;await close();
 // Reopen the SAME vault/control/log: no seeded preferred device can mask a persistence defect.
 await openStore();await until(s=>s.device.status==='connected'&&!s.device.storageLoading);assert.equal((await request('getState')).settings.preferredDeviceStatus,'validated');assert.equal(rows().filter(x=>x.kind==='connect').length,manualConnections+1);assert.ok(rows().filter(x=>x.kind==='connect').every(x=>x.address===preferred));await diagnostics();safe();await close();checks.push('Legacy first-launch guidance is visible without scanning; manual validated Connect survives actual Electron exit/reopen and reconnects only the encrypted exact preference');await launch('reconnect-off',{autoConnect:false});await page.waitForTimeout(6500);assert.equal(rows().length,0);await request('scan');await request('connect',{address:preferred});await until(s=>s.autoSync.lastSuccessful&&!s.capture.active);assert.equal((await request('getState')).settings.autoConnect,false);safe();checks.push('No preferred means no automatic BLE/copy; autoConnect=false blocks retries but successful explicit manual validated connection still schedules initial automatic stored check');await close();
 passed=true;console.log(JSON.stringify({pass:true,platform:process.platform,hardware:false,bleTransportMockOnly:true,pollClockAcceleration:20,checks},null,2));
}finally{await close();if(passed)fs.rmSync(temp,{recursive:true,force:true});}})().catch(error=>{console.error(error);console.error('Retained test evidence:',temp);process.exitCode=1;});
