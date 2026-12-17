'use strict';
const { app, BrowserWindow, ipcMain, dialog, safeStorage, Tray, Menu, powerMonitor, session, clipboard, desktopCapturer, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Vault, atomicWrite, id, segments, exportText } = require('./core.cjs');
const { NativeWorker } = require('./worker.cjs');
const { safeBluetoothRecord, scanSummary, safeCaptureRecord, safeStorageRecord } = require('./bluetooth.cjs');
const {preferredDevice,preferenceStatus,validatedPreferredConnection,rememberPreferred,safeCopyDiagnostics,copyFailure,migrateIntegrity,integrityStatus,markInterrupted,ownAudioComplete,runLossesOutsideParts,partLossFree,markCoverageShortfall,missingInsideWarning,repairAudioMetadata,needsAudioInspection,upsertPart,automaticEvidenceOnly}=require('./refinements.cjs');
const {Polling,fingerprint,validSyncMinutes,upgradeSyncDefault}=require('./polling.cjs');
const {AutoTranscription,enrollCapture,enrollPart,enrollUpgrade,hasTranscript}=require('./autotranscription.cjs');
const {MeetingRecorder}=require('./meeting.cjs');
const {StatePump}=require('./state_pump.cjs');
const {createPendantLog}=require('./pendant_log.cjs');
const captureExports=require('./exports.cjs');
const categories=require('./categories.cjs');
const backup=require('./backup.cjs');
const guide=require('./guide.cjs');
const calendar=require('./calendar.cjs');
const calendarSync=require('./calendar_sync.cjs');
const {createUpdateChecker}=require('./updates.cjs');
// Read once (a new calendar-oauth.json takes effect after a restart).
let calendarConfigCache=null;
const calendarConfig=()=>{if(!calendarConfigCache){try{calendarConfigCache=calendarSync.loadConfig(calendarSync.configPaths({packaged:app.isPackaged,resourcesPath:process.resourcesPath,userData:app.getPath('userData')}));}catch{calendarConfigCache={};}}return calendarConfigCache;};
let calendarSyncing=false,calendarSyncTimer=null,calendarRun=null,calendarAgain=false;
// Two-way sync of every connected calendar (pushes local changes first). A sync asked
// for while one runs (an edit, Sync now) runs again right after it, never 10 minutes later.
function syncCalendars(){
  if(!library||shuttingDown)return Promise.resolve();
  if(calendarRun){calendarAgain=true;return calendarRun;}
  // The body starts on the next microtask, after calendarRun is set: run inline, a sync
  // with nothing to do (no accounts yet) would clear calendarRun before it was assigned
  // and leave a finished run in place for ever, so no later sync would start (0.3.1).
  calendarRun=Promise.resolve().then(async()=>{
    try{
      do{
        calendarAgain=false;
        const cal=calendar.ensure(library);if(!cal.accounts.length)break;
        calendarSyncing=true;broadcast();const config=calendarConfig();
        for(const account of [...cal.accounts]){
          try{await calendarSync.syncAccount(cal,account,config[account.provider]||{});}
          catch(e){account.error=e?.status===401||/sign in/i.test(String(e?.message))?'Sign-in expired. Disconnect this calendar and connect it again.':String(e?.message||'Calendar sync failed.').slice(0,300);}
          // Disconnected while it synced: drop what the sync brought back.
          if(!cal.accounts.includes(account))cal.events=cal.events.filter(e=>e.accountId!==account.id);
        }
      }while(calendarAgain&&!shuttingDown);
    }finally{calendarSyncing=false;calendarRun=null;persist();}
  });
  return calendarRun;
}
function syncCalendarsSoon(){clearTimeout(calendarSyncTimer);calendarSyncTimer=setTimeout(()=>void syncCalendars(),3000);calendarSyncTimer.unref?.();}
// Auto-record (laundry list 11, 12): 1 minute before a meeting marked for it
// (or every meeting with Auto-record all), start Record this PC in the window
// (Chromium needs a user gesture to capture PC audio: executeJavaScript grants
// one); stop it 2 minutes after the meeting ends.
function inRenderer(fn,args){
  if(!win||win.isDestroyed())return Promise.resolve(false);
  return win.webContents.executeJavaScript(`window.${fn}?window.${fn}(${JSON.stringify(args||{})}):false`,true).catch(()=>false);
}
async function autoRecordTick(){
  if(!library||!meetingRecorder||shuttingDown)return;
  const now=Date.now(),m=meetingRecorder.snapshot();
  if(m.active){if(m.eventId&&calendar.dueToStop(library,m.eventId,now))await inRenderer('__pendantAutoStop');return;}
  const e=calendar.dueToStart(library,now);if(!e)return;
  calendar.markStarted(library,e.id,now);persist();
  const started=await inRenderer('__pendantAutoRecord',{eventId:e.id,title:e.title,microphone:calendar.ensure(library).microphone});
  note(started?`Recording “${e.title}” on this PC (auto-record). It stops 2 minutes after the meeting ends.`:`Could not start recording “${e.title}” automatically. Open UnWind and use Record this PC.`);
}
const userGuide=()=>guide.loadGuide({packaged:app.isPackaged,resourcesPath:process.resourcesPath});
let backupProgress=null;
const {SearchIndex}=require('./search.cjs');
const {SemanticIndex,hybridSearch,listEmbedModels}=require('./semantic.cjs');
// One in-memory search index over Lifelog conversations and imported history
// (electron/search.cjs). Never written to disk; Ask and the MCP server reuse it.
let searchIndex=null,semanticIndex=null,semanticTimer=null;
// Ask (chat over the local AI) and the opt-in local MCP server (electron/assistant.cjs).
const {Assistant}=require('./assistant.cjs');
let assistant=null;
function askEvent(data){if(win&&!win.isDestroyed())win.webContents.send('pendant:ask',data);}
function searchCore(){if(!searchIndex)searchIndex=new SearchIndex({conversations:()=>currentConversations().list,sessions:()=>library?.sessions||[],history:()=>history});return searchIndex;}
// Meaning search (embeddings from the local AI server), stored encrypted next to the vault.
function semanticCore(){if(!semanticIndex&&root&&key)semanticIndex=new SemanticIndex({searchIndex:()=>searchCore(),config:()=>({endpoint:library?.settings?.aiEndpoint||'',model:typeof library?.settings?.embedModel==='string'?library.settings.embedModel:''}),file:path.join(root,'semantic.enc'),key,onChange:()=>broadcastThrottled()});return semanticIndex;}
function scheduleSemantic(delay=0){if(semanticTimer)clearTimeout(semanticTimer);semanticTimer=setTimeout(()=>{semanticTimer=null;if(!shuttingDown&&library?.settings?.aiEndpoint&&library.settings.embedModel!=='off')void semanticCore()?.update();},delay);semanticTimer.unref?.();}
let meetingRecorder=null;
const {buildConversations,gapMinutes,GAP_CHOICES,recordedTimes,compareKeep}=require('./conversations.cjs');
const {HistoryStore}=require('./history.cjs');
const conversationEdits=require('./conversation_edits.cjs');
let lastConversationUndo=null;
const {safeEncryptionStatus,recoveryInput,lastGroupInput,tokenInput,safeRecoveryKeys,safePrepared,ENCRYPTION_OFF}=require('./encryption.cjs');
const {AiQueue,applyAi,aiReminderId,listModels,localEndpoint,resolveDue}=require('./ai.cjs');
let aiQueue=null;
// Built-in local AI engine (llama.cpp llama-server, electron/llm_engine.cjs): started on first AI request.
const {LlmEngine,syncBuiltin,applyEngineChoice,installPrompt,engineChoice}=require('./llm_engine.cjs');
let llmEngine=null;
let history=null,historyImport=null;
app.setAppUserModelId('local.pendant.companion');
const testRoot = !app.isPackaged && process.env.PENDANT_TEST_ROOT;
// Data folder: %LOCALAPPDATA%\UnWind, moved from %LOCALAPPDATA%\Pendant Local on the first start after the rename (electron/data_folder.cjs).
let dataFolder=null;
if(process.platform==='win32'&&!testRoot){
  dataFolder=require('./data_folder.cjs').migrateDataFolder(process.env.LOCALAPPDATA||path.join(app.getPath('home'),'AppData','Local'));
  if(dataFolder.outcome==='in-use'){dialog.showErrorBox('Close Pendant Local first','UnWind is the new name of Pendant Local. It moves your library to its new folder on its first start, but Pendant Local (or a window showing its folder) is still open.\n\nClose Pendant Local, including its icon in the system tray, then start UnWind again. Nothing was changed.');app.exit(0);}
  else{fs.mkdirSync(dataFolder.dir,{recursive:true});app.setPath('userData',dataFolder.dir);}
}
if (testRoot) {
  const resolved=path.resolve(testRoot);
  if (!resolved.startsWith(path.resolve(os.tmpdir())+path.sep)) throw new Error('Test data must be isolated under the temporary directory.');
  app.setPath('userData',resolved);
}
// `UnWind.exe --quit` asks the running app to quit properly (workers shut down, journals
// closed). Closing the window only hides it to the tray, so an update or a switch of builds
// had no clean way to stop it. With nothing running, --quit just exits.
const quitRequested=(process.argv||[]).includes('--quit');
if (dataFolder?.outcome!=='in-use'&&(!app.requestSingleInstanceLock()||quitRequested)) { app.quit(); }
let win, tray, vault, library, key, worker, sttWorker, root, quitting=false, shuttingDown=false;
let transcriptionEpoch=0, inferenceOutstanding=false, operationBusy=false;
let runtimeStarting=false, transcriptionStarting=false, sttGeneration=0;
let autoTranscription=null,inferenceDone=null,cancelInferencePending=null;
let device={status:'disconnected',name:'',address:'',error:''};
let reconnectEpoch=0, reconnectAttempted=false, reconnectSuppressed=false, manualOperationSeen=false;
let connectionEpoch=0,playbackSession=null,polling=null,syncAttempt=null;
// Accelerate only this controller's clock in isolated, unpackaged source tests.
const pollScale=testRoot&&/^\d{1,3}$/.test(process.env.PENDANT_TEST_POLL_SCALE||'')?Math.max(1,Number(process.env.PENDANT_TEST_POLL_SCALE)):1;
const clockStart=Date.now(),pollNow=()=>clockStart+(Date.now()-clockStart)*pollScale;
let bluetooth={lastScan:null,lastConnection:null};
let capture={active:false,sessionId:null,startedAt:null,frames:0,seconds:0,gaps:0};
let captureReport=null;
// Opt-in pendant audio encryption status from the worker (never a key).
let encryption={...ENCRYPTION_OFF};
let transcription={busy:false,sessionId:null,progress:0,automatic:false};
let runtime={ready:false,version:'',error:'Starting the local runtime…',platform:process.platform,packaged:app.isPackaged,capabilities:{storage:false,ble:false,capture:false,transcription:false},dependencies:[],coreError:'',transcriptionError:'',coreStage:'',transcriptionStage:''};
let notices=[];
let updates=null; // the daily check for a newer public release (electron/updates.cjs)
const MAX_IMPORT=50*1024*1024;
// Size of the audio folder for Settings → Storage. Summing thousands of files took
// ~260 ms on every state update (3,569 files, 2026-12-02) and starved the main process
// during copies, so it is refreshed in the background at most every 30 seconds.
let audioBytes={value:0,at:0,busy:false,root:null};
function storageBytes(){
  const now=Date.now();
  if(root&&!audioBytes.busy&&(audioBytes.root!==root||now-audioBytes.at>=30000)){
    audioBytes.busy=true;const dir=path.join(root,'audio'),from=root;
    (async()=>{let total=0;try{for(const file of await fs.promises.readdir(dir)){try{total+=(await fs.promises.stat(path.join(dir,file))).size;}catch{}}}catch{}
      const changed=total!==audioBytes.value;audioBytes={value:total,at:Date.now(),busy:false,root:from};if(changed)broadcastThrottled();})();
  }
  return audioBytes.root===root?audioBytes.value:0;
}
function snapshot() {
  const bytes=storageBytes();
  const sessions=(library?.sessions||[]).map(s=>({...s,audioAvailable:!!vault?.hasAudio(s.id)&&!s.audioValidationError,journalRetained:!!vault?.hasJournal(s.id)}));
  const settings={...(library?.settings||{modelPath:'',language:'',closeToTray:false})};
  const preferred=preferredDevice(settings);delete settings.preferredDevice;delete settings.evidenceKept;
  settings.hasPreferredDevice=!!preferred;settings.preferredDeviceStatus=preferenceStatus(library?.settings);settings.preferredDeviceName=preferred?.name||'';
  settings.conversationGapMinutes=gapMinutes(settings);
  settings.modelName=library?.settings?.modelPath?path.basename(library.settings.modelPath):'';settings.betterModel=betterModelName()||'';
  let historySummary=null;
  try{const h=history?.summary();if(h)historySummary={conversations:h.conversations||0,reminders:h.reminders||0,chats:h.chats||0,importedAt:h.importedAt||null,days:h.days||{}};}catch{historySummary={error:'Imported Limitless history could not be opened. Nothing was changed.'};}
  dropStaleDuplicateScan();
  const {list:conversations,stats:conversationStats}=currentConversations();
  return {appVersion:app.getVersion(),meeting:meetingRecorder?.snapshot()||{active:false},micFault:micStatus?.fault?{...micStatus,restartedAt:micRestart}:null,pendant:pendantVitals||pendantContact?{...(pendantVitals||{heardMs:null}),contactMs:pendantContact}:null,telemetryBackfill,lastAutoFree,mcp:assistant?.mcpSnapshot()||null,semantic:semanticIndex?.status()||null,llmEngine:llmEngine?{...llmEngine.snapshot(),choice:engineChoice(library?.settings||{})}:null,transcriptionHardware,modelInstall,sessions,conversations,conversationStats,backupProgress,calendar:library?{...calendar.snapshot(library),providers:Object.fromEntries(Object.keys(calendarSync.PROVIDERS).map(p=>[p,{label:calendarSync.PROVIDERS[p].label,configured:!!calendarConfig()[p]?.clientId}])),syncing:calendarSyncing}:null,categories:library?categories.snapshot(library):{list:[],byCapture:{}},duplicateScan,historySummary,historyImport,ai:aiQueue?.snapshot()||null,update:updates?.snapshot()||null,settings,autoSync:polling?.snapshot(),autoTranscription:autoTranscription?.snapshot(),runtime:{...runtime,starting:runtimeStarting,transcriptionStarting},device,encryption,capture,transcription,storage:{encrypted:!!vault,location:root||'',bytes},notices};
}
// Conversations are rebuilt only when something they are derived from changes:
// recordings (ids, timing, transcripts, titles), tombstones, AI results or the gap.
// Array identities catch replaced segments/timelines without walking them.
const arrayTokens=new WeakMap();let arrayToken=0;
const token=value=>{if(!Array.isArray(value))return 0;let t=arrayTokens.get(value);if(!t){t=++arrayToken;arrayTokens.set(value,t);}return `${t}.${value.length}`;};
function sessionsSignature(){
  if(!library)return '';
  const parts=[library.tombstones?.length||0];
  for(const s of library.sessions||[])parts.push(s.id,s.duration,s.status,s.source,s.createdAt,s.title,s.titleEdited===true,s.userEdited===true,s.evidenceOnly===true,s.emptyDevice===true,s.editedAt||'',s.transcriptionCompletedAt||'',s.recordedStart||0,s.recordedEnd||0,token(s.timeline),token(s.segments),s.autoTranscription?.state||'',s.groupId||'');
  return JSON.stringify(parts);
}
function conversationSignature(){
  const parts=[sessionsSignature(),gapMinutes(library?.settings)];
  for(const [k,v] of Object.entries(library?.ai||{}))parts.push(k,v?.hash||'',v?.at||'');
  for(const [k,v] of Object.entries(library?.conversationEdits||{}))parts.push(k,v?.editedAt||'');
  return JSON.stringify(parts);
}
let conversationCache=null;
function currentConversations(){
  if(!library)return {list:[],stats:{}};
  const sig=conversationSignature();
  if(conversationCache?.sig!==sig){
    const gone=new Set(library.tombstones),live=library.sessions.filter(s=>!gone.has(s.id)),stats={};
    conversationCache={sig,list:conversationEdits.applyEdits(applyAi(buildConversations(live,library.settings,stats),library.ai,live),library.conversationEdits,live),stats};
  }
  return conversationCache;
}
// A duplicate scan describes which recordings existed and which were edited;
// adding, removing or editing recordings voids it. Transcription progress does
// not (removeDuplicates scans again after the user confirms and re-checks every
// item, including transcripts), so a scan stays usable during a backlog.
function duplicateSignature(){
  if(!library)return '';
  const parts=[library.tombstones?.length||0];
  for(const s of library.sessions||[])parts.push(s.id,s.userEdited===true,s.titleEdited===true,s.groupId||'',s.evidenceOnly===true);
  return JSON.stringify(parts);
}
let duplicateScanSignature=null;
// Duplicate scan entries name each copy as the Library lists it: title plus part number.
const duplicateTitle=s=>`${typeof s.title==='string'&&s.title.trim()?s.title.trim():'Untitled recording'}${Number.isInteger(s.partIndex)&&s.partIndex>0?` · Part ${s.partIndex}`:''}`;
const isoTime=(...values)=>{for(const v of values){const t=typeof v==='string'?Date.parse(v):v;if(Number.isFinite(t)&&Math.abs(t)<=8.64e15)return new Date(t).toISOString();}return '';};
// Copies Lifelog hides because their whole recorded time is already shown from
// another pendant copy (the pendant records one thing at a time). Older app
// versions made such copies before pages were fingerprinted, so the page scan
// cannot prove them. scanDuplicates applies the same keep rules to these as to
// page-proven copies (edited, renamed, sole transcript, holder audio).
// What the user is told when they start something while another desktop
// operation runs: name the running one, so the wait has a reason.
let runningOperation=null;
const BUSY_REASONS={findDuplicates:'the duplicate search is complete',removeDuplicates:'the duplicates are removed',syncNow:'the pendant copy finishes',startStoredSync:'the pendant copy finishes',releaseSyncedStorage:'pendant space is freed',importAudio:'the import finishes',importLimitless:'the Limitless import finishes',transcribe:'the transcription starts',upgradeTranscripts:'the transcript upgrade starts',installTranscriptionModel:'the download starts',installLlmModels:'the download starts',scan:'the pendant search finishes',connect:'the pendant connects',refreshPendantStatus:'the pendant status is read',startupReconnect:'the pendant reconnects',restartPendant:'the pendant restarts',calendarConnect:'the calendar sign-in finishes',exportEverything:'the export finishes',importExport:'the import finishes',automaticCheck:'the automatic pendant check finishes'};
function busyMessage(method){return BUSY_REASONS[method]?`Please wait until ${BUSY_REASONS[method]}.`:'Another desktop operation is in progress. Please wait.';}
function overlapCopies(){
  const hidden=currentConversations().stats?.hiddenCopies||[];
  const gone=new Set(library?.tombstones||[]),byId=new Map((library?.sessions||[]).map(s=>[s.id,s]));
  const out=[];
  for(const {sessionId,heldBy} of hidden){
    const s=byId.get(sessionId);
    if(!s||gone.has(s.id)||s.source!=='pendant'||s.userEdited===true||!Array.isArray(heldBy)||!heldBy.length)continue;
    if(!heldBy.every(id=>byId.has(id)&&!gone.has(id)))continue;
    out.push({s,holders:heldBy});
  }
  return out;
}
function dropStaleDuplicateScan(){if(duplicateScan&&duplicateScanSignature!==duplicateSignature()){duplicateScan=null;duplicateScanSignature=null;}}
// Automatic sync status on disk (no audio, names or identifiers), so a stalled
// sync can be diagnosed without the window.
let lastSyncNote='';
function noteSyncStatus(){
  try{
    const p=polling?.snapshot();if(!p)return;
    const note=JSON.stringify({at:new Date().toISOString(),status:p.status,failures:p.failures,nextCheck:p.nextCheck,checking:p.checking,
      busy:{operation:operationBusy,background:backgroundBusy,capture:capture.active,playback:!!playbackSession,manualInference:manualInference(),device:device.status},lastAutoFree,
      waiting:typeof worker?.waiting==='function'?worker.waiting():[]});
    if(note.slice(note.indexOf(',')) === lastSyncNote)return;lastSyncNote=note.slice(note.indexOf(','));
    if(root)fs.writeFileSync(path.join(root,'audio','.sync-status.json'),note);
  }catch{}
}
// The window's state updates are paced (state_pump.cjs): one at a time, acknowledged,
// collapsed while the window is busy or hidden. Unpaced, a long copy killed the page.
const windowUp=()=>!!win&&!win.isDestroyed()&&!win.webContents.isCrashed();
const windowVisible=()=>windowUp()&&win.isVisible()&&!win.isMinimized();
const statePump=new StatePump({send:()=>{if(!windowUp())return false;win.webContents.send('pendant:state',snapshot());},visible:windowVisible});
function broadcast() { statePump.request(); updateTray(); }
// Copy progress (many events a second) goes as a small patch, never the whole state.
let lastCapturePatch=0;
function broadcastCapture(){
  const now=Date.now();if(now-lastCapturePatch<400)return;lastCapturePatch=now;
  if(windowVisible())win.webContents.send('pendant:patch',{capture});
}
function persist() { dropStaleDuplicateScan(); if(vault) vault.save(library); broadcast(); autoTranscription?.kick(); aiQueue?.kick(); }
// Deleting a recording also deletes what the local AI derived from it: the
// results of every conversation it was part of and their reminder records.
// Call before the sessions leave library.sessions.
function forgetDerived(sessionIds){
  const gone=new Set(sessionIds),status=library.reminderStatus||{},saved=library.aiReminders||{},ai=library.ai||{};
  const affected=new Set(Object.keys(ai).filter(cid=>[...gone].some(sid=>cid.startsWith(`c_${sid}_`))));
  for(const c of currentConversations().list){
    if(!c.spans.some(span=>gone.has(span.sessionId)))continue;
    affected.add(c.id);
    for(const a of c.actionItems||[])delete status[aiReminderId(c.spans[0].sessionId,a.text)];
  }
  for(const cid of affected){
    const first=/^c_(.+)_\d+$/.exec(cid)?.[1];
    for(const a of ai[cid]?.actionItems||[])if(first)delete status[aiReminderId(first,a.text)];
    delete ai[cid];
    for(const key of Object.keys(status))if(key.startsWith(`ai_${cid}_`))delete status[key];
  }
  for(const [rid,r] of Object.entries(saved))if((r?.sessionIds||[]).some(sid=>gone.has(sid))){delete saved[rid];delete status[rid];}
}
// Removing a part AS A DUPLICATE loses no recorded moment: its holders keep
// the audio, so reminders the person acted on move to the holders with their
// status, and only AI results keyed to the removed part's own conversations go.
// Part 1 of a stored copy heads its group: the other parts, the worker's part
// catalog and recovery journals all name it. Removing a repeated part 1 whose
// group keeps other parts therefore keeps its record as an audio-free group
// head (the same marker a sync leaves when part 1 holds no audio), which the
// Library and Lifelog already hide.
function headsKeptParts(s,removing){return library.sessions.some(x=>x.groupId===s.id&&x.id!==s.id&&!removing.has(x.id)&&!library.tombstones.includes(x.id));}
function keepAsGroupHead(s,holders){
  forgetDuplicate(s.id,holders);
  for(const k of ['segments','revisions','originalTranscript','autoTranscription','transcriptionCompletedAt','model'])delete s[k];
  Object.assign(s,{segments:[],evidenceOnly:true,groupEvidence:true,duplicateRemoved:true,audioFormat:'',duration:0,bytes:0,error:'Its audio repeated another copy and was removed. Playable audio is in the linked parts.'});
}
function forgetDuplicate(sid,holders){
  const ai=library.ai||{},saved=library.aiReminders||{};
  for(const cid of Object.keys(ai))if(cid.startsWith(`c_${sid}_`))delete ai[cid];
  for(const r of Object.values(saved))if(r&&Array.isArray(r.sessionIds)&&r.sessionIds.includes(sid))r.sessionIds=[...new Set(r.sessionIds.flatMap(x=>x===sid?holders:[x]))];
}
const reminderText=t=>String(t||'').toLowerCase().replace(/\s+/g,' ').trim();
// A saved AI reminder's local due date, resolved again from its phrase when it was saved before dueDate existed.
const savedDue=r=>{const d=typeof r.dueDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(r.dueDate)?r.dueDate:resolveDue(r.dueText,r.sourceStart);return d?{dueDate:d}:{};};
const limitlessDefault=r=>r.completedAt?'done':r.status==='accepted'?'accepted':'suggested';
// Action items of the current AI results, one entry per distinct id.
function liveAiReminders(){
  const out=[],seen=new Set();
  for(const c of currentConversations().list)for(const a of c.actionItems||[]){
    const rid=aiReminderId(c.spans[0]?.sessionId||c.id,a.text);if(seen.has(rid))continue;seen.add(rid);
    out.push({id:rid,legacyId:`ai_${c.id}_${crypto.createHash('sha256').update(a.text).digest('hex').slice(0,10)}`,source:'ai',title:a.text,body:'',createdAt:Date.parse(library.ai?.[c.id]?.at)||c.end,dueText:a.due||'',...(a.dueDate?{dueDate:a.dueDate}:{}),sourceStart:c.start,blurb:c.title,sessionIds:[...new Set(c.spans.map(span=>span.sessionId))]});
  }
  return out;
}
function tombstone(s,holders=null){
  if(holders?.length)forgetDuplicate(s.id,holders);else forgetDerived([s.id]);
  library.tombstones.push(s.id);library.sessions=library.sessions.filter(x=>x.id!==s.id);
  if(playbackSession===s.id)playbackSession=null;
}
function note(text) { notices=[...notices.slice(-4),text]; broadcast(); }
// Startup recovery reports one notice per distinct message, with a count,
// instead of one identical banner per recovered copy.
let recoveryCounts=new Map();
const RECOVERY_PLURALS=[
  [/^No playable stored audio was verified\b/,n=>`${n} stored copies hold no playable audio; their encrypted evidence is kept`],
  [/^Playable audio preserved; source custody\/integrity verification failed\b|^Saved audio exists but source integrity was not verified\b/,n=>`${n} stored copies kept playable audio, but their source integrity was not verified; their encrypted evidence is kept`],
  [/^An interrupted recording left a file that could not be turned into audio\b/,n=>`${n} interrupted recordings left files that could not be turned into audio. The files are kept, and anything still on the pendant is copied again at the next sync`],
];
function recoveryNotice(text,n){if(n<2)return text;const plural=RECOVERY_PLURALS.find(([re])=>re.test(text));return plural?plural[1](n):`${n} recordings: ${text}`;}
function noteRecovery(text){
  if(typeof text!=='string'||!text)return;
  const n=(recoveryCounts.get(text)||0)+1,previous=n>1?recoveryNotice(text,n-1):null;recoveryCounts.set(text,n);
  notices=[...notices.filter(x=>x!==previous).slice(-4),recoveryNotice(text,n)];broadcast();
}
function getSession(value) { const sid=id(value),s=library.sessions.find(s=>s.id===sid); if(!s||library.tombstones.includes(sid)) throw new Error('This session no longer exists.'); return s; }
function dependencyMessage(capability){const groups={ble:['bleak','cryptography'],capture:['bleak','av','cryptography'],transcription:['av','numpy','ctranslate2','faster_whisper','cryptography']};const failed=(runtime.dependencies||[]).filter(d=>!d.ok&&(!capability||((capability==='transcription'?d.role!=='core':d.role!=='transcription')&&groups[capability]?.some(n=>d.name.startsWith(n)))));return failed.map(d=>`${d.name}: ${d.category==='native-dll'?'native DLL could not load':d.missingModule?'missing '+d.missingModule:d.kind||'import failed'}${d.winerror?' (Windows '+d.winerror+')':''}`).join('; ');}
function runtimeError(){runtime.error=[runtime.coreError,runtime.transcriptionError,transcriptionStarting?`Checking transcription dependency: ${runtime.transcriptionStage||'launching Python'}… Bluetooth has its own process.`:''].filter(Boolean).join(' ');}
function recordDependency(role,record){
  if(!record||typeof record.name!=='string'||!/^[A-Za-z_][A-Za-z0-9_.]{0,120}$/.test(record.name))return;
  const safe={role,name:record.name,ok:!!record.ok};
  for(const field of ['kind','missingModule'])if(typeof record[field]==='string'&&/^[A-Za-z_][A-Za-z0-9_.]{0,120}$/.test(record[field]))safe[field]=record[field];
  if(['native-dll','missing-package','import-failed','startup-timeout','process-exit'].includes(record.category))safe.category=record.category;
  if(Number.isInteger(record.winerror))safe.winerror=record.winerror;
  runtime.dependencies=[...runtime.dependencies.filter(d=>d.role!==role||d.name!==safe.name),safe];
}
function needWorker(capability) {if(!(capability==='transcription'?sttWorker:worker)||!runtime.ready)throw new Error(runtime.error||'Local processing is not ready.');if(capability&&!runtime.capabilities[capability])throw new Error(`Local ${capability} is unavailable. ${dependencyMessage(capability)} Open Settings for runtime diagnostics.`);}
function title(value,fallback) { if(value===undefined) return fallback; if(typeof value!=='string'||!value.trim()||value.length>300) throw new Error('Use a title between 1 and 300 characters.');return value.trim();}
function confirm(message,detail,accept='Continue') {
  if(testRoot) return Promise.resolve(true);
  return dialog.showMessageBox(win,{type:'warning',title:'UnWind',message,detail,buttons:['Cancel',accept],defaultId:0,cancelId:0,noLink:true}).then(r=>r.response===1);
}
async function openFile(options,envKey) {
  if(testRoot&&process.env[envKey]) return {canceled:false,filePaths:[process.env[envKey]]};
  return dialog.showOpenDialog(win,options);
}
function captureItems(rootId){const group=library.sessions.find(s=>s.id===rootId)?.groupId||rootId;return library.sessions.filter(s=>s.id===group||s.groupId===group);}
// Stored parts copied before timelines existed get theirs from their retained
// .source journals, one part at a time and never while a copy is running.
// Only descriptive timeline fields change; audio, transcripts and custody do not.
// Set the pendant clock after each connection, as the official app did:
// flash pages are stamped from it, and nothing else sets it after the
// Limitless service ends. Best effort; a failure is shown, never blocking.
async function syncPendantClock(native){
  const current=device;let clock;
  try{const r=await native.call('sync_clock',{},20000);clock={set:r?.set===true,at:Number.isSafeInteger(r?.at)?r.at:Date.now()};if(Number.isSafeInteger(r?.invalidRtcResets))clock.invalidRtcResets=r.invalidRtcResets;}
  catch{clock={set:false,at:Date.now()};}
  if(device===current&&device.status==='connected'){device.clock=clock;broadcast();}
}
// Opt-in encryption: the pendant forgets our key whenever it restarts, so the
// worker pushes it once on every connection (a failed write is tried again
// before the next copy). The pendant never replies; copied recordings show
// whether it encrypts. Best effort, and no call at all while encryption is off.
async function armPendantEncryption(native){
  if(!encryption.enabled)return;
  try{encryption=safeEncryptionStatus(await native.call('arm_encryption',{},30000));}catch{}
  broadcast();
}
async function refreshEncryption(){
  try{if(worker&&runtime.ready)encryption=safeEncryptionStatus(await worker.call('encryption_status',{},15000));}catch{}
}
// Duplicate copies: parts whose every audio page is also held by a kept part.
// The scan is read-only; removal happens only after the user confirms.
let duplicateScan=null;
const hasSegments=s=>Array.isArray(s?.segments)&&s.segments.length>0;
// Asks the worker which current parts repeat kept parts, then keeps any part
// that is the only home of an edit or a transcript, whose holders are gone or
// unplayable, or whose removal would orphan other parts of its copy.
async function scanDuplicates(){
  if(!worker||!runtime.ready)throw new Error('The local runtime is not ready.');
  const live=s=>!!s&&library.sessions.includes(s)&&!library.tombstones.includes(s.id);
  const candidates=library.sessions.filter(s=>s.source==='pendant'&&s.captureMode==='stored'&&!library.tombstones.includes(s.id)&&vault.hasAudio(s.id)&&vault.hasJournal(s.id)).sort(compareKeep);
  // The paired pendant's address lets copies made before a pendant restart be
  // matched to the earlier copy the next sync would find; it never leaves the worker.
  const preferred=preferredDevice(library.settings);
  const result=await worker.call('find_duplicate_parts',{sessionIds:candidates.map(s=>s.id),...(typeof preferred?.address==='string'&&preferred.address?{address:preferred.address}:{})},300000);
  const raw=[];
  for(const d of Array.isArray(result?.duplicates)?result.duplicates:[]){
    const s=library.sessions.find(x=>x.id===d?.sessionId);
    const holders=(Array.isArray(d.duplicateOf)?d.duplicateOf:[]).filter(x=>typeof x==='string');
    raw.push({s,holders,kind:'pages'});
  }
  // Keep rules, then drop any copy another removal relies on or that heads a group.
  const settle=list=>{
    let found=[];
    for(const {s,holders,kind} of list){
      if(!live(s)||s.userEdited===true||s.titleEdited===true||!holders.length)continue;
      const kept=holders.map(h=>library.sessions.find(x=>x.id===h));
      if(kept.some(h=>!live(h)||h.id===s.id||!vault.hasAudio(h.id)||h.audioValidationError))continue;
      if(hasSegments(s)&&!kept.every(hasSegments))continue;
      found.push({s,holders,kind});
    }
    for(let changed=true;changed;){
      const ids=new Set(found.map(d=>d.s.id)),before=found.length;
      found=found.filter(({holders})=>!holders.some(h=>ids.has(h)));
      changed=found.length!==before;
    }
    return found;
  };
  // Page proof decides wherever it leads to a removal: those copies and the
  // copies they rely on are never also judged by recorded time. A page match the
  // keep rules refuse (say the matched copy holds the only transcript) decides
  // nothing, so the copies it named can still be repeats by recorded time.
  const strict=settle(raw);
  const proven=new Set(strict.flatMap(d=>[d.s.id,...d.holders]));
  const overlap=overlapCopies().filter(d=>!proven.has(d.s.id)&&vault.hasAudio(d.s.id)).map(d=>({...d,kind:'overlap'}));
  const found=settle([...strict,...overlap]);
  return {candidates,duplicates:found};
}
let backfillRunning=false;
// Backfills stop while a copy, a reconnect or another operation runs (the
// worker refuses during a copy). They are not dropped: a pending flag resumes
// them as soon as the operation clears, with a slow poll as a fallback for
// paths that end a capture without passing an operation's finally.
let backfillPending=false,backfillTimer=null;
const BACKFILL_RESUME_MS=500,BACKFILL_POLL_MS=30000;
// Progress of reading older pendant reports, for the Health page (null when idle).
let telemetryBackfill=null;
function scheduleBackfill(delay){
  if(shuttingDown)return;
  if(backfillTimer)clearTimeout(backfillTimer);
  backfillTimer=setTimeout(()=>{
    backfillTimer=null;
    if(!backfillPending||shuttingDown)return;
    if(anyBusy()||capture.active){scheduleBackfill(BACKFILL_POLL_MS);return;}
    backfillPending=false;
    void runBackfills();
  },delay);
  backfillTimer.unref?.();
}
// Like the Limitless app: once a copy is complete and every page is proven on
// this PC, free those pages on the pendant so the next sync reads only new
// recordings (each sync otherwise re-reads the whole pendant and drains its
// battery). The worker re-proves everything from a fresh status before the
// single acknowledged delete, bounded to the proven pages; anything it cannot
// prove stays on the pendant. Off switch: Settings.
let lastAutoFree=null;
// Background jobs that use the worker for minutes (stream cleanup, freeing
// pendant space). A counter, so one finishing never clears another's claim;
// polling, backfills and manual device actions wait while it is non-zero.
let backgroundBusy=0;
const anyBusy=()=>operationBusy||backgroundBusy>0;
const COPY_TEXT_LIMIT=20*1024*1024;
const FREE_QUIET_MS=2*60*1000,FREE_DEFER_MS=15*60*1000,FREE_FOLLOW_UP_PAGES=500;let freeDeferredSince=0;
async function autoFreePendant(result){
  if(library?.settings?.autoFreePendant===false||shuttingDown||!worker||!runtime.ready)return;
  if(result?.mode!=='stored'||result.interrupted||result.empty===true)return;
  // A complete verified copy, or (Bluetooth drops a page or two of ~15,000 per
  // full read) an unbroken run of pages from the oldest up that the worker proved.
  const full=result.complete===true&&result.coverageVerified!==false;
  if(!full&&!(Number.isInteger(result.releasablePages)&&result.releasablePages>0))return;
  const preferred=preferredDevice(library.settings);
  // No capture.active test: at capture_stopped a multi-part copy may not have
  // cleared it yet. The worker refuses preview and release while a copy runs.
  if(!preferred||device.status!=='connected'||device.address!==preferred.address)return;
  // Work around a pendant firmware bug: on 2026-11-27 a free (a large flash
  // erase) 30 s after a copy, while a conversation was going, was followed by the
  // mic running out of memory and never recovering. Free in a quiet moment, at
  // most FREE_DEFER_MS late, and never while the mic is faulted (it restarts first).
  const mic=await worker.call('mic_status',{},15000).catch(()=>null);
  if(mic?.fault===true){void refreshMicStatus();return;}
  const quiet=Number.isSafeInteger(mic?.quietMs)?mic.quietMs:null;
  if(quiet!==null&&quiet<FREE_QUIET_MS){
    if(!freeDeferredSince)freeDeferredSince=Date.now();
    if(Date.now()-freeDeferredSince<FREE_DEFER_MS){lastAutoFree={at:new Date().toISOString(),pages:0,confirmed:false,deferred:true};broadcast();return;}
  }
  freeDeferredSince=0;
  try{
    // Proving ~20,000 pages takes a minute or two; the release proves them again.
    const preview=await worker.call('preview_release',{},300000);
    if(preview?.canRelease!==true||![preview.oldest,preview.throughPage,preview.currentSession,preview.pages].every(Number.isInteger))return;
    if(device.status!=='connected'||device.address!==preferred.address)return;
    const freed=await worker.call('release_synced',{expectedOldest:preview.oldest,expectedThrough:preview.throughPage,expectedSession:preview.currentSession},300000);
    lastAutoFree={at:new Date().toISOString(),pages:preview.pages,confirmed:freed?.confirmed===true};
    logPendant('free','automatic',freed?.confirmed===true,preview.pages);
    // The pendant now holds only what came after the proof: the next copy is
    // short, so no retry backoff from the copy's leftover page or two.
    // After a large free, back in a minute, not a whole interval: the pendant is still catching
    // up and recorded meanwhile. After a small one the usual interval stands: freeing writes a
    // line to the pendant's own log, which is a new page to copy and free, so coming straight
    // back turned an idle pendant into a copy-and-free loop every minute (0.3.10).
    polling?.clearBackoff();polling?.invalidate();if(preview.pages>=FREE_FOLLOW_UP_PAGES)polling?.soon();
    try{await operations.refreshPendantStatus();}catch{}
  }catch(e){
    logPendant('free','automatic',false);
    lastAutoFree={at:new Date().toISOString(),pages:0,confirmed:false,error:String(e?.message||'Freeing pendant space failed').slice(0,300)};
  }
  broadcast();
}
function runBackfills(){return backfillTimelines().finally(()=>backfillTelemetry()).finally(()=>pruneEvidence()).finally(()=>refreshMicStatus());}
// The pendant's firmware can lose its microphone (2026-11-27: a burst of mic
// errors, then days of RECORDING with no audio saved) until it restarts. The
// worker reads that from the pendant log in copied pages; the app shows it and
// offers a restart. micStatus is descriptive only: it never blocks a copy.
// What the app asked the pendant to do (pendant_log.cjs): written beside the sync status, content-free.
let pendantLog=null,pendantLogRoot=null,copyOrigin='automatic';
function logPendant(command,origin,ok=true,count){try{if(!root)return;if(pendantLogRoot!==root){pendantLog=createPendantLog({file:path.join(root,'audio','.pendant-commands.json')});pendantLogRoot=root;}pendantLog.add(command,origin,ok,count);if(ok&&command!=='connection_lost'&&command!=='disconnect')pendantContact=Date.now();}catch{}}
// When this PC last got an answer from the pendant, on the PC's own clock (the pendant's clock can be wrong).
let pendantContact=null;
// What the pendant last said about itself (worker telemetry.vitals), for the always-visible pendant line.
let pendantVitals=null;
function safeVitals(value,newestMs){
  const ms=v=>Number.isSafeInteger(v)&&v>0?v:null,v=value&&typeof value==='object'?value:{},out={heardMs:ms(newestMs)};
  if(Number.isInteger(v.battery?.soc)&&v.battery.soc>=0&&v.battery.soc<=100)out.battery={percent:v.battery.soc,atMs:ms(v.battery.epochMs),charging:typeof v.battery.charging==='boolean'?v.battery.charging:null};
  if(typeof v.recording?.on==='boolean')out.recording={on:v.recording.on,atMs:ms(v.recording.epochMs)};
  if(ms(v.restarts?.lastBootMs))out.restarts={lastMs:v.restarts.lastBootMs,lastDay:Number.isInteger(v.restarts.lastDay)&&v.restarts.lastDay>=0?v.restarts.lastDay:0};
  return out.heardMs||out.battery||out.recording?out:null;
}
let micStatus=null,micRestart=null,autoRestartedFor=null,lastAutoRestartAt=0,autoRestartRetry=null;
const AUTO_RESTART_GAP_MS=15*60*1000;
async function refreshMicStatus(){
  if(shuttingDown||!worker||!runtime.ready)return;
  try{const value=await worker.call('mic_status',{},15000);const next=value&&value.fault===true?{fault:true,pageIndex:value.pageIndex,epochMs:Number.isSafeInteger(value.epochMs)?value.epochMs:null,errors:value.errors|0}:{fault:false};
    const vitals=safeVitals(value?.vitals,value?.newestMs);
    if(JSON.stringify(next)!==JSON.stringify(micStatus)||JSON.stringify(vitals)!==JSON.stringify(pendantVitals)){micStatus=next;pendantVitals=vitals;if(!next.fault)micRestart=null;broadcast();}}catch{}
  await autoRestartPendant();
}
// A faulted mic stays dead until the pendant restarts, so the app restarts it:
// once per fault, at most every AUTO_RESTART_GAP_MS, never during a copy or
// another operation (it retries shortly), and only with the setting on.
async function autoRestartPendant(){
  if(!micStatus?.fault||library?.settings?.autoRestartPendant===false||shuttingDown)return;
  if(autoRestartedFor===micStatus.pageIndex||Date.now()-lastAutoRestartAt<AUTO_RESTART_GAP_MS)return;
  if(device.status!=='connected'||capture.active||anyBusy()){
    if(!autoRestartRetry){autoRestartRetry=setTimeout(()=>{autoRestartRetry=null;void autoRestartPendant();},30000);autoRestartRetry.unref?.();}
    return;
  }
  autoRestartedFor=micStatus.pageIndex;lastAutoRestartAt=Date.now();
  operationBusy=true;runningOperation='restartPendant';
  try{await sendRestart('automatic');note('Your pendant’s microphone had stopped working, so UnWind restarted the pendant. Recordings on it are kept.');}
  catch(e){note('Your pendant’s microphone has stopped working, and an automatic restart did not go through. Use Restart pendant.');}
  finally{operationBusy=false;runningOperation=null;operationCleared();}
}
async function sendRestart(origin='you'){
  try{await worker.call('restart_device',{},20000);}catch(e){logPendant('restart',origin,false);throw e;}
  logPendant('restart',origin,true);
  micRestart=new Date().toISOString();broadcast();
  setTimeout(()=>{if(!shuttingDown)polling?.schedule(1000);},20000).unref?.();  // the check reconnects first, then copies
}
// Copy streams that hold nothing a kept part does not (every idle sync of
// versions before 0.2.9 sealed one, ~75 MB each) are removed once per run.
// Library items and streams already judged worth keeping are never touched.
let evidencePruned=false,evidencePruning=false;
async function pruneEvidence(){
  if(evidencePruned||evidencePruning||shuttingDown||!worker||!runtime.ready)return;
  if(capture.active||anyBusy()){deferBackfill();return;}
  evidencePruning=true;backgroundBusy++;broadcast();  // the worker is busy for up to minutes: no polling or device work meanwhile
  try{
    // Streams judged worth keeping are skipped while the copy index is unchanged.
    const memory=library.settings.evidenceKept,skip=memory&&Array.isArray(memory.ids)&&Number.isInteger(memory.indexEntries)?{ids:memory.ids.filter(x=>typeof x==='string').slice(-5000),indexEntries:memory.indexEntries}:undefined;
    const protect=[...new Set(library.sessions.map(s=>s.id))];
    const result=await worker.call('prune_evidence',{protect,...(skip?{skip}:{})},900000);
    evidencePruned=true;
    if(Array.isArray(result?.kept)&&Number.isInteger(result?.indexEntries)){library.settings.evidenceKept={ids:result.kept.filter(x=>typeof x==='string').slice(-5000),indexEntries:result.indexEntries};persist();}
    const removed=Number(result?.removed)||0,mb=Math.round((Number(result?.bytes)||0)/1048576);
    if(removed)note(`Freed ${mb>=1024?(mb/1024).toFixed(1)+' GB':mb+' MB'} of repeated pendant copy data (${removed} ${removed===1?'stream':'streams'} that held nothing new).`);
  }catch(e){
    if(capture.active||anyBusy()||/only while no copy/i.test(String(e?.message||'')))deferBackfill();
  }finally{evidencePruning=false;backgroundBusy--;broadcast();operationCleared();}
}
function deferBackfill(){if(!backfillPending){backfillPending=true;scheduleBackfill(BACKFILL_POLL_MS);}}
// Called wherever operationBusy is cleared: resume a backfill that stopped for it.
function operationCleared(){if(backfillPending&&!anyBusy()&&!capture.active)scheduleBackfill(BACKFILL_RESUME_MS);}
// Errors that say nothing about the part itself (the worker reply never came,
// the runtime is gone or busy, or an unexpected internal failure).
function transientWorkerError(e){return /timed out|not available|input is closed|only while no copy|Local operation failed|not accessible|dependency is unavailable|process|runtime/i.test(String(e?.message||''));}
async function backfillTimelines(){
  if(backfillRunning||!worker||!runtime.ready)return;
  backfillRunning=true;let placed=0;
  try{
    const pending=()=>library.sessions.filter(s=>s.source==='pendant'&&s.captureMode==='stored'&&!s.timeline&&!s.timelineChecked&&!library.tombstones.includes(s.id)&&vault?.hasAudio(s.id)&&vault?.hasJournal(s.id));
    for(const s of pending()){
      if(shuttingDown||!runtime.ready)break;
      if(capture.active||anyBusy()){deferBackfill();break;}
      let result;const native=worker;
      try{result=await native.call('backfill_timeline',{sessionId:s.id},120000);}
      catch(e){
        // Only a definite answer about this part's source marks it checked; a
        // timeout, a stopped or busy worker leaves it for the next attempt.
        if(capture.active||anyBusy()||/only while no copy/i.test(String(e?.message||''))){deferBackfill();break;}
        if(native!==worker||native.failureSent||!runtime.ready||transientWorkerError(e))break;
        s.timelineChecked=true;vault.save(library);continue;
      }
      const current=library.sessions.find(x=>x.id===s.id);
      if(!current||current.timeline)continue;
      const times=recordedTimes(result);
      if(times){Object.assign(current,times);placed++;}
      current.timelineChecked=true;
      vault.save(library);broadcast();
    }
  }finally{backfillRunning=false;}
  if(placed)note(`Placed ${placed} earlier recording ${placed===1?'part':'parts'} at the times they were recorded.`);
}
// Pendant telemetry (battery, resets, recording, storage sessions, Bluetooth,
// buttons, firmware logs) for parts kept before it was extracted during copies:
// the worker scans one kept source per call and refuses while a copy runs.
let telemetryBackfillRunning=false;
async function backfillTelemetry(){
  const progress=value=>{telemetryBackfill=value;broadcast();};
  if(telemetryBackfillRunning)return;
  if(!worker||!runtime.ready){
    // No runtime to resume with: a paused message would promise reading that
    // nothing is going to do. The next runtime start backfills again.
    if(telemetryBackfill&&!backfillPending)progress(null);
    return;
  }
  telemetryBackfillRunning=true;let finished=false;
  try{
    for(let calls=0;calls<200000;calls++){
      if(shuttingDown||!runtime.ready)break;
      if(capture.active||anyBusy()){deferBackfill();if(telemetryBackfill)progress({...telemetryBackfill,paused:true});break;}
      const native=worker;let result;
      try{result=await native.call('backfill_telemetry',{},120000);}
      catch(e){
        // Refused because a copy started: resume when it ends. Anything else is retried on the next start or copy.
        if(capture.active||anyBusy()||/only while no copy/i.test(String(e?.message||''))){deferBackfill();if(telemetryBackfill)progress({...telemetryBackfill,paused:true});}
        break;
      }
      if(native!==worker||!result)break;
      const remaining=Number.isSafeInteger(result.remaining)&&result.remaining>=0?result.remaining:0;
      if(result.done===true||remaining<=0){finished=true;break;}
      const scanned=(telemetryBackfill?.scanned||0)+1;
      progress({scanned,total:scanned+remaining,paused:false});
    }
  }finally{
    telemetryBackfillRunning=false;
    if(finished||!backfillPending){if(telemetryBackfill)progress(null);}
  }
}
const TELEMETRY_SERIES=new Set(['battery','usb','resets','recording','storage','ble','button']);
function telemetryParams(args){
  const params={};
  if(args.series!==undefined){
    if(!Array.isArray(args.series)||args.series.length>TELEMETRY_SERIES.size||!args.series.every(x=>TELEMETRY_SERIES.has(x)))throw new Error('Unknown telemetry series.');
    params.series=[...new Set(args.series)];
  }
  for(const [key,min,max] of [['sampleLimit',0,5000],['logCursor',0,Number.MAX_SAFE_INTEGER],['logLimit',1,500]]){
    if(args[key]===undefined)continue;
    if(!Number.isSafeInteger(args[key])||args[key]<min||args[key]>max)throw new Error('Invalid telemetry range.');
    params[key]=args[key];
  }
  if(args.filter!==undefined){if(typeof args.filter!=='string'||args.filter.length>200)throw new Error('Telemetry filter text must be at most 200 characters.');params.filter=args.filter;}
  if(args.level!==undefined&&args.level!==null){if(!['error','warning','info','debug'].includes(args.level))throw new Error('Unknown log level.');params.level=args.level;}
  return params;
}
function mergeFinalizedPart(record){
  let rootId;try{rootId=id(record.rootSessionId||record.groupId||record.sessionId);}catch{return;}
  if(library.tombstones.includes(rootId)||library.tombstones.includes(record.sessionId))return;
  let parent=library.sessions.find(s=>s.id===rootId);
  if(!parent){parent={id:rootId,title:'Recovered stored pendant copy',createdAt:new Date().toISOString(),source:'pendant',captureMode:'stored',status:'interrupted',duration:0,bytes:0,segments:[],userEdited:false};markInterrupted(parent,'Recovered stored copy. Complete source coverage was not verified; pendant recordings were not deleted.');library.sessions.unshift(parent);}
  const existing=library.sessions.some(s=>s.id===record.sessionId);
  const item=upsertPart(library,rootId,record);
  if(item&&!existing)markInterrupted(item,parent.captureWarning||'Recovered stored-copy part. Complete source coverage was not verified.');
  if(item)enrollPart(library,rootId,record,sid=>vault.hasAudio(sid));
}
async function reconcileAudio(items=library.sessions){
  if(!worker||!runtime.ready||shuttingDown)return;
  const native=worker;
  for(const s of items){
    if(library.tombstones.includes(s.id)||!vault.hasAudio(s.id)||!needsAudioInspection(s)||s.status==='recording')continue;
    try{
      const result=await native.call('inspect_audio',{sessionId:s.id},30000);
      if(native!==worker||shuttingDown||library.tombstones.includes(s.id))continue;
      if(!repairAudioMetadata(s,result))throw new Error('Saved WAV metadata could not be validated. No data was changed.');
    }catch(e){
      if(native!==worker||shuttingDown)continue;
      s.audioValidationError='Saved audio could not be authenticated and validated. Encrypted evidence was retained; no data was reset.';
      if(s.source==='pendant')markInterrupted(s,s.captureWarning||s.audioValidationError);
    }
  }
  if(native===worker&&!shuttingDown)persist();
}
function finishStoredAttempt(result,complete,failure=null,openPage=false){
  if(!syncAttempt||syncAttempt.sid!==result?.sessionId)return;
  const attempt=syncAttempt;syncAttempt=null;
  // A copy short only of the page the pendant is still writing never lets an
  // unchanged pendant skip the next check: that page is still to be read.
  if(complete){const scope=syncScope();const validated=!openPage&&(attempt.snapshotValidated||(result.empty===true&&attempt.emptyBefore));polling?.complete(scope===attempt.scope&&validated?attempt.fingerprint:null);}
  else if(!attempt.manualWork&&!shuttingDown&&!polling?.suspended)polling?.failed(failure||copyFailure({...captureReport,...result},'copy'));
}
function hideAutomaticEvidence(items){
  const hidden=new Set(automaticEvidenceOnly(items,sid=>vault.hasAudio(sid)).map(s=>s.id));
  if(items.some(s=>vault.hasAudio(s.id)))for(const s of items){
    if(s.autoSyncOrigin&&!vault.hasAudio(s.id)){
      s.groupEvidence=true;s.evidenceOnly=true;s.audioFormat='';
      if(!s.captureInterrupted)s.error='Playable audio is stored in linked parts. This entry retains transfer evidence only.';
    }
  }
  if(hidden.size)library.sessions=library.sessions.filter(s=>!hidden.has(s.id));
  // Journals/source custody are intentionally retained, not deleted.
}
// What start-up recovery (and the worker's later check of leftover files) found without an error.
function applyRecoveryInfo(info){
  if(info.classification==='redundant_journal'&&library.recoveryNoticed?.includes(info.sessionId))library.recoveryNoticed=library.recoveryNoticed.filter(x=>x!==info.sessionId);
  const item=library.sessions.find(s=>s.id===info.sessionId);
  if(item&&!vault.hasAudio(item.id)&&['empty','duplicate','no_audio','redundant_journal'].includes(info.classification)){item.evidenceOnly=true;item.recoveryClassification=info.classification;}
}
async function captureFailure(rootId,message,quiet=false,diagnostic=null,recovery=false){
  const items=captureItems(rootId);
  // A leftover file that cannot be rebuilt is reported once, not at every start (the worker clears it
  // by itself as soon as every recording in it is proven saved elsewhere).
  const leftover=recovery&&diagnostic?.category==='unrecoverable_journal'?message:'';
  if(leftover){const seen=library.recoveryNoticed||[];if(seen.includes(rootId))return;if(!quiet)library.recoveryNoticed=[...seen,rootId].slice(-1000);}
  // The worker reports a leftover minutes after start: it never rewrites the report of a copy running now.
  const stored=!leftover&&items.some(s=>s.captureMode==='stored');
  const failure=copyFailure({...captureReport,...diagnostic,message},diagnostic?.phase||'copy');
  if(stored){captureReport=safeCopyDiagnostics({...captureReport,...diagnostic,phase:failure.phase,category:failure.category,complete:false});message=failure.reason+'. Saved audio may be incomplete; pendant recordings were not deleted.';}
  for(const s of items)markInterrupted(s,message);
  if(capture.sessionId===rootId)capture={...capture,active:false};
  // Record the original cause before awaited inspection or a following
  // capture_stopped event can replace it with generic incomplete metadata.
  finishStoredAttempt({sessionId:rootId},false,failure);persist();
  await reconcileAudio(items);
  hideAutomaticEvidence(items);persist();
  if(!quiet&&!shuttingDown)(recovery?noteRecovery:note)(leftover||items[0]?.captureWarning||message);
}
function applyCapture(result,interrupted=!!result?.interrupted) {
  if(!result?.sessionId) return;
  const s=library.sessions.find(s=>s.id===result.sessionId);
  if(!s||library.tombstones.includes(result.sessionId)) return;
  if(result.mode==='stored')captureReport=safeCopyDiagnostics({...captureReport,...result});
  // Every page already held, but some only by lossy earlier copies: nothing new
  // was saved, so this is evidence like an unchanged copy, never an audio item.
  const heldOnly=result.mode==='stored'&&result.releaseEligible===false&&!(Array.isArray(result.parts)&&result.parts.length)&&!vault.hasAudio(s.id);
  // A complete copy whose new pages all held only pendant status logs: their
  // bytes are kept as evidence and telemetry, and there is no audio to list.
  const telemetryOnly=result.mode==='stored'&&result.telemetryOnly===true&&result.complete===true&&!(Array.isArray(result.parts)&&result.parts.length);
  if(result.mode==='stored'&&(result.empty===true||result.unchanged===true||heldOnly||telemetryOnly)){
    const held=heldOnly&&copyFailure({...captureReport,...result},'copy');
    finishStoredAttempt(result,!heldOnly&&result.complete===true&&!interrupted,held||null);
    Object.assign(s,{captureMode:'stored',syncComplete:!heldOnly&&result.complete===true,evidenceOnly:true,emptyDevice:result.empty===true,alreadyCopied:result.unchanged===true||heldOnly,status:'ready',audioFormat:'',error:held?held.reason+'. '+held.action+'.':result.empty?'The pendant reports no stored recordings. No audio file was created.':telemetryOnly?'The new pendant pages hold only status logs, no recording. Their exact bytes are kept on this PC; no audio file was created.':'These pages are already in verified local copies. No duplicate audio file was created.'});
    if(held)s.captureWarning=s.error;
    if(capture.sessionId===s.id)capture={active:false,sessionId:null,startedAt:null,frames:0,seconds:0,gaps:0};
    if(s.autoSyncOrigin||(!vault.hasJournal(s.id)&&!vault.hasAudio(s.id)))library.sessions=library.sessions.filter(item=>item.id!==s.id);
    if(!s.autoSyncOrigin)note(s.error);persist();return;
  }
  const multipart=result.mode==='stored'&&Array.isArray(result.parts)&&result.parts.length>0;
  if(multipart){
    for(const part of result.parts){upsertPart(library,s.id,part);enrollPart(library,s.id,part,sid=>vault.hasAudio(sid));}
    s.groupDuration=Number(result.duration)||0;s.groupFrames=Number(result.frames)||0;
  }else Object.assign(s,{duration:Number(result.duration)||0,audioFormat:'wav',bytes:Number(result.bytes)||0,gaps:Number(result.gaps)||0});
  if(result.mode==='stored'&&!multipart&&!interrupted)enrollPart(library,s.id,{...result,partIndex:1,audioFormat:'wav'},sid=>vault.hasAudio(sid));
  const items=captureItems(s.id);
  // A stored run's parts each carry their own gap count (upsertPart marks a part
  // with gaps). A run that stopped before the end of the pendant's range (disconnect,
  // idle, limit, Stop; the worker sends only reason, never interrupted, for stored
  // runs) cut off the part being copied, the last one: pages arrive in order, so
  // pages not received follow it. Earlier parts were closed at a page boundary.
  // A worker that attributes pages (missingAfterLastPage on the run, missingInside
  // on every part) says exactly where the pages not received are: the last part is
  // cut off only when pages after the last one received are missing, and a part with
  // missing pages inside its own span was already marked interrupted by upsertPart.
  // Received-but-encrypted pages are not "not received". Older results keep the rule
  // that any short or early-stopped run cut off its last part.
  const last=multipart?items.reduce((a,b)=>(b.partIndex||0)>(a?.partIndex||0)?b:a,null):null;
  const attributed=multipart&&Number.isSafeInteger(result.missingAfterLastPage)&&result.missingAfterLastPage>=0&&result.parts.every(part=>Number.isSafeInteger(part?.missingInside)&&part.missingInside>=0);
  // The page the pendant is still writing (worker openPageOnly) follows the last part but cuts nothing off.
  const openPageOnly=result.mode==='stored'&&result.complete!==true&&Number.isInteger(result.openPageOnly);
  const cutOff=interrupted||result.mode==='stored'&&!openPageOnly&&(attributed?result.missingAfterLastPage>0:(!['covered','empty'].includes(result.reason)||!(Number(result.missingPages)===0)));
  for(const item of items){
    if(!result.frames&&!vault.hasAudio(item.id))markInterrupted(item,'No playable pendant audio was received. Encrypted evidence was retained; this is not a successful device test.');
    else if(result.mode!=='stored'&&Number(result.encryptedUnreadable)>0)markInterrupted(item,'The pendant sent encrypted audio that no key on this PC can unlock; that audio is missing from this recording. Restore your recovery key in Settings if you have one.');
    else if(multipart?(cutOff&&item===last)||item.gaps>0:interrupted||result.gaps)markInterrupted(item,'Capture was interrupted or packet gaps were detected. Audio may be incomplete.');
    if(item.status!=='transcribing')item.status=integrityStatus(item);
  }
  if(result.mode==='stored'){
    // Short only of the page the pendant is still writing (worker openPageOnly):
    // a successful sync, no warning; that page comes with the next copy.
    const openPage=openPageOnly;
    const complete=(result.complete===true||openPage)&&!interrupted&&!items.some(item=>item.captureInterrupted||item.gaps>0);
    const failure=complete?null:copyFailure({...captureReport,...result},'copy');
    // Losses counted only for the whole run (unreadable pages, parser/decode errors) may be in any part.
    const report={parserErrors:captureReport?.parserErrors,decodeErrors:captureReport?.decodeErrors,...result}; // page counts from this result only, never an earlier progress event
    for(const item of items){
      item.captureMode='stored';item.syncComplete=complete;
      // The run fell short, but a part whose own audio is whole stays ready; its
      // warning explains the run's coverage and syncComplete stays false.
      if(failure&&multipart&&partLossFree(item,report)&&ownAudioComplete(item,sid=>vault.hasAudio(sid)))markCoverageShortfall(item,failure.reason);
      else if(failure)markInterrupted(item,failure.reason+'. '+(item.partMissing>0?missingInsideWarning(item.partMissing):'Saved audio may be incomplete; pendant recordings were not deleted.'));
      if(item.status!=='transcribing')item.status=integrityStatus(item);
    }
    finishStoredAttempt(result,complete,null,openPage);
  }
  if(capture.sessionId===s.id) capture={active:false,sessionId:null,startedAt:null,frames:0,seconds:0,gaps:0};
  hideAutomaticEvidence(items);
  persist();
  void reconcileAudio(items);
}
async function startWorker() {
  if(runtimeStarting)throw new Error('The local runtime is still starting. Please wait.');
  runtimeStarting=true;
  try {
  const resources=app.isPackaged?process.resourcesPath:path.resolve(__dirname,'..');
  const executable=process.platform==='win32'?path.join(resources,app.isPackaged?'python':'runtime/windows','python.exe'):(process.env.PENDANT_PYTHON||'python3');
  const script=path.join(resources,'worker','core.py');
  if(!fs.existsSync(script)||(process.platform==='win32'&&!fs.existsSync(executable))) {
    runtime.coreError=runtime.error='The bundled local runtime is missing. Reinstall the complete application; do not move only its inner executable.'; broadcast();return;
  }
  worker=new NativeWorker(executable,script);recoveryCounts=new Map();
  worker.on('event',(event,data)=>{
    if(shuttingDown)return;
    if(event==='runtime_progress'&&runtimeStarting&&typeof data.dependency==='string'&&/^[A-Za-z_][A-Za-z0-9_.]{0,120}$/.test(data.dependency)){runtime.coreStage=data.dependency;runtime.error='Checking Bluetooth/capture dependency: '+data.dependency+'…';broadcast();}
    if(event==='runtime_dependency'){recordDependency('core',data);broadcast();}
    if(event==='bluetooth_progress'&&device.status==='connecting'){
      const record=safeBluetoothRecord({phase:data.phase,category:'starting'});
      if(record){device={...device,stage:record.phase};broadcast();}
    }
    if(event==='bluetooth_diagnostic'&&device.status==='connecting'){
      const record=safeBluetoothRecord(data);
      if(record){bluetooth.lastConnection=record;device={...device,stage:record.phase};broadcast();}
    }
    if(event==='capture'&&capture.sessionId===data.sessionId) {const report=safeCopyDiagnostics({...captureReport,...data});if(report){captureReport=report;capture={...capture,...report};broadcastCapture();}}
    if(event==='capture_diagnostic'){captureReport=safeCopyDiagnostics({...captureReport,...data});broadcast();}
    if(event==='capture_segment'&&capture.active&&capture.mode==='stored'&&capture.sessionId===data.sessionId){
      if(upsertPart(library,data.sessionId,data.part,true)){enrollPart(library,data.sessionId,data.part,sid=>vault.hasAudio(sid));persist();}
    }
    if(event==='capture_stopped'){if(data?.mode==='stored')logPendant('copy_end',copyOrigin,data.complete===true);setTimeout(()=>void runBackfills(),5000);applyCapture(data,!!data.interrupted);if(data.mode==='stored'){backgroundBusy++;void (operationBusy?Promise.resolve():operations.refreshPendantStatus()).catch(()=>{}).then(()=>autoFreePendant(data)).finally(()=>{backgroundBusy--;broadcast();operationCleared();});}}
    if(event==='recovery_info'&&data?.classification==='redundant_journal'&&library){applyRecoveryInfo(data);persist();broadcast();}
    if(event==='capture_error'||event==='recovery_error'){
      for(const part of data.parts||[]){upsertPart(library,data.sessionId,part);enrollPart(library,data.sessionId,part,sid=>vault.hasAudio(sid));}
      const quiet=library.sessions.find(s=>s.id===data.sessionId)?.autoSyncOrigin||event==='recovery_error'&&(data.category==='empty_journal'||data.category==='no_audio'||data.empty===true||data.evidenceOnly===true);
      void captureFailure(data.sessionId,data.error||'Encrypted recording recovery is required.',quiet,data,event==='recovery_error');
    }
    if(event==='encryption_status'){encryption=safeEncryptionStatus(data);broadcast();}
    if(event==='device_lost') {logPendant('connection_lost','automatic',true);lastDirectReconnect=0;++connectionEpoch;polling?.invalidate();device={...device,status:'disconnected',error:'',autoConnectSummary:'Bluetooth connection was lost. The pendant may still be recording internally; app-open polling will retry when allowed.'};broadcast();}
    if(event==='transcription'&&transcription.busy&&transcription.sessionId===data.sessionId) {transcription.progress=Math.max(0,Math.min(100,(Number(data.progress)||0)*100));broadcast();}
  });
  worker.on('fault',message=>{
    if(shuttingDown)return;
    runtime={...runtime,ready:false,coreError:message,capabilities:{...runtime.capabilities,storage:false,ble:false,capture:false}};runtimeError();device={...device,status:'disconnected',error:'Bluetooth/worker state is unknown.'};
    ++connectionEpoch;polling?.invalidate();
    if(capture.active) {for(const s of captureItems(capture.sessionId))markInterrupted(s,'Runtime stopped. Encrypted recovery journal will be checked on restart.');finishStoredAttempt({sessionId:capture.sessionId},false,copyFailure({category:'native_error'},'runtime'));capture={...capture,active:false};persist();}
    broadcast();
  });
  worker.start();
  try {
    const init=await worker.call('initialize',{root,key_b64:key.toString('base64')},60000);
    runtime={...runtime,ready:init.initialized!==false,version:init.version||'',capabilities:init.capabilities||{},dependencies:(init.dependencies||[]).map(d=>({...d,role:'core'}))};
    const failures=dependencyMessage();runtime.coreError=failures?`Some Bluetooth/capture dependencies are unavailable: ${failures}.` : '';
    if(!runtime.ready)runtime.coreError='Protected native storage could not initialize. '+failures;runtimeError();
    await refreshEncryption();
    for(const r of init.recovered||[]) {
      if(library.tombstones.includes(r.sessionId)) {vault.removeAudio(r.sessionId);continue;}
      let s=library.sessions.find(s=>s.id===r.sessionId);
      if(!s) {s={id:id(r.sessionId),title:'Recovered pendant recording',createdAt:new Date().toISOString(),source:'pendant',segments:[],userEdited:false};library.sessions.unshift(s);}
      Object.assign(s,{duration:r.duration,audioFormat:'wav',bytes:r.bytes||0});
      if(r.groupId||r.rootSessionId){try{s.groupId=id(r.groupId||r.rootSessionId);}catch{}}
      if(Number.isInteger(r.partIndex)&&r.partIndex>0)s.partIndex=r.partIndex;
      markInterrupted(s,'Recovered from an interrupted encrypted capture. Check for missing audio.');
      const rootId=s.groupId||s.id;if(library.sessions.find(x=>x.id===rootId)?.autoTranscriptionCapture){s.captureMode='stored';enrollPart(library,rootId,{...r,partIndex:s.partIndex||1,audioFormat:'wav'},sid=>vault.hasAudio(sid));}
    }
    for(const info of init.recoveryInfo||[])applyRecoveryInfo(info);
    for(const part of init.finalizedParts||[])mergeFinalizedPart(part);
    let cursor=init.partsCursor;
    while(Number.isInteger(cursor)&&cursor>=0&&!shuttingDown){
      const listing=await worker.call('list_audio_parts',{cursor,limit:256},30000);
      for(const part of listing.parts||[])mergeFinalizedPart(part);
      if(listing.nextCursor!==null&&(!Number.isInteger(listing.nextCursor)||listing.nextCursor<=cursor))break;
      cursor=listing.nextCursor;
    }
    for(const s of library.sessions){
      migrateIntegrity(s,sid=>vault.hasAudio(sid));
      if(s.status==='recording')markInterrupted(s,'The previous capture was interrupted. Saved audio remains local.');
      else if(s.status==='transcribing'){s.status=integrityStatus(s);s.error='The previous transcription was interrupted. Saved audio remains local.';}
    }
    for(const s of library.sessions)if(s.groupId&&s.captureInterrupted){for(const part of captureItems(s.id))if(part.partComplete!==true)markInterrupted(part,part.captureWarning||s.captureWarning);} // a part checked complete on its own keeps its status
    await reconcileAudio();
    persist();
    void runBackfills();
  } catch(e) {
    const message=e.message+(e.message.includes('timed out')?` Last startup stage: ${runtime.coreStage||'launching Python'}. Check Windows security history and the official Microsoft C++ x64 prerequisite. No recording data was reset.`:'');
    worker.removeAllListeners('fault');worker.removeAllListeners('event');
    try {await worker.terminate();}catch{}
    runtime.coreError=message;runtime.ready=false;runtimeError();broadcast();
  }
  } finally {runtimeStarting=false;broadcast();autoTranscription?.kick();}
}
async function startTranscriptionWorker(){
  const generation=++sttGeneration;
  transcriptionStarting=true;runtime.transcriptionError='';runtime.transcriptionStage='';runtime.transcriptionBootstrappedBeforeInput=false;runtime.capabilities.transcription=false;runtimeError();broadcast();
  const resources=app.isPackaged?process.resourcesPath:path.resolve(__dirname,'..');
  const executable=process.platform==='win32'?path.join(resources,app.isPackaged?'python':'runtime/windows','python.exe'):(process.env.PENDANT_PYTHON||'python3');
  const native=new NativeWorker(executable,path.join(resources,'worker','transcription.py'));sttWorker=native;
  const active=()=>generation===sttGeneration&&sttWorker===native&&!shuttingDown;
  native.on('event',(event,data)=>{
    if(!active())return;
    if(event==='runtime_progress'&&typeof data.dependency==='string'&&/^[A-Za-z_][A-Za-z0-9_.]{0,120}$/.test(data.dependency)){runtime.transcriptionStage=data.dependency;runtimeError();broadcast();}
    if(event==='runtime_dependency'){recordDependency('transcription',data);broadcast();}
    if(event==='runtime_bootstrap'&&data.role==='transcription'&&data.beforeInputReader===true){runtime.transcriptionBootstrappedBeforeInput=true;broadcast();}
    if(event==='transcription'&&transcription.busy&&transcription.sessionId===data.sessionId){transcription.progress=Math.max(0,Math.min(100,(Number(data.progress)||0)*100));broadcast();}
    if(event==='model_install'&&modelInstall&&data.kind===modelInstall.kind){modelInstall={...modelInstall,done:Number(data.done)||0,total:Number(data.total)||modelInstall.total};broadcastThrottled();}
  });
  native.on('fault',message=>{if(!active())return;runtime.capabilities.transcription=false;runtime.transcriptionError='Transcription process: '+message;runtimeError();broadcast();});
  try {
    native.start();
    const init=await native.call('initialize',{root,key_b64:key.toString('base64')},60000);
    if(!active())return;
    runtime.dependencies=runtime.dependencies.filter(d=>d.role!=='transcription');
    for(const record of init.dependencies||[])recordDependency('transcription',record);
    runtime.capabilities.transcription=init.initialized!==false&&!!init.capabilities?.transcription;
    void refreshTranscriptionHardware(native);
    const failed=dependencyMessage('transcription');runtime.transcriptionError=runtime.capabilities.transcription?'':`Local transcription is unavailable. ${failed||'Transcription storage did not initialize.'}`;
  }catch(e){
    native.removeAllListeners('fault');native.removeAllListeners('event');
    try {await native.terminate();}catch{}
    if(!active())return;
    const timeout=e.message.includes('timed out');
    recordDependency('transcription',{name:runtime.transcriptionStage||'transcription_runtime',ok:false,kind:timeout?'TimeoutError':'NativeProcessError',category:timeout?'startup-timeout':'process-exit'});
    runtime.capabilities.transcription=false;
    runtime.transcriptionError=timeout?`Local transcription startup timed out at ${runtime.transcriptionStage||'launching Python'}. The transcription process was stopped; Bluetooth/capture availability is unchanged.`:'Local transcription startup failed. '+e.message;
  }finally{
    if(active()){transcriptionStarting=false;runtimeError();broadcast();autoTranscription?.kick();}
  }
}
let lastDirectReconnect=0;
async function startupReconnect(poll=false){
  if((!poll&&reconnectAttempted)||shuttingDown||polling?.suspended||!runtime.ready)return false;
  if(!poll)reconnectAttempted=true;
  const preferred=preferredDevice(library.settings);
  if(!preferred||library.settings.autoConnect===false||reconnectSuppressed){
    const reason=!preferred?preferenceStatus(library.settings)==='invalid'?'invalid_preference':'no_preference':reconnectSuppressed?'manual_disconnect':'disabled';
    const summaries={no_preference:'No preferred pendant is saved yet. Scan and Connect once on this Windows user to enable safe reconnect; earlier connections cannot be inferred.',invalid_preference:'The saved pendant preference is not validated. Scan and Connect manually; no other device will be paired automatically.',manual_disconnect:'Reconnect is paused after your manual Disconnect. Connect manually when ready.',disabled:'Automatic reconnect is off. Connect your pendant manually when ready.'};
    device={...device,autoConnectReason:reason,autoConnectSummary:summaries[reason]};broadcast();return false;
  }
  if(!runtime.capabilities.ble){device={...device,autoConnectReason:'runtime_unavailable',autoConnectSummary:'Reconnect is unavailable. Check Bluetooth runtime and adapter in Settings.'};broadcast();return false;}
  if((!poll&&(operationBusy||manualOperationSeen))||!['disconnected','error'].includes(device.status)){
    if(!poll){device={...device,autoConnectReason:'desktop_busy',autoConnectSummary:'Startup reconnect skipped while you use the desktop. Connect manually when ready.'};broadcast();}return false;
  }
  const epoch=++reconnectEpoch,native=worker;
  const active=()=>epoch===reconnectEpoch&&native===worker&&!shuttingDown&&!polling?.suspended&&!reconnectSuppressed;
  if(!poll){operationBusy=true;runningOperation='startupReconnect';}
  let phase='scan';
  device={...device,status:'scanning',error:'',autoConnectReason:'scanning',autoConnectSummary:'Checking for your preferred pendant nearby…'};broadcast();
  try{
    const found=await native.call('scan',{},20000);
    if(!active()){device={status:'disconnected',name:'',address:'',error:''};broadcast();return false;}
    bluetooth.lastScan=scanSummary(found.devices);
    const match=(found.devices||[]).find(d=>d?.address===preferred.address&&d.compatible===true);
    // Not advertising may mean Windows already holds the paired pendant
    // connected (after a drop it reconnects at the system level), and then no
    // scan can ever find it. Try it directly, at most every 6 minutes.
    const direct=!match&&!(found.devices||[]).some(d=>d?.address===preferred.address)&&Date.now()-lastDirectReconnect>=6*60000;
    if(direct)lastDirectReconnect=Date.now();
    if(!match&&!direct){device={status:'disconnected',name:'',address:'',error:'',autoConnectReason:'absent',autoConnectSummary:'Preferred pendant is not nearby. App-open polling retries when enabled; you can also connect manually.'};broadcast();return false;}
    phase='connect';bluetooth.lastConnection=null;
    device={status:'connecting',name:'',address:'',error:'',stage:'client_creation',autoConnectReason:'connecting',autoConnectSummary:'Reconnecting your preferred pendant…'};broadcast();
    let result;
    try{result=await native.call('connect',{address:preferred.address,...(direct?{preferred:true}:{})},90000);logPendant('connect','automatic',true);}
    catch(e){
      if(!direct)throw e;
      if(!active())return false;
      device={status:'disconnected',name:'',address:'',error:'',autoConnectReason:'absent',autoConnectSummary:'Preferred pendant is not nearby. App-open polling retries when enabled; you can also connect manually.'};broadcast();return false;
    }
    if(!active()){try{await native.call('disconnect',{},30000);}catch{}device={status:'disconnected',name:'',address:'',error:''};broadcast();return false;}
    if(!validatedPreferredConnection(result,preferred.address,bluetooth.lastConnection)){try{await native.call('disconnect',{},30000);}catch{}throw new Error('Preferred connection was not validated.');}
    ++connectionEpoch;polling?.invalidate();
    device={status:'connected',name:result.name||preferred.name,address:result.address,error:'',stage:'complete',autoConnectReason:'connected',autoConnectSummary:library.settings.autoSync===false?'Preferred pendant reconnected. Automatic stored copying is off.':'Preferred pendant reconnected. Stored audio checks run while this app is open; no automatic deletion or live stream.'};broadcast();
    await syncPendantClock(native);
    await armPendantEncryption(native);
    await operations.refreshPendantStatus().catch(()=>{});
    if(!poll)polling?.schedule(3000);return true;
  }catch(e){
    if(!active())return false;
    if(e.message.includes('timed out'))bluetooth.lastConnection=safeBluetoothRecord({phase:device.stage||'connect_and_services',category:'process_timeout',kind:'TimeoutError'});
    device={status:'disconnected',name:'',address:'',error:'',autoConnectReason:phase==='scan'?'scan_failed':'connect_failed',autoConnectSummary:phase==='scan'?'Startup reconnect could not check Bluetooth. Verify the adapter and connect manually.':'Preferred pendant could not reconnect. It may be busy or need Windows pairing; connect manually.'};broadcast();
    if(poll){e.pollingFailure=copyFailure(e,phase);throw e;}return false;
  }finally{if(!poll){operationBusy=false;runningOperation=null;operationCleared();}}
}
function safeReconnectReason(value){return ['no_preference','invalid_preference','manual_disconnect','disabled','runtime_unavailable','desktop_busy','scanning','absent','connecting','connected','scan_failed','connect_failed'].includes(value)?value:'';}
function syncScope(){const preferred=preferredDevice(library?.settings);return preferred&&device.status==='connected'&&device.address===preferred.address?JSON.stringify([preferred.address,connectionEpoch]):null;}
function manualInference(){return (inferenceOutstanding||transcription.busy)&&!transcription.automatic;}
function pollingContext(){return {settings:library?.settings,ready:!!vault&&runtime.ready&&!runtimeStarting&&runtime.capabilities.storage&&runtime.capabilities.ble&&runtime.capabilities.capture,busy:anyBusy(),capture:capture.active,inference:manualInference(),playback:!!playbackSession,setup:['scanning','connecting'].includes(device.status),connected:device.status==='connected',disconnectedByUser:reconnectSuppressed};}
// Resend the delete for pages already proven and freed (worker continue_release). The pendant
// restarts after each delete, so every one sent is written to the command log.
async function continueFreeing(){
  const freeing=await worker.call('continue_release',{},60000).catch(()=>{logPendant('free','automatic',false);return null;});
  if(freeing?.sent===true)logPendant('free','automatic',true);
  return freeing?.sent===true;
}
async function automaticCheck(){
  operationBusy=true;runningOperation='automaticCheck';let phase='scan';
  try{
    if(device.status!=='connected'&&!await startupReconnect(true))return {kind:'absent'};
    if(shuttingDown||polling.suspended||reconnectSuppressed||!syncScope())return {kind:'absent'};
    phase='status';await operations.refreshPendantStatus();
    // The pendant erases about 4,500 freed pages per delete and reboots; until it
    // catches up it streams the deleted pages again, so finish freeing first.
    if(library.settings.autoFreePendant!==false){
      phase='free';
      if(await continueFreeing())return {kind:'freeing',checked:true};
    }
    const value=fingerprint(device.storage,syncScope());
    if(shuttingDown||polling.suspended||playbackSession||manualInference()||capture.active)return {checked:true};
    if(polling.canSkip(value))return {kind:'unchanged',checked:true};
    phase='start_copy';await operations.startStoredSync({},true,device.storage);return {kind:capture.active?'started':'complete',checked:true};
  }catch(e){if(!e.pollingFailure)e.pollingFailure=copyFailure(e,phase);throw e;}finally{operationBusy=false;runningOperation=null;autoTranscription?.kick();operationCleared();}
}
async function yieldAutomaticCopy(){
  if(capture.active&&capture.autoSyncOrigin){if(syncAttempt)syncAttempt.manualWork=true;await operations.stopCapture({},true);}
}
function autoTranscriptionBlocked(){
  if(shuttingDown)return 'App is closing';
  if(polling?.suspended)return 'Windows is suspended';
  if(!vault||!runtime.ready||runtimeStarting||transcriptionStarting||!runtime.capabilities.transcription||!sttWorker||!library?.settings.modelPath)return 'Waiting for the local transcription runtime';
  if(operationBusy)return 'Paused for a desktop operation';
  if(playbackSession)return 'Paused for audio playback';
  if(inferenceOutstanding||transcription.busy||cancelInferencePending)return 'Paused for local transcription';
  if(capture.active&&capture.mode!=='stored')return 'Paused for a live PC stream';
  return '';
}
function restingStatus(s){return capture.active&&capture.sessionId===s.id?'recording':integrityStatus(s);}
function sttPriority(native,background){
  const pid=native?.child?.pid;
  if(!Number.isInteger(pid)||pid<=0||typeof os.setPriority!=='function')return;
  try{os.setPriority(pid,background?(os.constants?.priority?.PRIORITY_BELOW_NORMAL??10):(os.constants?.priority?.PRIORITY_NORMAL??0));}catch{}
}
function transcriptState(s){return JSON.stringify({segments:s.segments,originalTranscript:s.originalTranscript,transcriptionCompletedAt:s.transcriptionCompletedAt,model:s.model});}
function beginTranscription(s,automatic=false,upgrade=false){
  const epoch=++transcriptionEpoch,native=sttWorker,sid=s.id;
  // Manual reruns and re-transcriptions with a better model may replace a prior
  // result (including silence), but never a transcript changed during
  // inference. Serialize now to catch in-place edits.
  const replaces=!automatic||upgrade,priorTranscript=replaces?transcriptState(s):null;
  const previous=upgrade&&Array.isArray(s.segments)?{segments:structuredClone(s.segments),model:typeof s.model==='string'?s.model:''}:null;
  inferenceOutstanding=true;migrateIntegrity(s,sid=>vault.hasAudio(sid));s.status='transcribing';s.error='';
  transcription={busy:true,sessionId:sid,progress:0,automatic};sttPriority(native,automatic);persist();
  const params={sessionId:sid,modelPath:library.settings.modelPath,language:library.settings.language};
  if(automatic)params.resourceProfile='background';
  if(s.source==='pc'&&s.captureMode==='meeting')params.channels='split';  // microphone = You, other apps = Others
  const promise=native.call('transcribe',params,2*60*60*1000).then(result=>{
    if(epoch!==transcriptionEpoch||library.tombstones.includes(sid))return {state:'canceled'};
    const current=getSession(sid);
    if(current.userEdited||(replaces?transcriptState(current)!==priorTranscript:hasTranscript(current))){current.status=restingStatus(current);persist();return {state:'skipped',reason:current.userEdited?'edited':replaces?'transcript_changed':'transcript_exists'};}
    const validated=segments(result.segments),now=new Date().toISOString();
    // The replaced transcript is kept once, so a better model's result can be compared or undone.
    if(previous)current.previousTranscript={...previous,replacedAt:now};
    current.segments=validated;current.originalTranscript={segments:structuredClone(validated),model:result.model,createdAt:now};
    current.transcriptionCompletedAt=now;current.duration=Number(result.duration)||current.duration;current.model=result.model;
    current.status=restingStatus(current);current.error='';
    if(!automatic&&current.autoTranscription){current.autoTranscription.state='done';current.autoTranscription.completedAt=now;delete current.autoTranscription.reason;}
    persist();return {state:'done'};
  }).catch(async e=>{
    // A request timeout/fault is not evidence that native inference has drained.
    if(e.message.includes('timed out')||native.failureSent){try{await native.terminate();}catch{}runtime.capabilities.transcription=false;runtime.transcriptionError='Transcription process stopped; retry the runtime to resume queued parts.';runtimeError();}
    if(epoch!==transcriptionEpoch||library.tombstones.includes(sid))return {state:'canceled'};
    const current=library.sessions.find(x=>x.id===sid);
    if(current&&!current.userEdited){current.status='error';current.error=e.message;persist();}
    return {state:'failed',reason:'transcription_failed'};
  }).finally(()=>{
    if(!cancelInferencePending){
      sttPriority(native,false);inferenceOutstanding=false;
      transcription={busy:false,sessionId:null,progress:0,automatic:false};
      inferenceDone=null;broadcast();autoTranscription?.kick();
    }
  });
  inferenceDone=promise;return promise;
}
async function cancelInference(){
  if(cancelInferencePending)return cancelInferencePending;
  if(!inferenceOutstanding||!inferenceDone)return;
  const draining=inferenceDone,native=sttWorker,sid=transcription.sessionId;++transcriptionEpoch;
  const current=library.sessions.find(x=>x.id===sid);
  if(current){current.status=restingStatus(current);current.error='Transcription canceled. Saved audio was retained.';}persist();
  cancelInferencePending=(async()=>{
    let restart=false;
    try{
      try{
        await native.call('cancel_transcription',{},30000);
        // The transcribe RPC may reject BEFORE its native thread drains. Only
        // the explicit idle barrier (or actual child exit) proves exclusivity.
        const result=await native.call('drain_transcription',{},30000);
        if(result?.idle!==true)throw new Error('Native transcription idle was not confirmed.');
      }catch{
        runtime.capabilities.transcription=false;
        await native.terminate();restart=true;
      }
      await draining;
      if(restart&&!shuttingDown)await startTranscriptionWorker();
    }finally{
      sttPriority(native,false);inferenceOutstanding=false;inferenceDone=null;
      transcription={busy:false,sessionId:null,progress:0,automatic:false};
      cancelInferencePending=null;broadcast();autoTranscription?.kick();
    }
  })();
  return cancelInferencePending;
}
// Transcription tiers (worker/model_tiers.py): what this PC can run, and the
// consented one-time downloads of Whisper large-v3-turbo and the NVIDIA runtime.
let transcriptionHardware=null,modelInstall=null,lastThrottledBroadcast=0;
// The selected model's folder name when it is a large one (model.bin of 500 MB
// or more, as worker/model_tiers.model_is_large decides), else null: only then
// is re-transcribing older recordings an improvement worth offering.
let betterModelCache={path:null,name:null};
function betterModelName(){
  const modelPath=library?.settings?.modelPath;if(!modelPath)return null;
  if(betterModelCache.path===modelPath)return betterModelCache.name;
  let name=null;try{if(fs.statSync(path.join(modelPath,'model.bin')).size>=500_000_000)name=path.basename(modelPath);}catch{}
  betterModelCache={path:modelPath,name};return name;
}
function broadcastThrottled(){const now=Date.now();if(now-lastThrottledBroadcast>=500){lastThrottledBroadcast=now;broadcast();}}
async function refreshTranscriptionHardware(native=sttWorker){
  try{const h=await native.call('transcription_hardware',{},30000);if(native===sttWorker){transcriptionHardware=safeHardware(h);broadcast();}}catch{}
}
function safeHardware(h){
  if(!h||typeof h!=='object')return null;
  const tier=['best','good','basic'].includes(h.tier)?h.tier:'basic',possible=['best','good','basic'].includes(h.possible)?h.possible:'basic';
  const num=v=>Number.isFinite(v)?v:null;
  return {tier,possible,ramGb:num(h.ramGb),cpuThreads:num(h.cpuThreads),gpu:h.gpu&&typeof h.gpu.name==='string'?{name:h.gpu.name.slice(0,80),vramMb:num(h.gpu.vramMb)}:null,
    gpuUsable:h.gpuUsable===true,cudaRuntime:h.cudaRuntime===true,turboInstalled:h.turboInstalled===true,turboBytes:num(h.turboBytes),cudaBytes:num(h.cudaBytes),turboCpuMinutesPerHour:num(h.turboCpuMinutesPerHour)};
}
const MODEL_INSTALLS={
  turbo:{title:'Download the more accurate transcription model?',detail:bytes=>`Whisper large-v3-turbo (${Math.round((bytes||1.6e9)/1e8)/10} GB) is a public model from Hugging Face (mobiuslabsgmbh/faster-whisper-large-v3-turbo, MIT license). It is downloaded once from a pinned version and every file is checked before it is used. Your audio and transcripts never leave this PC.`,button:'Download model'},
  cuda:{title:'Download the NVIDIA runtime for GPU transcription?',detail:bytes=>`NVIDIA cuBLAS and cuDNN (${Math.round((bytes||1.25e9)/1e8)/10} GB download, about 1.8 GB installed) from the official Python package index, pinned and checked before use. They let your NVIDIA GPU run the transcription model many times faster. Your audio and transcripts never leave this PC.`,button:'Download runtime'},
};
async function installTranscriptionModel(kind){
  const info=MODEL_INSTALLS[kind];if(!info)throw new Error('Unknown download.');
  if(!sttWorker||!runtime.capabilities.transcription)throw new Error('The local transcription runtime is not ready yet.');
  if(modelInstall)throw new Error('A download is already running.');
  const bytes=kind==='turbo'?transcriptionHardware?.turboBytes:transcriptionHardware?.cudaBytes;
  if(!await confirm(info.title,info.detail(bytes),info.button))return snapshot();
  const native=sttWorker;modelInstall={kind,done:0,total:bytes||0,error:''};broadcast();
  // Runs in the background: a download takes minutes and must not hold the app busy.
  void native.call('install_model',{kind},4*60*60*1000).then(result=>{
    if(native!==sttWorker)return;
    if(kind==='turbo'&&typeof result?.path==='string'){library.settings.modelPath=result.path;persist();}
    transcriptionHardware=safeHardware(result?.hardware)||transcriptionHardware;modelInstall=null;
    note(kind==='turbo'?'The more accurate transcription model is installed and now used for new transcriptions.':'The NVIDIA runtime is installed; transcription now uses your GPU.');
    broadcast();
  }).catch(e=>{modelInstall={...modelInstall,error:String(e?.message||'The download failed; nothing was installed.').slice(0,300)};broadcast();setTimeout(()=>{if(modelInstall?.error){modelInstall=null;broadcast();}},60000);});
  return snapshot();
}
const operations={
  async getState(){return snapshot();},
  async startMeeting(args){if(!vault||!meetingRecorder)throw new Error('Local storage is not ready.');return {...meetingRecorder.start({microphone:args?.microphone!==false,title:args?.title,eventId:args?.eventId}),state:snapshot()};},
  async meetingChunk(args){return meetingRecorder?meetingRecorder.chunk(args):{accepted:false};},
  async stopMeeting(){const result=meetingRecorder?meetingRecorder.stop():{active:false};broadcast();return {...result,state:snapshot()};},
  async playbackActivity(args){
    if(typeof args.playing!=='boolean')throw new Error('Invalid playback activity.');
    const sid=id(args.sessionId);
    if(args.playing){const s=getSession(sid);if(!vault.hasAudio(s.id))throw new Error('No saved audio is available.');playbackSession=sid;}
    else if(playbackSession===sid)playbackSession=null;
    if(args.playing)await autoTranscription?.pause('playback',true);else autoTranscription?.kick();
    broadcast();return {accepted:true};
  },
  async resumeAutoSync(){polling?.resume();return snapshot();},
  async syncNow(){polling?.clearBackoff();return operations.startStoredSync({});},
  // Reboot only (never factory reset, unpair or erase): every stored page, the
  // pairing and the device key stay. The pendant drops Bluetooth for a few
  // seconds; the app reconnects without waiting for the next polling check.
  async restartPendant(){
    needWorker('ble');if(device.status!=='connected'||capture.active)throw new Error('Connect the pendant and wait for any copy to finish before restarting it.');
    if(!await confirm('Restart your pendant?','This only restarts it, like turning it off and on. Recordings stored on it, its pairing and its protection key are kept. Bluetooth drops for about a minute and reconnects by itself.','Restart pendant'))return snapshot();
    await sendRestart();
    return snapshot();
  },
  async copyRuntimeDiagnostics(){const report={appVersion:app.getVersion(),os:process.platform,osRelease:os.release(),architecture:process.arch,packaged:app.isPackaged,runtime:{ready:runtime.ready,version:runtime.version,error:runtime.error,capabilities:runtime.capabilities,dependencies:runtime.dependencies,coreStage:runtime.coreStage,transcriptionStage:runtime.transcriptionStage,transcriptionStarting,processIsolation:true,transcriptionBootstrappedBeforeInput:!!runtime.transcriptionBootstrappedBeforeInput,numericalBootstrapThreads:1},capture:{active:capture.active,lastReport:safeCopyDiagnostics(captureReport)},autoSync:polling?.snapshot(),bluetooth:{status:device.status,reconnect:{preferenceStatus:preferenceStatus(library?.settings),hasPreferredDevice:!!preferredDevice(library?.settings),enabled:library?.settings.autoConnect!==false,attempted:reconnectAttempted,suppressed:reconnectSuppressed,reason:safeReconnectReason(device.autoConnectReason)},currentStage:safeBluetoothRecord({phase:device.stage,category:'starting'})?.phase||'',pairingRequested:process.platform==='win32',lastScan:bluetooth.lastScan,lastConnection:safeBluetoothRecord(bluetooth.lastConnection)}};clipboard.writeText(JSON.stringify(report,null,2));return {copied:true};},
  async retryRuntime(){
    if(runtimeStarting||transcriptionStarting||capture.active||inferenceOutstanding||transcription.busy||['scanning','connecting'].includes(device.status))throw new Error('Finish capture, transcription, or Bluetooth setup before retrying the runtime.');
    ++sttGeneration;const oldStt=sttWorker;
    if(oldStt){oldStt.removeAllListeners('event');oldStt.removeAllListeners('fault');try{await oldStt.call('shutdown',{},10000);}catch{}await oldStt.terminate();}sttWorker=null;transcriptionStarting=false;
    const old=worker;
    if(old){
      old.removeAllListeners('event');old.removeAllListeners('fault');
      try {await old.call('shutdown',{},10000);}catch{}
      try {await old.terminate();}catch(e){runtime={...runtime,ready:false,error:e.message};broadcast();throw e;}
    }
    worker=null;device={status:'disconnected',name:'',address:'',error:''};
    ++connectionEpoch;polling?.invalidate();
    runtime={...runtime,ready:false,error:'Starting the local runtime…',coreStage:'',transcriptionStage:'',coreError:'',transcriptionError:'',dependencies:[],capabilities:{storage:false,ble:false,capture:false,transcription:false}};broadcast();
    await startWorker();if(runtime.ready){void startTranscriptionWorker();if(library.settings.autoSync!==false)polling?.schedule(3000);}return snapshot();
  },
  async scan(){
    needWorker('ble');if(capture.active)throw new Error('Stop PC capture before scanning.');
    device={...device,status:'scanning',error:''};broadcast();
    try {const r=await worker.call('scan',{},20000);bluetooth.lastScan=scanSummary(r.devices);device={...device,status:device.address?'connected':'disconnected'};broadcast();return r.devices||[];}
    catch(e){device={...device,status:'error',error:e.message};broadcast();throw e;}
  },
  async connect(args){
    needWorker('ble');if(capture.active)throw new Error('Stop PC capture before changing devices.');
    if(typeof args.address!=='string'||args.address.length>200)throw new Error('Choose a scanned Bluetooth device.');
    if(device.status==='connected') throw new Error('Disconnect the current device first.');
    bluetooth.lastConnection=null;device={status:'connecting',name:'',address:'',error:'',stage:'client_creation'};broadcast();
    try {
      const r=await worker.call('connect',{address:args.address},90000);logPendant('connect','you',true);
      if(!validatedPreferredConnection(r,args.address,bluetooth.lastConnection)){try{await worker.call('disconnect',{},30000);}catch{}throw new Error('The pendant connection was not validated. No preference was saved.');}
      device={status:'connected',name:r.name||'Limitless Pendant',address:r.address,error:'',stage:'complete'};
      reconnectSuppressed=false;++connectionEpoch;polling?.invalidate();
      rememberPreferred(library.settings,r,args.address,bluetooth.lastConnection);persist();
      await syncPendantClock(worker);
      await armPendantEncryption(worker);
      await operations.refreshPendantStatus().catch(()=>{});polling?.schedule(3000);return snapshot();
    }
    catch(e){if(e.message.includes('timed out'))bluetooth.lastConnection=safeBluetoothRecord({phase:device.stage||'connect_and_services',category:'process_timeout',kind:'TimeoutError'});device={status:'error',name:'',address:'',error:e.message,stage:bluetooth.lastConnection?.phase||device.stage};broadcast();throw e;}
  },
  async refreshPendantStatus(){
    needWorker('ble');if(device.status!=='connected'||capture.active)throw new Error('Connect the pendant and finish any transfer before reading capacity.');
    const address=device.address;device={...device,storageLoading:true,storageError:''};broadcast();
    try{
      const value=await worker.call('get_device_status',{},15000),storage=safeStorageRecord(value);
      if(!storage)throw new Error('The pendant did not return a complete valid capacity report. Capacity is unknown, not empty.');
      pendantContact=Date.now();
      if(device.address===address&&device.status==='connected')device={...device,storage,storageReadAt:new Date().toISOString(),storageLoading:false,storageError:''};
      broadcast();return snapshot();
    }catch(e){if(device.address===address)device={...device,storageLoading:false,storageError:e.message};broadcast();throw e;}
  },
  async setPendantBrightness(args){
    needWorker('ble');if(device.status!=='connected'||capture.active)throw new Error('Connect the pendant and finish any transfer before changing brightness.');
    if(!Number.isInteger(args.brightness)||args.brightness<1||args.brightness>100)throw new Error('Choose a visible LED brightness between 1 and 100.');
    await worker.call('set_led_brightness',{brightness:args.brightness},15000);logPendant('light','you',true,args.brightness);
    device={...device,lastSentBrightness:args.brightness};broadcast();return snapshot();
  },
  async startStoredSync(args,automatic=false,checkedStorage=null){
    needWorker('capture');if(device.status!=='connected'||capture.active)throw new Error('Connect the pendant and finish any active transfer first.');
    if(manualInference())throw new Error('Finish or cancel transcription before syncing stored audio.');
    if(shuttingDown||polling?.suspended)throw new Error('The app is closing or Windows is suspended.');
    if(!automatic){polling?.clearBackoff();await operations.refreshPendantStatus();checkedStorage=device.storage;}
    const sid=crypto.randomUUID(),now=new Date().toISOString();
    const scope=syncScope();syncAttempt={sid,scope,fingerprint:fingerprint(checkedStorage,scope),snapshotValidated:false,emptyBefore:checkedStorage?.freePages===checkedStorage?.totalPages,manualWork:false};
    const item={id:sid,title:title(args.title,(automatic?'Automatic stored pendant copy ':'Stored pendant copy ')+new Date().toLocaleString()),createdAt:now,source:'pendant',captureMode:'stored',autoSyncOrigin:automatic,status:'recording',duration:0,segments:[],userEdited:false,audioFormat:'wav',bytes:0};
    enrollCapture(item);
    library.sessions.unshift(item);captureReport=null;capture={active:true,mode:'stored',autoSyncOrigin:automatic,sessionId:sid,startedAt:now,frames:0,seconds:0,gaps:0};persist();
    try{
      const result=await worker.call('start_sync',{sessionId:sid},30000);copyOrigin=automatic?'automatic':'you';logPendant('copy_start',copyOrigin,result?.started!==false);
      // A native second snapshot that differs invalidates the optimization; the
      // completion cache is NEVER taken from a later post-copy capacity read.
      if(syncAttempt?.sid===sid){syncAttempt.snapshotValidated=Number.isInteger(result.oldest)&&result.oldest===checkedStorage?.oldest&&result.newest===checkedStorage?.newest;if(!syncAttempt.snapshotValidated&&!result.empty)syncAttempt.fingerprint=null;}
      if(result.empty===true||result.unchanged===true||result.telemetryOnly===true){applyCapture(result);void refreshMicStatus();}
      else if(result.started===false){capture={active:false,sessionId:null,startedAt:null,frames:0,seconds:0,gaps:0};markInterrupted(item,'No playable copy was created. Encrypted evidence remains local.');finishStoredAttempt({...result,sessionId:sid},false,copyFailure({...captureReport,...result},'start_copy'));persist();await reconcileAudio(captureItems(sid));hideAutomaticEvidence(captureItems(sid));persist();}
      if(safeStorageRecord(result.storage))device={...device,storage:safeStorageRecord(result.storage),storageReadAt:now};
      return snapshot();
    }catch(e){await captureFailure(sid,e.message,true,{...e.pollingFailure,phase:'start_copy',message:e.message});throw e;}
  },
  // Protect recordings on the pendant (opt-in). The recovery key is shown only
  // to the renderer that asked for it, never stored in the library or logged.
  async encryptionPrepare(){
    needWorker();
    return safePrepared(await worker.call('encryption_prepare',{},15000));
  },
  async encryptionEnable(args){
    needWorker();
    encryption=safeEncryptionStatus(await worker.call('encryption_enable',{token:tokenInput(args.token),lastGroup:lastGroupInput(args.lastGroup)},60000));
    return snapshot();
  },
  async encryptionResume(){
    // Turning protection back on reuses the key (and recovery key) this PC holds.
    needWorker();
    encryption=safeEncryptionStatus(await worker.call('encryption_resume',{},60000));
    return snapshot();
  },
  async encryptionDisable(){
    needWorker();
    if(!await confirm('Stop protecting new recordings on the pendant?','This PC keeps its keys, so recordings that are already protected stay readable here. The pendant keeps protecting new recordings until it next restarts; after that it records without protection.','Turn off'))return snapshot();
    encryption=safeEncryptionStatus(await worker.call('encryption_disable',{},15000));
    return snapshot();
  },
  async encryptionShowRecovery(){
    needWorker();
    if(!await confirm('Show your recovery key?','Anyone who sees this key and holds your pendant can play recordings stored on it. Make sure nobody is looking at your screen.','Show key'))return {keys:[]};
    return {keys:safeRecoveryKeys(await worker.call('encryption_recovery_keys',{},15000))};
  },
  async encryptionRestore(args){
    needWorker();
    encryption=safeEncryptionStatus(await worker.call('encryption_restore',{recoveryKey:recoveryInput(args.recoveryKey)},60000));
    return snapshot();
  },
  async releaseSyncedStorage(){
    needWorker('ble');if(device.status!=='connected'||capture.active||inferenceOutstanding)throw new Error('Finish copying and transcription before freeing pendant space.');
    const preview=await worker.call('preview_release',{},30000);
    if(preview.canRelease!==true||!Number.isInteger(preview.throughPage)||!Number.isInteger(preview.oldest)||!Number.isInteger(preview.currentSession)||!Number.isInteger(preview.pages))throw new Error(preview.reason||'No complete, verified stored copy can safely be released yet. Nothing was deleted.');
    const accepted=await confirm('Permanently free verified synced space on the pendant?',`This removes ${preview.pages} device pages, from ${preview.oldest} through ${preview.throughPage}. Their verified encrypted originals and playable local audio must remain in this Windows library. Unsynced later pages are not included. This cannot be undone on the pendant.`, 'Free verified space');
    if(!accepted)return snapshot();
    const result=await worker.call('release_synced',{expectedOldest:preview.oldest,expectedThrough:preview.throughPage,expectedSession:preview.currentSession},30000);
    logPendant('free','you',result.confirmed===true,preview.pages);
    note(result.confirmed===true?'Verified synced pages were released and the pendant status confirmed the change.':'The release write was attempted, but reclaimed space is not confirmed. Refresh capacity; do not assume the pendant is empty.');
    try{await operations.refreshPendantStatus();}catch{}
    return snapshot();
  },
  async disconnect(){
    reconnectSuppressed=true;++reconnectEpoch;
    ++connectionEpoch;polling?.invalidate();
    needWorker();if(capture.active)throw new Error('Stop PC capture first. This does not mute the pendant.');
    await worker.call('disconnect',{},30000);logPendant('disconnect','you',true);device={status:'disconnected',name:'',address:'',error:''};broadcast();return snapshot();
  },
  async startCapture(args){
    await autoTranscription?.pause('live_capture',true);
    await yieldAutomaticCopy();
    needWorker('capture');if(device.status!=='connected'||capture.active)throw new Error('Connect the pendant before starting a new capture.');
    if(inferenceOutstanding)throw new Error('Finish or cancel transcription before testing pendant capture.');
    if(!await confirm('Start experimental pendant capture?','Obtain consent from everyone being recorded. The Windows driver has not been validated with your pendant. This captures up to 10 minutes on this PC; stopping the PC stream is NOT a microphone mute. No flash deletion or reset commands are used.','Start PC capture')) return snapshot();
    const sid=crypto.randomUUID(),now=new Date().toISOString();
    const s={id:sid,title:title(args.title,'Pendant recording '+new Date().toLocaleString()),createdAt:now,source:'pendant',status:'recording',duration:0,segments:[],userEdited:false,audioFormat:'wav',bytes:0};
    library.sessions.unshift(s);captureReport=null;capture={active:true,sessionId:sid,startedAt:now,frames:0,seconds:0,gaps:0};persist();
    try {await worker.call('start_capture',{sessionId:sid},30000);}
    catch(e){await captureFailure(sid,e.message,true);throw e;}
    return snapshot();
  },
  async stopCapture(_args={},manualWork=false){
    needWorker();if(!capture.active)return snapshot();
    const sid=capture.sessionId;
    const automatic=capture.autoSyncOrigin;if(automatic&&!manualWork&&!polling?.suspended&&!shuttingDown)polling?.pause();
    try{const result=await worker.call('stop_capture',{},60000);applyCapture(result);if(!manualWork)note(result.mode==='stored'?(result.complete?'Stored snapshot copied and verified. Device copies remain until you explicitly free verified space.':'Stored copy is incomplete. Device recordings were not deleted.'):result.streamDisabled?'PC capture stopped. Use the pendant’s physical control to stop its microphone.':'PC capture stopped; Bluetooth stream-disable was not confirmed. Use the pendant’s physical control.');}
    catch(e){await captureFailure(sid,e.message,true);throw e;}
    await reconcileAudio(captureItems(sid));
    return snapshot();
  },
  async importLimitless(){
    if(!history)throw new Error('Your private workspace is not open yet.');
    const r=await openFile({title:'Import your Limitless data export (.zip)',properties:['openFile'],filters:[{name:'Limitless data export',extensions:['zip']}]},'PENDANT_TEST_LIMITLESS');
    if(r.canceled||!r.filePaths.length)return snapshot();
    historyImport={phase:'reading',done:0,total:0};broadcast();
    try{
      const result=await history.importExport(r.filePaths[0],p=>{historyImport={phase:p.phase,done:p.done,total:p.total};broadcast();});
      // Reminders whose ids the import migrated keep the person's status.
      const map=result?.reminderIdMap,status=library.reminderStatus;
      if(map&&typeof map==='object'&&status){
        let moved=0;
        for(const [oldId,newId] of Object.entries(map)){
          if(typeof newId!=='string'||oldId===newId||!/^lr_[A-Za-z0-9_-]{1,120}$/.test(newId)||!Object.hasOwn(status,oldId))continue;
          if(!Object.hasOwn(status,newId))status[newId]=status[oldId];
          delete status[oldId];moved++;
        }
        if(moved)vault.save(library);
      }
      note(`Imported ${result.conversations.toLocaleString()} Limitless conversations, ${result.reminders.toLocaleString()} reminders and ${result.chats.toLocaleString()} Ask chats${result.skipped?` (${result.skipped} unreadable files skipped)`:''}.`);
    }finally{historyImport=null;}
    return snapshot();
  },
  async listAiModels(args){
    const endpoint=localEndpoint(args.endpoint||library.settings.aiEndpoint);
    const [models,embedModels]=await Promise.all([listModels(endpoint),listEmbedModels(endpoint)]);
    return {endpoint,models,embedModels};
  },
  async retryAi(){aiQueue?.retry();return snapshot();},
  // Reminders: imported Limitless reminders plus action items the local AI found.
  // Status (suggested/accepted/done/dismissed) is kept in the encrypted library.
  // An AI reminder the person acted on is saved on its own (library.aiReminders),
  // so it stays listed after the transcript, grouping or AI result changes.
  async getReminders(){
    const status=library.reminderStatus||{},saved=library.aiReminders||{};
    const items=[];
    for(const r of history?.reminders()||[])items.push({id:r.id,source:'limitless',title:r.title,body:r.body,createdAt:r.createdAt,dueAt:r.dueAt,sourceStart:r.sourceStart,blurb:r.blurb,status:status[r.id]||limitlessDefault(r)});
    const seen=new Set(),norm=reminderText;
    // A task the user already handled stays handled after regrouping gives it a new id.
    const handled=Object.entries(saved).filter(([rid,r])=>r&&status[rid]&&status[rid]!=='suggested').map(([,r])=>({text:norm(r.title),sids:new Set(r.sessionIds||[])}));
    for(const r of liveAiReminders()){
      const {legacyId,sessionIds,...item}=r;
      if(!status[r.id]&&!status[legacyId]&&!saved[r.id]&&handled.some(h=>h.text===norm(r.title)&&(sessionIds||[]).some(sid=>h.sids.has(sid))))continue;
      seen.add(r.id);items.push({...item,status:status[r.id]||status[legacyId]||'suggested'});
    }
    for(const [rid,r] of Object.entries(saved))if(!seen.has(rid)&&r&&typeof r==='object')items.push({id:rid,source:'ai',title:r.title||'',body:'',createdAt:r.createdAt||0,dueText:r.dueText||'',...savedDue(r),sourceStart:r.sourceStart||null,blurb:r.blurb||'',status:status[rid]||'suggested'});
    items.sort((a,b)=>b.createdAt-a.createdAt);
    return {items};
  },
  async setReminderStatus(args){
    if(typeof args.id!=='string'||!/^(lr|ai)_[A-Za-z0-9_-]{1,120}$/.test(args.id))throw new Error('Invalid reminder.');
    if(!['suggested','accepted','done','dismissed'].includes(args.status))throw new Error('Invalid reminder status.');
    const status=library.reminderStatus=library.reminderStatus||{};
    if(args.id.startsWith('lr_')){
      // Only a status that differs from the export's own is an override, so
      // Undo can return an accepted or done Limitless reminder to Suggested.
      const r=(history?.reminders()||[]).find(x=>x.id===args.id);
      if(args.status===(r?limitlessDefault(r):'suggested'))delete status[args.id];else status[args.id]=args.status;
    }else{
      const saved=library.aiReminders=library.aiReminders||{};
      const current=liveAiReminders(),live=current.find(x=>x.id===args.id);
      if(args.status==='suggested'){
        if(live){delete status[args.id];delete saved[args.id];if(live.legacyId)delete status[live.legacyId];}
        else if(saved[args.id]){
          // Regrouping gave the same task a new live id, which this record hid:
          // Undo drops the saved copy so only the live one remains, as Suggested.
          const r=saved[args.id],sids=new Set(r.sessionIds||[]);
          if(current.some(x=>reminderText(x.title)===reminderText(r.title)&&(x.sessionIds||[]).some(sid=>sids.has(sid)))){delete saved[args.id];delete status[args.id];}
          else status[args.id]='suggested'; // keep a reminder whose source changed; Undo only resets it
        }
        else throw new Error('This reminder no longer exists.');
      }
      else{
        if(!live&&!saved[args.id])throw new Error('This reminder no longer exists.');
        if(live)saved[args.id]={title:live.title,dueText:live.dueText,...(live.dueDate?{dueDate:live.dueDate}:{}),sourceStart:live.sourceStart,blurb:live.blurb,createdAt:live.createdAt,sessionIds:live.sessionIds};
        status[args.id]=args.status;
      }
    }
    vault.save(library);return {id:args.id,status:args.status};
  },
  async getHistoryDay(args){
    if(!history)return {conversations:[]};
    if(typeof args.date!=='string')throw new Error('Invalid day.');
    return {conversations:history.day(args.date)};
  },
  // Search (read-only). An empty query only warms the index and reports its state.
  async search(args){
    if(!library)return {results:[],total:0,documents:0,indexing:null,ms:0};
    const query=typeof args?.query==='string'?args.query.slice(0,500):'';
    const limit=Number.isInteger(args?.limit)?Math.max(1,Math.min(200,args.limit)):50,offset=Number.isInteger(args?.offset)?Math.max(0,Math.min(5000,args.offset)):0;
    const filters=args?.filters&&typeof args.filters==='object'&&!Array.isArray(args.filters)?args.filters:{};
    const semantic=library.settings.embedModel==='off'?null:semanticIndex;
    return hybridSearch(searchCore(),semantic,query,{filters,limit,offset});
  },
  // Ask and the local MCP server (read-only over the library; see electron/assistant.cjs).
  async askList(){return assistant?assistant.list():{chats:[],imported:[],model:'',running:[]};},
  async askGet(args){return assistant?.get(args?.id)||null;},
  async askSend(args){if(!assistant)throw new Error('The library is not open yet.');const {chatId,turnId}=assistant.sendQuestion({chatId:typeof args?.chatId==='string'?args.chatId:null,question:args?.question,think:args?.think===true,conversationId:typeof args?.conversationId==='string'?args.conversationId:null});return {chatId,turnId};},
  async askStop(args){return assistant?assistant.stop(args?.chatId):{stopped:false};},
  async askDelete(args){if(!assistant)throw new Error('The library is not open yet.');return assistant.remove(args?.id);},
  async mcpConfigure(args){if(!assistant)throw new Error('The library is not open yet.');const r=await assistant.configureMcp({enabled:args?.enabled,port:args?.port});broadcast();return r;},
  async mcpRegenerateToken(){if(!assistant)throw new Error('The library is not open yet.');const r=await assistant.regenerateToken();broadcast();return r;},
  async searchItem(args){
    if(!library||typeof args?.id!=='string'||args.id.length>300)return null;
    return searchCore().getConversation(args.id);
  },
  async importAudio(){
    if(capture.active)throw new Error('Stop live capture before importing audio.');
    const r=await openFile({title:'Import audio — stored encrypted on this PC',properties:['openFile'],filters:[{name:'Audio',extensions:['wav','mp3','m4a','ogg','opus','flac','aac','webm']} ]},'PENDANT_TEST_IMPORT');
    if(r.canceled||!r.filePaths.length)return null;
    const file=r.filePaths[0],stat=fs.statSync(file);
    if(!stat.isFile()||stat.size===0||stat.size>MAX_IMPORT)throw new Error('Choose a nonempty audio file no larger than 50 MiB.');
    const format=path.extname(file).slice(1).toLowerCase();
    if(!['wav','mp3','m4a','ogg','opus','flac','aac','webm'].includes(format))throw new Error('Unsupported audio format.');
    const sid=crypto.randomUUID();vault.writeAudio(sid,fs.readFileSync(file));
    const s={id:sid,title:path.basename(file,path.extname(file)).slice(0,300),createdAt:new Date().toISOString(),source:'import',status:'ready',duration:0,segments:[],userEdited:false,audioFormat:format,bytes:stat.size};
    library.sessions.unshift(s);
    try {persist();}catch(e){vault.removeAudio(sid);library.sessions=library.sessions.filter(x=>x.id!==sid);throw e;}
    return {sessionId:sid};
  },
  async transcribe(args){
    await autoTranscription?.pause('manual_transcription',true);
    await yieldAutomaticCopy();
    needWorker('transcription');const s=getSession(args.sessionId);
    if(capture.active)throw new Error('Stop capture before transcribing in this prototype.');
    if(inferenceOutstanding)throw new Error('The previous transcription is still finishing. Try again shortly.');
    if(s.userEdited)throw new Error('Reprocessing is blocked to protect your edited transcript. Import another copy if needed.');
    if(!library.settings.modelPath)throw new Error('Select an installed local faster-whisper model directory in Settings.');
    if(!fs.existsSync(vault.audioFile(s.id)))throw new Error('No saved audio is available for this session.');
    void beginTranscription(s,false);
    return snapshot();
  },
  // Re-transcribe with the better model: one recording ({sessionId}) or a bulk
  // batch ({days} or {all:true}); low-priority background work, never over an
  // edited transcript. Only offered once a large model is the selected one.
  async upgradeTranscripts(args={}){
    const target=betterModelName();
    if(!target)throw new Error('Install the more accurate transcription model first (Settings → Local transcription).');
    const batch=new Date().toISOString();let picked=[];
    if(typeof args.sessionId==='string')picked=[getSession(args.sessionId)];
    else{
      const days=args.all===true?null:Number(args.days);
      if(days!==null&&!(Number.isInteger(days)&&days>=1&&days<=3650))throw new Error('Choose how many days of recordings to re-transcribe.');
      const since=days===null?0:Date.now()-days*86400000;
      picked=library.sessions.filter(s=>{const at=Number(s.recordedStart)||Date.parse(s.createdAt)||0;return at>=since;});
    }
    let queued=0;for(const s of picked)if(enrollUpgrade(library,s,sid=>vault.hasAudio(sid),target,batch))queued++;
    if(typeof args.sessionId==='string'&&!queued)throw new Error(picked[0]?.userEdited?'This transcript was edited, so it is kept as it is.':'This recording already uses the selected model or has no saved audio.');
    persist();autoTranscription?.kick();
    note(queued?`Re-transcribing ${queued} ${queued===1?'recording':'recordings'} with the more accurate model in the background.`:'No recordings need re-transcribing: they already use the selected model, were edited, or have no saved audio.');
    return snapshot();
  },
  async cancelTranscriptUpgrades(){await autoTranscription?.cancelUpgrades();return snapshot();},
  async cancelTranscription(){
    if(!transcription.busy)return snapshot();
    if(transcription.automatic)await autoTranscription.pause('user',false);else await cancelInference();
    return snapshot();
  },
  async getAudio(args){
    const s=getSession(args.sessionId);if(capture.sessionId===s.id&&capture.active)throw new Error('Finish capture before playback.');
    const data=vault.readAudio(s.id);if(data.length>MAX_IMPORT)throw new Error('This audio exceeds the prototype playback memory limit. Export it instead.');
    const mime={wav:'audio/wav',mp3:'audio/mpeg',m4a:'audio/mp4',ogg:'audio/ogg',opus:'audio/ogg',flac:'audio/flac',aac:'audio/aac',webm:'audio/webm'}[s.audioFormat]||'audio/wav';
    return {dataUrl:`data:${mime};base64,${data.toString('base64')}`,mime};
  },
  // Lifelog editing (electron/conversation_edits.cjs): pendant conversations are
  // written to their part sessions and a conversation override; imported Limitless
  // conversations to the history edit overlay. One level of undo.
  async editConversation(args){
    const edit=conversationEdits.parseEdit(args);
    if(args?.imported===true){
      if(!history)throw new Error('Imported Limitless history could not be opened.');
      const prior=history.editConversation(args.conversationId,args.day,edit);
      lastConversationUndo={kind:'history',id:args.conversationId,prior};
      broadcast();return {...snapshot(),edited:{imported:true,id:args.conversationId}};
    }
    const c=currentConversations().list.find(x=>x.id===args?.conversationId);
    if(!c)throw new Error('This conversation changed since Captures was opened. Reopen it and try again.');
    const undo=conversationEdits.editPendantConversation(library,c,edit,{getSession,segments,busy:sid=>transcription.busy&&transcription.sessionId===sid});
    lastConversationUndo=undo;persist();broadcast();
    return {...snapshot(),edited:{imported:false,id:c.id}};
  },
  async undoConversationEdit(){
    const undo=lastConversationUndo;if(!undo)throw new Error('There is no Captures edit to undo.');
    lastConversationUndo=null;
    if(undo.kind==='history'){history.restoreEdit(undo.id,undo.prior);broadcast();return {...snapshot(),edited:{imported:true,id:undo.id}};}
    conversationEdits.undoPendantEdit(library,undo,getSession);persist();broadcast();
    return {...snapshot(),edited:{imported:false,id:undo.conversationId}};
  },
  async updateSession(args){
    const s=getSession(args.sessionId);if(args.title!==undefined){const next=title(args.title,s.title);if(next!==s.title){s.title=next;s.titleEdited=true;}}
    if(args.segments!==undefined){if(transcription.sessionId===s.id&&transcription.busy)throw new Error('Cancel transcription before editing.');const validated=segments(args.segments);s.revisions=[...(s.revisions||[]),{segments:structuredClone(s.segments),savedAt:new Date().toISOString(),userEdited:s.userEdited}];s.segments=validated;s.userEdited=true;s.editedAt=new Date().toISOString();}
    if(s.userEdited&&s.autoTranscription?.state==='queued'){s.autoTranscription.state='skipped';s.autoTranscription.reason='edited';}
    persist();return snapshot();
  },
  async getTelemetry(args){
    const params=telemetryParams(args);
    if(!worker||!runtime.ready)throw new Error('The local runtime is not ready.');
    return await worker.call('read_telemetry',params,30000);
  },
  async findDuplicates(){
    if(!worker||!runtime.ready)throw new Error('The local runtime is not ready.');
    if(capture.active)throw new Error('Wait for the current copy to finish before checking for duplicates.');
    const signature=duplicateSignature(),{candidates,duplicates}=await scanDuplicates();
    const items=duplicates.map(({s,holders,kind})=>({sessionId:s.id,title:duplicateTitle(s),duration:Number.isFinite(s.duration)&&s.duration>0?s.duration:0,createdAt:isoTime(s.createdAt,s.recordedStart),duplicateOf:holders.slice(0,8),kind}));
    duplicateScan={checkedAt:new Date().toISOString(),checked:candidates.length,items,seconds:items.reduce((t,i)=>t+i.duration,0)};
    duplicateScanSignature=signature;
    broadcast();return snapshot();
  },
  async removeDuplicates(){
    dropStaleDuplicateScan();
    const items=duplicateScan?.items||[];
    if(!items.length)return snapshot();
    if(capture.active)throw new Error('Wait for the current copy to finish before removing duplicates.');
    const minutes=Math.max(1,Math.round(duplicateScan.seconds/60));
    const overlapping=items.filter(i=>i.kind==='overlap').length;
    const why=overlapping
      ?`${overlapping===items.length?'Each one':`${overlapping} of them`} was copied by an older version of the app, before copies were fingerprinted: its recorded time is fully covered by another kept copy (the pendant records one thing at a time), so Captures already hides it.${overlapping<items.length?' The others only repeat pendant pages a kept copy already holds.':''}`
      :'Each one only repeats pendant pages that another kept copy already holds, so no recorded moment is lost.';
    if(!await confirm(`Remove ${items.length} duplicate ${items.length===1?'copy':'copies'} (${minutes} min of repeated audio)?`,`${why} This permanently deletes their local audio and transcripts. Exports you already made are not affected.`,'Remove duplicates'))return snapshot();
    if(capture.active)throw new Error('Wait for the current copy to finish before removing duplicates.');
    // The library may have changed while the dialog was open: check again now
    // and remove only parts that are still duplicates of kept, playable parts.
    const confirmed=new Set(items.map(i=>i.sessionId));
    const {duplicates}=await scanDuplicates();
    let removed=0;
    for(const {s,holders} of duplicates.filter(d=>confirmed.has(d.s.id))){
      if(!library.sessions.includes(s)||library.tombstones.includes(s.id))continue;
      if(transcription.sessionId===s.id)await operations.cancelTranscription();
      if(headsKeptParts(s,confirmed))keepAsGroupHead(s,holders);else tombstone(s,holders);
      vault.removeAudio(s.id);removed++;
    }
    duplicateScan=null;duplicateScanSignature=null;persist();
    const skipped=items.length-removed;
    note(`Removed ${removed} duplicate ${removed===1?'copy':'copies'}.${skipped?` Kept ${skipped} that changed since the check.`:''}`);return snapshot();
  },
  async deleteSession(args){
    const s=getSession(args.sessionId);
    if(capture.active&&capture.sessionId===s.id)throw new Error('Stop PC capture before deleting this recording.');
    if(!await confirm('Permanently delete this session?','This removes local audio and transcript revisions. Copies you already exported or shared are not removed.','Delete session'))return snapshot();
    if(transcription.sessionId===s.id)await operations.cancelTranscription();
    tombstone(s);persist();
    vault.removeAudio(s.id);broadcast();return snapshot();
  },
  async exportSession(args){
    const s=getSession(args.sessionId),format=args.format;
    if(!['txt','json','srt','audio'].includes(format))throw new Error('Unknown export format.');
    if(format==='audio'&&capture.active&&capture.sessionId===s.id)throw new Error('Finish capture before exporting this audio.');
    if(format==='audio'&&!vault.hasAudio(s.id))throw new Error('No playable audio has been saved for this session. Any encrypted recovery journal was retained.');
    if(!await confirm('Export an unencrypted copy?','Exported audio/transcripts are readable outside this app. Choose a trusted folder; cloud-synced folders may upload your export.','Choose destination'))return {saved:false};
    const ext=format==='audio'?s.audioFormat:format;
    const filename=s.title.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,100)||'recording';
    const r=testRoot&&process.env.PENDANT_TEST_EXPORT?{canceled:false,filePath:process.env.PENDANT_TEST_EXPORT}:await dialog.showSaveDialog(win,{title:'Export unencrypted copy',defaultPath:`${filename}.${ext}`,filters:[{name:format==='audio'?'Original audio':format.toUpperCase(),extensions:[ext]}]});
    if(r.canceled||!r.filePath)return {saved:false};
    if(path.resolve(r.filePath).startsWith(path.resolve(root)+path.sep))throw new Error('Choose a destination outside the app’s protected data directory.');
    atomicWrite(r.filePath,format==='audio'?vault.readAudio(s.id):Buffer.from(exportText(s,format)));return {saved:true};
  },
  // One capture (a Captures/Lifelog conversation): its audio stitched from every
  // part it spans, or its transcript as Markdown (for an LLM) or plain text. The
  // transcript comes from the renderer (imported Limitless captures live in the
  // history store, not in this list); audio only from this PC's own parts.
  async exportCapture(args){
    const format=args?.format;
    if(!['audio','md','txt'].includes(format))throw new Error('Unknown capture export format.');
    let content,ext,label,title;
    if(format==='audio'){
      const c=currentConversations().list.find(x=>x.id===args?.conversationId);
      if(!c)throw new Error('That capture is no longer in Captures.');
      if(capture.active&&c.spans.some(sp=>captureItems(capture.sessionId).some(s=>s.id===sp.sessionId)))throw new Error('Finish the current copy before exporting this capture.');
      const pieces=c.spans.filter(sp=>vault.hasAudio(sp.sessionId)).map(sp=>({wav:vault.readAudio(sp.sessionId),offset:sp.offset,duration:sp.duration}));
      if(!pieces.length)throw new Error('This capture has no saved audio on this PC.');
      content=captureExports.stitch(pieces);ext='wav';label='Audio (WAV)';title=c.title;
    }else{
      const c=args?.conversation;
      if(!c||typeof c!=='object'||!Array.isArray(c.lines)||c.lines.length>200000||!Number.isFinite(c.start))throw new Error('Capture transcript is missing.');
      title=typeof c.title==='string'?c.title.slice(0,300):'Capture';
      content=Buffer.from(captureExports.transcript({...c,title},format),'utf8');ext=format;label=format==='md'?'Markdown':'Text';
    }
    if(!await confirm('Save an unencrypted copy?','The exported file is readable outside this app. Choose a trusted folder; cloud-synced folders may upload it.','Choose destination'))return {saved:false};
    const r=testRoot&&process.env.PENDANT_TEST_EXPORT?{canceled:false,filePath:process.env.PENDANT_TEST_EXPORT}:await dialog.showSaveDialog(win,{title:'Save capture',defaultPath:`${captureExports.safeFilename(title)}.${ext}`,filters:[{name:label,extensions:[ext]}]});
    if(r.canceled||!r.filePath)return {saved:false};
    if(path.resolve(r.filePath).startsWith(path.resolve(root)+path.sep))throw new Error('Choose a destination outside the app’s protected data directory.');
    atomicWrite(r.filePath,content);return {saved:true,bytes:content.length};
  },
  // One Ask chat as Markdown or text (the Ask page and the floating chat), or its
  // Markdown on the clipboard. Read from the encrypted chat store by id, never from the page.
  // The page cannot write to the clipboard itself (only the meeting recorder's permissions are granted),
  // so every Copy button comes through here. Text only, bounded.
  async copyText(args){
    const text=args?.text;
    if(typeof text!=='string'||!text)throw new Error('Nothing to copy.');
    if(text.length>COPY_TEXT_LIMIT)throw new Error('That is too long for the clipboard. Use Download instead.');
    clipboard.writeText(text);return {copied:true};
  },
  async exportChat(args){
    const format=args?.format;
    if(!['md','txt','copy'].includes(format))throw new Error('Unknown chat export format.');
    if(!assistant)throw new Error('The library is not open yet.');
    const chat=assistant.get(args?.id);
    if(!chat)throw new Error('That chat no longer exists.');
    const text=captureExports.chatTranscript(chat,format==='copy'?'md':format);
    if(format==='copy'){clipboard.writeText(text);return {copied:true};}
    if(!await confirm('Save an unencrypted copy?','The exported file is readable outside this app. Choose a trusted folder; cloud-synced folders may upload it.','Choose destination'))return {saved:false};
    const r=testRoot&&process.env.PENDANT_TEST_EXPORT?{canceled:false,filePath:process.env.PENDANT_TEST_EXPORT}:await dialog.showSaveDialog(win,{title:'Save chat',defaultPath:`${captureExports.safeFilename(chat.title,'chat')}.${format}`,filters:[{name:format==='md'?'Markdown':'Text',extensions:[format]}]});
    if(r.canceled||!r.filePath)return {saved:false};
    if(path.resolve(r.filePath).startsWith(path.resolve(root)+path.sep))throw new Error('Choose a destination outside the app’s protected data directory.');
    const content=Buffer.from(text,'utf8');atomicWrite(r.filePath,content);return {saved:true,bytes:content.length};
  },
  async installTranscriptionModel(args){return installTranscriptionModel(args?.kind);},
  async installLlmModels(args){
    if(!llmEngine?.engineInstalled())throw new Error('The built-in AI engine is not part of this installation.');
    const searchOnly=args?.searchOnly===true,p=installPrompt(llmEngine.snapshot(),searchOnly);
    if(!await confirm(p.title,p.detail,p.button))return snapshot();
    void llmEngine.installModels(searchOnly?{kinds:['embed']}:{}).then(()=>{note('The local AI models are installed and ready.');setTimeout(()=>aiQueue?.retry(),0);}).catch(()=>broadcast());
    return snapshot();
  },
  async cancelLlmInstall(){llmEngine?.cancelInstall();return snapshot();},
  async cancelModelInstall(){if(modelInstall&&sttWorker){try{await sttWorker.call('cancel_model_install',{},10000);}catch{}}return snapshot();},
  async chooseModel(){
    if(inferenceOutstanding||capture.active)throw new Error('Finish capture or transcription before switching models.');
    const r=await openFile({title:'Choose a local faster-whisper CTranslate2 model',properties:['openDirectory']},'PENDANT_TEST_MODEL');
    if(!r.canceled&&r.filePaths.length){const dir=r.filePaths[0];for(const f of ['model.bin','config.json','tokenizer.json'])if(!fs.existsSync(path.join(dir,f)))throw new Error('Model directory needs model.bin, config.json, and tokenizer.json. No automatic download will be attempted.');library.settings.modelPath=dir;persist();}
    return snapshot();
  },
  async getGuide(){return {text:userGuide()};},
  // Calendar and meetings (laundry list 9-12).
  async calendarCreate(args){const e=calendar.createEvent(library,args?.event,{accountId:typeof args?.accountId==='string'?args.accountId:null});persist();if(e.accountId)syncCalendarsSoon();return {...snapshot(),created:e.id};},
  async calendarUpdate(args){const e=calendar.updateEvent(library,args?.id,args?.event);persist();if(e.accountId)syncCalendarsSoon();return snapshot();},
  async calendarDelete(args){const e=calendar.ensure(library).events.find(x=>x.id===args?.id);calendar.deleteEvent(library,args?.id);persist();if(e?.accountId)syncCalendarsSoon();return snapshot();},
  async calendarSetAutoRecord(args){calendar.setAutoRecord(library,args?.id,args?.on);persist();return snapshot();},
  async calendarSetAutoRecordAll(args){const c=calendar.ensure(library);if(typeof args?.on==='boolean')c.autoRecordAll=args.on;if(typeof args?.microphone==='boolean')c.microphone=args.microphone;persist();return snapshot();},
  async calendarConnect(args){
    const provider=args?.provider,config=calendarConfig()[provider];
    const account=await calendarSync.connect(provider,config,{openExternal:url=>shell.openExternal(url)});
    // The same account connected again (provider and email): keep it and its events, take the new sign-in.
    calendar.addAccount(library,account);persist();await syncCalendars();return snapshot();
  },
  async calendarDisconnect(args){const c=calendar.ensure(library);c.accounts=c.accounts.filter(a=>a.id!==args?.accountId);c.events=c.events.filter(e=>e.accountId!==args?.accountId);persist();return snapshot();},
  async calendarSyncNow(){await syncCalendars();return snapshot();},
  // Check now, and the newer release's GitHub page (a link built from the checked version only).
  async checkForUpdates(){if(!updates)throw new Error('Update checks are not available here.');await updates.check();return snapshot();},
  async openUpdatePage(){const url=updates?.snapshot().url||'';if(!url)throw new Error('No newer version is known.');await shell.openExternal(url);return {opened:true};},
  // Meeting links open in the person's browser; only https links.
  async openMeetingLink(args){const url=String(args?.url||'');if(!/^https:\/\/[^\s]+$/i.test(url)||url.length>2000)throw new Error('That is not a meeting link.');await shell.openExternal(url);return {opened:true};},
  async getHistoryMonth(args){
    const month=String(args?.month||'');if(!/^\d{4}-\d{2}$/.test(month))throw new Error('Invalid month.');
    if(!history)return {conversations:[]};
    return {conversations:history.month(month).conversations.map(c=>({id:c.id,title:c.title,start:c.start,end:c.end,day:c.day}))};
  },
  // Export everything / import an export (laundry list 15). Format: docs/EXPORT_FORMAT.md.
  async exportEverything(args){
    if(backupProgress)throw new Error('An export or import is already running.');
    const includeAudio=args?.includeAudio!==false;
    if(!await confirm('Export everything, unencrypted?','The export folder holds your recordings, transcripts and settings in plain files anyone with access can read. Choose a private folder; a cloud-synced folder will upload it. Keys and your recovery key are never included.','Choose folder'))return {saved:false};
    const r=testRoot&&process.env.PENDANT_TEST_EXPORT_DIR?{canceled:false,filePaths:[process.env.PENDANT_TEST_EXPORT_DIR]}:await dialog.showOpenDialog(win,{title:'Choose where to save the export',properties:['openDirectory','createDirectory']});
    if(r.canceled||!r.filePaths?.[0])return {saved:false};
    if(path.resolve(r.filePaths[0]).startsWith(path.resolve(root)))throw new Error('Choose a folder outside the app’s protected data directory.');
    backupProgress={kind:'export',done:0,total:1};broadcast();
    try{
      const out=await backup.exportAll({library,vault,history,appVersion:app.getVersion(),dest:r.filePaths[0],includeAudio,onProgress:(done,total)=>{backupProgress={kind:'export',done,total};broadcast();}});
      note(`Exported ${out.recordings.toLocaleString()} recordings${includeAudio?` with ${out.audioFiles.toLocaleString()} audio files`:''} to ${out.dir}.`);
      return {...snapshot(),exported:out};
    }finally{backupProgress=null;broadcast();}
  },
  async importExport(){
    if(backupProgress)throw new Error('An export or import is already running.');
    if(capture.active)throw new Error('Wait for the current copy to finish before importing.');
    const r=testRoot&&process.env.PENDANT_TEST_IMPORT_DIR?{canceled:false,filePaths:[process.env.PENDANT_TEST_IMPORT_DIR]}:await dialog.showOpenDialog(win,{title:'Choose an UnWind export folder',properties:['openDirectory']});
    if(r.canceled||!r.filePaths?.[0])return {imported:false};
    const manifest=backup.readManifest(r.filePaths[0]);
    if(!await confirm('Import this export?',`Made by UnWind ${manifest.appVersion||'?'} on ${new Date(manifest.exportedAt).toLocaleString()}: ${manifest.counts?.recordings??'?'} recordings. Only what is missing here is added; nothing in the app is deleted or overwritten.`,'Import'))return {imported:false};
    backupProgress={kind:'import',done:0,total:1};broadcast();
    try{
      const out=await backup.importAll({dir:r.filePaths[0],library,vault,history,onProgress:(done,total)=>{backupProgress={kind:'import',done,total};broadcast();}});
      persist();
      note(`Imported ${out.recordings.toLocaleString()} recordings (${out.audio.toLocaleString()} with audio), ${out.historyConversations.toLocaleString()} Limitless conversations and ${out.chats.toLocaleString()} Ask chats. Everything already here was kept.`);
      return {...snapshot(),imported:out};
    }finally{backupProgress=null;broadcast();}
  },
  // Categories (laundry list 3): the user's own list, and the ones on each capture.
  async setCaptureCategories(args){categories.setForCapture(library,args?.conversationId,args?.categories);persist();broadcast();return snapshot();},
  async setCategoryList(args){categories.setList(library,args?.categories,args?.renames);persist();broadcast();return snapshot();},
  async setSettings(args){
    // Appearance (laundry list 13, 14): text size, weight, line and letter spacing, theme.
    if(args.display!==undefined){
      const d=args.display,allowed={textSize:['small','standard','large','larger'],textWeight:['regular','medium','bold'],lineSpacing:['standard','relaxed','loose'],letterSpacing:['standard','relaxed','loose'],theme:['system','light','dark']};
      if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).some(k=>!allowed[k]||!allowed[k].includes(d[k])))throw new Error('Invalid appearance setting.');
      library.settings.display={...(library.settings.display||{}),...d};persist();broadcast();return snapshot();
    }
    if(args.autoSync!==undefined&&typeof args.autoSync!=='boolean')throw new Error('Invalid automatic sync setting.');
    if(args.autoFreePendant!==undefined&&typeof args.autoFreePendant!=='boolean')throw new Error('Invalid pendant space setting.');
    if(args.autoRestartPendant!==undefined&&typeof args.autoRestartPendant!=='boolean')throw new Error('Invalid pendant restart setting.');
    if(args.autoTranscribe!==undefined&&typeof args.autoTranscribe!=='boolean')throw new Error('Invalid automatic transcription setting.');
    if(args.autoSyncMinutes!==undefined&&!validSyncMinutes(args.autoSyncMinutes))throw new Error('Choose a sync interval of whole minutes from 2 to 1440 (once a day).');
    if(args.conversationGapMinutes!==undefined&&!GAP_CHOICES.includes(args.conversationGapMinutes))throw new Error('Choose a supported conversation gap.');
    if(args.aiEnabled!==undefined&&typeof args.aiEnabled!=='boolean')throw new Error('Invalid local AI setting.');
    if(args.aiEndpoint!==undefined)args.aiEndpoint=localEndpoint(args.aiEndpoint);
    if(args.aiModel!==undefined&&(typeof args.aiModel!=='string'||args.aiModel.length>200))throw new Error('Invalid local AI model.');
    if(args.embedModel!==undefined&&(typeof args.embedModel!=='string'||args.embedModel.length>200))throw new Error('Invalid embedding model.');
    if(args.autoTranscribe!==undefined){library.settings.autoTranscribe=args.autoTranscribe;persist();if(!args.autoTranscribe)await autoTranscription?.pause('disabled',true);}
    if(args.autoSync===false)await yieldAutomaticCopy();
    if(args.language!==undefined){if(typeof args.language!=='string'||!/^$|^[a-z]{2,3}$/.test(args.language))throw new Error('Choose a supported language code.');library.settings.language=args.language;}
    if(args.closeToTray!==undefined){if(typeof args.closeToTray!=='boolean')throw new Error('Invalid tray setting.');library.settings.closeToTray=args.closeToTray;}
    if(args.autoConnect!==undefined){if(typeof args.autoConnect!=='boolean')throw new Error('Invalid reconnect setting.');library.settings.autoConnect=args.autoConnect;}
    if(args.updateCheck!==undefined){if(typeof args.updateCheck!=='boolean')throw new Error('Invalid update setting.');library.settings.updateCheck=args.updateCheck;if(args.updateCheck)void updates?.check();}
    if(args.autoSync!==undefined){library.settings.autoSync=args.autoSync;if(args.autoSync)polling?.resume();}
    if(args.autoSyncMinutes!==undefined)library.settings.autoSyncMinutes=args.autoSyncMinutes;
    if(args.autoFreePendant!==undefined)library.settings.autoFreePendant=args.autoFreePendant;
    if(args.autoRestartPendant!==undefined)library.settings.autoRestartPendant=args.autoRestartPendant;
    if(args.conversationGapMinutes!==undefined)library.settings.conversationGapMinutes=args.conversationGapMinutes;
    for(const k of ['aiEnabled','aiEndpoint','aiModel','embedModel'])if(args[k]!==undefined)library.settings[k]=args[k];
    if(args.aiEngine!==undefined){applyEngineChoice(library.settings,llmEngine,args.aiEngine);if(args.aiEngine==='builtin')void llmEngine?.prepare().then(()=>{if(syncBuiltin(library.settings,llmEngine)){persist();broadcast();}}).catch(()=>{});else void llmEngine?.stop().catch(()=>{});}
    if(args.aiEndpoint!==undefined||args.embedModel!==undefined||args.aiEngine!==undefined)scheduleSemantic(500);
    if(args.aiEnabled!==undefined||args.aiEndpoint!==undefined||args.aiModel!==undefined||args.aiEngine!==undefined)setTimeout(()=>aiQueue?.retry(),0);
    if(args.forgetPreferred!==undefined){if(args.forgetPreferred!==true)throw new Error('Invalid preference reset.');delete library.settings.preferredDevice;++reconnectEpoch;polling?.invalidate();}
    if(args.autoSync!==undefined||args.autoSyncMinutes!==undefined)polling?.schedule(args.autoSync===true?3000:undefined);
    persist();return snapshot();
  }
};
// Runs one operation for the window or the tray menu, under the operation lock
// (read-only operations skip it).
// Closing the window keeps UnWind in the tray by default (since 0.3.0). Libraries from
// before keep their stored false only until this runs once; a choice made after is kept.
function upgradeTrayDefault(settings){if(settings.closeToTrayDefault===true)return false;settings.closeToTray=true;settings.closeToTrayDefault=true;return true;}
async function runOperation(method,args={}){
  const readOnly=['getState','getAudio','getGuide','getHistoryMonth','openMeetingLink','calendarCreate','calendarUpdate','calendarDelete','calendarSetAutoRecord','calendarSetAutoRecordAll','calendarSyncNow','calendarConnect','calendarDisconnect','exportCapture','exportChat','copyText','setCaptureCategories','setCategoryList','copyRuntimeDiagnostics','playbackActivity','getHistoryDay','getReminders','setReminderStatus','getTelemetry','startMeeting','meetingChunk','stopMeeting','editConversation','undoConversationEdit','search','searchItem','askList','askGet','askSend','askStop','askDelete','mcpConfigure','mcpRegenerateToken','cancelLlmInstall'].includes(method);
  if(!readOnly&&anyBusy())throw new Error(backgroundBusy>0&&!operationBusy?'The app is finishing a background step (freeing pendant space or cleaning up). Please wait a moment.':busyMessage(runningOperation));
  if(!readOnly){operationBusy=true;runningOperation=method;manualOperationSeen=true;++reconnectEpoch;}
  try {return await operations[method](args);}catch(e){throw new Error(e.message||'Operation failed.');}finally{if(!readOnly){operationBusy=false;runningOperation=null;broadcast();autoTranscription?.kick();operationCleared();}}
}
function updateTray(){
  if(!tray)return;
  const copying=capture.active&&capture.mode==='stored';
  tray.setToolTip(capture.active?(copying?'UnWind · copying from your pendant':'UnWind · streaming from your pendant'):'UnWind');
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'Open UnWind',click:()=>{win.show();win.focus();}},
    {label:'Sync now',enabled:!capture.active,click:()=>void runOperation('syncNow').catch(e=>note(e.message))},
    {label:copying?'Stop this copy':'Stop pendant stream',visible:capture.active,click:()=>operations.stopCapture().catch(e=>note(e.message))},
    {type:'separator'},
    {label:'Quit UnWind',click:()=>{quitting=true;app.quit();}}]));
}
async function shutdown(){
  if(shuttingDown)return;shuttingDown=true;updates?.stop();if(backfillTimer){clearTimeout(backfillTimer);backfillTimer=null;}
  try{meetingRecorder?.stop('quit');}catch{}
  try{assistant?.stopAll();await assistant?.stopMcp(false);}catch{}  // seal the PC recording in memory before anything closes
  try{if(semanticTimer)clearTimeout(semanticTimer);semanticIndex?.stop();await semanticIndex?.running;semanticIndex?.save();}catch{}
  polling?.stop();aiQueue?.stop();playbackSession=null;
  try{await autoTranscription?.stop();if(inferenceOutstanding)await cancelInference();}catch{}
  try{llmEngine?.cancelInstall();await llmEngine?.stop();}catch{}
  ++transcriptionEpoch;++sttGeneration;++reconnectEpoch;reconnectSuppressed=true;
  if(sttWorker){sttWorker.removeAllListeners('event');sttWorker.removeAllListeners('fault');try{if(runtime.capabilities.transcription)await sttWorker.call('shutdown',{},5000);}catch{}try{await sttWorker.terminate();}catch{}}
  try {if(worker&&runtime.ready){if(capture.active)applyCapture(await worker.call('stop_capture',{},15000),true);await worker.call('shutdown',{},10000);}}catch{}
  worker?.kill();key?.fill(0);
}
app.on('second-instance',(_event,argv)=>{if(Array.isArray(argv)&&argv.includes('--quit')){quitting=true;app.quit();return;}if(win){win.show();win.focus();}});
app.on('before-quit',event=>{if(!shuttingDown){event.preventDefault();quitting=true;shutdown().finally(()=>app.quit());}});
app.on('window-all-closed',()=>{if(!library?.settings.closeToTray||quitting)app.quit();});
app.whenReady().then(async()=>{
  if(dataFolder?.outcome==='in-use'||quitRequested)return; // app.exit/quit is under way: never open a library here
  root=path.join(app.getPath('userData'),'private');fs.mkdirSync(root,{recursive:true,mode:0o700});
  try {
    const keyFile=path.join(root,'key.dpapi');
    if(testRoot){
      // Isolated source-test harness only. Never enabled in a packaged executable.
      const file=path.join(root,'test-key');key=fs.existsSync(file)?fs.readFileSync(file):crypto.randomBytes(32);if(!fs.existsSync(file))atomicWrite(file,key);
    }else{
      if(!safeStorage.isEncryptionAvailable()||(process.platform==='linux'&&safeStorage.getSelectedStorageBackend()==='basic_text'))throw new Error('Secure OS key protection is unavailable. The app refuses plaintext key storage.');
      if(fs.existsSync(keyFile))key=Buffer.from(safeStorage.decryptString(fs.readFileSync(keyFile)),'base64');
      else {key=crypto.randomBytes(32);atomicWrite(keyFile,safeStorage.encryptString(key.toString('base64')));}
      if(key.length!==32)throw new Error('The protected storage key is invalid.');
    }
    vault=new Vault(root,key);library=vault.load();history=new HistoryStore(root,key);
    assistant=new Assistant({library:()=>library,save:()=>vault.save(library),guide:userGuide,searchIndex:()=>searchCore(),semantic:()=>(library?.settings?.embedModel==='off'?null:semanticCore()),history:()=>history,reminders:()=>operations.getReminders().then(r=>Array.isArray(r?.items)?r.items:[]),send:askEvent,changed:broadcastThrottled});
    void assistant.startMcp();
    setTimeout(()=>{try{void searchCore().refresh();}catch{}},8000);
    llmEngine=new LlmEngine({engineDir:app.isPackaged?path.join(process.resourcesPath,'llm-engine'):path.resolve(__dirname,'../runtime/llama'),dataDir:path.join(app.getPath('userData'),'llm'),onChange:()=>broadcast()});
    llmEngine.installFetchAuth();
    void llmEngine.prepare().then(()=>{if(syncBuiltin(library.settings,llmEngine))vault.save(library);broadcast();}).catch(()=>{});
    // Meaning search catches up in the background: soon after start, then every 10 minutes (only changed conversations are embedded).
    scheduleSemantic(20000);setInterval(()=>scheduleSemantic(0),600000).unref?.();
    aiQueue=new AiQueue({library:()=>library,conversations:()=>currentConversations().list,persist:()=>{vault.save(library);broadcast();},changed:broadcast});
    if(library.settings.autoSync===undefined)library.settings.autoSync=true;
    if(library.settings.autoTranscribe===undefined)library.settings.autoTranscribe=true;
    upgradeSyncDefault(library.settings);
    upgradeTrayDefault(library.settings);
    // Never from the isolated test harness: it must not reach the network.
    if(!testRoot){updates=createUpdateChecker({currentVersion:app.getVersion(),enabled:()=>library?.settings?.updateCheck!==false,onChange:()=>broadcast()});updates.start();}
    // Paths saved before the data folder moved (Pendant Local -> UnWind, 0.3.0) and the
    // recordings whose transcription failed only because of that (electron/data_folder.cjs).
    if(dataFolder)require('./data_folder.cjs').repairAfterMove(library,{base:path.dirname(dataFolder.dir)});
    const model=app.isPackaged?path.join(process.resourcesPath,'models','tiny'):path.resolve(__dirname,'../runtime/models/tiny');
    const oldBundled=/[\\/]resources[\\/]models[\\/]tiny[\\/]?$/i.test(library.settings.modelPath||'');
    if((!library.settings.modelPath||oldBundled)&&fs.existsSync(path.join(model,'model.bin')))library.settings.modelPath=model;
    // A previously deleted journal must never be recovered on startup.
    for(const sid of library.tombstones)vault.removeAudio(sid);
    vault.save(library);
  }catch(e){await dialog.showMessageBox({type:'error',title:'Protected storage unavailable',message:e.message,detail:'Existing data has not been reset. App data/key protection is tied to this Windows user; keep backups before migration.'});quitting=true;shuttingDown=true;app.quit();return;}
  autoTranscription=new AutoTranscription({library:()=>library,hasAudio:sid=>vault.hasAudio(sid),persist,blocked:autoTranscriptionBlocked,run:s=>beginTranscription(s,true,s.autoTranscription?.upgrade===true),cancel:cancelInference});
  autoTranscription.recover();
  meetingRecorder=new MeetingRecorder({library:()=>library,vault,persist,broadcast,note,
    canTranscribe:()=>!shuttingDown&&!inferenceOutstanding&&!!sttWorker&&runtime.capabilities.transcription&&!transcriptionStarting&&!!library.settings.modelPath,
    transcribe:s=>beginTranscription(s,true)});
  meetingRecorder.recover();
  // Microphone and PC-audio capture are allowed only for this window, and only
  // while "Record this PC" is starting or running; everything else stays denied.
  const meetingMedia=(wc,permission)=>!!win&&wc===win.webContents&&(permission==='media'||permission==='display-capture')&&meetingRecorder.armed;
  const ownFrame=frame=>!!win&&!!frame&&frame.processId===win.webContents.mainFrame.processId&&frame.routingId===win.webContents.mainFrame.routingId;
  session.defaultSession.setPermissionRequestHandler((wc,permission,callback)=>callback(meetingMedia(wc,permission)));
  session.defaultSession.setPermissionCheckHandler((wc,permission)=>meetingMedia(wc,permission));
  session.defaultSession.setDisplayMediaRequestHandler((request,callback)=>{
    if(!meetingRecorder.armed||!ownFrame(request.frame)){callback({});return;}
    // Windows "loopback" is everything the PC plays; Chromium needs a video
    // source alongside it, which the window stops at once.
    desktopCapturer.getSources({types:['screen']}).then(sources=>callback(sources[0]?{video:sources[0],audio:'loopback'}:{})).catch(()=>callback({}));
  });
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_details,callback)=>callback({cancel:true}));
  win=new BrowserWindow({width:1280,height:860,minWidth:960,minHeight:660,title:'UnWind',backgroundColor:'#f6f7f9',icon:path.resolve(__dirname,'../assets/icon.png'),show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,devTools:!app.isPackaged}});
  Menu.setApplicationMenu(null);
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',event=>event.preventDefault());
  win.on('close',event=>{if(!quitting&&library.settings.closeToTray){event.preventDefault();win.hide();
    if(!library.settings.trayHintShown){library.settings.trayHintShown=true;persist();try{tray?.displayBalloon({title:'UnWind is still running',content:'It keeps copying and recording in the tray. Right-click the tray icon and choose Quit UnWind to exit.',iconType:'info'});}catch{}}}});
  win.once('ready-to-show',()=>{win.show();broadcast();});
  // The window confirms each state update; showing it again sends the newest state at once.
  ipcMain.on('pendant:state-ack',event=>{if(event.sender===win.webContents)statePump.ack();});
  for(const shown of ['show','restore'])win.on(shown,()=>{statePump.request();statePump.wake();});
  if(dataFolder?.leftover)note(`An older Pendant Local was started after the move to UnWind and made a second, separate library in ${dataFolder.leftover}. UnWind does not use it. Recordings it copied are only there.`);
  ipcMain.handle('pendant:request',async(event,method,args={})=>{
    if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw new Error('Unauthorized desktop request.');
    if(typeof method!=='string'||!Object.hasOwn(operations,method))throw new Error('Unsupported operation.');
    if(!args||typeof args!=='object'||Array.isArray(args)||JSON.stringify(args).length>4*1024*1024)throw new Error('Invalid operation parameters.');
    if(shuttingDown)throw new Error('The desktop app is closing.');
    return runOperation(method,args);
  });
  await win.loadFile(path.resolve(__dirname,'../dist-ui/index.html'));
  tray=new Tray(path.resolve(__dirname,'../assets/icon.png'));updateTray();
  setInterval(()=>void autoRecordTick(),15000).unref?.();
  setInterval(()=>void syncCalendars(),10*60*1000).unref?.();setTimeout(()=>void syncCalendars(),20000).unref?.();
  polling=new Polling({context:pollingContext,check:automaticCheck,changed:()=>{broadcast();noteSyncStatus();},now:pollNow,setTimer:(fn,delay)=>setTimeout(fn,delay/pollScale)});
  // Self-healing window (the app runs around the clock): a page process that died or hung is
  // reloaded, at most 5 times in 10 minutes. Copying, transcription and AI live in other
  // processes and are not interrupted. Record this PC captures in the page, so it is closed.
  let windowReloads=[],hangTimer=null;
  const reloadWindow=why=>{
    const now=Date.now();windowReloads=windowReloads.filter(t=>now-t<10*60*1000);
    if(shuttingDown||!win||win.isDestroyed()||windowReloads.length>=5)return;
    windowReloads.push(now);
    try{if(meetingRecorder?.snapshot().active){meetingRecorder.stop('window');note('The window restarted, so Record this PC was stopped; what it had recorded is saved.');}}catch{}
    setTimeout(()=>{try{if(win&&!win.isDestroyed()){win.webContents.reload();statePump.reset();note(`The UnWind window restarted itself (${why}). Your recordings and the pendant copy were not affected.`);}}catch{}},1500).unref?.();
  };
  win.webContents.on('render-process-gone',(_event,details)=>{playbackSession=null;autoTranscription?.kick();if(details?.reason!=='clean-exit')reloadWindow(details?.reason==='oom'?'it ran out of memory':'its page stopped');});
  win.on('unresponsive',()=>{if(hangTimer)return;hangTimer=setTimeout(()=>{hangTimer=null;try{win.webContents.forcefullyCrashRenderer();}catch{}},30000);hangTimer.unref?.();});
  win.on('responsive',()=>{clearTimeout(hangTimer);hangTimer=null;});
  powerMonitor.on('suspend',()=>{
    try{meetingRecorder?.stop('suspend');}catch{}
    void llmEngine?.stop().catch(()=>{});  // restarts on the next AI request after resume
    polling.suspend();++reconnectEpoch;playbackSession=null;
    void autoTranscription.suspend().catch(()=>{});
    if(capture.active&&runtime.ready)operations.stopCapture({},true).then(()=>note('Windows suspended. Capture was stopped; continuous recording is not guaranteed.')).catch(()=>note('Windows suspended before capture could finish. Restart checks the encrypted journal.'));
    if(transcription.busy&&!transcription.automatic)void cancelInference().catch(()=>{});
  });
  powerMonitor.on('resume',()=>{polling.wake();autoTranscription.resume();broadcast();});
  await startWorker();if(runtime.ready){void startTranscriptionWorker();void startupReconnect().finally(()=>{if(library.settings.autoSync!==false)polling.schedule(3000);});}
}).catch(async e=>{await dialog.showMessageBox({type:'error',message:'UnWind could not start.',detail:e.message});quitting=true;shuttingDown=true;app.quit();});
