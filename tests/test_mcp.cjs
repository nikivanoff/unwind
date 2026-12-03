'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { SearchIndex } = require('../electron/search.cjs');
const mcp = require('../electron/mcp.cjs');

const T = s => new Date(s).getTime();
const today = new Date(); today.setHours(9, 0, 0, 0);
const pad = n => String(n).padStart(2, '0');
const todayKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
const convs = [
  { id: 'c_lease', start: today.getTime(), end: today.getTime() + 600000, title: 'Lease renewal', spans: [{ sessionId: 's1', offset: 0, duration: 600, start: today.getTime() }],
    lines: ['Dana said the lease renewal is due on December 15.', 'The rent goes up to 1850.'].map((text, i) => ({ at: today.getTime() + i * 60000, text, sessionId: 's1', offset: i * 60 })) },
  { id: 'c_old', start: T('2025-03-02T10:00:00'), end: T('2025-03-02T10:05:00'), title: 'Old chat', spans: [{ sessionId: 's1', offset: 0, duration: 300, start: T('2025-03-02T10:00:00') }],
    lines: [{ at: T('2025-03-02T10:00:00'), text: 'Talking about the garden.', sessionId: 's1', offset: 0 }] },
];
const reminders = [
  { id: 'r1', source: 'limitless', title: 'Call the landlord', body: 'about the deposit', createdAt: 2, dueAt: T('2026-12-01T09:00:00'), status: 'suggested' },
  { id: 'r2', source: 'limitless', title: 'Pay rent', body: '', createdAt: 1, status: 'done' },
  { id: 'r3', source: 'limitless', title: 'Ignore me', body: '', createdAt: 3, status: 'dismissed' },
];

async function start() {
  const index = new SearchIndex({ conversations: () => convs, sessions: () => [{ id: 's1', source: 'pendant' }], history: () => null });
  const token = mcp.newToken();
  const log = [];
  let port, server;
  for (let i = 0; i < 5; i++) {
    port = mcp.randomPort();
    server = new mcp.McpServer({ getIndex: () => index, getReminders: async () => reminders, tokenHash: mcp.hashToken(token), port, onLog: l => { log.splice(0, log.length, ...l); } });
    try { await server.start(); break; } catch (e) { if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e; }
  }
  return { server, port, token, log };
}
// Raw HTTP so Host and Origin can be set freely.
function call(port, { method = 'POST', path = '/mcp', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
const rpc = (port, token, method, params, id = 1) => call(port, { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) } });
const tool = async (port, token, name, args) => (await rpc(port, token, 'tools/call', { name, arguments: args })).json.result;

test('token, host and origin helpers', () => {
  const t = mcp.newToken(), h = mcp.hashToken(t);
  assert.match(t, /^plk_[A-Za-z0-9_-]{43}$/); assert.notEqual(mcp.newToken(), t);
  assert.equal(mcp.tokenMatches(t, h), true); assert.equal(mcp.tokenMatches(t + 'x', h), false); assert.equal(mcp.tokenMatches(undefined, h), false); assert.equal(mcp.tokenMatches(t, ''), false);
  assert.equal(mcp.hostAllowed('127.0.0.1:4500', 4500), true); assert.equal(mcp.hostAllowed('localhost:4500', 4500), true); assert.equal(mcp.hostAllowed('[::1]:4500', 4500), true);
  assert.equal(mcp.hostAllowed('127.0.0.1:4501', 4500), false); assert.equal(mcp.hostAllowed('evil.example:4500', 4500), false); assert.equal(mcp.hostAllowed('127.0.0.1.nip.io:4500', 4500), false); assert.equal(mcp.hostAllowed(undefined, 4500), false);
  assert.equal(mcp.originAllowed(undefined), true); assert.equal(mcp.originAllowed('http://localhost:3000'), true);
  assert.equal(mcp.originAllowed('https://evil.example'), false); assert.equal(mcp.originAllowed('null'), false); assert.equal(mcp.originAllowed('file://'), false);
  const p = mcp.randomPort(); assert.ok(p >= 20000 && p < 40000, 'below the Windows dynamic port range');
});

