'use strict';
// Library-changing main-process operations, run in the actual controller with
// only Electron, the vault and the native worker replaced.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const plain=v=>JSON.parse(JSON.stringify(v)),same=(a,b,m)=>assert.deepEqual(plain(a),b,m);
const {linesHash,aiReminderId}=require('../electron/ai.cjs');

function harness(){
 const vm=require('node:vm'),{createRequire}=require('node:module'),filename=path.resolve(__dirname,'../electron/main.cjs'),localRequire=createRequire(filename);
 const counts={build:0};
 const conversations=localRequire('./conversations.cjs');
 const wrapped={...conversations,buildConversations:(...a)=>{counts.build++;return conversations.buildConversations(...a);}};
 const electron={app:{isPackaged:false,setAppUserModelId(){},requestSingleInstanceLock(){return true;},on(){},whenReady(){return new Promise(()=>{});},getVersion(){return 'test';}},dialog:{showMessageBox:async()=>h.dialog(),showOpenDialog:async()=>h.openDialog()},clipboard:{writeText:text=>{h.clipboard=text;}}};
 const sandbox={require:name=>name==='electron'?electron:name==='./conversations.cjs'?wrapped:localRequire(name),__dirname:path.dirname(filename),process:{platform:'linux',env:{},arch:process.arch},Buffer,console,setTimeout,clearTimeout,structuredClone};
 const h=vm.runInNewContext(fs.readFileSync(filename,'utf8')+`\n({setRoot(r){root=r;},runOperation,upgradeTrayDefault,shutdown,setup(l,v,w,hs){library=l;vault=v;worker=w;history=hs||null;runtime={...runtime,ready:true,capabilities:{storage:true,ble:true,capture:true,transcription:true}};},operations,snapshot,backfillTimelines,backfillTelemetry,operationCleared,setBusy(b){operationBusy=b;},setRuntime(r){runtime={...runtime,...r};},setCapture(c){capture={...capture,...c};},applyCapture,captureFailure,note,migrate(){for(const s of library.sessions)migrateIntegrity(s,sid=>vault.hasAudio(sid));},scan(){return duplicateScan;},autoFreePendant,pruneEvidence,setDevice(d){device={...device,...d};},lastFree(){return lastAutoFree;},busy(){return anyBusy();},pollBusy(){return pollingContext().busy;},claim(){backgroundBusy++;},unclaim(){backgroundBusy--;},notices(){return notices;},busyMessage,refreshMicStatus,applyRecoveryInfo,continueFreeing,setPolling(p){polling=p;}})`,sandbox,{filename});
 h.dialog=()=>({response:1});h.openDialog=()=>({canceled:true,filePaths:[]});h.counts=counts;
 return h;
}
const fakeVault=ids=>({audio:new Set(ids),journal:new Set(ids),saves:0,save(){this.saves++;},hasAudio(s){return this.audio.has(s);},hasJournal(s){return this.journal.has(s);},removeAudio(s){this.audio.delete(s);this.journal.delete(s);}});
const T0=Date.UTC(2026,10,20,15);
const part=(extra={})=>({id:crypto.randomUUID(),title:'Stored pendant copy',createdAt:new Date(T0).toISOString(),source:'pendant',captureMode:'stored',status:'ready',duration:60,segments:[],userEdited:false,audioFormat:'wav',recordedStart:T0,recordedEnd:T0+60000,timeline:[[0,T0]],...extra});
const said=(...texts)=>texts.map((text,i)=>({start:i*5,end:i*5+4,text}));
// Worker that reports every listed part after the first as a duplicate of the first.
function dupWorker(){const w={calls:[],answer:null,async call(method,params){w.calls.push([method,params]);if(method==='find_duplicate_parts'){if(w.answer)return w.answer(params);const [keep,...rest]=params.sessionIds;return {duplicates:rest.map(sessionId=>({sessionId,duplicateOf:[keep]}))};}return {};}};return w;}
function libraryOf(sessions){return {settings:{},sessions,tombstones:[]};}

test('a duplicate scan is dropped when the library changes, so removal cannot act on it',async()=>{
 const a=part({segments:said('keep this one please')}),b=part({createdAt:new Date(T0+1000).toISOString()});
 const lib=libraryOf([a,b]),vault=fakeVault([a.id,b.id]),h=harness();h.setup(lib,vault,dupWorker());
 await h.operations.findDuplicates();
 same(h.scan().items.map(i=>i.sessionId),[b.id]);
 await h.operations.deleteSession({sessionId:a.id});
 assert.equal(h.scan(),null,'deleting the kept copy voids the scan');
 assert.equal(h.snapshot().duplicateScan,null);
 await h.operations.removeDuplicates();
 assert.ok(lib.sessions.includes(b),'the only remaining copy is kept');assert.ok(vault.hasAudio(b.id));
});

test('removal checks again after confirmation and keeps parts whose holder lost its audio',async()=>{
 const a=part(),b=part({createdAt:new Date(T0+1000).toISOString()}),c=part({createdAt:new Date(T0+2000).toISOString()});
 const lib=libraryOf([a,b,c]),vault=fakeVault([a.id,b.id,c.id]),w=dupWorker(),h=harness();h.setup(lib,vault,w);
 await h.operations.findDuplicates();
 same(h.scan().items.map(i=>i.sessionId).sort(),[b.id,c.id].sort());
 // While the dialog is open the kept copy's audio disappears and the worker now sees c as unique.
 h.dialog=()=>{vault.audio.delete(a.id);w.answer=()=>({duplicates:[{sessionId:b.id,duplicateOf:[a.id]}]});return {response:1};};
 await h.operations.removeDuplicates();
 assert.equal(w.calls.filter(([m])=>m==='find_duplicate_parts').length,2,'the worker is asked again after confirmation');
 assert.ok(lib.sessions.includes(b),'holder without audio: kept');assert.ok(lib.sessions.includes(c),'no longer a duplicate: kept');
 same(lib.tombstones,[]);
});

test('removal never deletes an edited copy or the only transcribed copy',async()=>{
 const a=part(),edited=part({createdAt:new Date(T0+1000).toISOString()}),transcribed=part({createdAt:new Date(T0+2000).toISOString(),segments:said('only words here')}),plain=part({createdAt:new Date(T0+3000).toISOString()});
 const lib=libraryOf([a,edited,transcribed,plain]),vault=fakeVault(lib.sessions.map(s=>s.id)),w=dupWorker(),h=harness();h.setup(lib,vault,w);
 // Fixed order so the kept copy stays first even after edits change the keep ranking.
 w.answer=()=>({duplicates:[edited,transcribed,plain].map(s=>({sessionId:s.id,duplicateOf:[a.id]}))});
 await h.operations.findDuplicates();
 same(h.scan().items.map(i=>i.sessionId).sort(),[edited.id,plain.id].sort(),'a transcript whose holder has none is not offered');
 h.dialog=()=>{edited.userEdited=true;return {response:1};};// edited in place, after the scan
 await h.operations.removeDuplicates();
 same(lib.tombstones,[plain.id]);
 assert.ok(lib.sessions.includes(edited)&&lib.sessions.includes(transcribed));
});

test('deleting a recording purges its AI results and AI reminders',async()=>{
 const a=part({segments:said('we need to book the hotel','and call Dana tomorrow')}),other=part({recordedStart:T0+3600000,recordedEnd:T0+3660000,timeline:[[0,T0+3600000]],createdAt:new Date(T0+3600000).toISOString(),segments:said('unrelated talk here','more unrelated words')});
 const lib=libraryOf([a,other]),h=harness();h.setup(lib,fakeVault([a.id,other.id]),dupWorker());
 for(const c of h.snapshot().conversations)lib.ai={...lib.ai,[c.id]:{title:'T '+c.id,summary:'S',sections:[],actionItems:[{text:'Book the hotel '+c.id}],hash:linesHash(c.lines),model:'m',at:new Date(T0).toISOString()}};
 const mine=h.snapshot().conversations.find(c=>c.spans.some(s=>s.sessionId===a.id));
 const reminders=(await h.operations.getReminders()).items;assert.equal(reminders.length,2);
 for(const r of reminders)await h.operations.setReminderStatus({id:r.id,status:'accepted'});
 lib.reminderStatus[`ai_${mine.id}_0123456789`]='done';// legacy id format
 await h.operations.deleteSession({sessionId:a.id});
 same(Object.keys(lib.ai),Object.keys(lib.ai).filter(k=>k!==mine.id));assert.equal(lib.ai[mine.id],undefined);assert.equal(Object.keys(lib.ai).length,1);
 const left=(await h.operations.getReminders()).items;
 assert.equal(left.length,1);assert.doesNotMatch(left[0].title,new RegExp(mine.id));
 same(Object.keys(lib.reminderStatus),[left[0].id]);same(Object.keys(lib.aiReminders),[left[0].id]);
});

test('Undo returns an accepted or done Limitless reminder to Suggested',async()=>{
 const lib=libraryOf([]),h=harness();
 const history={reminders:()=>[{id:'lr_accepted',title:'A',status:'accepted',createdAt:2},{id:'lr_done',title:'D',status:'suggested',completedAt:5,createdAt:1},{id:'lr_new',title:'N',status:'suggested',createdAt:0}],summary:()=>null};
 h.setup(lib,fakeVault([]),dupWorker(),history);
 const status=async()=>Object.fromEntries((await h.operations.getReminders()).items.map(r=>[r.id,r.status]));
 same(await status(),{lr_accepted:'accepted',lr_done:'done',lr_new:'suggested'});
 for(const id of ['lr_accepted','lr_done'])await h.operations.setReminderStatus({id,status:'suggested'});
 same(await status(),{lr_accepted:'suggested',lr_done:'suggested',lr_new:'suggested'});
 await h.operations.setReminderStatus({id:'lr_accepted',status:'accepted'});
 assert.equal(lib.reminderStatus.lr_accepted,undefined,'a status equal to the export\'s own is not stored');
 await h.operations.setReminderStatus({id:'lr_new',status:'suggested'});assert.equal(lib.reminderStatus.lr_new,undefined);
});

