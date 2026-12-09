'use strict';
const { _electron:electron }=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const root=path.resolve(__dirname,'..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-runtime-'));
const python=process.env.PENDANT_PYTHON||'/tmp/pendant-local-test-venv/bin/python';
const wrapper=path.join(temp,'test-only-python');
fs.writeFileSync(wrapper,`#!${python} -I
import importlib,runpy,sys
real_import=importlib.import_module
def test_import(name,*args,**kwargs):
    if name in ('ctranslate2','faster_whisper'):
        raise ImportError('DLL load failed: PRIVATE_RECORDING_PATH PRIVATE_KEY')
    return real_import(name,*args,**kwargs)
importlib.import_module=test_import
import bleak
class TestOnlyScanner:
    @staticmethod
    async def discover(**kwargs):
        return {}
bleak.BleakScanner=TestOnlyScanner
runpy.run_path(sys.argv[-1],run_name='__main__')
`,{mode:0o755});
const hangWrapper=path.join(temp,'test-only-hanging-python');
fs.writeFileSync(hangWrapper,`#!${python} -I
import importlib,runpy,sys,time
real_import=importlib.import_module
def test_import(name,*args,**kwargs):
    if name == 'numpy':
        time.sleep(300)
    return real_import(name,*args,**kwargs)
importlib.import_module=test_import
import bleak
class TestOnlyScanner:
    @staticmethod
    async def discover(**kwargs):
        return {}
bleak.BleakScanner=TestOnlyScanner
runpy.run_path(sys.argv[-1],run_name='__main__')
`,{mode:0o755});
let app,page;const results=[];
async function request(method,args={}){return page.evaluate(({method,args})=>window.pendant.request(method,args),{method,args});}
async function state(){return request('getState');}
async function waitState(check,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){const s=await state();if(check(s))return s;await page.waitForTimeout(100);}throw new Error('Runtime test state timed out');}
async function launch(pythonPath,dataName){app=await electron.launch({args:['--no-sandbox',root],env:{...process.env,PENDANT_PYTHON:pythonPath,PENDANT_TEST_ROOT:path.join(temp,dataName),PENDANT_TEST_IMPORT:'/tmp/pendant-local-test.wav'},timeout:60000});page=await app.firstWindow();await page.waitForFunction(()=>!!window.pendant);}
(async()=>{try{
 await launch(wrapper,'partial');let s=await waitState(s=>s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting);
 assert.equal(s.runtime.capabilities.ble,true);assert.equal(s.runtime.capabilities.capture,true);assert.equal(s.runtime.capabilities.transcription,false);
 await page.getByRole('button',{name:'Device',exact:true}).click();const scan=page.getByRole('button',{name:'Scan for devices',exact:true});assert.equal(await scan.isEnabled(),true);assert.deepEqual(await request('scan'),[]);
 results.push('Transcription import failure leaves BLE scan and capture capability available');
 const imported=await request('importAudio');assert.ok(imported.sessionId);await assert.rejects(()=>request('transcribe',{sessionId:imported.sessionId}),/transcription is unavailable/);
 results.push('Main IPC blocks only the unavailable feature; encrypted import remains usable');
 await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByText('Partially available',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Copy safe diagnostics',exact:true}).click();
 const diagnostics=await app.evaluate(({clipboard})=>clipboard.readText());const report=JSON.parse(diagnostics);assert.equal(report.appVersion,'0.3.15');assert.equal(report.runtime.capabilities.transcription,false);
 for(const privateText of ['PRIVATE_RECORDING_PATH','PRIVATE_KEY',temp,root,imported.sessionId,'key_b64','modelPath','audio/'])assert.ok(!diagnostics.includes(privateText),privateText);
 results.push('Safe clipboard diagnostics exclude raw errors, paths, session IDs and keys');
 const audioPath=path.join(temp,'partial/private/audio',imported.sessionId+'.enc');const audioBefore=fs.readFileSync(audioPath);const keyPath=path.join(temp,'partial/private/test-key');const keyBefore=fs.readFileSync(keyPath);
 await request('retryRuntime');s=await waitState(s=>s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting);assert.ok(s.sessions.some(x=>x.id===imported.sessionId));assert.deepEqual(fs.readFileSync(audioPath),audioBefore);assert.deepEqual(fs.readFileSync(keyPath),keyBefore);
 assert.deepEqual(await request('scan'),[]);results.push('Retry replaces worker while preserving ciphertext, library and storage key');
 fs.mkdirSync(path.join(root,'docs/screenshots'),{recursive:true});await page.screenshot({path:path.join(root,'docs/screenshots/runtime-partial-013.png')});
 await app.close();app=null;
 await launch(path.join(temp,'missing-python'),'missing');s=await waitState(s=>!s.runtime.starting&&s.runtime.error.includes('ENOENT'));assert.equal(s.runtime.ready,false);assert.equal(s.runtime.capabilities.ble,false);assert.ok(!s.runtime.error.includes(temp));
 await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByText('Unavailable',{exact:true}).first().waitFor();
 await request('copyRuntimeDiagnostics');const missingDiag=await app.evaluate(({clipboard})=>clipboard.readText());assert.ok(!missingDiag.includes(temp));await request('retryRuntime');s=await state();assert.match(s.runtime.error,/ENOENT/);assert.equal(s.runtime.starting,false);
 const secondImport=await request('importAudio');assert.ok(secondImport.sessionId);results.push('Failed launch surfaces safe ENOENT; retry and encrypted imports still work');
 await app.close();app=null;
 await launch(hangWrapper,'hanging');
 s=await waitState(s=>s.runtime.ready&&s.runtime.transcriptionStarting&&s.runtime.transcriptionStage==='numpy');
 assert.equal(s.runtime.capabilities.ble,true);assert.equal(s.runtime.capabilities.capture,true);
 assert.ok(s.runtime.dependencies.some(d=>d.role==='core'&&d.name==='av'&&d.ok));
 assert.ok(!s.runtime.dependencies.some(d=>d.role==='core'&&d.name==='numpy'));
 await page.getByRole('button',{name:'Device',exact:true}).click();assert.equal(await page.getByRole('button',{name:'Scan for devices',exact:true}).isEnabled(),true);
 assert.deepEqual(await request('scan'),[]);const hangImport=await request('importAudio');assert.ok(hangImport.sessionId);
 console.log('Core ready; BLE scan and encrypted import passed while transcription is blocked at NumPy. Waiting for real startup timeout...');
 s=await waitState(s=>!s.runtime.transcriptionStarting&&s.runtime.transcriptionError.includes('timed out at numpy'),75000);
 assert.equal(s.runtime.ready,true);assert.equal(s.runtime.version,'0.3.15');assert.equal(s.runtime.capabilities.ble,true);assert.equal(s.runtime.capabilities.capture,true);assert.equal(s.runtime.capabilities.transcription,false);
 assert.ok(s.runtime.dependencies.some(d=>d.role==='transcription'&&d.name==='numpy'&&d.category==='startup-timeout'));
 assert.deepEqual(await request('scan'),[]);assert.ok(s.sessions.some(x=>x.id===hangImport.sessionId));
 await request('copyRuntimeDiagnostics');const hangDiag=JSON.parse(await app.evaluate(({clipboard})=>clipboard.readText()));assert.equal(hangDiag.runtime.ready,true);assert.equal(hangDiag.runtime.processIsolation,true);assert.equal(hangDiag.runtime.numericalBootstrapThreads,1);
 results.push('Real NumPy startup stall and 60-second timeout do not disable BLE, capture capability, or encrypted library');
 console.log(JSON.stringify({pass:true,platform:process.platform,tests:results},null,2));fs.mkdirSync(path.join(root,'test-results'),{recursive:true});fs.writeFileSync(path.join(root,'test-results','runtime-013.json'),JSON.stringify({pass:true,platform:process.platform,tests:results},null,2)+'\n');
}finally{if(app)await app.close();fs.rmSync(temp,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
