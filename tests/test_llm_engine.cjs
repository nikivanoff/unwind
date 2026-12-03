'use strict';
// Built-in local AI engine manager (electron/llm_engine.cjs), with the process,
// network and clock replaced. The real llama-server is exercised separately.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const E = require('../electron/llm_engine.cjs');

const LIST = `Available devices:
  Vulkan0: Intel(R) Graphics (37039 MiB, 36270 MiB free)
  Vulkan1: NVIDIA GeForce RTX 5060 Laptop GPU (7899 MiB, 6330 MiB free)
`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-llm-test-'));
const tick = () => new Promise(resolve => setImmediate(resolve));

function rig({ health = () => true } = {}) {
  const engineDir = tmp(), dataDir = tmp();
  fs.writeFileSync(path.join(engineDir, 'llama-server.exe'), 'x');
  const spawned = [], killed = [], requests = [];
  const spawn = (exe, args, opts) => { const c = new EventEmitter(); c.pid = 1000 + spawned.length; spawned.push({ exe, args, opts, child: c }); return c; };
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), auth: new Headers(init.headers || {}).get('authorization') });
    if (String(url).endsWith('/health')) { if (!health()) throw new Error('ECONNREFUSED'); return { ok: true, status: 200 }; }
    return { ok: true, status: 200, url: String(url) };
  };
  const execFile = (file, args, opts, cb) => cb(null, LIST, '');
  const engine = new E.LlmEngine({ engineDir, dataDir, spawn, fetch, execFile, platform: 'win32', isFree: async () => true,
    setTimer: (fn) => setImmediate(fn), killTree: async pid => { killed.push(pid); } });
  engine.modelInstalled = () => true;
  return { engine, engineDir, dataDir, spawned, killed, requests };
}

test('parses llama-server device list', () => {
  const d = E.parseDevices(LIST);
  assert.deepEqual(d.map(x => [x.id, x.totalMb]), [['Vulkan0', 37039], ['Vulkan1', 7899]]);
  assert.equal(d[1].name, 'NVIDIA GeForce RTX 5060 Laptop GPU');
  assert.deepEqual(E.parseDevices('no devices'), []);
});

test('tiers: 9B on an 8 GB NVIDIA card, 4B on the processor otherwise, never the integrated GPU', () => {
  const devices = E.parseDevices(LIST);
  const gpu = E.chooseTier({ devices, ramGb: 31.6, cpuThreads: 16 });
  assert.equal(gpu.tier, 'gpu'); assert.equal(gpu.chat, 'large'); assert.equal(gpu.device, 'Vulkan1');
  const igpu = E.chooseTier({ devices: [devices[0]], ramGb: 15.7, cpuThreads: 8 });
  assert.equal(igpu.tier, 'cpu'); assert.equal(igpu.chat, 'small'); assert.equal(igpu.device, null); assert.equal(igpu.threads, 4);
  const small = E.chooseTier({ devices: [{ id: 'Vulkan0', name: 'AMD Radeon RX 6500', totalMb: 4096 }], ramGb: 16, cpuThreads: 12 });
  assert.equal(small.tier, 'gpu-small'); assert.equal(small.chat, 'small');
  const low = E.chooseTier({ devices: [], ramGb: 7.8, cpuThreads: 4 });
  assert.equal(low.tier, 'low'); assert.equal(low.threads, 2);
  assert.match(E.tierText(gpu), /Best: Qwen3.5 9B on your graphics card, NVIDIA/);
  assert.match(E.tierText(igpu), /processor/);
  assert.match(E.tierText(low), /under 16 GB/);
});