test('an AI reminder the person acted on survives a new transcript and regrouping',async()=>{
 const a=part({segments:said('we need to book the hotel','and call Dana tomorrow')});
 const lib=libraryOf([a]),h=harness();h.setup(lib,fakeVault([a.id]),dupWorker());
 const c=h.snapshot().conversations[0];
 lib.ai={[c.id]:{title:'Hotel',summary:'S',sections:[],actionItems:[{text:'Book the hotel',due:'Friday'},{text:'Call Dana'}],hash:linesHash(c.lines),model:'m',at:new Date(T0).toISOString()}};
 const items=(await h.operations.getReminders()).items;
 const hotel=items.find(r=>r.title==='Book the hotel');
 assert.equal(hotel.id,aiReminderId(a.id,'Book the hotel'),'the id does not depend on the conversation id or transcript');
 await h.operations.setReminderStatus({id:hotel.id,status:'done'});
 await h.operations.setReminderStatus({id:items.find(r=>r.title==='Call Dana').id,status:'dismissed'});
 // The transcript changes: the stored AI result no longer applies and is redone with other wording.
 await h.operations.updateSession({sessionId:a.id,segments:said('we need to book the hotel','and call Dana tomorrow','plus a new line')});
 const after=(await h.operations.getReminders()).items;
 same(after.map(r=>[r.title,r.dueText,r.status]).sort(),[['Book the hotel','Friday','done'],['Call Dana','','dismissed']]);
 await h.operations.setReminderStatus({id:hotel.id,status:'suggested'});
 same((await h.operations.getReminders()).items.map(r=>[r.title,r.status]).sort(),[['Book the hotel','suggested'],['Call Dana','dismissed']],'Undo resets a reminder whose result is gone instead of deleting it');
});

test('conversations are rebuilt only when what they derive from changes',async()=>{
 const a=part({segments:said('one two three four')});
 const lib=libraryOf([a]),h=harness();h.setup(lib,fakeVault([a.id]),dupWorker());
 h.snapshot();const built=h.counts.build;
 h.snapshot();h.snapshot();await h.operations.getReminders();
 assert.equal(h.counts.build,built,'unchanged library: cached');
 await h.operations.updateSession({sessionId:a.id,title:'Renamed'});h.snapshot();
 assert.equal(h.counts.build,built+1);
 lib.settings.conversationGapMinutes=10;h.snapshot();assert.equal(h.counts.build,built+2);
 const c=h.snapshot().conversations[0];lib.ai={[c.id]:{title:'AI',summary:'AI summary',sections:[],actionItems:[],hash:linesHash(c.lines),model:'m',at:'x'}};
 assert.equal(h.snapshot().conversations[0].summary,'AI summary');assert.equal(h.counts.build,built+3);
 a.segments=said('replaced in place');assert.equal(h.snapshot().conversations[0].lines[0].text,'replaced in place');
});

test('a renamed recording keeps its title when AI results are shown',async()=>{
 const a=part({segments:said('we need to book the hotel','and call Dana tomorrow')});
 const lib=libraryOf([a]),h=harness();h.setup(lib,fakeVault([a.id]),dupWorker());
 const c=h.snapshot().conversations[0];
 lib.ai={[c.id]:{title:'AI title',summary:'Sum',sections:[],actionItems:[],hash:linesHash(c.lines),model:'m',at:'x'}};
 assert.equal(h.snapshot().conversations[0].title,'AI title');
 await h.operations.updateSession({sessionId:a.id,title:'My own name'});
 assert.equal(a.titleEdited,true);
 const shown=h.snapshot().conversations[0];assert.notEqual(shown.title,'AI title');assert.equal(shown.summary,'Sum');
});

test('timeline backfill marks a part checked only on a definite answer',async()=>{
 const a=part({timeline:undefined,recordedStart:undefined,recordedEnd:undefined}),b=part({timeline:undefined,recordedStart:undefined,recordedEnd:undefined});
 const lib=libraryOf([a,b]),errors=['backfill timeline timed out. Device or processing state may be unknown.','Stored source audio could not be replayed'];
 const w={calls:0,async call(){w.calls++;throw new Error(errors.shift()||'Stored source audio could not be replayed');}};
 const h=harness();h.setup(lib,fakeVault([a.id,b.id]),w);
 await h.backfillTimelines();
 assert.equal(w.calls,1,'a timeout stops the pass');assert.equal(a.timelineChecked,undefined);assert.equal(b.timelineChecked,undefined);
 await h.backfillTimelines();
 assert.equal(a.timelineChecked,true,'a storage error about the part is final');
 assert.equal(b.timelineChecked,true);
 w.failureSent=true;const c=part({timeline:undefined,recordedStart:undefined,recordedEnd:undefined});lib.sessions.push(c);h.setup(lib,fakeVault([c.id]),w);
 await h.backfillTimelines();assert.equal(c.timelineChecked,undefined,'a stopped worker is not an answer');
});

test('a handled AI reminder is not suggested again when an earlier part joins its conversation',async()=>{
 const later=part({segments:said('we need to book the hotel','sounds good')});
 const lib=libraryOf([later]),h=harness();h.setup(lib,fakeVault([later.id]),dupWorker());
 const c=h.snapshot().conversations[0];
 lib.ai={[c.id]:{title:'Hotel',summary:'',sections:[],actionItems:[{text:'Book the hotel'}],hash:linesHash(c.lines),model:'m',at:new Date(T0).toISOString()}};
 const hotel=(await h.operations.getReminders()).items.find(r=>r.title==='Book the hotel');
 await h.operations.setReminderStatus({id:hotel.id,status:'done'});
 // An earlier part is copied later and joins: the conversation now starts with another session.
 const earlier=part({id:crypto.randomUUID(),recordedStart:T0-60000,recordedEnd:T0,timeline:[[0,T0-60000]],segments:said('morning')});
 lib.sessions.unshift(earlier);
 const regrouped=h.snapshot().conversations.find(x=>x.spans.some(sp=>sp.sessionId===later.id));
 assert.equal(regrouped.spans[0].sessionId,earlier.id,'the conversation now starts with the earlier part');
 lib.ai[regrouped.id]={title:'Hotel',summary:'',sections:[],actionItems:[{text:'Book the  hotel'}],hash:linesHash(regrouped.lines),model:'m',at:new Date(T0+1).toISOString()};
 const items=(await h.operations.getReminders()).items.filter(r=>/book the +hotel/i.test(r.title));
 same(items.map(r=>r.status),['done'],'one entry, still done, no new Suggested copy');
});

test('a duplicate scan survives transcription progress but not an edit',async()=>{
 const a=part({segments:said('keep this one please')}),b=part({createdAt:new Date(T0+1000).toISOString()});
 const lib=libraryOf([a,b]),h=harness();h.setup(lib,fakeVault([a.id,b.id]),dupWorker());
 await h.operations.findDuplicates();
 b.autoTranscription={state:'running'};b.segments=said('transcribed meanwhile');
 assert.ok(h.snapshot().duplicateScan,'transcription progress keeps the scan');
 await h.operations.updateSession({sessionId:b.id,title:'Renamed'});
 assert.equal(h.snapshot().duplicateScan,null,'an edit voids it');
});

test('a Sync now result held only by lossy earlier copies is evidence, not an empty audio item',async()=>{
 const s=part({status:'recording',duration:0,bytes:0,recordedStart:undefined,recordedEnd:undefined,timeline:undefined});
 const lib=libraryOf([s]),vault=fakeVault([]),h=harness();vault.journal.add(s.id);h.setup(lib,vault,dupWorker());
 h.applyCapture({sessionId:s.id,mode:'stored',complete:false,partial:true,releaseEligible:false,unchanged:false,parts:[],frames:0,gaps:0,duration:0,transportLossPages:3,failureReason:{phase:'snapshot_verify',category:'fragment_gap',partIndex:1}});
 assert.ok(lib.sessions.includes(s),'a manual copy with its journal stays as evidence');
 assert.equal(s.evidenceOnly,true);assert.equal(s.alreadyCopied,true);assert.equal(s.audioFormat,'');assert.equal(s.syncComplete,false);assert.equal(s.status,'ready');
 assert.match(s.captureWarning,/All stored pages are saved/);assert.doesNotMatch(s.captureWarning,/Saved audio may be incomplete/);
 const auto=part({status:'recording',autoSyncOrigin:true});lib.sessions.unshift(auto);vault.journal.add(auto.id);
 h.applyCapture({sessionId:auto.id,mode:'stored',complete:false,releaseEligible:false,parts:[],frames:0});
 assert.ok(!lib.sessions.includes(auto),'an automatic copy that saved nothing new is not listed');
});

