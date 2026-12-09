'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {Polling,MINUTE,FORCE_RECHECK,cadence,backoff,fingerprint,blocked,upgradeSyncDefault}=require('../electron/polling.cjs');
function context(extra={}){return {settings:{autoSync:true,autoSyncMinutes:2,autoConnect:true,preferredDevice:{address:'PRIVATE',validated:true}},ready:true,busy:false,capture:false,inference:false,playback:false,setup:false,connected:true,...extra};}
function harness(check=async()=>({checked:true,kind:'unchanged'})) {let clock=1000000,ctx=context(),timers=new Map(),next=0,unrefs=0;const poll=new Polling({context:()=>ctx,check,now:()=>clock,setTimer:(fn,delay)=>{const key=++next;const timer={key,fn,delay,unref(){unrefs++;}};timers.set(timer,timer);return timer;},clearTimer:t=>timers.delete(t)});return {poll,timers,advance(ms){clock+=ms;},set(value){ctx=context(value);},unrefs:()=>unrefs};}
const storage={oldest:10,newest:11,currentSession:7,freePages:10,totalPages:100};
test('only validated preferred pendant and explicit native capabilities may poll; opt-out and manual disconnect prevail',()=>{
 assert.equal(blocked(context()),'');assert.ok(blocked(context({settings:{preferredDevice:{address:'PRIVATE'}}})));
 for(const value of [{ready:false},{busy:true},{capture:true},{inference:true},{playback:true},{setup:true},{disconnectedByUser:true},{stopped:true},{suspended:true},{settings:{autoSync:false}},{connected:false,settings:{...context().settings,autoConnect:false}}])assert.ok(blocked(context(value)));
 assert.ok(blocked(context(),true));assert.equal(blocked(context({connected:false})), '');
});
test('cadence validates 2/5/10 minutes and defaults to 2; capped retries are 2/4/8/16/30',()=>{
 assert.equal(cadence({}),15*MINUTE);for(const bad of [0,1,1441,2.5,'5',null,-10])assert.equal(cadence({autoSyncMinutes:bad}),15*MINUTE);for(const minutes of [2,3,5,10,15,30,60,90,1440])assert.equal(cadence({autoSyncMinutes:minutes}),minutes*MINUTE);
 assert.deepEqual([1,2,3,4,5,6,99].map(backoff),[2,4,8,16,30,30,30].map(x=>x*MINUTE));
});
test('fresh fingerprint covers zero values, all page fields and preferred/connection scope, never LED',()=>{
 const base=fingerprint(storage,'preferred:epoch1');assert.ok(base);assert.equal(fingerprint({...storage,ledBrightness:2},'preferred:epoch1'),base);
 for(const key of Object.keys(storage))assert.notEqual(fingerprint({...storage,[key]:storage[key]+1},'preferred:epoch1'),base);
 assert.notEqual(fingerprint(storage,'preferred:epoch2'),base);assert.notEqual(fingerprint(storage,'other:epoch1'),base);assert.equal(fingerprint(storage,null),null);assert.equal(fingerprint({...storage,newest:undefined},'scope'),null);
 assert.ok(fingerprint({oldest:0,newest:0,currentSession:0,freePages:100,totalPages:100},'scope'));
});
test('only completed snapshot can skip; cache is per connection and forces recheck after 15 minutes',()=>{
 const h=harness(),value=fingerprint(storage,'scope');assert.equal(h.poll.canSkip(value),false);h.poll.complete(value);assert.equal(h.poll.canSkip(value),true);h.advance(FORCE_RECHECK);assert.equal(h.poll.canSkip(value),false);h.poll.complete(value);h.poll.failed();assert.equal(h.poll.canSkip(value),false);h.poll.complete(value);h.poll.invalidate();assert.equal(h.poll.canSkip(value),false);
});
test('failed partial copy increments bounded backoff, successful complete clears it; Sync now clears only backoff',()=>{
 const h=harness();for(const expected of [2,4,8,16,30,30]){h.poll.failed();assert.equal(h.poll.retryAt-(1000000),expected*MINUTE);}h.poll.pause();h.poll.clearBackoff();assert.equal(h.poll.failures,0);assert.equal(h.poll.paused,true);h.poll.resume();assert.equal(h.poll.paused,false);h.poll.failed();h.poll.complete('scope');assert.equal(h.poll.retryAt,0);assert.ok(h.poll.lastSuccessful);
});
test('Stop is session-only pause; toggled resume clears backoff and schedules initial idle check',()=>{
 const h=harness();h.poll.schedule();assert.equal(h.timers.size,1);assert.equal(h.unrefs(),1);h.poll.pause();assert.equal(h.timers.size,0);assert.equal(h.poll.snapshot().nextCheck,null);h.poll.resume();assert.equal([...h.timers.values()][0].delay,3000);assert.equal(h.poll.snapshot().paused,false);
});
test('suspend and quit clear native unreferenced timers; wake schedules check but never overrides Stop',()=>{
 const h=harness();h.poll.schedule();h.poll.suspend();assert.equal(h.timers.size,0);h.poll.wake();assert.equal(h.timers.size,1);h.poll.pause();h.poll.suspend();h.poll.wake();assert.equal(h.timers.size,0);h.poll.stop();h.poll.resume();assert.equal(h.timers.size,0);
});
test('pending check is non-reentrant and activity guards skip without starting a batch',async()=>{
 let finish,count=0;const h=harness(()=>{count++;return new Promise(resolve=>finish=resolve);});const running=h.poll.tick();assert.equal(h.poll.running,true);assert.equal(await h.poll.tick(),false);assert.equal(count,1);finish({checked:true,kind:'started'});await running;assert.equal(h.poll.running,false);assert.ok(h.poll.lastChecked);
 for(const guard of ['busy','capture','inference','playback','setup']){h.set({[guard]:true});assert.equal(await h.poll.tick(),false);assert.equal(count,1);}
});
test('quiet absence does not back off; check errors do; opt-out clears scheduling',async()=>{
 const h=harness(async()=>({kind:'absent'}));await h.poll.tick();assert.equal(h.poll.failures,0);assert.match(h.poll.snapshot().status,/not nearby/);h.poll.check=async()=>{throw Error('private adapter error');};await h.poll.tick();assert.equal(h.poll.failures,1);assert.doesNotMatch(h.poll.snapshot().status,/private/);h.set({settings:{autoSync:false}});h.poll.schedule();assert.equal(h.timers.size,0);assert.equal(h.poll.snapshot().enabled,false);
});