test('preset: GPU offload for the chat model on the chosen device, embeddings always on the CPU', () => {
  const gpuTier = E.chooseTier({ devices: E.parseDevices(LIST), ramGb: 32, cpuThreads: 16 });
  const text = E.presetText({ chatPath: 'C:\\m\\chat.gguf', embedPath: 'C:\\m\\embed.gguf', tier: gpuTier });
  const chat = text.split('[pendant-embed]')[0], embed = text.split('[pendant-embed]')[1];
  assert.match(chat, /\[pendant-chat\]\nmodel = C:\/m\/chat\.gguf/);
  assert.match(chat, /device = Vulkan1\nn-gpu-layers = 99/);
  assert.match(embed, /embeddings = true\ndevice = none\nn-gpu-layers = 0/);
  assert.match(text, /load-on-startup = false/);
  const cpu = E.presetText({ chatPath: 'C:\\m\\chat.gguf', embedPath: null, tier: E.chooseTier({ devices: [], ramGb: 16, cpuThreads: 8 }) });
  assert.match(cpu, /device = none\nn-gpu-layers = 0\nc = 8192\nthreads = 4/);
  assert.doesNotMatch(cpu, /pendant-embed/);
  const rel = E.presetText({ chatPath: 'models/chat.gguf', tier: null });
  assert.match(rel, new RegExp(`model = ${path.resolve('models/chat.gguf').replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('server listens on loopback only, with an API key and no web UI', () => {
  const args = E.serverArgs({ port: 23456, key: 'k', presetPath: 'p.ini' });
  assert.deepEqual(args.slice(0, 5), ['--host', '127.0.0.1', '--port', '23456', '--no-webui']);
  assert.ok(!args.includes('k'), 'the key is never on the command line');
  const env = E.engineEnv({ PATH: 'p', LLAMA_ARG_HOST: '0.0.0.0', LLAMA_ARG_PORT: '1' }, 'k');
  assert.deepEqual(env, { PATH: 'p', LLAMA_API_KEY: 'k' });
  assert.ok(args.includes('--models-preset')); assert.ok(args.includes('--sleep-idle-seconds'));
});

test('port: keeps a free preferred port, retries busy ones, stays in 20000-39999', async () => {
  assert.equal(await E.freePort(async () => true, () => 30000, 25000), 25000);
  const seen = []; let n = 0;
  const port = await E.freePort(async p => { seen.push(p); return p === 21003; }, () => 21000 + n++, 45000);
  assert.equal(port, 21003); assert.ok(!seen.includes(45000));
  await assert.rejects(E.freePort(async () => false, () => 22222), /No free local port/);
  for (let i = 0; i < 200; i++) { const p = await E.freePort(async () => true); assert.ok(p >= 20000 && p <= 39999); }
});

test('starts on first request, adds the key only to the engine, restarts after a crash, stops cleanly', async () => {
  const { engine, spawned, killed, requests, dataDir } = rig();
  await engine.probe();
  assert.equal(engine.tier.tier, 'gpu');
  const endpoint = await engine.prepare();
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.equal(spawned.length, 0, 'preparing does not start the engine');
  const target = { fetch: async (url, init = {}) => ({ url: String(url), auth: new Headers(init.headers || {}).get('authorization') }) };
  engine.installFetchAuth(target);
  const other = await target.fetch('http://127.0.0.1:1234/v1/models');
  assert.equal(other.auth, null); assert.equal(spawned.length, 0);
  const own = await target.fetch(`${endpoint}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' } });
  assert.equal(own.auth, `Bearer ${engine.key}`);
  assert.equal(spawned.length, 1); assert.equal(engine.status, 'running');
  const { args, opts } = spawned[0];
  assert.equal(opts.env.LLAMA_API_KEY, engine.key); assert.ok(!args.includes(engine.key));
  assert.equal(opts.windowsHide, true);
  const preset = fs.readFileSync(path.join(dataDir, 'models.ini'), 'utf8');
  assert.match(preset, /device = Vulkan1/);
  assert.ok(requests.some(r => r.url.endsWith('/health') && r.auth === `Bearer ${engine.key}`));
  // Second request reuses the running process.
  await target.fetch(`${endpoint}/embeddings`);
  assert.equal(spawned.length, 1);
  // Crash -> automatic restart.
  spawned[0].child.emit('exit', 3);
  await tick(); await tick(); await tick();
  assert.equal(spawned.length, 2); assert.equal(engine.status, 'running');
  // Clean stop: process tree killed, no restart on its exit.
  await engine.stop();
  assert.deepEqual(killed, [spawned[1].child.pid]);
  spawned[1].child.emit('exit', 1);
  await tick(); await tick();
  assert.equal(spawned.length, 2); assert.equal(engine.status, 'stopped');
});

test('gives up after repeated crashes instead of looping', async () => {
  const { engine, spawned } = rig();
  await engine.ensureRunning();
  for (let i = 0; i < 4; i++) { spawned.at(-1).child.emit('exit', 1); for (let k = 0; k < 4; k++) await tick(); }
  assert.equal(engine.status, 'error');
  assert.match(engine.error, /keeps stopping/);
  assert.equal(spawned.length, 4);
});

test('refuses to start without the engine or without any model', async () => {
  const { engine, engineDir } = rig();
  engine.modelInstalled = () => false;
  await assert.rejects(engine.ensureRunning(), /Download the local AI model/);
  fs.rmSync(path.join(engineDir, 'llama-server.exe'));
  await assert.rejects(engine.ensureRunning(), /not part of this installation/);
});

test('times out and stops a server that never becomes healthy', async () => {
  const { engine, killed } = rig({ health: () => false });
  const realNow = Date.now; let now = realNow();
  Date.now = () => (now += 1000);
  try { await assert.rejects(engine.ensureRunning(), /did not start in time/); } finally { Date.now = realNow; }
  assert.equal(killed.length, 1); assert.equal(engine.status, 'error');
});

function bodyOf(buffers) { return { ok: true, status: 200, body: (async function* () { for (const b of buffers) yield b; })() }; }

test('downloads verify size and SHA-256 before anything is installed', async () => {
  const data = crypto.randomBytes(4096), sha = crypto.createHash('sha256').update(data).digest('hex');
  const saved = { ...E.MODELS.embed };
  const { engine, dataDir } = rig();
  delete engine.modelInstalled;
  try {
    Object.assign(E.MODELS.embed, { bytes: data.length, sha256: sha });
    let urls = [];
    engine.fetchFn = async url => { urls.push(String(url)); return bodyOf([data.subarray(0, 1000), data.subarray(1000)]); };
    const snap = await engine.installModels({ kinds: ['embed'] });
    assert.equal(snap.embed.installed, true);
    assert.equal(urls[0], `https://huggingface.co/${saved.repository}/resolve/${saved.revision}/${saved.file}`);
    assert.deepEqual(fs.readFileSync(path.join(dataDir, 'models', saved.file)), data);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'engine.json'), 'utf8')).verified[saved.file], sha);
    // A tampered download leaves nothing behind.
    fs.rmSync(path.join(dataDir, 'models'), { recursive: true }); engine.state = {};
    const bad = Buffer.from(data); bad[10] ^= 1;
    engine.fetchFn = async () => bodyOf([bad]);
    await assert.rejects(engine.installModels({ kinds: ['embed'] }), /did not match its published checksum/);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'models')), []);
    assert.match(engine.snapshot().installError, /checksum/);
    assert.equal(engine.snapshot().embed.installed, false);
    // Larger than published: stopped early.
    engine.fetchFn = async () => bodyOf([data, data]);
    await assert.rejects(engine.installModels({ kinds: ['embed'] }), /larger than expected/);
    // Cancel: nothing installed, friendly message.
    engine.fetchFn = async (url, init) => ({ ok: true, status: 200, body: (async function* () { yield data.subarray(0, 100); engine.cancelInstall(); yield data.subarray(100); })() });
    await assert.rejects(engine.installModels({ kinds: ['embed'] }), /canceled; nothing was installed/);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'models')), []);
    engine.fetchFn = async () => ({ ok: false, status: 404 });
    await assert.rejects(engine.installModels({ kinds: ['embed'] }), /failed \(404\)/);
  } finally { Object.assign(E.MODELS.embed, saved); }
});