test('Undo on a handled reminder hidden behind its regrouped live copy leaves only the live one',async()=>{
 const later=part({segments:said('we need to book the hotel','sounds good')});
 const lib=libraryOf([later]),h=harness();h.setup(lib,fakeVault([later.id]),dupWorker());
 const c=h.snapshot().conversations[0];
 lib.ai={[c.id]:{title:'Hotel',summary:'',sections:[],actionItems:[{text:'Book the hotel'}],hash:linesHash(c.lines),model:'m',at:new Date(T0).toISOString()}};
 const hotel=(await h.operations.getReminders()).items.find(r=>r.title==='Book the hotel');
 await h.operations.setReminderStatus({id:hotel.id,status:'done'});
 const earlier=part({recordedStart:T0-60000,recordedEnd:T0,timeline:[[0,T0-60000]],segments:said('morning')});
 lib.sessions.unshift(earlier);
 const regrouped=h.snapshot().conversations.find(x=>x.spans.some(sp=>sp.sessionId===later.id));
 lib.ai[regrouped.id]={title:'Hotel',summary:'',sections:[],actionItems:[{text:'Book the hotel'}],hash:linesHash(regrouped.lines),model:'m',at:new Date(T0+1).toISOString()};
 same((await h.operations.getReminders()).items.filter(r=>r.title==='Book the hotel').map(r=>[r.id,r.status]),[[hotel.id,'done']]);
 await h.operations.setReminderStatus({id:hotel.id,status:'suggested'});
 const after=(await h.operations.getReminders()).items.filter(r=>r.title==='Book the hotel');
 same(after.map(r=>[r.id,r.status]),[[aiReminderId(earlier.id,'Book the hotel'),'suggested']],'one entry: the live one');
 assert.equal(lib.aiReminders[hotel.id],undefined);assert.equal(lib.reminderStatus[hotel.id],undefined);
 await h.operations.setReminderStatus({id:after[0].id,status:'accepted'});
 same((await h.operations.getReminders()).items.filter(r=>r.title==='Book the hotel').map(r=>r.status),['accepted'],'the live one can still be acted on');
});

test('removing a duplicate keeps reminders the person acted on and the holder\'s AI results',async()=>{
 const a=part({segments:said('we need to book the hotel','and call Dana tomorrow')}),b=part({createdAt:new Date(T0+1000).toISOString(),recordedStart:T0+10000,recordedEnd:T0+70000,timeline:[[0,T0+10000]],segments:said('we need to book the hotel','and call Dana tomorrow')});
 const lib=libraryOf([a,b]),vault=fakeVault([a.id,b.id]),w=dupWorker(),h=harness();h.setup(lib,vault,w);
 w.answer=()=>({duplicates:[{sessionId:b.id,duplicateOf:[a.id]}]});
 const c=h.snapshot().conversations.find(x=>x.spans.some(sp=>sp.sessionId===b.id));
 assert.ok(c.spans.some(sp=>sp.sessionId===a.id)&&c.id.startsWith(`c_${a.id}_`),'one conversation, keyed to the holder');
 lib.ai={[c.id]:{title:'Hotel',summary:'S',sections:[],actionItems:[{text:'Book the hotel'}],hash:linesHash(c.lines),model:'m',at:new Date(T0).toISOString()},[`c_${b.id}_0`]:{title:'Own',summary:'',sections:[],actionItems:[],hash:'x',model:'m',at:'x'}};
 const hotel=(await h.operations.getReminders()).items.find(r=>r.title==='Book the hotel');
 await h.operations.setReminderStatus({id:hotel.id,status:'done'});
 const dana=aiReminderId(b.id,'Call Dana');lib.aiReminders[dana]={title:'Call Dana',sessionIds:[b.id],createdAt:1};lib.reminderStatus[dana]='accepted';
 await h.operations.findDuplicates();same(h.scan().items.map(i=>i.sessionId),[b.id]);
 await h.operations.removeDuplicates();
 same(lib.tombstones,[b.id]);
 assert.ok(lib.ai[c.id],'the holder\'s conversation result is kept');assert.equal(lib.ai[`c_${b.id}_0`],undefined,'the removed part\'s own result goes');
 same(lib.aiReminders[dana].sessionIds,[a.id]);assert.ok(!lib.aiReminders[hotel.id].sessionIds.includes(b.id));
 const left=Object.fromEntries((await h.operations.getReminders()).items.map(r=>[r.title,r.status]));
 assert.equal(left['Book the hotel'],'done');assert.equal(left['Call Dana'],'accepted');
});

test('a renamed duplicate copy is not removed, so its title is not lost',async()=>{
 const a=part(),b=part({createdAt:new Date(T0+1000).toISOString(),title:'My name',titleEdited:true}),c=part({createdAt:new Date(T0+2000).toISOString()});
 const lib=libraryOf([a,b,c]),w=dupWorker(),h=harness();h.setup(lib,fakeVault([a.id,b.id,c.id]),w);
 w.answer=()=>({duplicates:[b,c].map(s=>({sessionId:s.id,duplicateOf:[a.id]}))});
 await h.operations.findDuplicates();same(h.scan().items.map(i=>i.sessionId),[c.id]);
 await h.operations.removeDuplicates();same(lib.tombstones,[c.id]);assert.ok(lib.sessions.includes(b));
});

test('a Limitless import that migrates reminder ids moves their saved status',async()=>{
 const lib=libraryOf([]),vault=fakeVault([]),h=harness();
 lib.reminderStatus={lr_old1:'done',lr_old2:'dismissed',lr_new2:'accepted',lr_keep:'accepted'};
 const history={reminders:()=>[],summary:()=>null,day:()=>[],async importExport(){return {conversations:1,reminders:3,chats:0,skipped:0,reminderIdMap:{lr_old1:'lr_new1',lr_old2:'lr_new2',lr_missing:'lr_new3',lr_keep:'../bad'}};}};
 h.setup(lib,vault,dupWorker(),history);h.openDialog=()=>({canceled:false,filePaths:['export.zip']});
 const saves=vault.saves;await h.operations.importLimitless();
 same(lib.reminderStatus,{lr_new1:'done',lr_new2:'accepted',lr_keep:'accepted'});
 assert.ok(vault.saves>saves,'the vault is saved');
});

test('duplicate scan entries carry the display title, creation time and length of each copy',async()=>{
 const a=part({title:'Morning walk'}),b=part({title:'Morning walk',createdAt:new Date(T0+1000).toISOString(),partIndex:3,duration:42.5}),c=part({title:'  ',createdAt:'not a date',recordedStart:T0+5000,timeline:[[0,T0+5000]],duration:undefined});
 const lib=libraryOf([a,b,c]),w=dupWorker(),h=harness();h.setup(lib,fakeVault([a.id,b.id,c.id]),w);
 w.answer=()=>({duplicates:[b,c].map(s=>({sessionId:s.id,duplicateOf:[a.id]}))});
 await h.operations.findDuplicates();
 const byId=Object.fromEntries(h.scan().items.map(i=>[i.sessionId,i]));
 same([byId[b.id].title,byId[b.id].createdAt,byId[b.id].duration],['Morning walk · Part 3',new Date(T0+1000).toISOString(),42.5]);
 same([byId[c.id].title,byId[c.id].createdAt,byId[c.id].duration],['Untitled recording',new Date(T0+5000).toISOString(),0],'a missing title, bad date or length degrade to safe values');
 assert.equal(typeof h.snapshot().duplicateScan.items[0].createdAt,'string');
});

test('AI reminders carry a local due date resolved from the spoken phrase, also after they are saved',async()=>{
 const start=new Date(2026,10,25,15).getTime();
 const a=part({createdAt:new Date(start).toISOString(),recordedStart:start,recordedEnd:start+60000,timeline:[[0,start]],segments:said('we need to book the hotel','and call Dana next week')});
 const lib=libraryOf([a]),h=harness();h.setup(lib,fakeVault([a.id]),dupWorker());
 const c=h.snapshot().conversations[0];
 lib.ai={[c.id]:{title:'Hotel',summary:'S',sections:[],actionItems:[{text:'Book the hotel',due:'Friday'},{text:'Call Dana',due:'next week'}],hash:linesHash(c.lines),model:'m',at:new Date(start).toISOString()}};
 const items=(await h.operations.getReminders()).items,hotel=items.find(r=>r.title==='Book the hotel'),dana=items.find(r=>r.title==='Call Dana');
 same([hotel.dueText,hotel.dueDate],['Friday','2026-11-27']);
 assert.equal(dana.dueText,'next week');assert.equal('dueDate' in dana,false,'a vague phrase keeps only the phrase');
 await h.operations.setReminderStatus({id:hotel.id,status:'accepted'});
 assert.equal(lib.aiReminders[hotel.id].dueDate,'2026-11-27');
 delete lib.ai[c.id];delete lib.aiReminders[hotel.id].dueDate; // a record saved before dueDate existed
 const saved=(await h.operations.getReminders()).items.find(r=>r.id===hotel.id);
 same([saved.dueText,saved.dueDate,saved.status],['Friday','2026-11-27','accepted']);
});

// A stored sync that stopped short of the pendant's whole range (pages not received).
function shortRun(extra={}){
 const root=crypto.randomUUID(),two=crypto.randomUUID(),three=crypto.randomUUID();
 const rec=(sessionId,partIndex,gaps=0)=>({sessionId,partIndex,duration:300,bytes:9600044,frames:15000,gaps,audioFormat:'wav',recordedStart:T0+partIndex*300000,recordedEnd:T0+partIndex*300000+300000,timeline:[[0,T0+partIndex*300000]]});
 const parts=[rec(root,1),rec(two,2),rec(three,3,extra.lastGaps||0)];
 const session={id:root,title:'Stored pendant copy',createdAt:new Date(T0).toISOString(),source:'pendant',captureMode:'stored',status:'recording',duration:0,bytes:0,segments:[],userEdited:false};
 const result={sessionId:root,mode:'stored',complete:false,partial:true,reason:'idle',stopReason:'idle',parts,duration:900,frames:45000,gaps:extra.lastGaps||0,pages:7108,rangePages:7452,missingPages:344,unsupportedPages:0,duplicatePages:0,batchDisabled:true,coverageVerified:false,...extra.result};
 return {ids:[root,two,three],session,result};
}