test('safe typed check failure reaches snapshot with reason/action/counters; success clears the active diagnosis',async()=>{
 const h=harness(async()=>({kind:'error',failure:{phase:'status',category:'status_invalid',diagnostics:{mode:'stored',missingPages:2,address:'PRIVATE',payload:'PRIVATE'}}}));
 await h.poll.tick();const state=h.poll.snapshot();assert.equal(state.lastFailure.phase,'status');assert.equal(state.lastFailure.category,'status_invalid');assert.equal(state.lastFailure.diagnostics.missingPages,2);assert.match(state.status,/capacity report/);assert.match(state.status,/not validated; refresh capacity/,"the action after the semicolon continues the sentence in lower case");assert.ok(state.status.length<500);assert.doesNotMatch(JSON.stringify(state),/PRIVATE/);
 state.lastFailure.diagnostics.missingPages=999;assert.equal(h.poll.snapshot().lastFailure.diagnostics.missingPages,2);
 h.poll.complete('scope');assert.equal(h.poll.snapshot().lastFailure,null);assert.equal(h.poll.failures,0);
});
test('thrown check failure is classified but never echoed, including private paths and huge messages',async()=>{
 const h=harness(async()=>{throw Error('get device status timed out. PRIVATE_ADDRESS /private/audio.wav '+ 'PRIVATE'.repeat(5000));});await h.poll.tick();assert.equal(h.poll.snapshot().lastFailure.category,'timeout');assert.doesNotMatch(JSON.stringify(h.poll.snapshot()),/PRIVATE|\/private|audio.wav/);assert.ok(h.poll.snapshot().status.length<500);
});
test('asynchronous native failure is not overwritten or counted twice by awaiting automatic check',async()=>{
 const h=harness();h.poll.check=async()=>{h.poll.failed({phase:'source_validation',category:'source_auth_failed',seconds:301,complete:false});return {kind:'started',checked:true};};
 await h.poll.tick();assert.equal(h.poll.failures,1);assert.equal(h.poll.lastFailure.category,'source_auth_failed');assert.match(h.poll.snapshot().status,/source integrity/);assert.doesNotMatch(h.poll.snapshot().status,/Copying stored/);
 for(let n=0;n<5;n++){h.poll.clearBackoff();h.poll.check=async()=>{h.poll.failed({category:'source_auth_failed'});throw Error('PRIVATE_GENERIC');};const epoch=h.poll.outcomeEpoch;await h.poll.tick();assert.equal(h.poll.outcomeEpoch,epoch+1);assert.equal(h.poll.lastFailure.category,'source_auth_failed');}
 assert.equal(h.poll.failures,1); // Explicit retry cleared each prior delay/count.
 h.poll.failures=5;h.poll.retryAt=0;const epoch=h.poll.outcomeEpoch;await h.poll.tick();assert.equal(h.poll.failures,5);assert.equal(h.poll.outcomeEpoch,epoch+1);
});
test('quiet absence after a past adapter failure resumes cadence without an error retry loop',async()=>{
 const h=harness();h.poll.failed({phase:'scan',category:'native_error'});h.advance(2*MINUTE);h.poll.check=async()=>({kind:'absent'});await h.poll.tick();assert.equal(h.poll.failures,0);assert.equal(h.poll.retryAt,0);assert.match(h.poll.snapshot().status,/not nearby/);assert.doesNotMatch(h.poll.snapshot().status,/Retry backoff/);assert.equal(h.poll.lastSuccessful,null);assert.equal([...h.timers.values()][0].delay,2*MINUTE);
});
test('an already classified not_release_eligible failure keeps its category when Polling.failed classifies it again',()=>{
 const {copyFailure}=require('../electron/refinements.cjs');
 const first=copyFailure({mode:'stored',pages:10,releaseEligible:false,transportLossPages:3,stopReason:'idle',finalizedParts:2,failureReason:{phase:'snapshot_verify',category:'fragment_gap',partIndex:1}},'copy');
 assert.equal(first.category,'not_release_eligible');assert.equal(first.diagnostics.releaseEligible,false);assert.equal(first.diagnostics.transportLossPages,3);
 const h=harness();h.poll.failed(first);assert.equal(h.poll.lastFailure.category,'not_release_eligible');assert.doesNotMatch(h.poll.lastFailure.action,/retry with Sync now/);
 h.poll.failed({...first,diagnostics:{...first.diagnostics,releaseEligible:undefined}});assert.equal(h.poll.lastFailure.category,'not_release_eligible');
 h.poll.failed({diagnostics:{releaseEligible:'no',transportLossPages:-1,failureReason:{phase:'snapshot_verify',category:'fragment_gap'}}});assert.equal(h.poll.lastFailure.category,'packet_gaps');assert.equal(h.poll.lastFailure.diagnostics.releaseEligible,undefined);assert.equal(h.poll.lastFailure.diagnostics.transportLossPages,undefined);
});
test('a short stored copy reads as one sentence: the action after the semicolon is not capitalized',()=>{
 const h=harness();h.poll.failed({mode:'stored',pages:7108,rangePages:7452,missingPages:344,parserErrors:3,stopReason:'idle',finalizedParts:3,complete:false});
 assert.equal(h.poll.lastFailure.category,'partial_copy');
 assert.match(h.poll.summary,/^Copied 7,108 of 7,452 stored pages; 344 were not received; they are retried automatically on the next sync; nothing on the pendant was deleted\. /);
 assert.equal(h.poll.lastFailure.action,'They are retried automatically on the next sync; nothing on the pendant was deleted','the action itself is unchanged for other uses');
});
test('every page received but some encrypted: the sync status says so honestly, once',()=>{
 const h=harness();h.poll.failed({mode:'stored',pages:7438,rangePages:7579,missingPages:0,unreadablePages:141,unsupportedPages:141,missingAfterLastPage:0,stopReason:'received',finalizedParts:25,complete:false,failureReason:{phase:'transfer',category:'incomplete',partIndex:25}});
 assert.equal(h.poll.lastFailure.category,'unreadable_pages');
 assert.equal(h.poll.summary,'All 7,579 stored pages were received; 141 pages hold no playable audio. Their exact bytes are kept on this PC; nothing on the pendant was deleted');
 assert.doesNotMatch(h.poll.summary,/not received/);
});
test('a short copy with encrypted pages says nothing was deleted exactly once',()=>{
 const h=harness();h.poll.failed({mode:'stored',pages:98,rangePages:100,missingPages:1,unreadablePages:1,unsupportedPages:1,missingAfterLastPage:1,stopReason:'idle',finalizedParts:3,complete:false,gaps:0,parserErrors:0,queueOverflows:0});
 assert.equal(h.poll.lastFailure.category,'partial_copy');
 assert.equal(h.poll.summary,'Copied 98 of 100 stored pages; 1 was not received; 1 page holds no playable audio; pages not received are retried automatically on the next sync. Pages without audio are kept on this PC; nothing on the pendant was deleted');
 assert.equal((h.poll.summary.match(/deleted/g)||[]).length,1);
});

