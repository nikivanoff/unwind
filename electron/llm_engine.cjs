'use strict';
// Built-in local AI engine: llama.cpp's llama-server (MIT), bundled with the
// app, serving a chat model and an embedding model from GGUF files the user
// downloads once, with consent, from pinned public revisions (every file is
// checked against its SHA-256 before it is used). Nothing here talks to any
// host but 127.0.0.1 after the download, and the server needs an API key, so
// other programs and web pages cannot drive it.
//
// One llama-server process runs in "router" mode: it starts a child instance
// per model on demand and unloads idle ones (--sleep-idle-seconds). The rest of
// the app keeps using its usual OpenAI-compatible endpoint/model settings; the
// key is added by a fetch wrapper only for requests to this engine's origin.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const childProcess = require('node:child_process');

// llama.cpp v1.1.0 = nightly build b12774 (2026-11-26). The Vulkan build is the
// CPU build plus ggml-vulkan.dll: it runs on NVIDIA, AMD and Intel GPUs through
// the normal graphics driver and falls back to the CPU without one.
const ENGINE = {
  name: 'llama.cpp llama-server', version: 'v1.1.0 (build b12774, commit 171527522)', license: 'MIT',
  archive: 'llama-b12774-bin-win-vulkan-x64.zip',
  url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12774/llama-b12774-bin-win-vulkan-x64.zip',
  sha256: 'd29a16265d26ef7598209caaf1a544cbfa6abe2858c24b0ce4ae6bff87a76f22',
};
const CHAT_ID = 'pendant-chat';
const EMBED_ID = 'pendant-embed';
const MODELS = {
  embed: {
    id: EMBED_ID, label: 'nomic-embed-text v1.5 (search)', license: 'Apache-2.0',
    repository: 'nomic-ai/nomic-embed-text-v1.5-GGUF', revision: '0188c9bf409793f810680a5a431e7b899c46104c',
    file: 'nomic-embed-text-v1.5.Q4_K_M.gguf', bytes: 84106624,
    sha256: 'd4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac',
  },
  small: {
    id: CHAT_ID, label: 'Qwen3.5 4B', license: 'Apache-2.0',
    repository: 'lmstudio-community/Qwen3.5-4B-GGUF', revision: 'f9f88ac3e234be915e23811a6d28ea287bdb927e',
    file: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: 2707513696,
    sha256: '25082a7dd3776cc3c741c6347d3bd04523f05796607b3fbc32fa3a25dfa1418c',
  },
  large: {
    id: CHAT_ID, label: 'Qwen3.5 9B', license: 'Apache-2.0',
    repository: 'lmstudio-community/Qwen3.5-9B-GGUF', revision: '1379f25c6b505a3fc737bd7818cb09389cf807c1',
    file: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: 5627044256,
    sha256: 'cd76ec205963b3b33350093e6904d9de16c4e666fd104e1f632d25c7f15f2a13',
  },
};
const modelUrl = m => `https://huggingface.co/${m.repository}/resolve/${m.revision}/${m.file}`;
const MIN_RAM_GB = 15;          // "16 GB" PCs report a little under 16
const LARGE_VRAM_MB = 7000;     // 9B Q4_K_M (5.6 GB) plus context on an 8 GB card
const SMALL_VRAM_MB = 4000;     // 4B Q4_K_M (2.7 GB) plus context
const PORT_RANGE = [20000, 39999]; // 40000-59999 overlaps ports Windows reserves on some PCs
const IDLE_UNLOAD_SECONDS = 600;
const LOG_LIMIT = 1024 * 1024;
const INTEGRATED = /intel\(r\)\s*(?:uhd|iris|hd|arc\s*graphics|graphics)|microsoft basic|llvmpipe|swiftshader/i;