test('parts copied whole during a sync that fell short are ready; the run shortfall is explained, not shown as interrupted',async()=>{
 const {ids,session,result}=shortRun({lastGaps:2});
 const lib=libraryOf([session]),vault=fakeVault(ids),h=harness();h.setup(lib,vault,dupWorker());
 h.applyCapture(result,false);
 const [one,two,three]=ids.map(id=>lib.sessions.find(s=>s.id===id));
 for(const p of [one,two]){
  assert.equal(p.status,'ready','a complete, playable part is not interrupted');assert.equal(p.captureInterrupted,false);
  assert.equal(p.syncComplete,false,'the run itself is still not complete (no verified copy, no release)');
  assert.match(p.captureWarning,/^Copied 7,108 of 7,452 stored pages; 344 were not received\. This part's own audio is complete and playable/);
 }
 assert.equal(three.status,'interrupted','a part with its own packet gaps stays interrupted');assert.equal(three.captureInterrupted,true);assert.equal(three.syncComplete,false);
 // Startup checks again: the group's interrupted part does not spread to the whole parts.
 h.migrate();
 assert.equal(one.status,'ready');assert.equal(one.captureInterrupted,false);assert.equal(three.status,'interrupted');
});

test('a disconnect leaves the part being copied interrupted, and a part without saved audio is never called complete',async()=>{
 // The worker's stored result for a disconnect: reason only, no interrupted flag.
 const {ids,session,result}=shortRun({result:{reason:'disconnect'}});
 const lib=libraryOf([session]),vault=fakeVault([ids[0],ids[2]]),h=harness();h.setup(lib,vault,dupWorker());
 h.applyCapture(result,!!result.interrupted);
 const [one,two,three]=ids.map(id=>lib.sessions.find(s=>s.id===id));
 assert.equal(one.status,'ready');assert.equal(one.syncComplete,false);assert.match(one.captureWarning,/own audio is complete/);
 assert.equal(two.status,'interrupted','no saved audio: not called complete');
 assert.equal(three.status,'interrupted','the last part was cut off by the disconnect');assert.match(three.captureWarning,/may be incomplete/);
});

test('parts saved before this fix with only the all-pages-held warning become ready at startup',async()=>{
 const warning='All stored pages are saved, but some only in earlier copies that lost Bluetooth fragments. Saved audio may be incomplete; pendant recordings were not deleted.';
 const old=extra=>part({partIndex:2,status:'interrupted',captureInterrupted:true,syncComplete:false,captureWarning:warning,bytes:9600044,gaps:0,...extra});
 const clean=old(),gappy=old({gaps:3}),other=old({captureWarning:'Bluetooth disconnected during the copy/check. Saved audio may be incomplete; pendant recordings were not deleted.'}),missing=old();
 const lib=libraryOf([clean,gappy,other,missing]),h=harness();h.setup(lib,fakeVault([clean.id,gappy.id,other.id]),dupWorker());
 h.migrate();
 assert.equal(clean.status,'ready');assert.equal(clean.captureInterrupted,false);assert.equal(clean.syncComplete,false);assert.match(clean.captureWarning,/^All stored pages are saved, but some only in earlier copies that lost Bluetooth fragments\. This part's own audio is complete/);
 for(const s of [gappy,other,missing]){assert.equal(s.captureInterrupted,true);assert.equal(s.status,'interrupted');}
 // A saved short-run warning does not say where the lost pages were (inside this part or after it): it stays interrupted.
 const short=old({captureWarning:'Copied 7,108 of 7,452 stored pages; 344 were not received. Saved audio may be incomplete; pendant recordings were not deleted.'});
 const lib2=libraryOf([short]),h2=harness();h2.setup(lib2,fakeVault([short.id]),dupWorker());h2.migrate();
 assert.equal(short.captureInterrupted,true);assert.equal(short.status,'interrupted');
});

test('identical startup recovery notices are combined into one with a count',async()=>{
 const items=[0,1].map(i=>part({createdAt:new Date(T0+i).toISOString(),duration:0,bytes:0,audioFormat:''}));
 const lib=libraryOf(items),h=harness();h.setup(lib,fakeVault([]),dupWorker());
 const preserved='Playable audio preserved; source custody/integrity verification failed',failed='An interrupted recording left a file that could not be turned into audio. The file is kept, and anything still on the pendant is copied again at the next sync',leftover={error:failed,category:'unrecoverable_journal'};
 for(const s of items)await h.captureFailure(s.id,preserved,false,{sessionId:s.id,error:preserved},true);
 for(const n of [1,2,3])await h.captureFailure(`00000000-0000-4000-8000-00000000abc${n}`,failed,false,leftover,true);
 const many='3 interrupted recordings left files that could not be turned into audio. The files are kept, and anything still on the pendant is copied again at the next sync';
 same(h.snapshot().notices,['2 stored copies kept playable audio, but their source integrity was not verified; their encrypted evidence is kept',many]);
 // The next start reports the same leftover again: it was already shown once, so nothing is added.
 await h.captureFailure('00000000-0000-4000-8000-00000000abc1',failed,false,leftover,true);
 same(h.snapshot().notices.filter(n=>/interrupted recordings left files/.test(n)),[many]);
 const ids=[1,2,3].map(n=>`00000000-0000-4000-8000-00000000abc${n}`);same(lib.recoveryNoticed,ids);
 // Later the worker proves one leftover redundant and clears it: it is forgotten here too.
 h.applyRecoveryInfo({sessionId:ids[0],classification:'redundant_journal'});same(lib.recoveryNoticed,ids.slice(1));
 h.note('Something else');h.note('Something else');
 assert.equal(h.snapshot().notices.filter(n=>n==='Something else').length,2,'other notices are unchanged');
});

test('the last part of a stored run that stopped early (idle, limit, user) stays interrupted; a run that reached the range end keeps it ready',async()=>{
 for(const reason of ['idle','limit','user']){
  const {ids,session,result}=shortRun({result:{reason}});
  const lib=libraryOf([session]),h=harness();h.setup(lib,fakeVault(ids),dupWorker());
  h.applyCapture(result,!!result.interrupted);
  const [one,two,three]=ids.map(id=>lib.sessions.find(s=>s.id===id));
  assert.equal(one.status,'ready',reason);assert.equal(two.status,'ready',reason);
  assert.equal(three.status,'interrupted',`${reason}: the part being copied was cut off`);assert.equal(three.captureInterrupted,true);assert.doesNotMatch(three.captureWarning,/complete and playable/);
 }
 // Every page received, but the release proof was refused: no part was cut off.
 const {ids,session,result}=shortRun({result:{reason:'covered',pages:7452,missingPages:0,releaseEligible:false,transportLossPages:4}});
 const lib=libraryOf([session]),h=harness();h.setup(lib,fakeVault(ids),dupWorker());
 h.applyCapture(result,false);
 for(const id of ids){const p=lib.sessions.find(s=>s.id===id);assert.equal(p.status,'ready');assert.equal(p.syncComplete,false);}
});

test('pages skipped as unreadable or unparsable cannot be placed in a part, so no part of that run is called complete',async()=>{
 for(const losses of [{unsupportedPages:2},{parserErrors:1},{decodeErrors:1},{unsupportedPages:undefined}]){
  const {ids,session,result}=shortRun({result:{reason:'covered',pages:7452,missingPages:0,...losses}});
  const lib=libraryOf([session]),h=harness();h.setup(lib,fakeVault(ids),dupWorker());
  h.applyCapture(result,false);
  for(const id of ids){const p=lib.sessions.find(s=>s.id===id);assert.equal(p.status,'interrupted',JSON.stringify(losses));assert.equal(p.captureInterrupted,true);assert.equal(p.partComplete,undefined);assert.doesNotMatch(p.captureWarning,/complete and playable/);}
 }
});

test('encrypted pages count for the run but not inside a part: with per-part loss counts, whole parts stay ready',async()=>{
 // Field shape: every run on this pendant reports unsupportedPages (encrypted, no audio), yet those pages are no hole in any part.
 const {ids,session,result}=shortRun({result:{reason:'covered',pages:7452,missingPages:0,unsupportedPages:141,parserErrors:10}});
 result.parts=result.parts.map((p,i)=>({...p,unsupported:i===1?1:0}));
 const lib=libraryOf([session]),h=harness();h.setup(lib,fakeVault(ids),dupWorker());
 h.applyCapture(result,false);
 const [one,two,three]=ids.map(id=>lib.sessions.find(s=>s.id===id));
 for(const p of [one,three]){assert.equal(p.status,'ready');assert.equal(p.captureInterrupted,false);assert.equal(p.syncComplete,false);assert.match(p.captureWarning,/own audio is complete and playable/);}
 assert.equal(two.status,'interrupted','a part holding an unreadable page of its own stays interrupted');assert.equal(two.partUnsupported,1);
 // A decode error is never placed in a part.
 const again=shortRun({result:{reason:'covered',pages:7452,missingPages:0,unsupportedPages:141,decodeErrors:1}});
 again.result.parts=again.result.parts.map(p=>({...p,unsupported:0}));
 const lib2=libraryOf([again.session]),h2=harness();h2.setup(lib2,fakeVault(again.ids),dupWorker());
 h2.applyCapture(again.result,false);
 for(const id of again.ids)assert.equal(lib2.sessions.find(s=>s.id===id).status,'interrupted');
});

// Workers that attribute pages report missingAfterLastPage on the run and
// missingInside on every part; then the last part is cut off only when pages after
// the last one received are missing (it used to be cut off on every short or
// idle-ended run, so on a pendant with encrypted pages every run's last part).
const attributedRun=(result,inside=[0,0,0])=>{const run=shortRun({result:{unreadablePages:0,...result}});run.result.parts=run.result.parts.map((p,i)=>({...p,unsupported:0,firstPage:10+i*100,lastPage:109+i*100,missingInside:inside[i]}));return run;};

test('every page received, some encrypted: the last part stays ready and nothing is called complete',async()=>{
 for(const reason of ['received','idle']){
  const {ids,session,result}=attributedRun({reason,stopReason:reason,pages:7438,rangePages:7579,missingPages:0,missingAfterLastPage:0,unreadablePages:141,unsupportedPages:141});
  const lib=libraryOf([session]),h=harness();h.setup(lib,fakeVault(ids),dupWorker());
  h.applyCapture(result,false);
  for(const id of ids){const p=lib.sessions.find(s=>s.id===id);
   assert.equal(p.status,'ready',reason);assert.equal(p.captureInterrupted,false,reason);assert.equal(p.syncComplete,false,'no verified copy, no release');
   assert.match(p.captureWarning,/^All 7,579 stored pages were received; 141 pages hold no playable audio\. This part's own audio is complete and playable/);
   assert.doesNotMatch(p.captureWarning,/not received/);}
 }
});

test('pages missing after the last page received cut off the last part; pages missing inside a part mark that part',async()=>{
 const tail=attributedRun({reason:'idle',missingPages:344,missingAfterLastPage:300,unreadablePages:0},[0,44,0]);
 const lib=libraryOf([tail.session]),h=harness();h.setup(lib,fakeVault(tail.ids),dupWorker());
 h.applyCapture(tail.result,false);
 const [one,two,three]=tail.ids.map(id=>lib.sessions.find(s=>s.id===id));
 assert.equal(one.status,'ready');assert.match(one.captureWarning,/own audio is complete and playable/);
 assert.equal(two.status,'interrupted');assert.equal(two.partMissing,44);assert.match(two.captureWarning,/44 stored pages inside this part were not received, so its audio has gaps/);
 assert.equal(three.status,'interrupted','pages after the last one received are missing: the last part was cut off');
 // Only pages inside part 2 are missing: the last part is not cut off.
 const inside=attributedRun({reason:'idle',missingPages:44,missingAfterLastPage:0},[0,44,0]);
 const lib2=libraryOf([inside.session]),h2=harness();h2.setup(lib2,fakeVault(inside.ids),dupWorker());
 h2.applyCapture(inside.result,false);
 const [a,b,c]=inside.ids.map(id=>lib2.sessions.find(s=>s.id===id));
 assert.equal(a.status,'ready');assert.equal(c.status,'ready','no page after the last part is missing');assert.equal(c.syncComplete,false);
 assert.equal(b.status,'interrupted');assert.match(b.captureWarning,/inside this part were not received/);
 // A result without per-part attribution keeps the old rule (covered by the idle/limit/user test above).
 const partlyAttributed=attributedRun({reason:'idle',missingPages:44,missingAfterLastPage:0});delete partlyAttributed.result.parts[2].missingInside;
 const lib3=libraryOf([partlyAttributed.session]),h3=harness();h3.setup(lib3,fakeVault(partlyAttributed.ids),dupWorker());
 h3.applyCapture(partlyAttributed.result,false);
 assert.equal(lib3.sessions.find(s=>s.id===partlyAttributed.ids[2]).status,'interrupted','without full attribution the last part is still assumed cut off');
});

test('telemetry is read through a validated passthrough',async()=>{
 const calls=[],w={async call(method,params){calls.push([method,params]);return {series:{},logs:{lines:[],total:0,nextCursor:null}};}};
 const h=harness();h.setup(libraryOf([]),fakeVault([]),w);
 await h.operations.getTelemetry({series:['battery','resets'],sampleLimit:100,logCursor:200,logLimit:50,filter:'storage',level:'warning',extra:'dropped'});
 same(calls,[['read_telemetry',{series:['battery','resets'],sampleLimit:100,logCursor:200,logLimit:50,filter:'storage',level:'warning'}]]);
 // The log cursor is the stable id of the last line returned, so it can exceed the line bound.
 await h.operations.getTelemetry({logCursor:9_000_000});
 same(calls[1],['read_telemetry',{logCursor:9_000_000}]);
 for(const bad of [{series:['secrets']},{series:'battery'},{sampleLimit:5001},{logLimit:0},{logCursor:-1},{logCursor:1.5},{logCursor:2**53},{filter:'x'.repeat(201)},{level:'trace'}])
  await assert.rejects(h.operations.getTelemetry(bad),undefined,JSON.stringify(bad).slice(0,40));
 assert.equal(calls.length,2,'invalid requests never reach the worker');
});

test('telemetry backfill scans one source per call until done, and never while a copy runs',async()=>{
 let remaining=3;const calls=[];
 const w={async call(method){calls.push(method);remaining--;return {done:remaining===0,remaining};}};
 const h=harness();h.setup(libraryOf([]),fakeVault([]),w);
 await h.backfillTelemetry();
 same(calls,['backfill_telemetry','backfill_telemetry','backfill_telemetry']);
 h.setCapture({active:true});remaining=2;
 await h.backfillTelemetry();
 assert.equal(calls.length,3,'not during a copy');
 h.setCapture({active:false});
 const failing={calls:0,async call(){failing.calls++;throw new Error('Telemetry is recovered only while no copy is running');}};
 h.setup(libraryOf([]),fakeVault([]),failing);
 await h.backfillTelemetry();
 assert.equal(failing.calls,1,'a refusal ends the pass; the next start retries');
});

test('a backfill stopped by a reconnect or check resumes when the operation clears, with progress',async()=>{
 const wait=ms=>new Promise(r=>setTimeout(r,ms));
 let remaining=3;const calls=[],states=[];
 const w={async call(method){if(method==='prune_evidence')return {removed:0,bytes:0,kept:[]};if(method==='mic_status')return {fault:false};calls.push(method);remaining--;return {done:remaining===0,remaining};}};
 const h=harness();h.setup(libraryOf([]),fakeVault([]),w);
 // Startup reconnect or the 2-minute check holds operationBusy when the backfill starts.
 h.setBusy(true);
 await h.backfillTelemetry();
 same(calls,[],'nothing is read while the operation runs');
 h.setBusy(false);h.operationCleared();
 const poll=setInterval(()=>states.push(h.snapshot().telemetryBackfill),5);
 for(let i=0;i<100&&calls.length<3;i++)await wait(20);
 clearInterval(poll);
 same(calls,['backfill_telemetry','backfill_telemetry','backfill_telemetry'],'every kept source is read once the operation clears');
 assert.equal(h.snapshot().telemetryBackfill,null,'idle again when done');
 // A copy starting mid-pass pauses it with its progress; it resumes after the copy.
 remaining=4;calls.length=0;
 const pausing={async call(method){if(method==='mic_status')return {fault:false};calls.push(method);remaining--;if(calls.length===2)h.setCapture({active:true});return {done:remaining===0,remaining};}};
 h.setup(libraryOf([]),fakeVault([]),pausing);
 await h.backfillTelemetry();
 assert.equal(calls.length,2);
 same(h.snapshot().telemetryBackfill,{scanned:2,total:4,paused:true},'Reading older pendant reports: 2 of 4');
 h.setCapture({active:false});h.operationCleared();
 for(let i=0;i<100&&calls.length<4;i++)await wait(20);
 assert.equal(calls.length,4);
 assert.equal(h.snapshot().telemetryBackfill,null);
 // A worker refusal because a copy is running is also resumed, never dropped.
 let refused=true;calls.length=0;remaining=1;
 const refusing={async call(method){if(method==='mic_status')return {fault:false};calls.push(method);if(refused)throw new Error('Telemetry is recovered only while no copy is running');remaining--;return {done:true,remaining:0};}};
 h.setup(libraryOf([]),fakeVault([]),refusing);
 await h.backfillTelemetry();
 refused=false;h.operationCleared();
 for(let i=0;i<100&&calls.length<2;i++)await wait(20);
 assert.equal(calls.length,2,'retried after the refusal');
});

test('a paused backfill message is cleared when the runtime has stopped by the time it would resume',async()=>{
 const wait=ms=>new Promise(r=>setTimeout(r,ms));
 let remaining=4;const calls=[];
 const h=harness();
 const pausing={async call(method){if(method==='mic_status')return {fault:false};calls.push(method);remaining--;if(calls.length===2)h.setCapture({active:true});return {done:remaining===0,remaining};}};
 h.setup(libraryOf([]),fakeVault([]),pausing);
 await h.backfillTelemetry();
 same(h.snapshot().telemetryBackfill,{scanned:2,total:4,paused:true});
 // The copy ends, but the runtime stopped meanwhile: no copy, no check and no resume is running.
 h.setRuntime({ready:false});h.setCapture({active:false});h.operationCleared();
 for(let i=0;i<60&&h.snapshot().telemetryBackfill;i++)await wait(20);
 assert.equal(h.snapshot().telemetryBackfill,null,'no stale "read when the current copy finishes" message');
 assert.equal(calls.length,2,'nothing is read without a runtime');
});

test('the preload allow-list exposes the telemetry read and every allowed method exists',()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../electron/preload.cjs'),'utf8');
 const allowed=JSON.parse(source.match(/new Set\((\[[^\]]*\])\)/)[1].replaceAll("'",'"'));
 assert.ok(allowed.includes('getTelemetry'));
 const h=harness();
 for(const method of allowed)assert.equal(typeof h.operations[method],'function',method);
});

test('a complete copy of only pendant status pages is kept as evidence, not marked as a failed audio copy',()=>{
 const s=part({status:'recording',duration:0,bytes:0,recordedStart:undefined,recordedEnd:undefined,timeline:undefined});
 const lib=libraryOf([s]),vault=fakeVault([]),h=harness();vault.journal.add(s.id);h.setup(lib,vault,dupWorker());
 h.applyCapture({sessionId:s.id,mode:'stored',complete:true,partial:false,telemetryOnly:true,reason:'covered',parts:[],frames:0,gaps:0,duration:0,pages:2,rangePages:2,missingPages:0,telemetryPages:2,warning:''});
 assert.ok(lib.sessions.includes(s));
 assert.equal(s.evidenceOnly,true);assert.equal(s.syncComplete,true);assert.equal(s.alreadyCopied,false);assert.equal(s.status,'ready');assert.equal(s.audioFormat,'');
 assert.match(s.error,/only status logs/);assert.equal(s.captureWarning,undefined);
 // Without the flag (older workers) nothing changes: it is not treated as telemetry.
 const t=part({status:'recording'});lib.sessions.unshift(t);vault.journal.add(t.id);
 h.applyCapture({sessionId:t.id,mode:'stored',complete:false,telemetryOnly:true,parts:[],frames:0});
 assert.notEqual(t.evidenceOnly,true,'an incomplete copy never takes the telemetry-only path');
});

test('the duplicate scan passes the validated paired pendant address, and nothing without one',async()=>{
 const a=part(),b=part({createdAt:new Date(T0+1000).toISOString()});
 for(const [preferred,expected] of [[{address:'AA:BB:CC:DD:EE:FF',name:'Pendant',validated:true},'AA:BB:CC:DD:EE:FF'],[{address:'AA:BB:CC:DD:EE:FF',validated:false},undefined],[undefined,undefined]]){
  const lib=libraryOf([a,b]);if(preferred)lib.settings.preferredDevice=preferred;
  const w=dupWorker(),h=harness();h.setup(lib,fakeVault([a.id,b.id]),w);
  await h.operations.findDuplicates();
  const params=w.calls.find(([m])=>m==='find_duplicate_parts')[1];
  assert.equal(params.address,expected);assert.equal('address' in params,expected!==undefined);
 }
});

// Automatic freeing of copied pendant pages after a fully verified copy.
function freeWorker(preview={canRelease:true,oldest:10,throughPage:20,currentSession:7,pages:11,reason:''}){
 const w={calls:[],async call(method,params){w.calls.push([method,params]);if(method==='preview_release')return preview;if(method==='release_synced')return {confirmed:true,throughPage:preview.throughPage,pages:preview.pages};if(method==='get_device_status')return {oldest:21,newest:21,currentSession:7,freePages:90,totalPages:100};return {};}};return w;
}
const PAIRED={address:'AA:BB:CC:DD:EE:FF',name:'Pendant',validated:true};
const COMPLETE={mode:'stored',complete:true,coverageVerified:true,sessionId:'x'};
function freeHarness(settings={},worker=freeWorker()){
 const lib={settings:{preferredDevice:PAIRED,...settings},sessions:[],tombstones:[]},h=harness();h.setup(lib,fakeVault([]),worker);h.setDevice({status:'connected',address:PAIRED.address});return {h,w:worker,lib};
}
const methods=w=>w.calls.map(([m])=>m);

test('every Copy button goes through the desktop app, which the page cannot do itself',async()=>{
 // 0.3.x: the page's own clipboard write is refused (only the meeting recorder's permissions are
 // granted), so "Copy transcript to clipboard" showed "Copying to the clipboard is not available here".
 const h=harness();h.setup(libraryOf([]),fakeVault([]),dupWorker());
 const transcript=['# Team sync','','- 09:05 You: Morning'].join(String.fromCharCode(10));
 same(await h.runOperation('copyText',{text:transcript}),{copied:true});
 assert.equal(h.clipboard,transcript);
 h.setBusy(true);same(await h.runOperation('copyText',{text:'while a copy runs'}),{copied:true});h.setBusy(false);
 for(const bad of [{},{text:''},{text:7},{text:'x'.repeat(20*1024*1024+1)}])await assert.rejects(h.runOperation('copyText',bad));
 assert.equal(h.clipboard,'while a copy runs','a refused request leaves the clipboard alone');
 const preload=fs.readFileSync(path.join(__dirname,'../electron/preload.cjs'),'utf8');assert.ok(preload.includes("'copyText'"),'the page is allowed to ask for it');
 for(const f of ['Lifelog.tsx','Encryption.tsx','McpSettings.tsx','PendantHealth.tsx'])assert.ok(!fs.readFileSync(path.join(__dirname,'../src',f),'utf8').includes('navigator.clipboard'),f+' copies through the app');
});

test('only a large free brings the next check forward: a small one must not start a copy-and-free loop',async()=>{
 // 0.3.10: an idle pendant was copied and freed one page at a time, every minute, because each
 // free writes a log line on the pendant (a new page) and every free asked for a check in a minute.
 const preview=pages=>({canRelease:true,oldest:10,throughPage:9+pages,currentSession:7,pages,reason:''});
 for(const [pages,expected] of [[1,0],[499,0],[500,1],[2265,1]]){
  const {h}=freeHarness({},freeWorker(preview(pages)));let soon=0;
  h.setPolling({clearBackoff(){},invalidate(){},soon(){soon++;},schedule(){},snapshot(){return null;}});
  await h.autoFreePendant(COMPLETE);
  assert.equal(h.lastFree().pages,pages);assert.equal(soon,expected,`${pages} pages freed`);
 }
});

test('a fully verified copy frees exactly the previewed pages, with no dialog',async()=>{
 const {h,w}=freeHarness();let asked=false;h.dialog=()=>{asked=true;return {response:0};};
 await h.autoFreePendant(COMPLETE);
 assert.ok(methods(w).includes('preview_release'));
 const release=w.calls.find(([m])=>m==='release_synced');
 same(release[1],{expectedOldest:10,expectedThrough:20,expectedSession:7});
 assert.equal(asked,false);
 assert.equal(h.lastFree().pages,11);assert.equal(h.lastFree().confirmed,true);
});

test('nothing is freed when the switch is off, the copy is not fully verified, or it is not the paired pendant',async()=>{
 for(const [settings,result,dev] of [
  [{autoFreePendant:false},COMPLETE,null],
  [{},{...COMPLETE,complete:false},null],
  [{},{...COMPLETE,coverageVerified:false},null],
  [{},{...COMPLETE,complete:false,releasablePages:0},null],
  [{},{...COMPLETE,interrupted:true},null],
  [{},{...COMPLETE,empty:true},null],
  [{},{...COMPLETE,mode:'live'},null],
  [{},COMPLETE,{address:'11:22:33:44:55:66'}],
  [{},COMPLETE,{status:'disconnected'}],
  [{preferredDevice:{...PAIRED,validated:false}},COMPLETE,null],
 ]){
  const {h,w}=freeHarness(settings);if(dev)h.setDevice(dev);
  await h.autoFreePendant(result);
  assert.equal(methods(w).includes('release_synced'),false,JSON.stringify([settings,result,dev]));
 }
});

test('an incomplete copy frees the proven run of pages the worker reports',async()=>{
 const {h,w}=freeHarness();
 await h.autoFreePendant({mode:'stored',complete:false,partial:true,releasablePages:3000,releasableThrough:3009,sessionId:'x'});
 assert.ok(methods(w).includes('release_synced'));
});

test('an unproven copy is never freed: the worker preview decides',async()=>{
 const {h,w}=freeHarness({},freeWorker({canRelease:false,reason:'Copied page references could not be authenticated'}));
 await h.autoFreePendant(COMPLETE);
 assert.ok(methods(w).includes('preview_release'));
 assert.equal(methods(w).includes('release_synced'),false);
});

test('the startup cleanup protects library items and remembers streams it kept',async()=>{
 const a=part();
 const w={calls:[],async call(method,params){w.calls.push([method,params]);return method==='prune_evidence'?{removed:3,bytes:3*75*1048576,kept:['keep-me'],indexEntries:40}:{};}};
 const lib=libraryOf([a]),h=harness();h.setup(lib,fakeVault([a.id]),w);
 await h.pruneEvidence();
 const call=w.calls.find(([m])=>m==='prune_evidence');
 assert.ok(call[1].protect.includes(a.id));
 same(lib.settings.evidenceKept,{ids:['keep-me'],indexEntries:40});
 assert.match(h.notices().at(-1),/Freed 225 MB/);
 assert.equal(h.snapshot().settings.evidenceKept,undefined,'the kept list never reaches the window');
 await h.pruneEvidence();
 assert.equal(w.calls.filter(([m])=>m==='prune_evidence').length,1,'once per run');
 // The next run skips the kept stream only while the copy index has not changed (the worker decides).
 const h2=harness();h2.setup(lib,fakeVault([a.id]),w);await h2.pruneEvidence();
 same(w.calls.filter(([m])=>m==='prune_evidence')[1][1].skip,{ids:['keep-me'],indexEntries:40});
});

test('the startup cleanup waits while a copy runs',async()=>{
 const w={calls:[],async call(method,params){w.calls.push([method,params]);return {removed:0,bytes:0,kept:[]};}};
 const h=harness();h.setup(libraryOf([]),fakeVault([]),w);h.setCapture({active:true});
 await h.pruneEvidence();
 assert.equal(w.calls.length,0);
});

test('a cleanup finishing mid auto-free never lets a copy start and void the proof',async()=>{
 let releasePreview;const gate=new Promise(r=>{releasePreview=r;});
 const w={calls:[],async call(method,params){w.calls.push([method,params]);
  if(method==='preview_release'){await gate;return {canRelease:true,oldest:1,throughPage:9,currentSession:7,pages:9,reason:''};}
  if(method==='prune_evidence')return {removed:0,bytes:0,kept:[],indexEntries:1};
  if(method==='release_synced')return {confirmed:true};
  return {};}};
 const {h}=freeHarness({},w);
 h.setDevice({status:'connected',address:PAIRED.address});
 // The end-of-copy handler holds the background claim while auto-free runs.
 const free=(async()=>{h.claim();try{await h.autoFreePendant(COMPLETE);}finally{h.unclaim();}})();
 await new Promise(r=>setTimeout(r,10));
 assert.equal(h.busy(),true);
 h.setCapture({active:false});
 await h.pruneEvidence();  // waits (the app is busy): it must not clear the claim
 assert.equal(h.pollBusy(),true,'polling still sees the app busy while auto-free runs');
 releasePreview();await free;
 assert.ok(methods(w).includes('release_synced'));
 assert.equal(h.busy(),false);
});

// Lifelog editing through the real main-process operations.
test('Lifelog edits a pendant conversation, keeps it through a rebuild, and undoes', async () => {
 const a=part({segments:[{start:1,end:2,text:'Morning, how are you doing today?'},{start:10,end:11,text:'Pretty good, thanks a lot.'}]});
 const lib=libraryOf([a]),vault=fakeVault([a.id]),h=harness();h.setup(lib,vault,dupWorker());
 const c=h.snapshot().conversations[0];
 const result=await h.operations.editConversation({conversationId:c.id,title:'Catching up',lines:[{ref:{sessionId:a.id,offset:10},text:'Pretty good, thanks.',speaker:'Grace'}]});
 const after=result.conversations[0];
 assert.equal(after.title,'Catching up');assert.equal(after.edited,true);
 assert.deepEqual(plain(after.lines.map(l=>[l.text,l.speaker||''])),[['Morning, how are you doing today?',''],['Pretty good, thanks.','Grace']]);
 assert.equal(a.userEdited,true);assert.ok(vault.saves>0,'the library is saved');
 assert.equal(result.edited.id,c.id);
 const undone=await h.operations.undoConversationEdit();
 assert.notEqual(undone.conversations[0].title,'Catching up');
 assert.equal(a.userEdited,false);assert.equal(a.segments[1].text,'Pretty good, thanks a lot.');
 await assert.rejects(h.operations.undoConversationEdit(),/no Captures edit to undo/);
 await assert.rejects(h.operations.editConversation({conversationId:'c_gone',title:'x'}),/changed since/);
});

test('Lifelog edits an imported Limitless conversation through the history overlay', async () => {
 const {HistoryStore,dayKey}=require('../electron/history.cjs');
 const os=require('node:os');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pl-main-hist-')),src=fs.mkdtempSync(path.join(os.tmpdir(),'pl-main-src-'));
 try{
  const T=Date.UTC(2026,10,20,17),file=path.join(src,'lifelogs','x.md');fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,`# Trip\n\n## Plan\n\n> [You](#startMs=${T}&endMs=${T+2000}): Where to this weekend?\n`);
  const store=new HistoryStore(root,crypto.randomBytes(32));await store.importExport(src);
  const h=harness();h.setup(libraryOf([]),fakeVault([]),dupWorker(),store);
  const day=dayKey(T),[c]=(await h.operations.getHistoryDay({date:day})).conversations;
  await h.operations.editConversation({conversationId:c.id,imported:true,day,title:'Weekend trip',lines:[{ref:{key:'0:0'},speaker:'Grace'}]});
  const [edited]=(await h.operations.getHistoryDay({date:day})).conversations;
  assert.equal(edited.title,'Weekend trip');assert.equal(edited.sections[0].lines[0].speaker,'Grace');assert.equal(edited.edited,true);
  await h.operations.undoConversationEdit();
  assert.equal((await h.operations.getHistoryDay({date:day})).conversations[0].title,'Trip');
 }finally{fs.rmSync(root,{recursive:true,force:true});fs.rmSync(src,{recursive:true,force:true});}
});