test('the sync baseline is 15 minutes: the old 2-minute default moves once, an interval picked later is kept',()=>{
 const old={autoSyncMinutes:2};assert.equal(upgradeSyncDefault(old),true);assert.equal(old.autoSyncMinutes,15);
 old.autoSyncMinutes=2;assert.equal(upgradeSyncDefault(old),false,'picked 2 again after the move: kept');assert.equal(old.autoSyncMinutes,2);
 const chosen={autoSyncMinutes:30};upgradeSyncDefault(chosen);assert.equal(chosen.autoSyncMinutes,30,'a non-default choice is never changed');
 const fresh={};upgradeSyncDefault(fresh);assert.equal(fresh.autoSyncMinutes,15);
});

test('a check that comes due while the app is briefly busy is retried in 30 s, not a whole interval later',async()=>{
 const {MINUTE:M,BUSY_RETRY_MS}=require('../electron/polling.cjs');
 let ctx=context({settings:{...context().settings,autoSyncMinutes:15},busy:true}),delays=[],checks=0;
 const poll=new Polling({context:()=>ctx,check:async()=>{checks++;return {checked:true,kind:'unchanged'};},now:()=>0,setTimer:(fn,delay)=>{delays.push(delay);return {fn,unref(){}};},clearTimer(){}});
 assert.equal(await poll.tick(),false);assert.equal(delays.at(-1),BUSY_RETRY_MS,'busy: soon');assert.equal(checks,0);
 for(const transient of [{capture:true},{inference:true},{playback:true},{setup:true},{ready:false}]){ctx=context({settings:ctx.settings,...transient});await poll.tick();assert.equal(delays.at(-1),BUSY_RETRY_MS,JSON.stringify(transient));}
 ctx=context({settings:ctx.settings,disconnectedByUser:true});await poll.tick();assert.equal(delays.at(-1),15*M,'a manual disconnect keeps the interval');
 ctx=context({settings:{...ctx.settings,autoSyncMinutes:2},busy:true});await poll.tick();assert.equal(delays.at(-1),BUSY_RETRY_MS,'never later than the interval itself');
 ctx=context({settings:ctx.settings});assert.equal(await poll.tick(),true);assert.equal(checks,1);
});

