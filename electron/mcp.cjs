'use strict';
// Local MCP server (Model Context Protocol, Streamable HTTP, spec 2025-06-18):
// lets an agent the user connects (Claude Code, Claude Desktop through a bridge,
// any MCP client) READ the user's transcripts through four read-only tools.
//
// Off by default. When on: listens on 127.0.0.1 only; every request needs the
// bearer token (only its SHA-256 is stored; compared in constant time); Host
// and Origin must be localhost (DNS-rebinding protection); request size and
// rate are limited; the access log records time, tool and query, never text.
// No dependency: JSON-RPC over POST with plain JSON responses (no SSE stream).
const http = require('node:http');
const crypto = require('node:crypto');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 64 * 1024, RATE_PER_MINUTE = 120, LOG_SIZE = 100;
const SERVER_INFO = { name: 'unwind', title: 'UnWind', version: '1' };
const INSTRUCTIONS = 'Read-only access to the user\'s own recorded conversations (Limitless pendant, PC meeting recordings, imported Limitless history). '
  + 'Start with search_transcripts or get_day, then open full transcripts with get_conversation. Times are the user\'s local time. '
  + 'Transcripts come from speech recognition and can contain mistakes.';

function newToken() { return 'plk_' + crypto.randomBytes(32).toString('base64url'); }
function hashToken(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function tokenMatches(presented, storedHash) {
  if (typeof presented !== 'string' || typeof storedHash !== 'string' || storedHash.length !== 64) return false;
  const a = Buffer.from(hashToken(presented), 'hex'), b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Below Windows' dynamic range (49152+), where Hyper-V and WinNAT reserve blocks of ports (EACCES).
function randomPort() { return 20000 + crypto.randomInt(0, 20000); }

const LOCAL_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
function hostAllowed(host, port) {
  if (typeof host !== 'string') return false;
  const m = host.toLowerCase().match(/^(\[::1\]|[^:]+)(?::(\d+))?$/);
  return !!m && LOCAL_NAMES.has(m[1]) && (!m[2] || Number(m[2]) === port);
}
function originAllowed(origin) {
  if (origin === undefined || origin === '') return true; // non-browser clients send none
  try { const u = new URL(origin); return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_NAMES.has(u.hostname.toLowerCase() === '::1' ? '[::1]' : u.hostname.toLowerCase()); } catch { return false; }
}

const dateSchema = { type: 'string', description: 'Local date YYYY-MM-DD (or an ISO timestamp).' };
const TOOLS = [
  { name: 'search_transcripts', title: 'Search transcripts',
    description: 'Full-text search across the user\'s conversations: pendant recordings, PC meeting recordings, imported Limitless history, reminders and past Ask chats. Returns ranked matches with the conversation id, title, time and a snippet of the best matching line. Use get_conversation with an id to read the whole transcript.',
    inputSchema: { type: 'object', properties: {
      query: { type: 'string', description: 'Words to find. Quote a phrase for an exact match ("verse by verse"). The last word also matches as a prefix.' },
      from: dateSchema, to: dateSchema,
      sources: { type: 'array', items: { type: 'string', enum: ['pendant', 'pc', 'import', 'limitless', 'reminder', 'chat'] }, description: 'Only these sources.' },
      speaker: { type: 'string', enum: ['You', 'Others'], description: 'Only lines by the user (You) or by others (PC meeting recordings label speakers).' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
    }, required: ['query'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'get_conversation', title: 'Get a conversation',
    description: 'The full transcript of one conversation by id (from search_transcripts, get_day or list_recent): title, start and end time, summary if any, and every line with its local time and speaker when known.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, max_lines: { type: 'integer', minimum: 1, maximum: 5000, default: 1500 } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'get_day', title: 'Get a day',
    description: 'Everything recorded on one local day: each conversation\'s id, title, times, summary and line count (use get_conversation for the text).',
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD in the user\'s local time.' } }, required: ['date'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'list_recent', title: 'List recent conversations',
    description: 'Conversations of the last N days, newest first, with id, title, times and summary.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 31, default: 3 } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'list_reminders', title: 'List reminders',
    description: 'Reminders imported from Limitless (title, details, due time, status).',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'done', 'all'], default: 'open' }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
];

const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const local = ms => (Number.isFinite(ms) ? new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : null);
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function overview(c) { return { id: c.id, kind: c.kind, title: c.title, start: iso(c.start), end: iso(c.end), local_start: local(c.start), sources: c.sources, ...(c.summary ? { summary: c.summary } : {}), lines: c.lines?.length || 0 }; }

// Tool implementations over the search core and imported history. Throws a
// ToolInputError for bad arguments (reported to the client as isError).
class ToolInputError extends Error {}
const CLOSED = new Set(['done', 'completed', 'dismissed', 'deleted', 'archived']);
async function runTool(name, args, { index, reminders }) {
  const a = args && typeof args === 'object' ? args : {};
  const str = (v, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');
  const int = (v, lo, hi, dflt) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
  if (name === 'search_transcripts') {
    const query = str(a.query).trim(); if (!query) throw new ToolInputError('query is required.');
    const filters = {};
    if (a.from) filters.from = str(a.from, 40); if (a.to) filters.to = str(a.to, 40);
    if (Array.isArray(a.sources)) filters.sources = a.sources.filter(s => typeof s === 'string').slice(0, 6);
    if (a.speaker === 'You' || a.speaker === 'Others') filters.speaker = a.speaker;
    const found = index.search(query, { filters, limit: int(a.limit, 1, 50, 15) });
    return { query, total: found.total, results: found.results.map(r => ({ id: r.id, kind: r.kind, title: r.title, start: iso(r.start), local_start: local(r.start), match_time: local(r.at), speaker: r.speaker, snippet: r.snippet, sources: r.sources, ...(r.kind === 'reminder' ? { status: r.status, due: iso(r.dueAt) } : {}) })) };
  }
  if (name === 'get_conversation') {
    const id = str(a.id, 200); if (!id) throw new ToolInputError('id is required.');
    const c = index.getConversation(id); if (!c) throw new ToolInputError(`No conversation with id ${id}.`);
    const max = int(a.max_lines, 1, 5000, 1500);
    return { ...overview(c), notes: c.notes, truncated: c.lines.length > max, lines: c.lines.slice(0, max).map(l => ({ time: local(l.at), ...(l.speaker ? { speaker: l.speaker } : {}), text: l.text })) };
  }
  if (name === 'get_day') {
    const date = str(a.date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ToolInputError('date must be YYYY-MM-DD.');
    return { date, conversations: index.getDay(date).map(overview) };
  }
  if (name === 'list_recent') {
    const days = int(a.days, 1, 31, 3), out = [];
    for (let i = 0; i < days; i++) { const d = new Date(); d.setDate(d.getDate() - i); out.push(...index.getDay(dayKey(d)).filter(c => c.kind === 'conversation' || c.kind === 'limitless').sort((x, y) => y.start - x.start)); }
    return { days, conversations: out.map(overview) };
  }
  if (name === 'list_reminders') {
    const status = ['open', 'done', 'all'].includes(a.status) ? a.status : 'open';
    const items = (await reminders?.()) || [];
    const all = items.filter(r => status === 'all' || (status === 'done' ? r.status === 'done' || r.status === 'completed' : !CLOSED.has(r.status))).sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
    return { status, total: all.length, reminders: all.slice(0, int(a.limit, 1, 200, 50)).map(r => ({ id: r.id, source: r.source || 'limitless', title: r.title, details: r.body || r.blurb || '', status: r.status || 'suggested', due: iso(r.dueAt) || r.dueText || null, created: iso(r.createdAt) })) };
  }
  throw new ToolInputError(`Unknown tool ${name}.`);
}

class McpServer {
  constructor({ getIndex, getReminders, tokenHash, port, onLog = () => {} }) {
    this.getIndex = getIndex; this.getReminders = getReminders; this.tokenHash = tokenHash; this.port = port; this.onLog = onLog;
    this.server = null; this.hits = []; this.log = [];
  }
  record(entry) {
    this.log.unshift({ at: new Date().toISOString(), ...entry });
    if (this.log.length > LOG_SIZE) this.log.length = LOG_SIZE;
    this.onLog(this.log);
  }
  start() {
    if (this.server) return Promise.resolve(this.port);
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => { void this.handle(req, res).catch(() => { try { this.send(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }); } catch { /* closed */ } }); });
      server.requestTimeout = 30000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000;
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => { server.removeListener('error', reject); this.server = server; resolve(this.port); });
    });
  }
  stop() {
    const server = this.server; this.server = null;
    if (!server) return Promise.resolve();
    return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
  }
  send(res, status, body, headers = {}) {
    const data = body === null ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
    res.end(data);
  }
  rateLimited() {
    const now = Date.now(); this.hits = this.hits.filter(t => now - t < 60000);
    if (this.hits.length >= RATE_PER_MINUTE) return true;
    this.hits.push(now); return false;
  }
  async handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!hostAllowed(req.headers.host, this.port) || !originAllowed(req.headers.origin)) { this.record({ tool: '-', refused: 'host or origin not local' }); return this.send(res, 403, { error: 'Forbidden: only local clients may connect.' }); }
    if (url.pathname !== '/mcp') return this.send(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' });
    const auth = String(req.headers.authorization || '');
    const token = auth.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!tokenMatches(token, this.tokenHash)) { this.record({ tool: '-', refused: 'missing or wrong token' }); return this.send(res, 401, { error: 'Unauthorized: a valid bearer token is required.' }, { 'www-authenticate': 'Bearer realm="pendant-local"' }); }
    if (req.method === 'GET') return this.send(res, 405, { error: 'This server does not open an event stream; POST JSON-RPC requests.' }, { allow: 'POST, DELETE' });
    if (req.method === 'DELETE') return this.send(res, 200, null);
    if (req.method !== 'POST') return this.send(res, 405, { error: 'Method not allowed.' }, { allow: 'POST' });
    if (this.rateLimited()) { this.record({ tool: '-', refused: 'rate limit' }); return this.send(res, 429, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many requests; slow down.' } }); }
    const tooLarge = () => this.send(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large.' } }, { connection: 'close' });
    if (Number(req.headers['content-length']) > MAX_BODY) return tooLarge();
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return tooLarge(); chunks.push(chunk); }
    let message;
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return this.send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (Array.isArray(message)) return this.send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch requests are not supported.' } });
    const reply = await this.dispatch(message);
    if (reply === null) return this.send(res, 202, null);
    return this.send(res, 200, reply);
  }
  // One JSON-RPC message -> response object, or null for notifications and responses.
  async dispatch(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    const { id, method, params } = message;
    if (id === undefined || id === null) return null; // notification (e.g. notifications/initialized) or a stray response
    const ok = result => ({ jsonrpc: '2.0', id, result });
    const fail = (code, msg) => ({ jsonrpc: '2.0', id, error: { code, message: msg } });
    if (method === 'initialize') {
      const asked = params?.protocolVersion;
      return ok({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOLS });
    if (method === 'resources/list') return ok({ resources: [] });
    if (method === 'prompts/list') return ok({ prompts: [] });
    if (method === 'tools/call') {
      const name = params?.name, args = params?.arguments || {};
      if (!TOOLS.some(t => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      const started = Date.now();
      try {
        const index = this.getIndex();
        if (!index) throw new ToolInputError('The library is not open yet.');
        try { await Promise.race([index.ready?.(), new Promise(r => setTimeout(r, 10000).unref?.())]); } catch { /* answer from what is indexed */ }
        const result = await runTool(name, args, { index, reminders: this.getReminders });
        this.record({ tool: name, query: typeof args.query === 'string' ? args.query.slice(0, 120) : typeof args.id === 'string' ? `id ${args.id.slice(0, 60)}` : typeof args.date === 'string' ? args.date.slice(0, 10) : '', ms: Date.now() - started });
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: result, isError: false });
      } catch (error) {
        this.record({ tool: name, query: '', error: error instanceof ToolInputError ? error.message.slice(0, 120) : 'failed' });
        return ok({ content: [{ type: 'text', text: error instanceof ToolInputError ? error.message : 'The tool failed.' }], isError: true });
      }
    }
    return fail(-32601, `Method not found: ${method}`);
  }
}

module.exports = { McpServer, TOOLS, runTool, newToken, hashToken, tokenMatches, hostAllowed, originAllowed, randomPort, PROTOCOL_VERSIONS };