test('older copies the page scan cannot prove are offered when their recorded time is already shown',async()=>{
 const keep=part({segments:said('the kept copy has words')}),old=part({createdAt:new Date(T0-86400000).toISOString()}),renamed=part({createdAt:new Date(T0-86400000+1).toISOString(),title:'My name',titleEdited:true});
 const lib=libraryOf([keep,old,renamed]),vault=fakeVault([keep.id,old.id,renamed.id]),w=dupWorker(),h=harness();h.setup(lib,vault,w);
 vault.journal.delete(old.id);vault.journal.delete(renamed.id);// copied before page fingerprints existed
 w.answer=()=>({duplicates:[]});
 assert.equal(h.snapshot().conversationStats.hiddenRepeats,2);
 await h.operations.findDuplicates();
 same(h.scan().items.map(i=>[i.sessionId,i.kind]),[[old.id,'overlap']],'a renamed copy keeps its title');
 await h.operations.removeDuplicates();
 same(lib.tombstones,[old.id]);assert.ok(!vault.hasAudio(old.id)&&vault.hasAudio(keep.id)&&vault.hasAudio(renamed.id));
 assert.equal(h.snapshot().conversationStats.hiddenRepeats,1);
});

test('a page match the keep rules refuse does not shield the copies it named from the recorded-time check',async()=>{
 // A newer re-copy with the only transcript spans an older silent fragment; the worker
 // matches the re-copy to the fragment, which cannot be removed (sole transcript).
 const recopy=part({duration:300,recordedEnd:T0+300000,segments:said('the words live here')}),fragment=part({duration:20,recordedEnd:T0+20000,createdAt:new Date(T0-86400000).toISOString()});
 const lib=libraryOf([recopy,fragment]),vault=fakeVault([recopy.id,fragment.id]),w=dupWorker(),h=harness();h.setup(lib,vault,w);
 w.answer=()=>({duplicates:[{sessionId:recopy.id,duplicateOf:[fragment.id]}]});
 await h.operations.findDuplicates();
 same(h.scan().items.map(i=>[i.sessionId,i.kind]),[[fragment.id,'overlap']]);
 await h.operations.removeDuplicates();
 same(lib.tombstones,[fragment.id]);assert.equal(h.snapshot().conversationStats.hiddenRepeats,0);
});