// "  Vulkan1: NVIDIA GeForce RTX 5060 Laptop GPU (7899 MiB, 6330 MiB free)"
function parseDevices(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\w+\d+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)/);
    if (m) out.push({ id: m[1], name: m[2].slice(0, 120), totalMb: Number(m[3]), freeMb: Number(m[4]) });
  }
  return out;
}

// What this PC can run, in plain terms the Settings card shows.
function chooseTier({ devices = [], ramGb = os.totalmem() / 2 ** 30, cpuThreads = os.cpus().length } = {}) {
  const discrete = devices.filter(d => !INTEGRATED.test(d.name))
    .sort((a, b) => (/nvidia/i.test(b.name) - /nvidia/i.test(a.name)) || b.totalMb - a.totalMb);
  const gpu = discrete[0] || null;
  const threads = Math.max(2, Math.min(8, Math.floor((cpuThreads || 4) / 2) || 2));
  const base = { ramGb: Math.round(ramGb * 10) / 10, cpuThreads, gpu: gpu ? { id: gpu.id, name: gpu.name, totalMb: gpu.totalMb } : null, threads };
  if (gpu && gpu.totalMb >= LARGE_VRAM_MB && ramGb >= MIN_RAM_GB) return { ...base, tier: 'gpu', chat: 'large', device: gpu.id };
  if (gpu && gpu.totalMb >= SMALL_VRAM_MB) return { ...base, tier: 'gpu-small', chat: 'small', device: gpu.id };
  if (ramGb >= MIN_RAM_GB) return { ...base, tier: 'cpu', chat: 'small', device: null };
  return { ...base, tier: 'low', chat: 'small', device: null };
}

function tierText(t) {
  if (!t) return 'Checking what this PC can run…';
  const gpu = t.gpu ? `${t.gpu.name} (${Math.round(t.gpu.totalMb / 1024)} GB)` : '';
  if (t.tier === 'gpu') return `Best: ${MODELS.large.label} on your graphics card, ${gpu}.`;
  if (t.tier === 'gpu-small') return `Good: ${MODELS.small.label} on your graphics card, ${gpu}.`;
  if (t.tier === 'cpu') return `Good: ${MODELS.small.label} on the processor. Answers take a few seconds longer than on a graphics card.`;
  return `Basic: ${MODELS.small.label} on the processor. This PC has under 16 GB of memory, so answers are slow and other apps may feel sluggish while it works.`;
}

// INI preset for the router. Paths are absolute; the embedding model always
// runs on the processor so it never competes with transcription for the GPU.
function presetText({ chatPath, embedPath, tier }) {
  const lines = ['version = 1', '', '[*]', 'jinja = true', ''];
  if (chatPath) {
    lines.push(`[${CHAT_ID}]`, `model = ${path.resolve(chatPath).replace(/\\/g, '/')}`);
    if (tier?.device) lines.push(`device = ${tier.device}`, 'n-gpu-layers = 99', 'c = 16384');
    else lines.push('device = none', 'n-gpu-layers = 0', 'c = 8192');
    lines.push(`threads = ${tier?.threads || 4}`, 'load-on-startup = false', '');
  }
  if (embedPath) {
    lines.push(`[${EMBED_ID}]`, `model = ${path.resolve(embedPath).replace(/\\/g, '/')}`, 'embeddings = true', 'device = none', 'n-gpu-layers = 0',
      'c = 2048', 'b = 2048', 'ub = 2048', `threads = ${Math.min(4, tier?.threads || 4)}`, 'load-on-startup = false', '');
  }
  return lines.join('\n');
}

function engineEnv(base, key) {
  const env = { ...base, LLAMA_API_KEY: key };
  for (const k of Object.keys(env)) if (/^LLAMA_ARG_/.test(k) && k !== 'LLAMA_API_KEY') delete env[k];
  return env;
}
function serverArgs({ port, key, presetPath }) {
  // The key goes in the environment (LLAMA_API_KEY), not the command line: the router's
  // per-model child servers inherit it, so they too refuse requests without it.
  return ['--host', '127.0.0.1', '--port', String(port), '--no-webui',
    '--models-preset', presetPath, '--models-max', '2', '--sleep-idle-seconds', String(IDLE_UNLOAD_SECONDS)];
}

