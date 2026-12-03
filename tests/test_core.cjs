'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {encrypt,decrypt,Vault,id,segments,timestamp,exportText,VAULT_AAD}=require('../electron/core.cjs');
const key=crypto.randomBytes(32),sid=crypto.randomUUID();
test('authenticated audio envelope roundtrip',()=>{const data=Buffer.from('private audio');const e=encrypt(data,key);assert.equal(e.subarray(0,5).toString(),'PLOC1');assert.deepEqual(decrypt(e,key),data);assert.ok(!e.includes(data));});
test('tampered ciphertext rejected',()=>{const e=encrypt(Buffer.from('test'),key);e[18]^=1;assert.throws(()=>decrypt(e,key),/authenticated/);});
test('wrong key rejected',()=>assert.throws(()=>decrypt(encrypt(Buffer.from('a'),key),crypto.randomBytes(32))));
test('AAD separates audio from metadata',()=>assert.throws(()=>decrypt(encrypt(Buffer.from('a'),key),key,VAULT_AAD)));
test('fresh nonces for identical audio',()=>assert.notDeepEqual(encrypt(Buffer.from('same'),key),encrypt(Buffer.from('same'),key)));
test('reject invalid envelope',()=>assert.throws(()=>decrypt(Buffer.from('nonsense'),key)));
test('path traversal and non-UUID identifiers rejected',()=>{for(const x of ['../outside','../../secret',sid+'/a','',123])assert.throws(()=>id(x));assert.equal(id(sid),sid);});
test('vault metadata encrypted and durable roundtrip',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-unit-'));try {const v=new Vault(root,key);const d=v.load();d.sessions=[{id:sid,title:'private transcript'}];v.save(d);assert.deepEqual(v.load(),d);assert.ok(!fs.readFileSync(v.file).includes(Buffer.from('private transcript')));v.writeAudio(sid,Buffer.from('audio'));assert.equal(v.readAudio(sid).toString(),'audio');v.removeAudio(sid);assert.ok(!fs.existsSync(v.audioFile(sid)));}finally{fs.rmSync(root,{recursive:true,force:true});}});
test('corrupt vault refused, never reset',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-unit-'));try{const v=new Vault(root,key);fs.writeFileSync(v.file,'bad');assert.throws(()=>v.load());assert.equal(fs.readFileSync(v.file).toString(),'bad');}finally{fs.rmSync(root,{recursive:true,force:true});}});
test('segment validation protects timestamp semantics',()=>{assert.deepEqual(segments([{start:0,end:1,text:'hello'}]),[{start:0,end:1,text:'hello'}]);for(const s of [[{start:-1,end:1,text:'bad'}],[{start:3,end:2,text:'bad'}],[{start:2,end:3,text:'x'},{start:1,end:2,text:'y'}],[{start:0,end:Infinity,text:'x'}]])assert.throws(()=>segments(s));});
test('SRT milliseconds and hour carry',()=>{assert.equal(timestamp(3661.234,true),'01:01:01,234');assert.equal(timestamp(59.9996,true),'00:01:00,000');});
test('TXT JSON SRT exports preserve authoritative transcript',()=>{const s={id:sid,title:'Session',createdAt:'2026-01-01',segments:[{start:0,end:1.5,text:'edited text'}],userEdited:true};assert.match(exportText(s,'txt'),/edited text/);assert.equal(JSON.parse(exportText(s,'json')).userEdited,true);assert.equal(exportText(s,'srt'),'1\n00:00:00,000 --> 00:00:01,500\nedited text\n');assert.throws(()=>exportText(s,'html'));});

test('missing audio availability is false and playback error never leaks a local path',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-missing-'));try{const v=new Vault(root,key);assert.equal(v.hasAudio(sid),false);assert.equal(v.hasJournal(sid),false);fs.writeFileSync(path.join(root,'audio',sid+'.journal'),'encrypted evidence');assert.equal(v.hasJournal(sid),true);assert.throws(()=>v.readAudio(sid),error=>error.message.includes('No playable audio')&&!error.message.includes(root)&&!error.message.includes('ENOENT'));assert.equal(v.hasJournal(sid),true);v.writeAudio(sid,Buffer.from('audio'));assert.equal(v.hasAudio(sid),true);assert.equal(v.readAudio(sid).toString(),'audio');}finally{fs.rmSync(root,{recursive:true,force:true});}});
test('deleting a capture removes its retained encrypted source as well as derived audio',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-source-'));try{const v=new Vault(root,key);fs.writeFileSync(path.join(root,'audio',sid+'.source'),'ciphertext');v.writeAudio(sid,Buffer.from('audio'));v.removeAudio(sid);assert.equal(v.hasAudio(sid),false);assert.ok(!fs.existsSync(path.join(root,'audio',sid+'.source')));}finally{fs.rmSync(root,{recursive:true,force:true});}});

test('finalized encrypted sources remain reported as retained originals',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'pendant-source-'));try{const v=new Vault(root,key);fs.writeFileSync(path.join(root,'audio',sid+'.source'),'encrypted original');assert.equal(v.hasJournal(sid),true);v.removeAudio(sid);assert.equal(v.hasJournal(sid),false);}finally{fs.rmSync(root,{recursive:true,force:true});}});
