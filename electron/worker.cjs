'use strict';
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const readline = require('node:readline');
const crypto = require('node:crypto');
const path = require('node:path');
function safeStderr(text) {
  // Extract only allowlisted module/error identifiers, never raw paths or logs.
  const missing=text.match(/ModuleNotFoundError: No module named ['"]([A-Za-z_][A-Za-z0-9_.]{0,120})['"]/);
  if(missing)return `Missing Python module: ${missing[1]}.`;
  const dll=text.match(/DLL load failed while importing ([A-Za-z_][A-Za-z0-9_]{0,120})/);
  if(dll)return `A native DLL required by ${dll[1]} could not load.`;
  if(/Fatal Python error:.*init_fs_encoding|failed to get the Python codec/.test(text))return 'Python could not load its bundled standard library (encodings).';
  if(/Fatal Python error:/.test(text))return 'Python failed during native initialization.';
  return '';
}
class NativeWorker extends EventEmitter {
  constructor(executable,script,env={}){super();this.executable=executable;this.script=script;this.env=env;this.pending=new Map();this.child=null;this.stderrTail='';this.failureSent=false;}
  start(){
    const env={...process.env,...this.env,HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1',OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',OPENBLAS_DEFAULT_NUM_THREADS:'1',MKL_NUM_THREADS:'1',NUMEXPR_NUM_THREADS:'1',VECLIB_MAXIMUM_THREADS:'1'};
    delete env.PYTHONHOME;delete env.PYTHONPATH;delete env.PYTHONSTARTUP;
    if(process.platform==='win32')env.PATH=path.dirname(this.executable)+path.delimiter+(env.PATH||env.Path||'');
    this.child=spawn(this.executable,['-I','-u',this.script],{windowsHide:true,stdio:['pipe','pipe','pipe'],env,cwd:process.platform==='win32'?path.dirname(this.executable):undefined});
    this.child.stdin.on('error',()=>{});
    const lines=readline.createInterface({input:this.child.stdout});
    lines.on('line',line=>{
      if(line.length>16*1024*1024){this.fail('Worker response exceeded the safety limit.');return;}
      let msg;try{msg=JSON.parse(line);}catch{this.fail('Worker emitted an invalid response.');return;}
      if(!msg||typeof msg!=='object'||Array.isArray(msg)){this.fail('Worker emitted an invalid response.');return;}
      if(msg.event){this.emit('event',msg.event,msg.data||{});return;}
      const p=this.pending.get(msg.id);if(!p)return;
      clearTimeout(p.timer);this.pending.delete(msg.id);
      msg.ok?p.resolve(msg.result):p.reject(new Error(typeof msg.error==='string'?msg.error.slice(0,2000):'Native operation failed.'));
    });
    this.child.stderr.on('data',data=>{this.stderrTail=(this.stderrTail+data.toString('utf8')).slice(-8192);});
    this.child.on('error',error=>this.fail(`Local Python process could not start (${['ENOENT','EACCES','EPERM','ENOEXEC'].includes(error.code)?error.code:'spawn-error'}). Check the complete portable package and Windows security history; do not disable protection.`));
    this.child.on('close',(code,signal)=>{
      const signed=typeof code==='number'?code>>>0:0;
      const native={3221225781:'A required native DLL is missing (0xC0000135).',3221225595:'A native binary has an incompatible format (0xC000007B).',3221225501:'The CPU cannot execute a native instruction (0xC000001D).'}[signed];
      const detail=native||safeStderr(this.stderrTail)||`Exit code ${code===null?'unknown':code}${signal?' / '+signal:''}.`;
      this.stderrTail='';this.child=null;this.fail('Local Python worker stopped. '+detail+' Existing encrypted recordings were not reset.');
    });
  }
  fail(message){if(this.failureSent)return;this.failureSent=true;for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error(message));}this.pending.clear();if(this.child)this.child.kill();this.emit('fault',message);}
  // Requests still waiting for a reply: method names and ages only, for the sync status file.
  waiting(now=Date.now()){return [...this.pending.values()].map(p=>({method:p.method,seconds:Math.round((now-p.at)/1000)}));}
  call(method,params={},timeout=30000){
    if(this.failureSent||!this.child||!this.child.stdin.writable)return Promise.reject(new Error('Local runtime is not available.'));
    const id=crypto.randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`${method.replaceAll('_',' ')} timed out. Device or processing state may be unknown.`));},timeout);
      this.pending.set(id,{resolve,reject,timer,method,at:Date.now()});
      this.child.stdin.write(JSON.stringify({id,method,params})+'\n',error=>{if(error){clearTimeout(timer);this.pending.delete(id);reject(new Error('Local runtime input is closed.'));}});
    });
  }
  async terminate(timeout=5000){
    const child=this.child;if(!child)return;
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.removeListener('close',done);reject(new Error('The old runtime has not exited. Close and reopen the app before retrying.'));},timeout);
      function done(){clearTimeout(timer);resolve();}
      child.once('close',done);child.kill();
    });
  }
  kill(){if(this.child)this.child.kill();}
}
module.exports={NativeWorker,safeStderr};