test('a busy desktop names what it is waiting for',()=>{
 const h=harness();
 assert.equal(h.busyMessage('findDuplicates'),'Please wait until the duplicate search is complete.');
 assert.equal(h.busyMessage('automaticCheck'),'Please wait until the automatic pendant check finishes.');
 assert.equal(h.busyMessage(null),'Another desktop operation is in progress. Please wait.');
});

test('a repeated part 1 is removed as audio but kept as the hidden head of its group',async()=>{
 const twin=part({segments:said('same words as part one')});
 const head=part({createdAt:new Date(T0+86400000).toISOString(),segments:said('same words as part one'),partIndex:1});
 head.groupId=head.id;
 const second=part({createdAt:new Date(T0+86400000).toISOString(),recordedStart:T0+3600000,recordedEnd:T0+3660000,timeline:[[0,T0+3600000]],partIndex:2,groupId:head.id,segments:said('new audio later')});
 const lib=libraryOf([twin,head,second]),vault=fakeVault([twin.id,head.id,second.id]),w=dupWorker(),h=harness();h.setup(lib,vault,w);
 w.answer=()=>({duplicates:[]});
 assert.equal(h.snapshot().conversationStats.hiddenRepeats,1);
 await h.operations.findDuplicates();
 same(h.scan().items.map(i=>i.sessionId),[head.id]);
 await h.operations.removeDuplicates();
 same(lib.tombstones,[],'the group head record stays');
 assert.ok(!vault.hasAudio(head.id)&&vault.hasAudio(second.id)&&vault.hasAudio(twin.id));
 assert.ok(head.evidenceOnly&&head.groupEvidence&&head.duration===0&&head.segments.length===0);
 assert.equal(second.groupId,head.id,'the other parts keep their group');
 assert.equal(h.snapshot().conversationStats.hiddenRepeats,0);
});