async function freePort(isFree = portIsFree, random = () => crypto.randomInt(PORT_RANGE[0], PORT_RANGE[1] + 1), preferred = null) {
  if (preferred && preferred >= PORT_RANGE[0] && preferred <= PORT_RANGE[1] && await isFree(preferred)) return preferred;
  for (let i = 0; i < 25; i++) { const p = random(); if (await isFree(p)) return p; }
  throw new Error('No free local port for the AI engine.');
}
function portIsFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function sha256File(file, signal) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file);
    signal?.addEventListener?.('abort', () => stream.destroy(new Error('canceled')));
    stream.on('data', chunk => hash.update(chunk)).on('error', reject).on('end', resolve);
  });
  return hash.digest('hex');
}

class LlmEngine {
  constructor({ engineDir, dataDir, spawn = childProcess.spawn, execFile = childProcess.execFile, fetch = globalThis.fetch, isFree = portIsFree,
    onChange = () => {}, setTimer = setTimeout, platform = process.platform, killTree } = {}) {
    Object.assign(this, { engineDir, dataDir, spawnFn: spawn, execFileFn: execFile, fetchFn: fetch, isFree, onChange, setTimer, platform });
    this.killTree = killTree || (pid => new Promise(resolve => {
      if (this.platform !== 'win32') { try { process.kill(pid); } catch { /* gone */ } resolve(); return; }
      this.execFileFn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    }));
    this.child = null; this.status = 'stopped'; this.error = ''; this.tier = null; this.devices = null;
    this.key = crypto.randomBytes(24).toString('hex'); this.port = null; this.starting = null;
    this.crashes = []; this.wanted = false; this.install = null; this.installAbort = null;
    this.state = this.readState();
  }
  get exe() { return this.engineDir ? path.join(this.engineDir, this.platform === 'win32' ? 'llama-server.exe' : 'llama-server') : ''; }
  get modelsDir() { return path.join(this.dataDir, 'models'); }
  engineInstalled() { try { return !!this.exe && fs.statSync(this.exe).isFile(); } catch { return false; } }
  modelPath(kind) { return path.join(this.modelsDir, MODELS[kind].file); }
  modelInstalled(kind) {
    // Verified once at download (SHA-256); later only the size is checked, never re-hashed on startup.
    const m = MODELS[kind];
    try { return fs.statSync(this.modelPath(kind)).size === m.bytes && this.state.verified?.[m.file] === m.sha256; } catch { return false; }
  }
  readState() { try { return JSON.parse(fs.readFileSync(path.join(this.dataDir, 'engine.json'), 'utf8')) || {}; } catch { return {}; } }
  writeState() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const file = path.join(this.dataDir, 'engine.json'), tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state)); fs.renameSync(tmp, file);
  }
  origin() { return this.port ? `http://127.0.0.1:${this.port}` : ''; }
  endpoint() { return this.port ? `${this.origin()}/v1` : ''; }
  matches(url) {
    if (!this.port || !url) return false;
    try { const u = new URL(String(url)); return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === this.port; } catch { return false; }
  }
  chatKind() { return this.tier?.chat || 'small'; }
  ready() { return this.engineInstalled() && this.modelInstalled(this.chatKind()); }

  async probe() {
    if (!this.engineInstalled()) { this.tier = chooseTier({ devices: [] }); this.changed(); return this.tier; }
    const text = await new Promise(resolve => this.execFileFn(this.exe, ['--list-devices'], { windowsHide: true, timeout: 20000 },
      (error, stdout, stderr) => resolve(`${stdout || ''}\n${stderr || ''}`)));
    this.devices = parseDevices(text);
    this.tier = chooseTier({ devices: this.devices });
    // Keep the chosen port stable across runs so the saved endpoint rarely changes.
    if (!this.port && Number.isInteger(this.state.port)) this.port = this.state.port;
    this.changed();
    return this.tier;
  }

  // Reserve the port and endpoint before the process exists, so the app can
  // point its AI settings here and the first request starts the engine.
  async prepare() {
    if (!this.tier) await this.probe();
    if (!this.port || !(await this.isFree(this.port).catch(() => false))) {
      this.port = await freePort(this.isFree, undefined, this.state.port);
      this.state.port = this.port; this.writeState();
    }
    return this.endpoint();
  }

  async ensureRunning() {
    if (this.status === 'running' && this.child) return this.endpoint();
    if (this.starting) return this.starting;
    this.wanted = true;
    this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async start() {
    if (!this.engineInstalled()) throw new Error('The built-in AI engine is not part of this installation.');
    if (!this.tier) await this.probe();
    const chat = this.modelInstalled(this.chatKind()) ? this.modelPath(this.chatKind()) : null;
    const embed = this.modelInstalled('embed') ? this.modelPath('embed') : null;
    if (!chat && !embed) throw new Error('Download the local AI model in Settings first.');
    await this.prepare();
    if (!(await this.isFree(this.port))) { this.port = await freePort(this.isFree); this.state.port = this.port; this.writeState(); }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const presetPath = path.join(this.dataDir, 'models.ini');
    fs.writeFileSync(presetPath, presetText({ chatPath: chat, embedPath: embed, tier: this.tier }));
    const logPath = path.join(this.dataDir, 'engine.log');
    try { if (fs.statSync(logPath).size > LOG_LIMIT) fs.truncateSync(logPath, 0); } catch { /* new */ }
    const log = fs.openSync(logPath, 'a');
    this.status = 'starting'; this.error = ''; this.changed();
    const child = this.spawnFn(this.exe, serverArgs({ port: this.port, key: this.key, presetPath }),
      { cwd: this.engineDir, windowsHide: true, stdio: ['ignore', log, log], env: engineEnv(process.env, this.key) });
    try { fs.closeSync(log); } catch { /* child keeps its own handle */ }
    this.child = child;
    child.on('exit', code => this.exited(child, code));
    child.on('error', error => { this.error = String(error?.message || error).slice(0, 200); this.exited(child, -1); });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (this.child !== child) throw new Error(this.error || 'The AI engine stopped while starting.');
      try {
        const r = await this.fetchFn(`${this.origin()}/health`, { headers: { authorization: `Bearer ${this.key}` } });
        if (r.ok) { this.status = 'running'; this.changed(); return this.endpoint(); }
      } catch { /* not listening yet */ }
      await new Promise(resolve => this.setTimer(resolve, 250));
    }
    await this.stop();
    this.status = 'error'; this.error = 'The AI engine did not start in time.'; this.changed();
    throw new Error(this.error);
  }

  exited(child, code) {
    if (this.child !== child) return;
    this.child = null;
    if (!this.wanted) { this.status = 'stopped'; this.changed(); return; }
    // Unexpected exit: restart at most 3 times in 5 minutes, then stay in error.
    const now = Date.now();
    this.crashes = this.crashes.filter(t => now - t < 5 * 60000); this.crashes.push(now);
    if (this.crashes.length > 3) { this.status = 'error'; this.error = this.error || `The AI engine keeps stopping (exit code ${code}). See engine.log in the app's data folder.`; this.changed(); return; }
    this.status = 'restarting'; this.changed();
    this.setTimer(() => { if (this.wanted && !this.child) this.ensureRunning().catch(() => {}); }, 1000 * this.crashes.length);
  }

  async stop() {
    this.wanted = false;
    const child = this.child; this.child = null;
    if (child?.pid) await this.killTree(child.pid);
    this.status = 'stopped'; this.changed();
  }

  changed() { try { this.onChange(this.snapshot()); } catch { /* listener */ } }

  snapshot() {
    const chatKind = this.chatKind();
    return {
      engineInstalled: this.engineInstalled(), status: this.status, error: this.error, endpoint: this.endpoint(),
      tier: this.tier ? { ...this.tier, text: tierText(this.tier) } : null,
      chat: { kind: chatKind, label: MODELS[chatKind].label, bytes: MODELS[chatKind].bytes, installed: this.modelInstalled(chatKind) },
      embed: { label: MODELS.embed.label, bytes: MODELS.embed.bytes, installed: this.modelInstalled('embed') },
      install: this.install ? { ...this.install } : null, installError: this.installError || '', chatModelId: CHAT_ID, embedModelId: EMBED_ID, version: ENGINE.version,
    };
  }

  // Consented download of the chat model for this PC's tier plus the embedding
  // model: pinned revision, streamed to a .part file while hashing, renamed
  // into place only when size and SHA-256 match. Cancel or mismatch installs nothing.
  async installModels({ kinds } = {}) {
    if (this.install) throw new Error('A download is already running.');
    if (!this.tier) await this.probe();
    const wanted = (kinds || ['embed', this.chatKind()]).filter(k => MODELS[k] && !this.modelInstalled(k));
    const total = wanted.reduce((n, k) => n + MODELS[k].bytes, 0);
    this.install = { done: 0, total, file: '', error: '' }; this.installError = '';
    this.installAbort = new AbortController();
    const signal = this.installAbort.signal;
    this.changed();
    try {
      fs.mkdirSync(this.modelsDir, { recursive: true });
      let base = 0;
      for (const kind of wanted) {
        const m = MODELS[kind];
        this.install.file = m.label;
        await this.download(m, signal, done => { this.install.done = base + done; this.throttledChange(); });
        base += m.bytes;
        this.state.verified = { ...(this.state.verified || {}), [m.file]: m.sha256 }; this.writeState();
      }
      this.install = null; this.changed();
      if (this.status === 'running') { await this.stop(); this.wanted = true; await this.ensureRunning().catch(() => {}); }
      return this.snapshot();
    } catch (error) {
      const message = signal.aborted ? 'The download was canceled; nothing was installed.' : String(error?.message || error).slice(0, 300);
      this.install = null; this.installError = message; this.changed();
      throw new Error(message);
    } finally { this.installAbort = null; }
  }
  cancelInstall() { this.installAbort?.abort(); }
  // Progress: at most two notices a second, always ending with the latest state.
  throttledChange() { if (this.noticeTimer) return; this.noticeTimer = setTimeout(() => { this.noticeTimer = null; this.changed(); }, 500); this.noticeTimer.unref?.(); }

  async download(model, signal, progress) {
    const target = path.join(this.modelsDir, model.file), part = target + '.part';
    const response = await this.fetchFn(modelUrl(model), { signal, redirect: 'follow', headers: { 'user-agent': 'UnWind' } });
    if (!response.ok || !response.body) throw new Error(`The model download failed (${response.status}). Nothing was installed.`);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(part);
    let done = 0;
    try {
      for await (const chunk of response.body) {
        if (signal.aborted) throw new Error('canceled');
        hash.update(chunk); done += chunk.length;
        if (done > model.bytes) throw new Error('The download is larger than expected. Nothing was installed.');
        if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve));
        progress(done);
      }
      await new Promise((resolve, reject) => out.end(error => error ? reject(error) : resolve()));
      if (done !== model.bytes || hash.digest('hex') !== model.sha256) throw new Error(`${model.label} did not match its published checksum. Nothing was installed.`);
      fs.renameSync(part, target);
    } catch (error) {
      out.destroy();
      try { fs.rmSync(part, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  // Adds the engine's API key to requests addressed to it (and starts the engine
  // on first use), so existing AI code needs no changes. Other URLs pass through.
  installFetchAuth(target = globalThis) {
    if (this.fetchInstalled) return;
    const original = target.fetch.bind(target), engine = this;
    target.fetch = async function fetchWithEngineKey(input, init = {}) {
      const url = typeof input === 'string' ? input : input?.url || String(input);
      if (!engine.matches(url)) return original(input, init);
      await engine.ensureRunning();
      const headers = new Headers(init.headers || (typeof input === 'object' && input?.headers) || undefined);
      headers.set('authorization', `Bearer ${engine.key}`);
      return original(input, { ...init, headers });
    };
    this.fetchInstalled = true;
  }
}

// --- Settings glue (kept here so main.cjs only calls these) ---------------
// aiEngine: 'builtin' points aiEndpoint/aiModel at this engine; 'custom' is the
// user's own OpenAI-compatible server (LM Studio, Ollama…). The custom values are
// kept in aiCustomEndpoint/aiCustomModel while the built-in engine is chosen.
// Existing setups that already use their own server stay on it.
function engineChoice(settings = {}) {
  if (settings.aiEngine === 'builtin' || settings.aiEngine === 'custom') return settings.aiEngine;
  return settings.aiEnabled === true || settings.aiEndpoint || settings.aiModel ? 'custom' : 'builtin';
}
function syncBuiltin(settings, engine) {
  if (engineChoice(settings) !== 'builtin' || !engine?.endpoint()) return false;
  const changed = settings.aiEndpoint !== engine.endpoint() || settings.aiModel !== CHAT_ID || settings.aiEngine !== 'builtin';
  Object.assign(settings, { aiEngine: 'builtin', aiEndpoint: engine.endpoint(), aiModel: CHAT_ID });
  return changed;
}
function applyEngineChoice(settings, engine, choice) {
  if (choice !== 'builtin' && choice !== 'custom') throw new Error('Choose the built-in AI engine or your own server.');
  const current = engineChoice(settings);
  if (choice === 'builtin') {
    if (current !== 'builtin' || settings.aiEngine !== 'builtin') {
      if (settings.aiEndpoint && !engine?.matches(settings.aiEndpoint)) settings.aiCustomEndpoint = settings.aiEndpoint;
      if (settings.aiModel && settings.aiModel !== CHAT_ID) settings.aiCustomModel = settings.aiModel;
    }
    settings.aiEngine = 'builtin';
    if (!syncBuiltin(settings, engine)) { delete settings.aiEndpoint; settings.aiModel = CHAT_ID; }
  } else {
    if (current === 'builtin') {
      if (settings.aiCustomEndpoint) settings.aiEndpoint = settings.aiCustomEndpoint; else delete settings.aiEndpoint;
      settings.aiModel = settings.aiCustomModel || '';
    }
    settings.aiEngine = 'custom';
  }
  return settings;
}
function installPrompt(snapshot, searchOnly = false) {
  const gb = bytes => (bytes / 1e9).toFixed(1);
  const items = searchOnly ? [snapshot.embed] : [snapshot.chat, snapshot.embed].filter(m => !m.installed);
  const total = items.reduce((n, m) => n + m.bytes, 0);
  return {
    title: searchOnly ? 'Download the local search model?' : 'Download the local AI models?',
    detail: `${items.map(m => `• ${m.label}: ${gb(m.bytes)} GB`).join('\n')}\n\nAbout ${gb(total)} GB from Hugging Face (pinned, published versions; each file is checked against its SHA-256 before it is used). `
      + `They are stored in this app's data folder and run only on this PC; your recordings never leave it.${snapshot.tier ? `\n\n${snapshot.tier.text}` : ''}`,
    button: 'Download',
  };
}

module.exports = { LlmEngine, engineEnv, engineChoice, syncBuiltin, applyEngineChoice, installPrompt, ENGINE, MODELS, CHAT_ID, EMBED_ID, parseDevices, chooseTier, tierText, presetText, serverArgs, freePort, modelUrl, sha256File, PORT_RANGE };
