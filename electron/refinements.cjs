'use strict';
const {id}=require('./core.cjs');
const {safeCaptureRecord,safeBluetoothRecord}=require('./bluetooth.cjs');
const {recordedTimes}=require('./conversations.cjs');

function preferredDevice(settings){
  const value=settings?.preferredDevice;
  if(!value||value.validated!==true||typeof value.address!=='string'||!value.address.trim()||value.address.length>200)return null;
  return {address:value.address,name:typeof value.name==='string'?value.name.slice(0,200):'Limitless Pendant',validated:true};
}
function preferenceStatus(settings){return preferredDevice(settings)?'validated':settings?.preferredDevice===undefined?'missing':'invalid';}
function validatedPreferredConnection(result,address,diagnostic){
  const record=safeBluetoothRecord(diagnostic);
  return !!result&&typeof address==='string'&&!!address.trim()&&address.length<=200&&result.address===address&&record?.phase==='complete'&&record.category==='connected';
}
function rememberPreferred(settings,result,address,diagnostic){
  if(!validatedPreferredConnection(result,address,diagnostic))return false;
  settings.preferredDevice={address,name:typeof result.name==='string'?result.name.slice(0,200):'Limitless Pendant',validated:true};
  if(settings.autoConnect===undefined)settings.autoConnect=true;
  return true;
}
// Diagnostics have their own closed vocabulary. Never echo a native message,
// address, source identity/hash, session ID, path, packet, or audio data.
const NATIVE_PHASES=new Set(['notification_journal','notification_parse','page_parse','opus_decode','rotation_budget','audio_finalize','audio_publish','wav_verify','source_verify','page_authenticate','index_save','part_begin','snapshot_verify','transfer','unknown']);
const NATIVE_CATEGORIES=new Set(['storage','protocol','audio','source_custody','source_wav_mismatch','index','safety_bound','queue_overflow','fragment_gap','disconnect','idle','incomplete','unknown']);
const COPY_PHASES=new Set(['scan','connect','status','start_copy','receiving','copy','rollover','finalizing','source_validation','snapshot_validation','stop_copy','runtime','check','complete',...NATIVE_PHASES]);
const COPY_FAILURES={
  not_release_eligible:['All stored pages are saved, but some only in earlier copies that lost Bluetooth fragments','Your audio is safe. Freeing pendant space stays blocked for those pages; retrying will not change it'],
  partial_copy:['Most stored pages were copied; a few were not received','They are retried automatically on the next sync; nothing on the pendant was deleted'],
  timeout:['The Bluetooth/copy request timed out','Keep the pendant nearby; check the adapter, then use Sync now'],
  status_timeout:['The pendant capacity check timed out','Keep the pendant nearby, then refresh capacity or use Sync now'],
  status_invalid:['The pendant capacity report was not validated','Refresh capacity before retrying; unknown capacity is not empty'],
  access_denied:['Bluetooth or protected storage access was denied','Check Windows Bluetooth and local storage permissions, then retry'],
  device_lost:['Bluetooth disconnected during the copy/check','Keep the pendant nearby and connected, then use Sync now'],
  missing_pages:['Some requested stored pages were not received','Keep the pendant nearby and retry with Sync now'],
  // Every page arrived, but some carry no playable audio (status logs, encrypted or damaged pages): not a transfer loss, never a complete copy.
  unreadable_pages:['Every stored page was received, but some hold no playable audio','Their exact bytes are kept on this PC; nothing on the pendant was deleted'],
  unsupported_pages:['Some stored pages use an unsupported format','Retain the evidence and copy safe sync diagnostics for support'],
  packet_gaps:['Bluetooth packet gaps prevented a complete copy','Keep the pendant nearby and retry with Sync now'],
  parser_error:['Stored packet parsing failed','Retry once; if repeated, copy safe sync diagnostics for support'],
  queue_overflow:['The local transfer queue overflowed during verification','Retry with other desktop work stopped; copy safe sync diagnostics if repeated'],
  decode_error:['Some stored audio could not be decoded','Retain the evidence and copy safe sync diagnostics for support'],
  source_auth_failed:['Saved audio exists but source integrity was not verified','Retain the evidence and copy safe sync diagnostics; do not free pendant space'],
  wav_validation_failed:['Saved audio validation failed','Retain the evidence and copy safe sync diagnostics; do not free pendant space'],
  part_rollover_failed:['The next stored audio part could not be finalized','Check free local disk space and copy safe sync diagnostics before retrying'],
  snapshot_validation_failed:['Full stored snapshot integrity was not verified','Retain the evidence and copy safe sync diagnostics; do not free pendant space'],
  idle_timeout:['Stored copying stopped before all pages were received','Keep the pendant nearby and retry with Sync now'],
  batch_disable_failed:['Stored transfer stop was not confirmed','Reconnect and refresh capacity before retrying'],
  storage_error:['Protected local copy storage could not be verified','Check free local disk space and permissions; retain existing evidence'],
  no_audio:['No playable stored audio was verified','Retain the evidence and copy safe sync diagnostics before retrying'],
  validation_failed:['The preferred Bluetooth connection was not service-validated','Connect the saved pendant manually; no new preference was saved'],
  incomplete:['The stored copy did not finish verification','Keep the pendant nearby and retry; copy safe sync diagnostics if repeated'],
  native_error:['The Bluetooth/copy check could not finish','Check Bluetooth, then retry with Sync now or copy safe sync diagnostics']
};
const COPY_CATEGORIES=new Set([...Object.keys(COPY_FAILURES),'complete','empty','unchanged','starting']);
// 'received': every page arrived but some are unplayable. It never means covered/complete.
const STOP_REASONS=new Set(['covered','received','empty','idle','user','disconnect','limit','capture_error','status_error','shutdown','suspend']);
function safeNativeFailure(value){
  if(!value||!NATIVE_PHASES.has(value.phase)||!NATIVE_CATEGORIES.has(value.category))return null;
  const result={phase:value.phase,category:value.category};
  if(Number.isInteger(value.partIndex)&&value.partIndex>=1&&value.partIndex<=1000000)result.partIndex=value.partIndex;
  return result;
}
function safeCopyDiagnostics(value){
  if(!value||typeof value!=='object')return null;
  const result={...(safeCaptureRecord(value)||{})};
  for(const field of ['queueOverflows','queueHighWater','verificationMs','transportLossPages'])if(Number.isInteger(value[field])&&value[field]>=0&&value[field]<=2147483647)result[field]=value[field];
  const failureReason=safeNativeFailure(value.failureReason);if(failureReason)result.failureReason=failureReason;
  if(COPY_PHASES.has(value.phase))result.phase=value.phase;
  if(COPY_CATEGORIES.has(value.category))result.category=value.category;
  for(const field of ['complete','interrupted','partial','empty','unchanged','started','batchDisabled','releaseEligible','encryptionEnrolled'])if(typeof value[field]==='boolean')result[field]=value[field];
  if(STOP_REASONS.has(value.stopReason||value.reason))result.stopReason=value.stopReason||value.reason;
  if(Array.isArray(value.parts)&&value.parts.length<=1000000)result.finalizedParts=value.parts.length;
  else if(Number.isInteger(value.finalizedParts)&&value.finalizedParts>=0&&value.finalizedParts<=1000000)result.finalizedParts=value.finalizedParts;
  return Object.keys(result).length?result:null;
}
function copyFailure(value,phase='check'){
  const diagnostics=safeCopyDiagnostics(value?.diagnostics||value);
  const native=diagnostics?.failureReason;
  const safePhase=native&&native.phase!=='unknown'?native.phase:COPY_PHASES.has(value?.phase)?value.phase:COPY_PHASES.has(phase)?phase:'check';
  const nativeCategory={storage:'storage_error',protocol:'parser_error',audio:safePhase==='audio_finalize'?'wav_validation_failed':'decode_error',source_custody:'source_auth_failed',source_wav_mismatch:safePhase==='wav_verify'?'wav_validation_failed':'source_auth_failed',index:'storage_error',safety_bound:'part_rollover_failed',queue_overflow:'queue_overflow',fragment_gap:'packet_gaps',disconnect:'device_lost'}[native?.category];
  let category=nativeCategory||(Object.hasOwn(COPY_FAILURES,value?.category||'')?value.category:Object.hasOwn(COPY_FAILURES,diagnostics?.category||'')?diagnostics.category:'');
  // Compatibility with existing worker messages: classify only, never include
  // any substring in UI/clipboard. New native phase/category fields take priority.
  const message=[value?.message,value?.cause,value?.error,value?.warning].filter(v=>typeof v==='string').map(v=>v.slice(0,2000)).join(' ');
  if(!category){
    if(/source.*(?:authenticat|integrity|custody|incomplete)|custody\/integrity|independent.*authenticat/i.test(message))category='source_auth_failed';
    else if(/part.count|(?:roll|next).*part|part.*roll/i.test(message))category='part_rollover_failed';
    else if(/timed out|timeout/i.test(message))category=safePhase==='status'?'status_timeout':'timeout';
    else if(/access.denied|permission|EACCES|EPERM/i.test(message))category='access_denied';
    else if(/disconnect|connection lost|not connected/i.test(message)||diagnostics?.stopReason==='disconnect')category='device_lost';
    else if(/capacity|validated (?:status )?snapshot|status.*invalid/i.test(message))category='status_invalid';
    else if(/not.*validat|service.*validat/i.test(message))category='validation_failed';
    else if(diagnostics?.unsupportedPages>0)category='unsupported_pages';
    else if(diagnostics?.decodeErrors>0)category='decode_error';
    else if(diagnostics?.queueOverflows>0)category='queue_overflow';
    else if(diagnostics?.parserErrors>0)category='parser_error';
    else if(diagnostics?.gaps>0)category='packet_gaps';
    else if(diagnostics?.missingPages>0)category='missing_pages';
    else if(diagnostics?.batchDisabled===false)category='batch_disable_failed';
    else if(diagnostics?.stopReason==='idle'||native?.category==='idle')category='idle_timeout';
    else if(/no (?:playable|decodable|verified playable).*audio/i.test(message))category='no_audio';
    else if(/protected storage|StorageError|disk space|(?:WAV|WAVE).*(?:validation|authenticat|invalid)|(?:invalid|validat).*?(?:WAV|WAVE)/i.test(message))category='storage_error';
    else category=diagnostics?.complete===false||diagnostics?.coverageVerified===false?'incomplete':'native_error';
  }
  // A transfer that ran until the pendant went quiet and saved verified parts
  // is mostly a success: early fragment/parser losses only mean a few pages
  // are fetched again next time, so do not headline it as a parsing failure.
  // Every page is held, but some only by copies the strict release proof rejects.
  // Idempotent: a second pass (Polling.failed re-classifying an already safe
  // failure) sees releaseEligible in the kept diagnostics or the prior category.
  if(value?.releaseEligible===false||diagnostics?.releaseEligible===false||value?.category==='not_release_eligible')category='not_release_eligible';
  // Workers that report unreadablePages count received-but-unplayable pages apart
  // from pages not received (older results folded them into missingPages).
  const unreadable=Number.isSafeInteger(diagnostics?.unreadablePages)?diagnostics.unreadablePages:null;
  const range=Number.isSafeInteger(diagnostics?.rangePages)&&diagnostics.rangePages>0?diagnostics.rangePages:0;
  const soft=['parser_error','packet_gaps','queue_overflow','missing_pages','incomplete','unsupported_pages','idle_timeout'];
  // Transport losses (fragment gaps, parser errors, queue overflows) can hit
  // out-of-range or non-page messages while every in-range page still arrives:
  // such a run is never described as a clean receipt and keeps its retry advice.
  const transportLoss=['gaps','parserErrors','queueOverflows'].some(field=>diagnostics?.[field]>0);
  if(category==='not_release_eligible'){}
  else if(unreadable>0&&range&&diagnostics.missingPages===0&&!transportLoss&&['missing_pages','incomplete','unsupported_pages','idle_timeout'].includes(category))category='unreadable_pages';
  else if([...soft.slice(0,5),...(unreadable===null?[]:['unsupported_pages'])].includes(category)&&diagnostics?.stopReason==='idle'&&diagnostics?.finalizedParts>0&&diagnostics?.pages>0)category='partial_copy';
  let [reason,action]=COPY_FAILURES[category];
  const count=n=>n.toLocaleString('en-US');
  const unreadableClause=unreadable>0?'; '+unreadableKinds(unreadable,diagnostics):'';
  if(category==='unreadable_pages'&&range)reason=range===1?`The 1 stored page was received${unreadableClause}`:`All ${count(range)} stored pages were received${unreadableClause}`;
  else if(category==='partial_copy'&&range){
    const missing=Math.max(0,diagnostics.missingPages||0);
    reason=`Copied ${count(diagnostics.pages)} of ${count(range)} stored pages`+(missing>0||unreadable===null?`; ${count(missing)} ${missing===1&&unreadable!==null?'was':'were'} not received`:'')+unreadableClause;
    // One retention/deletion statement; Polling.failed adds none after it.
    if(unreadable>0)action='Pages not received are retried automatically on the next sync. Pages without audio are kept on this PC; nothing on the pendant was deleted';
  }
  else if(unreadable>0&&soft.includes(category))reason+='; '+unreadableKinds(unreadable,diagnostics,true);
  return {phase:safePhase,category,reason,action,diagnostics};
}
// Describe received-but-unplayable pages by what they are. Status-log pages hold
// no recording at all (firmware logs, battery/CPU/runtime status, session
// markers); encrypted pages hold audio that no key on this PC can unlock (a key
// the Limitless app enrolled, or this PC's own opt-in key when its key file is
// unreadable or was never restored). When the worker reports encryptionEnrolled
// (this PC has saved a pendant key), the message points to restoring it.
// Older workers send only the total. Workers that report telemetryPages hold
// status-log pages byte-for-byte and count them as copied, so they are never
// among the unplayable pages and are not mentioned (even if a stale
// statusOnlyPages from an earlier report was merged in).
function unreadableKinds(total,d,stored=false){
  const count=n=>n.toLocaleString('en-US'),pages=n=>`${count(n)}${stored?' stored':''} ${n===1?'page':'pages'}`;
  const known=k=>Number.isSafeInteger(d?.[k])&&d[k]>=0?d[k]:null;
  const statusCopied=known('telemetryPages')!==null;
  const statusOnly=statusCopied?0:known('statusOnlyPages'),encrypted=known('encryptedPages');
  if(statusOnly===null&&encrypted===null)return `${pages(total)} ${total===1?'holds':'hold'} no playable audio`;
  const damaged=Math.max(0,total-(statusOnly||0)-(encrypted||0)),parts=[];
  if(statusOnly)parts.push(`${pages(statusOnly)} ${statusOnly===1?'holds':'hold'} only pendant status logs (no audio)`);
  if(encrypted)parts.push(`${pages(encrypted)} ${encrypted===1?'holds':'hold'} encrypted audio that no key on this PC can unlock`+(d?.encryptionEnrolled===true?' (restore your recovery key in Settings to read it)':''));
  if(damaged)parts.push(`${pages(damaged)} could not be read`);
  return parts.join('; ');
}
function partRecord(value){
  if(!value||typeof value!=='object')return null;
  try{id(value.sessionId);}catch{return null;}
  if(!Number.isInteger(value.partIndex)||value.partIndex<1||value.partIndex>1000000||value.audioFormat!=='wav'||!Number.isFinite(value.duration)||value.duration<=0||!Number.isSafeInteger(value.bytes)||value.bytes<=44)return null;
  const record={sessionId:value.sessionId,partIndex:value.partIndex,duration:value.duration,bytes:value.bytes,audioFormat:'wav',frames:Number.isSafeInteger(value.frames)&&value.frames>=0?value.frames:0,gaps:Number.isSafeInteger(value.gaps)&&value.gaps>=0?value.gaps:0};
  // Losses the worker placed inside this part (unreadable/mismatched pages, unparsable messages); absent from older workers.
  if(Number.isSafeInteger(value.unsupported)&&value.unsupported>=0)record.unsupported=value.unsupported;
  // Snapshot pages never received whose index lies inside this part's received page span (final run result only).
  if(Number.isSafeInteger(value.missingInside)&&value.missingInside>=0)record.missingInside=value.missingInside;
  const times=recordedTimes(value);
  return times?{...record,...times}:record;
}
// A stored part can be complete while the sync run that copied it was not (pages
// later in the range were not received, or release proof was refused): the part
// is ready, keeps syncComplete=false (no release, no "verified copy"), and its
// warning explains the run's coverage. partComplete records that this was
// checked; any later damage (markInterrupted) clears it.
function ownAudioComplete(s,hasAudio){
  return s.source==='pendant'&&s.captureMode==='stored'&&!s.captureInterrupted&&!s.evidenceOnly&&!s.groupEvidence&&s.audioFormat==='wav'&&s.duration>0&&s.bytes>44&&!(s.gaps>0)&&!s.audioValidationError&&!s.error&&hasAudio(s.id);
}
// The worker counts unreadable/unsupported/conflicting pages, unparsable stored
// messages and decode errors only for the whole run, never per part, so any of
// them could lie inside any part: then no part of the run is known to be whole.
// Unknown counts (a result without them) are treated the same way.
function runLossesOutsideParts(report){return Number.isInteger(report?.unsupportedPages)&&report.unsupportedPages===0&&!(report.parserErrors>0)&&!(report.decodeErrors>0);}
// A worker that reports per-part losses (part.unsupported) places them exactly:
// encrypted or audio-free pages count for the run but are not holes in any part's
// audio, and stream parser errors already arrive as that part's gaps. Decode
// errors stay run-wide. Without the per-part count, fall back to the run check.
function partLossFree(item,report){
  if(item?.partMissing>0)return false;
  if(!Number.isSafeInteger(item?.partUnsupported))return runLossesOutsideParts(report);
  return item.partUnsupported===0&&!(report?.decodeErrors>0);
}
function markCoverageShortfall(s,reason){
  s.captureInterrupted=false;s.partComplete=true;s.syncComplete=false;
  s.captureWarning=`${reason}. This part's own audio is complete and playable; the sync run as a whole is not complete, so pendant recordings were not deleted.`;
  if(s.status==='interrupted')s.status='ready';
}
// Parts saved before partComplete existed were marked interrupted for the run's
// shortfall alone. Only the warning that proves every page was received (held,
// but release-ineligible) is restored; a saved short-run warning ("Copied N of M
// ...") does not say whether the lost pages were inside the part, so it stays.
const RUN_SHORTFALL=/^(All stored pages are saved, but some only in earlier copies that lost Bluetooth fragments)\. Saved audio may be incomplete; pendant recordings were not deleted\.$/;
function migrateIntegrity(s,hasAudio=()=>false){
  if(s.source!=='pendant')return;
  const legacyWarning=typeof s.error==='string'&&/interrupt|incomplete|partial|gaps|recovery|journal|no (?:playable|decodable).*audio|no playable.*copy/i.test(s.error);
  if(legacyWarning){s.captureWarning=s.captureWarning||s.error;s.error='';}
  if(!legacyWarning&&s.captureInterrupted&&RUN_SHORTFALL.test(s.captureWarning||'')&&ownAudioComplete({...s,captureInterrupted:false},hasAudio)){markCoverageShortfall(s,RUN_SHORTFALL.exec(s.captureWarning)[1]);return;}
  if(s.partComplete===true&&!s.captureInterrupted&&!legacyWarning)return;
  if(s.captureInterrupted||s.status==='interrupted'||s.syncComplete===false||legacyWarning)s.captureInterrupted=true;
  if(s.captureInterrupted&&!s.captureWarning)s.captureWarning='Capture was interrupted. Available audio may be incomplete; pendant recordings were not deleted.';
}
function integrityStatus(s){return s.captureInterrupted||(s.syncComplete===false&&s.partComplete!==true)?'interrupted':'ready';}
function markInterrupted(s,message){
  s.captureInterrupted=true;delete s.partComplete;
  s.captureWarning=message||'Capture verification did not finish. Encrypted evidence was retained; pendant recordings were not deleted.';
  if(s.captureMode==='stored')s.syncComplete=false;
  if(s.status!=='transcribing')s.status='interrupted';
}
function repairAudioMetadata(s,result){
  if(!result||result.sessionId!==s.id||result.audioFormat!=='wav'||!Number.isFinite(result.duration)||result.duration<=0||!Number.isSafeInteger(result.bytes)||result.bytes<=44)return false;
  Object.assign(s,{duration:result.duration,bytes:result.bytes,audioFormat:'wav',audioValidationError:''});
  // This proves the local derivative only, never source coverage or sync completion.
  if(/no (?:playable|decodable|saved).*audio|no playable.*copy|no audio.*(?:saved|created)/i.test(s.captureWarning||'')){
    s.captureWarning='Authenticated playable audio is available locally. Capture verification did not complete; the recording may be incomplete.';
    s.captureInterrupted=true;
    if(s.captureMode==='stored')s.syncComplete=false;
  }
  if(/no (?:playable|decodable|saved).*audio|no audio.*saved/i.test(s.error||'')){
    markInterrupted(s,'Authenticated playable audio is available locally. Capture verification did not complete; the recording may be incomplete.');s.error='';
  }
  if(s.status!=='recording'&&s.status!=='transcribing'&&s.status!=='error')s.status=integrityStatus(s);
  s.audioMetadataVerifiedAt=new Date().toISOString();
  return true;
}
function missingInsideWarning(n){return `${n.toLocaleString('en-US')} stored ${n===1?'page':'pages'} inside this part ${n===1?'was':'were'} not received, so its audio has gaps. Pendant recordings were not deleted.`;}
function needsAudioInspection(s){return s.source==='pendant'&&(!(s.duration>0)||!(s.bytes>44)||/no (?:playable|decodable|saved).*audio|no audio.*saved/i.test([s.error,s.captureWarning].filter(Boolean).join(' ')));}
function upsertPart(library,rootId,value,active=false){
  const record=partRecord(value),root=library.sessions.find(s=>s.id===rootId);
  if(!record||!root||library.tombstones.includes(record.sessionId))return null;
  if((record.partIndex===1)!==(record.sessionId===rootId))return null;
  let s=library.sessions.find(s=>s.id===record.sessionId);
  if(s&&s.id!==rootId&&s.groupId!==rootId)return null;
  if(!s){s={id:record.sessionId,title:root.groupTitle||root.title,createdAt:root.createdAt,source:'pendant',segments:[],userEdited:false};library.sessions.unshift(s);}
  root.groupTitle=root.groupTitle||root.title;
  Object.assign(s,{groupId:rootId,groupTitle:root.groupTitle,partIndex:record.partIndex,captureMode:'stored',duration:record.duration,frames:record.frames,gaps:record.gaps,bytes:record.bytes,audioFormat:'wav',audioValidationError:''});
  if(record.unsupported!==undefined)s.partUnsupported=record.unsupported;
  if(record.missingInside!==undefined)s.partMissing=record.missingInside;
  // A later event without timeline fields never erases recorded times already known.
  if(record.timeline)Object.assign(s,{recordedStart:record.recordedStart,recordedEnd:record.recordedEnd,timeline:record.timeline});
  if(s.status!=='transcribing')s.status=active&&s.id===rootId?'recording':integrityStatus(s);
  if(record.gaps)markInterrupted(s,s.captureWarning||'Packet gaps were detected. Available audio may be incomplete; pendant recordings were not deleted.');
  if(record.missingInside>0)markInterrupted(s,missingInsideWarning(record.missingInside));
  if(active&&s.id===rootId&&s.status!=='transcribing')s.status='recording';
  return s;
}
function automaticEvidenceOnly(items,hasAudio){
  if(items.some(s=>hasAudio(s.id)))return [];
  return items.filter(s=>s.autoSyncOrigin&&!hasAudio(s.id));
}
module.exports={preferredDevice,preferenceStatus,validatedPreferredConnection,rememberPreferred,safeCopyDiagnostics,copyFailure,partRecord,migrateIntegrity,integrityStatus,markInterrupted,ownAudioComplete,runLossesOutsideParts,partLossFree,markCoverageShortfall,missingInsideWarning,repairAudioMetadata,needsAudioInspection,upsertPart,automaticEvidenceOnly};
