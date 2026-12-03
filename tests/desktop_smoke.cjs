'use strict';
const { _electron: electron }=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const root=path.resolve(__dirname,'..');
const testRoot=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-desktop-'));
const exportPath=path.join(os.tmpdir(),`pendant-export-${Date.now()}.txt`);
const results=[];
let desktop,page;
const env={...process.env,PENDANT_TEST_ROOT:testRoot,PENDANT_TEST_IMPORT:'/tmp/pendant-local-test.wav',PENDANT_TEST_EXPORT:exportPath,HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1'};
async function launch(){
 desktop=await electron.launch({args:['--no-sandbox',root],env,timeout:60000});
 page=await desktop.firstWindow();
 await page.waitForFunction(()=>!!window.pendant,undefined,{timeout:30000});
 await until(s=>s.runtime.ready&&s.runtime.capabilities.transcription&&!s.runtime.transcriptionStarting,60000);
 page.on('pageerror',err=>{throw err;});
}
async function request(method,args={}){return page.evaluate(({method,args})=>window.pendant.request(method,args),{method,args});}
async function state(){return request('getState');}
async function until(check,timeout=120000){const start=Date.now();while(Date.now()-start<timeout){const s=await state();if(check(s))return s;await page.waitForTimeout(200);}throw new Error('Timed out waiting for desktop state');}
(async()=>{
 try{
  await launch();
  let s=await state();assert.equal(s.runtime.transcriptionBootstrappedBeforeInput,true);assert.equal(s.sessions.length,0);assert.ok(s.settings.modelPath.endsWith(path.join('models','tiny')));results.push('Empty library; bundled model selected; native runtime ready');
  const prefs=await desktop.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows()[0];const p=w.webContents.getLastWebPreferences();return {node:p.nodeIntegration,isolated:p.contextIsolation,sandbox:p.sandbox};});
  assert.equal(prefs.node,false);assert.equal(prefs.isolated,true);assert.equal(prefs.sandbox,true);
  assert.equal(await page.evaluate(()=>typeof window.require),'undefined');results.push('Renderer Node access disabled, sandbox/context isolation enabled');
  const network=await page.evaluate(async()=>{try{await fetch('https://example.com');return false;}catch{return true;}});assert.ok(network);results.push('Renderer external network blocked');
  fs.mkdirSync(path.join(root,'docs/screenshots'),{recursive:true});
  await page.screenshot({path:path.join(root,'docs/screenshots/library-empty.png')});
  const imported=await request('importAudio');assert.ok(imported.sessionId);const sid=imported.sessionId;
  s=await state();assert.equal(s.sessions.length,1);assert.equal(s.sessions[0].source,'import');
  const playback=await request('getAudio',{sessionId:sid});assert.ok(playback.dataUrl.startsWith('data:audio/wav;base64,'));results.push('Imported actual audio, encrypted persistence and in-memory playback');
  await request('transcribe',{sessionId:sid});
  s=await until(s=>!s.transcription.busy);const rec=s.sessions.find(x=>x.id===sid);
  assert.equal(rec.status,'ready',rec.error);assert.ok(rec.segments.length>0);
  assert.match(rec.segments.map(x=>x.text).join(' '),/local/i);results.push('Real bundled Tiny CPU transcription completed');
  // Pick actual UI session, exercising the subscribed renderer and detail view.
  await page.getByText(rec.title,{exact:true}).first().click();
  await page.waitForTimeout(300);
  await page.screenshot({path:path.join(root,'docs/screenshots/library-transcript.png')});
  const edited=rec.segments.map((seg,i)=>({...seg,text:i===0?'Authoritative edited transcript.':seg.text}));
  await request('updateSession',{sessionId:sid,title:'Desktop test recording',segments:edited});
  const updated=(await state()).sessions.find(x=>x.id===sid);assert.ok(updated.originalTranscript.segments.length);assert.equal(updated.revisions.length,1);assert.notEqual(updated.revisions[0].segments[0].text,updated.segments[0].text);
  await assert.rejects(()=>request('transcribe',{sessionId:sid}),/edited transcript/);results.push('User edit authoritative; reprocessing blocked');
  const out=await request('exportSession',{sessionId:sid,format:'txt'});assert.ok(out.saved);assert.match(fs.readFileSync(exportPath,'utf8'),/Authoritative edited transcript/);results.push('Explicit plaintext TXT export contains edited transcript');
  const vaultFile=path.join(testRoot,'private/library.enc');assert.ok(!fs.readFileSync(vaultFile).includes(Buffer.from('Authoritative edited transcript')));results.push('Transcript absent from ciphertext vault');
  await desktop.close();desktop=null;await launch();s=await state();assert.equal(s.sessions.length,1);assert.equal(s.sessions[0].userEdited,true);results.push('Encrypted library and edits persisted across app restart');
  await request('deleteSession',{sessionId:sid});s=await state();assert.equal(s.sessions.length,0);assert.ok(!fs.existsSync(path.join(testRoot,'private/audio',sid+'.enc')));
  await desktop.close();desktop=null;await launch();s=await state();assert.equal(s.sessions.length,0);results.push('Deletion removes audio and survives restart without resurrection');
  await assert.rejects(()=>request('getAudio',{sessionId:'../../secret'}));results.push('IPC rejects path traversal');
  fs.mkdirSync(path.join(root,'test-results'),{recursive:true});fs.writeFileSync(path.join(root,'test-results','desktop-smoke.json'),JSON.stringify({pass:true,platform:process.platform,tests:results},null,2)+'\n');
  console.log(JSON.stringify({pass:true,tests:results},null,2));
 }finally{if(desktop)await desktop.close();fs.rmSync(testRoot,{recursive:true,force:true});fs.rmSync(exportPath,{force:true});}
})().catch(err=>{console.error(err);process.exitCode=1;});