test('pinned models are exact Hugging Face revisions with SHA-256', () => {
  for (const m of Object.values(E.MODELS)) {
    assert.match(m.revision, /^[0-9a-f]{40}$/); assert.match(m.sha256, /^[0-9a-f]{64}$/); assert.ok(m.bytes > 1e6);
    assert.match(m.file, /\.gguf$/);
  }
  assert.match(E.MODELS.large.file, /9B-Q4_K_M/); assert.match(E.MODELS.small.file, /4B-Q4_K_M/);
  assert.match(E.ENGINE.sha256, /^[0-9a-f]{64}$/);
});

test('settings: existing own-server setups stay; built-in is the default for new installs; switching back restores the own server', () => {
  assert.equal(E.engineChoice({}), 'builtin');
  assert.equal(E.engineChoice({ aiEnabled: true }), 'custom');
  assert.equal(E.engineChoice({ aiEndpoint: 'http://127.0.0.1:1234/v1', aiModel: 'qwen/qwen3.5-9b' }), 'custom');
  const engine = { endpoint: () => 'http://127.0.0.1:23456/v1', matches: url => String(url).includes(':23456') };
  const s = { aiEnabled: true, aiEndpoint: 'http://127.0.0.1:1234/v1', aiModel: 'qwen/qwen3.5-9b' };
  E.applyEngineChoice(s, engine, 'builtin');
  assert.deepEqual({ ...s }, { aiEnabled: true, aiEngine: 'builtin', aiEndpoint: 'http://127.0.0.1:23456/v1', aiModel: E.CHAT_ID, aiCustomEndpoint: 'http://127.0.0.1:1234/v1', aiCustomModel: 'qwen/qwen3.5-9b' });
  // Port moved on a later start: endpoint follows.
  const moved = { endpoint: () => 'http://127.0.0.1:30001/v1', matches: () => false };
  assert.equal(E.syncBuiltin(s, moved), true); assert.equal(s.aiEndpoint, 'http://127.0.0.1:30001/v1');
  assert.equal(E.syncBuiltin(s, moved), false);
  E.applyEngineChoice(s, engine, 'custom');
  assert.equal(s.aiEngine, 'custom'); assert.equal(s.aiEndpoint, 'http://127.0.0.1:1234/v1'); assert.equal(s.aiModel, 'qwen/qwen3.5-9b');
  assert.equal(E.syncBuiltin(s, engine), false, 'own server is never overwritten');
  const fresh = {}; E.applyEngineChoice(fresh, { endpoint: () => '' }, 'builtin');
  assert.equal(fresh.aiModel, E.CHAT_ID); assert.equal(fresh.aiEndpoint, undefined);
  assert.throws(() => E.applyEngineChoice({}, engine, 'cloud'), /built-in AI engine or your own server/);
});

test('download prompt states sizes, source and verification', () => {
  const { engine } = rig();
  delete engine.modelInstalled;
  engine.tier = E.chooseTier({ devices: [], ramGb: 16, cpuThreads: 8 });
  const p = E.installPrompt(engine.snapshot());
  assert.match(p.detail, /Qwen3\.5 4B: 2\.7 GB/); assert.match(p.detail, /nomic-embed-text v1\.5 \(search\): 0\.1 GB/);
  assert.match(p.detail, /Hugging Face/); assert.match(p.detail, /SHA-256/); assert.match(p.detail, /processor/);
  assert.match(E.installPrompt(engine.snapshot(), true).title, /search model/);
});