test('while pendant space is being freed the next check comes in a minute, then the interval resumes',async()=>{
 const {MINUTE:M,FREEING_RETRY_MS}=require('../electron/polling.cjs');
 const ctx=context({settings:{...context().settings,autoSyncMinutes:15}}),delays=[];let kind='freeing';
 const poll=new Polling({context:()=>ctx,check:async()=>({checked:true,kind}),now:()=>0,setTimer:(fn,delay)=>{delays.push(delay);return {fn,unref(){}};},clearTimer(){}});
 await poll.tick();assert.equal(delays.at(-1),FREEING_RETRY_MS);
 kind='unchanged';await poll.tick();assert.equal(delays.at(-1),15*M);
});

test('after pendant space is freed the next check comes in a minute, also when asked during a running check',async()=>{
 const {MINUTE:M,FREEING_RETRY_MS}=require('../electron/polling.cjs');
 let ctx=context({settings:{...context().settings,autoSyncMinutes:15}}),delays=[],release;
 const poll=new Polling({context:()=>ctx,check:()=>new Promise(r=>{release=r;}),now:()=>0,setTimer:(fn,delay)=>{delays.push(delay);return {fn,unref(){}};},clearTimer(){}});
 poll.soon();assert.equal(delays.at(-1),FREEING_RETRY_MS,'idle: scheduled at once');
 const tick=poll.tick();await Promise.resolve();assert.equal(poll.running,true);
 const before=delays.length;poll.soon();assert.equal(delays.length,before,'a running check is not rescheduled under it');
 release({checked:true,kind:'started'});await tick;assert.equal(delays.at(-1),FREEING_RETRY_MS,'applied when the check finishes');
 release=null;const next=poll.tick();await Promise.resolve();release({checked:true,kind:'unchanged'});await next;assert.equal(delays.at(-1),15*M,'then the interval resumes');
 ctx=context({settings:{...ctx.settings,autoSyncMinutes:2}});poll.soon(10*M);assert.equal(delays.at(-1),2*M,'never later than the interval');
});
