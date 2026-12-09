'use strict';
const {_electron:electron}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const root=path.resolve(__dirname,'..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-connection-'));
const python=process.env.PENDANT_PYTHON||'/tmp/pendant-local-test-venv/bin/python';
const wrapper=path.join(temp,'test-only-python');
fs.writeFileSync(wrapper,`#!${python} -I
import asyncio,runpy,sys
from types import SimpleNamespace
import bleak
from bleak.exc import BleakError
class TestOnlyScanner:
    @staticmethod
    async def discover(**kwargs):
        candidate=SimpleNamespace(address='PRIVATE_CANDIDATE_ADDRESS',name='Limitless test fixture')
        other=SimpleNamespace(address='PRIVATE_OTHER_ADDRESS',name='PRIVATE_HEADPHONES')
        return {candidate.address:(candidate,SimpleNamespace(local_name=candidate.name,service_uuids=[],rssi=-40)),other.address:(other,SimpleNamespace(local_name=other.name,service_uuids=[],rssi=-50))}
class TestOnlyClient:
    def __init__(self,*args,**kwargs):
        self.is_connected=False
    async def connect(self):
        await asyncio.sleep(0.3)
        cause=OSError('PRIVATE_KEY /private/recording.wav PRIVATE_CANDIDATE_ADDRESS')
        cause.winerror=-2147024891
        raise BleakError('Could not pair with device: REMOTE_DEVICE_HAS_ASSOCIATION') from cause
    async def disconnect(self):
        self.is_connected=False
bleak.BleakScanner=TestOnlyScanner
bleak.BleakClient=TestOnlyClient
runpy.run_path(sys.argv[-1],run_name='__main__')
`,{mode:0o755});
let app,page;const results=[];
async function request(method,args={}){return page.evaluate(({method,args})=>window.pendant.request(method,args),{method,args});}
(async()=>{try{
 app=await electron.launch({args:['--no-sandbox',root],env:{...process.env,PENDANT_PYTHON:wrapper,PENDANT_TEST_ROOT:path.join(temp,'private-data')},timeout:60000});page=await app.firstWindow();
 await page.waitForFunction(()=>!!window.pendant);
 for(let i=0;i<200;i++){const s=await request('getState');if(s.runtime.ready&&!s.runtime.starting&&!s.runtime.transcriptionStarting)break;await page.waitForTimeout(100);if(i===199)throw new Error('Runtime startup timed out');}
 await page.getByRole('button',{name:'Device',exact:true}).click();
 await page.getByRole('button',{name:'Scan for devices',exact:true}).click();
 await page.getByText('2 Bluetooth devices found · 1 compatible candidate',{exact:true}).waitFor();
 const disclosure=page.locator('details.other-scan-results');assert.equal(await disclosure.evaluate(el=>el.open),false);
 assert.equal(await page.getByText('PRIVATE_HEADPHONES',{exact:true}).isVisible(),false);
 assert.equal(await page.getByRole('button',{name:'Connect to Limitless test fixture',exact:true}).count(),1);
 results.push('Real worker scan prioritizes recognized pendant; other device collapsed by default');
 await disclosure.locator('summary').focus();await page.keyboard.press('Enter');
 assert.equal(await disclosure.evaluate(el=>el.open),true);assert.equal(await page.getByText('PRIVATE_HEADPHONES',{exact:true}).isVisible(),true);assert.equal(await disclosure.getByRole('button').count(),0);
 results.push('Keyboard disclosure exposes scanner evidence without unrelated Connect controls');
 await page.getByRole('button',{name:'Connect to Limitless test fixture',exact:true}).click();
 let s;
 for(let i=0;i<100;i++){s=await request('getState');if(s.device.status==='error'&&s.device.error.includes('REMOTE_DEVICE_HAS_ASSOCIATION'))break;await page.waitForTimeout(100);if(i===99)throw new Error('Expected connection rejection did not arrive');}
 assert.equal(s.device.stage,'pairing');assert.equal(s.runtime.ready,true);assert.equal(s.runtime.capabilities.ble,true);assert.equal(s.runtime.capabilities.transcription,true);
 assert.match(s.device.error,/Windows pairing/);assert.ok(!s.device.error.includes('PRIVATE_KEY'));
 results.push('Pairing rejection reaches UI with fixed status while runtime and transcription remain available');
 await page.getByRole('button',{name:'Copy safe connection diagnostics',exact:true}).click();
 await page.getByText('Safe connection diagnostics copied. No recordings, paths, device identifiers or keys included.',{exact:true}).waitFor();
 const text=await app.evaluate(({clipboard})=>clipboard.readText());const report=JSON.parse(text);
 assert.equal(report.appVersion,'0.3.15');assert.equal(report.bluetooth.lastConnection.phase,'pairing');assert.equal(report.bluetooth.lastConnection.pairingStatus,'REMOTE_DEVICE_HAS_ASSOCIATION');assert.equal(report.bluetooth.lastConnection.winerror,-2147024891);
 assert.deepEqual(report.bluetooth.lastScan,{receivedDevices:2,recognizedCandidates:1,durationSeconds:6});
 for(const privateText of ['PRIVATE_KEY','PRIVATE_CANDIDATE_ADDRESS','PRIVATE_OTHER_ADDRESS','PRIVATE_HEADPHONES','/private/',temp,root,'recording.wav','key_b64'])assert.ok(!text.includes(privateText),privateText);
 results.push('Device clipboard report retains native status/code and counts but no identifiers, raw errors, files or keys');
 await page.screenshot({path:path.join(root,'docs/screenshots/connection-error-013.png')});
 const result={pass:true,platform:process.platform,tests:results};console.log(JSON.stringify(result,null,2));fs.mkdirSync(path.join(root,'test-results'),{recursive:true});fs.writeFileSync(path.join(root,'test-results','connection-013.json'),JSON.stringify(result,null,2)+'\n');
}finally{if(app)await app.close();fs.rmSync(temp,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