test('a pendant mic fault is shown until a restart, and the restart is a reboot only after you confirm',async()=>{
 const calls=[];let fault={fault:true,pageIndex:23319,epochMs:1795845208586,errors:48,line:'<err> omni_mic: x'};
 const w={call:async(method)=>{calls.push(method);if(method==='mic_status')return fault;if(method==='restart_device')return {sent:true};throw new Error('unexpected '+method);}};
 const h=harness();h.setup({...libraryOf([]),settings:{autoRestartPendant:false}},fakeVault([]),w);
 await h.refreshMicStatus();
 const shown=h.snapshot().micFault;assert.equal(shown.fault,true);assert.equal(shown.epochMs,1795845208586);assert.equal(shown.restartedAt,null);assert.equal(shown.line,undefined);
 await assert.rejects(h.operations.restartPendant(),/Connect the pendant/);
 h.setDevice({status:'connected',address:'AA'});
 h.dialog=()=>({response:0});await h.operations.restartPendant();assert.ok(!calls.includes('restart_device'));
 h.dialog=()=>({response:1});await h.operations.restartPendant();
 same(calls.filter(c=>c==='restart_device'),['restart_device']);assert.ok(h.snapshot().micFault.restartedAt);
 fault={fault:false,recoveredAfterPage:23319};await h.refreshMicStatus();
 assert.equal(h.snapshot().micFault,null);
 assert.equal(h.busyMessage('restartPendant'),'Please wait until the pendant restarts.');
});

test('the pendant line gets what the pendant last reported, and a restart the app sends is written to the command log',async()=>{
 const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'pendant-vitals-')),at=1796758707500;
 let status={fault:false,newestMs:at,vitals:{battery:{soc:93,epochMs:at-1000,charging:false},recording:{on:true,epochMs:at-2000},restarts:{lastBootMs:at-600000,lastDay:5},note:'ignored'}};
 const w={call:async(method)=>{if(method==='mic_status')return status;if(method==='restart_device')return {sent:true};throw new Error('unexpected '+method);}};
 const h=harness();h.setRoot(dir);h.setup(libraryOf([]),fakeVault([]),w);
 await h.refreshMicStatus();
 same(h.snapshot().pendant,{heardMs:at,battery:{percent:93,atMs:at-1000,charging:false},recording:{on:true,atMs:at-2000},restarts:{lastMs:at-600000,lastDay:5},contactMs:null});
 status={fault:false,vitals:{battery:{soc:400},recording:{on:'yes'}}};await h.refreshMicStatus();
 assert.equal(h.snapshot().pendant,null,'values the pendant did not really report are dropped');
 const log=path.join(dir,'audio','.pendant-commands.json');assert.equal(fs.existsSync(log),false,'reading status sends nothing');
 status={fault:true,pageIndex:7,epochMs:at,errors:3};h.setDevice({status:'connected',address:'AA'});
 await h.refreshMicStatus();
 const entries=JSON.parse(fs.readFileSync(log,'utf8'));
 same(entries.map(e=>[e.command,e.origin,e.ok]),[['restart','automatic',true]]);
 const contact=h.snapshot().pendant.contactMs;assert.ok(Date.now()-contact<5000,'a command the pendant took is contact, on this PC’s clock');
 assert.ok(!JSON.stringify(entries).includes('AA'),'no address in the log');
 // Each delete resent while the pendant catches up makes it restart: sent ones are logged, idle checks are not.
 let reply={sent:false};const freer={call:async(method)=>{if(method==='continue_release'){if(reply instanceof Error)throw reply;return reply;}throw new Error('unexpected '+method);}};
 h.setup(libraryOf([]),fakeVault([]),freer);
 assert.equal(await h.continueFreeing(),false);reply={sent:true};assert.equal(await h.continueFreeing(),true);reply=new Error('write timed out');assert.equal(await h.continueFreeing(),false);
 same(JSON.parse(fs.readFileSync(log,'utf8')).slice(1).map(e=>[e.command,e.origin,e.ok]),[['free','automatic',true],['free','automatic',false]]);
 fs.rmSync(dir,{recursive:true,force:true});
});

