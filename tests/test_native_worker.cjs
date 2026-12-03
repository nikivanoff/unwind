'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {once}=require('node:events');
const {NativeWorker,safeStderr}=require('../electron/worker.cjs');
const python=process.env.PENDANT_PYTHON||'python3';

function fixture(code){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-worker-'));const script=path.join(dir,'fixture.py');fs.writeFileSync(script,code);return {dir,script};}

test('stderr diagnostics omit private text and paths',()=>{
 assert.equal(safeStderr('C:\\Users\\Private\\recording.wav key=secret'), '');
 assert.equal(safeStderr("File '/secret/key'\nModuleNotFoundError: No module named 'winrt.runtime'"), 'Missing Python module: winrt.runtime.');
 assert.equal(safeStderr('ImportError: DLL load failed while importing _ext: C:\\Private\\secret'), 'A native DLL required by _ext could not load.');
 assert.equal(safeStderr('Fatal Python error: init_fs_encoding\nsecret'), 'Python could not load its bundled standard library (encodings).');
});

test('missing executable exposes a safe spawn code',async()=>{
 const w=new NativeWorker('/nonexistent/private/python','/private/recording.py');
 const fault=once(w,'fault');w.start();
 await assert.rejects(w.call('initialize'),/ENOENT/);
 const [message]=await fault;assert.match(message,/ENOENT/);assert.doesNotMatch(message,/\/private|nonexistent/);
 await w.terminate();
});

test('startup exit identifies missing module without raw traceback',async()=>{
 const f=fixture("import sys\nsys.stderr.write(\"File '/private/key'\\nModuleNotFoundError: No module named 'av'\\n\")\nsys.exit(1)\n");
 const w=new NativeWorker(python,f.script);const fault=once(w,'fault');
 try {w.start();await assert.rejects(w.call('initialize'),/Missing Python module: av/);const [message]=await fault;assert.doesNotMatch(message,/\/private|key/);}finally{await w.terminate();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('real isolated process request, offline environment and termination',async()=>{
 const f=fixture("import sys,json,os\nfor line in sys.stdin:\n r=json.loads(line)\n result={'isolated':sys.flags.isolated,'offline':os.environ.get('HF_HUB_OFFLINE'),'pythonhome':'PYTHONHOME' in os.environ,'blas':os.environ.get('OPENBLAS_NUM_THREADS'),'omp':os.environ.get('OMP_NUM_THREADS')}\n print(json.dumps({'id':r['id'],'ok':True,'result':result}),flush=True)\n");
 const w=new NativeWorker(python,f.script,{PYTHONHOME:'/private/bad'});
 try {w.start();const result=await w.call('initialize');assert.equal(result.isolated,1);assert.equal(result.offline,'1');assert.equal(result.pythonhome,false);assert.equal(result.blas,'1');assert.equal(result.omp,'1');await w.terminate();assert.equal(w.child,null);assert.equal(w.pending.size,0);await assert.rejects(w.call('initialize'),/not available/);}finally{await w.terminate();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('invalid protocol fails pending calls and terminates child',async()=>{
 const f=fixture("import sys,time\nsys.stdin.readline()\nprint('not-json',flush=True)\ntime.sleep(30)\n");
 const w=new NativeWorker(python,f.script);
 try {w.start();await assert.rejects(w.call('initialize'),/invalid response/);await w.terminate();assert.equal(w.child,null);}finally{await w.terminate();fs.rmSync(f.dir,{recursive:true,force:true});}
});
