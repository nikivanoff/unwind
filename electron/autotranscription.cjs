'use strict';
const {partRecord}=require('./refinements.cjs');
const STATES=new Set(['queued','running','done','failed','canceled','skipped']);
function hasTranscript(s){return !!s.originalTranscript||!!s.transcriptionCompletedAt||!!s.model||Array.isArray(s.segments)&&s.segments.length>0;}
function ineligible(s,library,hasAudio){
  if(library.tombstones.includes(s.id))return 'deleted';
  if(s.userEdited)return 'edited';
  if(hasTranscript(s))return 'transcript_exists'; // Includes a completed empty/silent transcript.
  if(s.source!=='pendant'||s.captureMode!=='stored'||s.evidenceOnly||s.emptyDevice||s.alreadyCopied)return 'evidence_only';
  if(s.audioValidationError)return 'invalid_audio';
  if(!hasAudio(s.id))return 'missing_audio';
  return '';
}
// Re-transcription with a better model (user-triggered): only recordings that
// already have a transcript, were never edited, still have their audio, and
// were transcribed by a different model than the one now selected.
function upgradeIneligible(s,library,hasAudio,targetModel){
  if(library.tombstones.includes(s.id))return 'deleted';
  if(s.userEdited)return 'edited';
  if(!hasTranscript(s))return 'no_transcript';
  if(s.evidenceOnly||s.emptyDevice||s.alreadyCopied)return 'evidence_only';
  if(s.audioValidationError)return 'invalid_audio';
  if(!hasAudio(s.id))return 'missing_audio';
  if(!targetModel||s.model===targetModel)return 'already_current';
  return '';
}
function enrollUpgrade(library,s,hasAudio,targetModel,batch){
  if(upgradeIneligible(s,library,hasAudio,targetModel))return false;
  if(s.autoTranscription?.state==='running')return false;
  s.autoTranscription={state:'queued',finalized:true,upgrade:true,batch,targetModel,previousModel:typeof s.model==='string'?s.model:'',enrolledAt:new Date().toISOString()};
  return true;
}
// A capture intent is persisted BEFORE the new transfer starts. It is the only
// authority to enroll future orphan/catalog parts after a crash; old catalog
// entries and imports must never be swept into the queue.
function enrollCapture(s){s.autoTranscriptionCapture={version:1,enrolledAt:new Date().toISOString()};}
function enrollPart(library,rootId,value,hasAudio){
  const record=partRecord(value),root=library.sessions.find(s=>s.id===rootId);
  if(!record||!root?.autoTranscriptionCapture||library.tombstones.includes(rootId))return false;
  const s=library.sessions.find(s=>s.id===record.sessionId);
  if(!s||s.autoTranscription||ineligible(s,library,hasAudio))return false;
  s.autoTranscription={state:'queued',finalized:true,enrolledAt:root.autoTranscriptionCapture.enrolledAt,finalizedAt:new Date().toISOString()};
  return true;
}
class AutoTranscription {
  constructor({library,hasAudio,persist,blocked,run,cancel,setTimer=setTimeout,clearTimer=clearTimeout}){
    Object.assign(this,{library,hasAudio,persist,blocked,run,cancel,setTimer,clearTimer});
    this.timer=null;this.active=null;this.suspended=false;this.stopped=false;
  }
  recover(){
    let changed=false;
    for(const s of this.library().sessions){const m=s.autoTranscription;
      if(m?.finalized===true&&STATES.has(m.state)&&m.state==='running'){m.state='queued';m.reason='restart';changed=true;}
    }
    if(changed)this.persist();
  }
  snapshot(){
    let queued=0;const batches={};
    for(const s of this.library().sessions){const m=s.autoTranscription;if(!m)continue;
      if(m.state==='queued'&&m.finalized===true&&!m.upgrade)queued++;
      if(m.upgrade&&typeof m.batch==='string'){
        const b=batches[m.batch]||(batches[m.batch]={batch:m.batch,total:0,queued:0,done:0,skipped:0,failed:0,canceled:0});b.total++;
        if(m.state==='queued'||m.state==='running')b.queued++;else if(Object.hasOwn(b,m.state))b[m.state]++;
      }
    }
    const upgrade=Object.values(batches).sort((a,b)=>a.batch<b.batch?1:-1)[0]||null;
    const enabled=this.library().settings.autoTranscribe!==false;
    return {enabled,queued,upgrade,upgradeRunning:!!this.active?.upgrade,running:!!this.active,sessionId:this.active?.sessionId||null,status:this.stopped?'App is closing':this.suspended?'Windows is suspended':this.active?.upgrade?'Re-transcribing with the better model in the background':this.active?'Transcribing a saved part in the background':!enabled&&!upgrade?.queued?'Automatic transcription is off':this.blocked()||(queued||upgrade?.queued?'Saved parts queued':'No saved parts queued')};
  }
  // New parts follow the automatic-transcription setting; a re-transcription
  // the user asked for runs either way.
  wanted(m){return m?.state==='queued'&&m.finalized===true&&(m.upgrade===true||this.library().settings.autoTranscribe!==false);}
  kick(){
    if(this.timer!==null||this.active||this.stopped||this.suspended||this.blocked())return;
    if(!this.library().sessions.some(s=>this.wanted(s.autoTranscription)))return;
    this.timer=this.setTimer(()=>{this.timer=null;void this.pump();},250);this.timer?.unref?.();
  }
  async pump(){
    if(this.active||this.stopped||this.suspended||this.blocked())return;
    const library=this.library();let selected=null,changed=false,checked=0;
    // Oldest enrolled parts first, new parts always before re-transcriptions;
    // only metadata lives in the queue.
    for(const upgrade of [false,true]){
      for(let i=library.sessions.length-1;i>=0;i--){const s=library.sessions[i],m=s.autoTranscription;
        if(!this.wanted(m)||(m.upgrade===true)!==upgrade)continue;
        const reason=upgrade?upgradeIneligible(s,library,this.hasAudio,m.targetModel):ineligible(s,library,this.hasAudio);
        if(reason){m.state='skipped';m.reason=reason;changed=true;if(++checked>=64)break;continue;}
        selected=s;break;
      }
      if(selected||checked>=64)break;
    }
    if(changed)this.persist();
    if(!selected){this.kick();return;}
    const task={sessionId:selected.id,upgrade:selected.autoTranscription.upgrade===true,cancelReason:null,requeue:false,promise:null};this.active=task;
    selected.autoTranscription.state='running';delete selected.autoTranscription.reason;this.persist();
    task.promise=(async()=>{
      let outcome;
      try{outcome=await this.run(selected);}catch{outcome={state:'failed',reason:'transcription_failed'};}
      if(task.drainPromise){try{await task.drainPromise;}catch{outcome={state:'failed',reason:'native_state_unknown'};}}
      const current=this.library().sessions.find(s=>s.id===task.sessionId),m=current?.autoTranscription;
      if(m&&m.state==='running'){
        m.state=task.cancelReason?(task.requeue?'queued':'canceled'):(outcome?.state||'done');
        if(task.cancelReason||outcome?.reason)m.reason=task.cancelReason||outcome.reason;
        if(m.state==='done')m.completedAt=new Date().toISOString();
      }
      this.active=null;this.persist();this.kick();
    })();
    await task.promise;
  }
  async pause(reason='priority',requeue=true){
    if(this.timer!==null)this.clearTimer(this.timer);this.timer=null;
    const task=this.active;if(!task)return;
    // Lifecycle/priority interruptions must not undo an explicit user cancel
    // that is still draining when Windows suspends or the app exits.
    if(task.cancelReason!=='user'||reason==='user'){task.cancelReason=reason;task.requeue=requeue;}
    // cancel() must await the actual native request's settlement/termination,
    // not merely the cancellation acknowledgement. No new model may overlap.
    task.drainPromise=this.cancel(task.sessionId);
    await task.drainPromise;
    await task.promise;
  }
  // Stop a re-transcription batch: queued items are canceled, a running one is stopped.
  async cancelUpgrades(){
    let changed=false;
    for(const s of this.library().sessions){const m=s.autoTranscription;if(m?.upgrade&&m.state==='queued'){m.state='canceled';m.reason='user';changed=true;}}
    if(changed)this.persist();
    if(this.active?.upgrade)await this.pause('user',false);
  }
  async suspend(){this.suspended=true;await this.pause('suspend',true);}
  resume(){if(this.stopped)return;this.suspended=false;this.kick();}
  async stop(){this.stopped=true;await this.pause('shutdown',true);}
}
module.exports={AutoTranscription,enrollCapture,enrollPart,enrollUpgrade,upgradeIneligible,hasTranscript,ineligible};
