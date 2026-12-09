'use strict';
const {preferredDevice,copyFailure}=require('./refinements.cjs');
const {safeStorageRecord}=require('./bluetooth.cjs');
const MINUTE=60000,FORCE_RECHECK=15*MINUTE;
// Whole minutes from 2 up to once a day; 15 by default (4 times an hour: a 2-minute
// check kept a copy running nearly all the time). Longer gaps mean bigger
// copies and a slower notice of a pendant mic fault, which only a copy can see.
const MIN_SYNC_MINUTES=2,MAX_SYNC_MINUTES=24*60,DEFAULT_SYNC_MINUTES=15;
function validSyncMinutes(value){return Number.isInteger(value)&&value>=MIN_SYNC_MINUTES&&value<=MAX_SYNC_MINUTES;}
function cadence(settings){return validSyncMinutes(settings?.autoSyncMinutes)?settings.autoSyncMinutes*MINUTE:DEFAULT_SYNC_MINUTES*MINUTE;}
// Once per library: the old 2-minute default becomes 15; an interval picked later is kept.
function upgradeSyncDefault(settings){if(settings.syncDefault15===true)return false;const changed=!validSyncMinutes(settings.autoSyncMinutes)||settings.autoSyncMinutes===2;if(changed)settings.autoSyncMinutes=DEFAULT_SYNC_MINUTES;settings.syncDefault15=true;return changed;}
function backoff(failures){return [2,4,8,16,30][Math.min(4,Math.max(0,failures-1))]*MINUTE;}
function fingerprint(storage,scope){const value=safeStorageRecord(storage);if(!value||!scope)return null;return JSON.stringify([scope,...['oldest','newest','currentSession','freePages','totalPages'].map(k=>value[k])]);}
function blocked(context,paused=false){
  if(context.stopped)return 'App is closing';
  if(context.suspended)return 'Windows is suspended';
  if(context.settings?.autoSync===false)return 'Automatic sync is off';
  if(paused)return 'Paused after Stop — resume when ready';
  if(!preferredDevice(context.settings))return 'Choose and connect a pendant first';
  if(context.disconnectedByUser)return 'Paused after manual disconnect — connect when ready';
  if(!context.ready)return 'Waiting for Bluetooth, capture and protected storage';
  if(context.busy)return 'Paused for a desktop operation';
  if(context.capture)return 'Paused for an active copy or PC stream';
  if(context.inference)return 'Paused for local transcription';
  if(context.playback)return 'Paused for audio playback';
  if(context.setup)return 'Paused for Bluetooth setup';
  if(context.connected===false&&context.settings?.autoConnect===false)return 'Connect manually — automatic reconnect is off';
  return '';
}
// A check that comes due while the app is briefly busy (startup work, a copy, playback,
// transcription, Bluetooth setup) is tried again soon, not a whole interval later: with a
// 15-minute interval one busy moment used to leave the pendant unchecked for 15 more
// minutes, and it read as "stuck" (2026-12-08). Other reasons (off, paused, no pendant
// chosen, manual disconnect) keep the interval.
const BUSY_RETRY_MS=30000;
// While a free is in progress (the pendant erases in rounds and restarts briefly), come back in a
// minute to finish it and copy what is new, not a whole interval later.
const FREEING_RETRY_MS=60000;
const TRANSIENT=/^(Paused for (a desktop operation|an active copy or PC stream|local transcription|audio playback|Bluetooth setup)|Waiting for )/;
class Polling {
  constructor({context,check,changed=()=>{},now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout}){
    Object.assign(this,{context,check,changed,now,setTimer,clearTimer});this.timer=null;this.wantSoon=0;this.running=false;this.stopped=false;this.suspended=false;this.paused=false;this.failures=0;this.outcomeEpoch=0;this.retryAt=0;this.lastChecked=null;this.lastSuccessful=null;this.lastFailure=null;this.nextCheck=null;this.summary='Waiting for the local runtime';this.completed=null;
  }
  snapshot(){const context=this.context(),reason=blocked({...context,stopped:this.stopped,suspended:this.suspended},this.paused);return {enabled:context.settings?.autoSync!==false,cadenceMinutes:cadence(context.settings)/MINUTE,paused:this.paused,suspended:this.suspended,checking:this.running,failures:this.failures,lastChecked:this.lastChecked,lastSuccessful:this.lastSuccessful,lastFailure:this.lastFailure?structuredClone(this.lastFailure):null,nextCheck:this.nextCheck,status:reason||(this.running?'Checking stored recordings…':this.retryAt>this.now()?'Retry backoff — '+this.summary:this.summary)};}
  schedule(delay=cadence(this.context().settings)){
    if(this.timer!==null)this.clearTimer(this.timer);this.timer=null;this.nextCheck=null;
    if(this.stopped||this.suspended||this.context().settings?.autoSync===false||this.paused){this.changed();return;}
    delay=Math.max(delay,this.retryAt-this.now(),0);this.nextCheck=new Date(this.now()+delay).toISOString();
    this.timer=this.setTimer(()=>{this.timer=null;void this.tick();},delay);this.timer?.unref?.();this.changed();
  }
  async tick(){
    if(this.running||this.stopped||this.suspended)return false;
    const reason=blocked(this.context(),this.paused);
    if(reason){this.summary=reason;const every=cadence(this.context().settings);this.schedule(TRANSIENT.test(reason)?Math.min(every,BUSY_RETRY_MS):every);return false;}
    if(this.retryAt>this.now()){this.schedule(this.retryAt-this.now());return false;}
    this.running=true;this.nextCheck=null;this.summary='Checking stored recordings…';this.changed();
    const outcomeBefore=this.outcomeEpoch;let soon=0;
    try{
      const result=await this.check();if(result?.checked)this.lastChecked=new Date(this.now()).toISOString();
      // An asynchronous capture outcome may have already called failed/complete
      // while check() was awaiting start_sync. Never overwrite its diagnosis.
      if(this.outcomeEpoch!==outcomeBefore)return true;
      if(result?.kind==='error')this.failed(result.failure||result);
      else if(result?.kind==='absent'){this.failures=0;this.retryAt=0;this.summary='Preferred pendant is not nearby — will check again';}
      else if(result?.kind==='unchanged')this.summary='Page boundaries checked; unchanged since a complete copy (not proof of no new speech)';
      else if(result?.kind==='started')this.summary='Copying stored recordings automatically';
      else if(result?.kind==='freeing'){this.summary='Freeing copied recordings on the pendant (it restarts briefly)…';soon=FREEING_RETRY_MS;}
    }
    catch(error){if(this.outcomeEpoch===outcomeBefore)this.failed(error?.pollingFailure||error);}
    finally{this.running=false;soon=soon||this.wantSoon;this.wantSoon=0;if(!this.stopped&&!this.suspended)this.schedule(this.retryAt>this.now()?this.retryAt-this.now():soon?Math.min(soon,cadence(this.context().settings)):cadence(this.context().settings));}
    return true;
  }
  canSkip(value){return !!value&&this.completed?.fingerprint===value&&this.now()-this.completed.at<FORCE_RECHECK;}
  complete(value){++this.outcomeEpoch;this.completed=value?{fingerprint:value,at:this.now()}:null;this.failures=0;this.retryAt=0;this.lastFailure=null;this.lastSuccessful=new Date(this.now()).toISOString();this.summary='Stored snapshot checked and copied completely; pendant pages remain in place';if(!this.running)this.schedule();}
  failed(value){++this.outcomeEpoch;this.completed=null;this.failures=Math.min(5,this.failures+1);this.retryAt=this.now()+backoff(this.failures);this.lastFailure={at:new Date(this.now()).toISOString(),...copyFailure(value)};const action=this.lastFailure.action;const lead=action.charAt(0).toLowerCase()+action.slice(1);this.summary=/^(Encrypted evidence retained|Their exact bytes are kept)/.test(action)?this.lastFailure.reason+'. '+action:/Encrypted evidence retained|Pages without audio are kept on this PC/.test(action)?this.lastFailure.reason+'; '+lead:this.lastFailure.reason+'; '+lead+'. Encrypted evidence retained; no pages deleted';if(!this.running)this.schedule(backoff(this.failures));}
  clearBackoff(){this.failures=0;this.retryAt=0;}
  invalidate(){this.completed=null;}
  pause(){this.paused=true;this.summary='Paused after Stop — resume when ready';this.schedule();}
  // Check again in `ms` (never later than the interval): after pendant space was freed, the
  // pendant restarts briefly and what it recorded meanwhile should not wait a whole interval.
  // While a check is running, it applies when that check finishes.
  soon(ms=FREEING_RETRY_MS){if(this.running){this.wantSoon=ms;return;}if(this.timer!==null&&this.nextCheck&&Date.parse(this.nextCheck)-this.now()<=ms)return;this.schedule(Math.min(ms,cadence(this.context().settings)));}
  resume(){this.paused=false;this.clearBackoff();this.schedule(3000);}
  suspend(){this.suspended=true;this.invalidate();this.schedule();}
  wake(){this.suspended=false;this.schedule(3000);}
  stop(){this.stopped=true;this.schedule();}
}
module.exports={BUSY_RETRY_MS,FREEING_RETRY_MS,MINUTE,FORCE_RECHECK,MIN_SYNC_MINUTES,MAX_SYNC_MINUTES,DEFAULT_SYNC_MINUTES,validSyncMinutes,upgradeSyncDefault,cadence,backoff,fingerprint,blocked,Polling};