test('a faulted pendant mic is restarted automatically, once per fault and never while a copy runs',async()=>{
 const calls=[];let fault={fault:true,pageIndex:23319,epochMs:1795845208586,errors:48};
 const w={call:async(method)=>{calls.push(method);if(method==='mic_status')return fault;if(method==='restart_device')return {sent:true};throw new Error('unexpected '+method);}};
 const h=harness();h.setup(libraryOf([]),fakeVault([]),w);h.dialog=()=>{throw new Error('no dialog for an automatic restart');};
 h.setDevice({status:'connected',address:'AA'});h.setCapture({active:true});
 await h.refreshMicStatus();assert.ok(!calls.includes('restart_device'),'not during a copy');
 h.setCapture({active:false});
 await h.refreshMicStatus();
 same(calls.filter(c=>c==='restart_device'),['restart_device']);
 assert.match(h.notices().at(-1),/restarted the pendant/);assert.ok(h.snapshot().micFault.restartedAt);
 await h.refreshMicStatus();
 same(calls.filter(c=>c==='restart_device'),['restart_device'],'the same fault is restarted once');
 fault={...fault,pageIndex:23400};await h.refreshMicStatus();
 same(calls.filter(c=>c==='restart_device'),['restart_device'],'a new fault within 15 minutes waits');
});

test('the automatic pendant restart can be turned off',async()=>{
 const calls=[];const w={call:async(method)=>{calls.push(method);if(method==='mic_status')return {fault:true,pageIndex:9,epochMs:1,errors:1};return {sent:true};}};
 const h=harness();h.setup({...libraryOf([]),settings:{autoRestartPendant:false}},fakeVault([]),w);h.setDevice({status:'connected',address:'AA'});
 await h.refreshMicStatus();
 assert.ok(!calls.includes('restart_device'));assert.equal(h.snapshot().micFault.fault,true);
 await h.operations.setSettings({autoRestartPendant:true}).catch(()=>{});
});

test('freeing pendant space waits for a quiet moment, at most 15 minutes, and never runs during a mic fault',async()=>{
 const mic={fault:false,quietMs:20000};const base=freeWorker();
 const w={calls:base.calls,async call(method,params){if(method==='mic_status'){base.calls.push([method]);return mic;}return base.call(method,params);}};
 const {h}=freeHarness({},w);
 await h.autoFreePendant(COMPLETE);
 assert.ok(!methods(w).includes('release_synced'),'a conversation is going on');
 assert.equal(h.lastFree().deferred,true);
 mic.quietMs=180000;await h.autoFreePendant(COMPLETE);
 assert.ok(methods(w).includes('release_synced'),'freed once the pendant is quiet');
 w.calls.length=0;mic.fault=true;mic.quietMs=999999;
 await h.autoFreePendant(COMPLETE);
 assert.ok(!methods(w).includes('preview_release'),'a faulted mic restarts before any free');
});

test('the sync interval takes whole minutes from 2 to once a day',async()=>{
 const lib=libraryOf([]),h=harness();h.setup(lib,fakeVault([]),{call:async()=>({})});
 for(const minutes of [15,30,60,90,1440]){await h.operations.setSettings({autoSyncMinutes:minutes});assert.equal(lib.settings.autoSyncMinutes,minutes);}
 for(const bad of [1,0,1441,2.5,'60',null])await assert.rejects(h.operations.setSettings({autoSyncMinutes:bad}),/2 to 1440/);
 assert.equal(lib.settings.autoSyncMinutes,1440);
});

test('a copy short only of the page the pendant is still writing is a clean sync, not a warning',async()=>{
 const {ids,session,result}=shortRun({result:{pages:152,rangePages:153,missingPages:1,missingAfterLastPage:1,openPageOnly:29467}});
 const lib=libraryOf([session]),vault=fakeVault(ids),h=harness();h.setup(lib,vault,dupWorker());
 h.applyCapture(result,false);
 for(const p of ids.map(id=>lib.sessions.find(s=>s.id===id))){
  assert.deepEqual([p.status,!!p.captureInterrupted,p.syncComplete,p.captureWarning||null],["ready",false,true,null]);
  assert.ok(!p.captureWarning,'no "may be incomplete" warning');
 }
 // Any other shortfall still warns.
 const other=shortRun({result:{pages:151,rangePages:153,missingPages:2}});
 const lib2=libraryOf([other.session]),h2=harness();h2.setup(lib2,fakeVault(other.ids),dupWorker());
 h2.applyCapture(other.result,false);
 assert.match(lib2.sessions.find(s=>s.id===other.ids[0]).captureWarning,/2 were not received/);
});

test('calendar sync still runs after a startup sync that had no account to sync (0.3.1: every later sync was a no-op)',async()=>{
 const lib=libraryOf([]),h=harness();h.setup(lib,fakeVault([]),dupWorker());
 await h.operations.calendarSyncNow();                       // the startup sync: nothing connected yet
 lib.calendar.accounts.push({id:'acct_1',provider:'microsoft',email:'me@example.com',tokens:{},lastSync:null,error:''}); // connected afterwards
 await h.operations.calendarSyncNow();
 assert.match(lib.calendar.accounts[0].error,/sign/i,'the sync reached the account (no sign-in tokens here, so it asks to sign in again)');
 assert.equal(h.snapshot().calendar.syncing,false);
});

test('state updates never stat the whole audio folder: the size is refreshed in the background, at most every 30 s',async()=>{
 const os=require('node:os'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'unwind-bytes-'));
 try{
  fs.mkdirSync(path.join(dir,'audio'));for(let i=0;i<5;i++)fs.writeFileSync(path.join(dir,'audio',i+'.enc'),Buffer.alloc(1000));
  const h=harness();h.setup(libraryOf([]),fakeVault([]),dupWorker());h.setRoot(dir);
  const readdirSync=fs.readdirSync,statSync=fs.statSync;let syncCalls=0;
  fs.readdirSync=(...a)=>{if(String(a[0]).endsWith('audio'))syncCalls++;return readdirSync(...a);};fs.statSync=(...a)=>{if(String(a[0]).includes(path.join(dir,'audio')))syncCalls++;return statSync(...a);};
  try{
   assert.equal(h.snapshot().storage.bytes,0,'the first update does not wait for the folder');
   for(let i=0;i<20&&h.snapshot().storage.bytes!==5000;i++)await new Promise(r=>setTimeout(r,20));
   assert.equal(h.snapshot().storage.bytes,5000,'the background refresh fills it in');
   fs.writeFileSync(path.join(dir,'audio','5.enc'),Buffer.alloc(1000));
   for(let i=0;i<50;i++)h.snapshot();
   await new Promise(r=>setTimeout(r,50));
   assert.equal(h.snapshot().storage.bytes,5000,'not re-read within 30 seconds');
   assert.equal(syncCalls,0,'no blocking folder walk on any state update');
  }finally{fs.readdirSync=readdirSync;fs.statSync=statSync;}
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('closing the window goes to the tray by default; the old default moves once and a later choice is kept',()=>{
 const h=harness(),old={closeToTray:false};
 assert.equal(h.upgradeTrayDefault(old),true);assert.equal(old.closeToTray,true);
 old.closeToTray=false;assert.equal(h.upgradeTrayDefault(old),false,'turned off afterwards: kept off');assert.equal(old.closeToTray,false);
});

test('the tray menu and the window share one operation lock: Sync now from the tray waits for a running operation',async()=>{
 const lib=libraryOf([]),h=harness();h.setup(lib,fakeVault([]),dupWorker());
 h.setBusy(true);
 await assert.rejects(h.runOperation('syncNow'),/./,'refused while another operation runs');
 h.setBusy(false);
 const state=await h.runOperation('getState');assert.ok(state,'read-only operations still run');
});

test('quitting during a pendant copy stops the copy first and keeps what it saved (switching builds any time is safe)',async()=>{
 const s=part({status:'capturing',duration:0}),lib=libraryOf([s]),vault=fakeVault([s.id]),h=harness();
 const w={calls:[],killed:false,async call(method,params){w.calls.push(method);if(method==='stop_capture')return {sessionId:s.id,mode:'stored',reason:'stopped',duration:81,bytes:2594637,frames:4050,gaps:0,complete:false};return {};},kill(){w.killed=true;}};
 h.setup(lib,vault,w);h.setCapture({active:true,mode:'stored',sessionId:s.id,startedAt:T0});
 await h.shutdown();
 same(w.calls,['stop_capture','shutdown'],'the copy is stopped before the worker shuts down');
 assert.ok(w.killed);
 assert.ok(lib.sessions.includes(s),'the partial copy stays in the library');assert.ok(vault.hasAudio(s.id));
 assert.equal(s.duration,81,'what was copied is recorded');
 assert.ok(vault.saves>0,'and saved to disk before the app exits');
 assert.equal(h.snapshot().capture.active,false);
});