test('MCP protocol: initialize, initialized notification, ping, tools/list, unknown method', async () => {
  const { server, port, token } = await start();
  try {
    const init = await rpc(port, token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.status, 200); assert.equal(init.json.jsonrpc, '2.0'); assert.equal(init.json.id, 1);
    assert.equal(init.json.result.protocolVersion, '2025-06-18'); assert.deepEqual(init.json.result.capabilities, { tools: { listChanged: false } }); assert.equal(init.json.result.serverInfo.name, 'unwind');
    assert.equal((await rpc(port, token, 'initialize', { protocolVersion: '2099-01-01' })).json.result.protocolVersion, '2025-06-18', 'an unknown version gets the latest');
    assert.equal((await rpc(port, token, 'initialize', { protocolVersion: '2025-03-26' })).json.result.protocolVersion, '2025-03-26');
    const note = await call(port, { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(note.status, 202); assert.equal(note.text, '');
    assert.deepEqual((await rpc(port, token, 'ping')).json.result, {});
    const list = (await rpc(port, token, 'tools/list')).json.result.tools;
    assert.deepEqual(list.map(t => t.name), ['search_transcripts', 'get_conversation', 'get_day', 'list_recent', 'list_reminders']);
    assert.ok(list.every(t => t.annotations.readOnlyHint === true && t.inputSchema.type === 'object'));
    assert.equal((await rpc(port, token, 'nope/method')).json.error.code, -32601);
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}` }, body: '{bad json' })).json.error.code, -32700);
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}` }, body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] })).status, 400);
    assert.equal((await call(port, { method: 'GET', headers: { authorization: `Bearer ${token}` } })).status, 405);
    assert.equal((await call(port, { path: '/other', headers: { authorization: `Bearer ${token}` }, body: {} })).status, 404);
  } finally { await server.stop(); }
});

test('MCP tools read transcripts, days, recent conversations and reminders', async () => {
  const { server, port, token, log } = await start();
  try {
    const found = await tool(port, token, 'search_transcripts', { query: 'lease renewal' });
    assert.equal(found.isError, false); assert.equal(found.content[0].type, 'text');
    assert.equal(found.structuredContent.results[0].id, 'c_lease'); assert.match(found.structuredContent.results[0].snippet, /lease renewal/);
    assert.deepEqual(JSON.parse(found.content[0].text), found.structuredContent);
    assert.equal((await tool(port, token, 'search_transcripts', { query: 'garden', from: '2026-01-01' })).structuredContent.total, 0, 'date filters apply');
    const conv = (await tool(port, token, 'get_conversation', { id: 'c_lease', max_lines: 1 })).structuredContent;
    assert.equal(conv.title, 'Lease renewal'); assert.equal(conv.lines.length, 1); assert.equal(conv.truncated, true); assert.match(conv.lines[0].text, /December 15/);
    assert.equal((await tool(port, token, 'get_day', { date: todayKey })).structuredContent.conversations[0].id, 'c_lease');
    assert.equal((await tool(port, token, 'list_recent', { days: 2 })).structuredContent.conversations[0].id, 'c_lease');
    const open = (await tool(port, token, 'list_reminders', {})).structuredContent;
    assert.deepEqual(open.reminders.map(r => r.id), ['r1']); assert.equal(open.reminders[0].details, 'about the deposit');
    assert.deepEqual((await tool(port, token, 'list_reminders', { status: 'all' })).structuredContent.reminders.map(r => r.id), ['r3', 'r1', 'r2']);
    const bad = await tool(port, token, 'get_day', { date: 'Tuesday' });
    assert.equal(bad.isError, true); assert.match(bad.content[0].text, /YYYY-MM-DD/);
    assert.equal((await tool(port, token, 'get_conversation', { id: 'nope' })).isError, true);
    assert.equal((await rpc(port, token, 'tools/call', { name: 'delete_everything', arguments: {} })).json.error.code, -32602);
    // The access log keeps tool and query, never transcript text.
    assert.equal(log.find(l => l.tool === 'search_transcripts').query, 'garden');
    assert.ok(!JSON.stringify(log).includes('December 15'));
  } finally { await server.stop(); }
});

test('MCP refuses wrong tokens, foreign hosts and origins, oversized bodies and floods', async () => {
  const { server, port, token, log } = await start();
  try {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const none = await call(port, { body: ping });
    assert.equal(none.status, 401); assert.match(none.headers['www-authenticate'], /Bearer/);
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}x` }, body: ping })).status, 401);
    assert.equal((await call(port, { headers: { authorization: token }, body: ping })).status, 401, 'the Bearer scheme is required');
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}`, host: `evil.example:${port}` }, body: ping })).status, 403, 'DNS rebinding: foreign Host');
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' }, body: ping })).status, 403, 'a web page elsewhere');
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}`, origin: `http://localhost:${port}` }, body: ping })).status, 200);
    assert.equal((await call(port, { headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...ping, pad: 'x'.repeat(70 * 1024) }) })).status, 413);
    assert.ok(log.some(l => l.refused === 'missing or wrong token') && log.some(l => l.refused === 'host or origin not local'));
    let limited = 0;
    for (let i = 0; i < 125; i++) if ((await call(port, { headers: { authorization: `Bearer ${token}` }, body: ping })).status === 429) limited++;
    assert.ok(limited >= 1, 'more than 120 requests a minute are refused');
  } finally { await server.stop(); }
  await assert.rejects(call(port, { body: {} }), /ECONN/, 'stopped means closed');
});
