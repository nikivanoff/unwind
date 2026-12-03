'use strict';
// Main-process controller for Ask (in-app chat over the local AI server) and
// the opt-in local MCP server. Dependencies are injected so it can be tested
// without Electron. Chats live in the encrypted library (library.askChats);
// the MCP settings live in library.mcp = {enabled, port, tokenHash} — only the
// token's SHA-256 is ever stored, the token itself is shown to the user once.
const crypto = require('node:crypto');
const ask = require('./ask.cjs');
const guideText = require('./guide.cjs');
const { McpServer, newToken, hashToken, randomPort } = require('./mcp.cjs');

const DELTA_MS = 60;

class Assistant {
  constructor({ library, save, searchIndex, semantic = () => null, guide = () => '', history, reminders, send = () => {}, changed = () => {}, now = () => new Date(), complete = ask.complete, contextBudget = ask.contextBudget, expand = ask.expandQuery }) {
    Object.assign(this, { library, save, searchIndex, semantic, guide, history, reminders, send, changed, now, complete, contextBudget, expand });
    this.runs = new Map(); // chatId -> {controller, turnId}
    this.server = null; this.mcpError = ''; this.mcpLog = [];
  }
  chats() { const lib = this.library(); if (!Array.isArray(lib.askChats)) lib.askChats = []; return lib.askChats; }
  aiConfig() { const s = this.library().settings || {}; return { endpoint: s.aiEndpoint || '', model: typeof s.aiModel === 'string' ? s.aiModel : '' }; }

  // ---------- Ask ----------
  list() {
    const chats = this.chats().map(ask.chatSummary).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    let imported = [];
    try { imported = (this.history()?.chats?.() || []).map(c => ({ id: c.id, title: c.summary || (c.messages.find(m => m.role === 'user')?.content || 'Limitless Ask chat').slice(0, 80), createdAt: new Date(c.createdAt).toISOString(), turns: c.messages.filter(m => m.role === 'user').length, readOnly: true })); } catch { imported = []; }
    const { model } = this.aiConfig();
    return { chats, imported, model, running: [...this.runs.keys()] };
  }
  get(id) {
    if (typeof id !== 'string' || id.length > 120) return null;
    const own = this.chats().find(c => c.id === id);
    if (own) return { ...own, running: this.runs.has(id) };
    const imported = (this.history()?.chats?.() || []).find(c => c.id === id);
    return imported ? { id: imported.id, title: imported.summary || 'Limitless Ask chat', createdAt: new Date(imported.createdAt).toISOString(), readOnly: true, messages: imported.messages.map(m => ({ role: m.role, content: m.content })) } : null;
  }
  remove(id) {
    const chats = this.chats(), i = chats.findIndex(c => c.id === id);
    if (i < 0) throw new Error('That chat no longer exists.');
    this.stop(id); chats.splice(i, 1); this.save(); return this.list();
  }
  stop(id) { const run = this.runs.get(id); if (run) run.controller.abort(); return { stopped: !!run }; }
  // Starts answering in the background; progress arrives as 'pendant:ask' events.
  // think: let a reasoning model think before answering (slower, sometimes better).
  // conversationId: a question asked from one capture; the new chat stays about it.
  sendQuestion({ chatId, question, think = false, conversationId = null }) {
    const text = typeof question === 'string' ? question.replace(/\s+$/, '').slice(0, 4000) : '';
    if (!text.trim()) throw new Error('Type a question first.');
    const { endpoint, model } = this.aiConfig();
    if (!model) throw new Error('Ask uses your local AI. Choose a server and model in Settings → Local AI first.');
    let chat = chatId ? this.chats().find(c => c.id === chatId) : null;
    if (chatId && !chat) throw new Error('That chat no longer exists.');
    if (chat && this.runs.has(chat.id)) throw new Error('Still answering the last question. Wait or press Stop.');
    const at = this.now().toISOString();
    if (!chat) {
      chat = { id: 'ask_' + crypto.randomBytes(8).toString('hex'), title: ask.chatTitle(text), createdAt: at, updatedAt: at, messages: [] };
      if (typeof conversationId === 'string' && conversationId && conversationId.length <= 200) {
        const conv = this.searchIndex().getConversation?.(conversationId);
        chat.focus = { conversationId, title: conv?.title || 'Capture' };
      }
      const chats = this.chats(); chats.unshift(chat);
      if (chats.length > ask.MAX_CHATS) chats.length = ask.MAX_CHATS;
    }
    const history = chat.messages.filter(m => !m.error).map(m => ({ role: m.role, content: m.content }));
    chat.messages.push({ role: 'user', content: text, at });
    if (chat.messages.length > ask.MAX_TURNS) chat.messages.splice(0, chat.messages.length - ask.MAX_TURNS);
    chat.updatedAt = at; this.save();
    const turnId = crypto.randomBytes(6).toString('hex'), controller = new AbortController();
    this.runs.set(chat.id, { controller, turnId });
    const promise = this.answer(chat, text, history, { endpoint, model, controller, turnId, think: think === true }).finally(() => { if (this.runs.get(chat.id)?.turnId === turnId) this.runs.delete(chat.id); this.changed(); });
    return { chatId: chat.id, turnId, promise };
  }
  async answer(chat, question, history, { endpoint, model, controller, turnId, think = false }) {
    const emit = data => this.send({ chatId: chat.id, turnId, ...data });
    try {
      emit({ phase: 'searching' });
      const index = this.searchIndex();
      try { await Promise.race([index.ready(), new Promise(r => setTimeout(r, 15000).unref?.())]); } catch { /* search what is indexed */ }
      const budgetTokens = await this.contextBudget(endpoint, model, { answerTokens: think ? ask.THINK_ANSWER_TOKENS : ask.MAX_ANSWER_TOKENS });
      const previousQuestions = history.filter(m => m.role === 'user').map(m => m.content);
      let semantic = null; try { semantic = this.semantic(); } catch { semantic = null; }
      const retrieval = chat.focus ? ask.focused(index, chat.focus.conversationId, question, { budgetTokens })
        : await ask.gather(index, question, { semantic, endpoint, model, now: this.now(), budgetTokens, previousQuestions, expand: this.expand, signal: controller.signal });
      // A question about using the app also reads the matching user guide sections.
      if (!chat.focus && guideText.isHelpQuestion(question)) { try { retrieval.guide = guideText.helpContext(this.guide(), question); } catch { retrieval.guide = ''; } }
      emit({ phase: 'reading', conversations: retrieval.conversations, excerpts: retrieval.excerpts.length, scope: retrieval.intent?.label || null });
      const messages = ask.buildMessages(question, retrieval, history, this.now(), { think });
      let last = 0, pending = '';
      const answer = await this.complete(endpoint, model, messages, {
        signal: controller.signal, think,
        onReasoning: () => emit({ phase: 'thinking' }),
        onDelta: text => { pending = text; const t = Date.now(); if (t - last >= DELTA_MS) { last = t; emit({ phase: 'answering', text }); } },
      });
      if (pending !== answer || !last) emit({ phase: 'answering', text: answer });
      const content = answer.trim() || 'The model returned no answer.';
      const message = { role: 'assistant', content, at: this.now().toISOString(), model, citations: ask.citations(content, retrieval.excerpts), retrieved: { conversations: retrieval.conversations, excerpts: retrieval.excerpts.length, scope: retrieval.intent?.label || null, words: retrieval.words, mode: retrieval.mode, newestFirst: !!retrieval.recency }, ...(think ? { thought: true } : {}) };
      chat.messages.push(message); chat.updatedAt = message.at; this.save();
      emit({ phase: 'done', message });
    } catch (error) {
      const stopped = !!error?.stopped || controller.signal.aborted;
      const message = { role: 'assistant', content: '', error: stopped ? 'Stopped.' : String(error?.message || 'Ask failed.').slice(0, 400), at: this.now().toISOString() };
      chat.messages.push(message); chat.updatedAt = message.at; this.save();
      emit({ phase: 'error', message });
    }
  }
  stopAll() { for (const run of this.runs.values()) run.controller.abort(); }

  // ---------- MCP ----------
  mcpConfig() { const lib = this.library(); if (!lib.mcp || typeof lib.mcp !== 'object') lib.mcp = { enabled: false, port: null, tokenHash: '' }; return lib.mcp; }
  mcpSnapshot() {
    const m = this.mcpConfig();
    return { enabled: m.enabled === true, running: !!this.server?.server, port: m.port || null, hasToken: !!m.tokenHash, error: this.mcpError, log: this.mcpLog.slice(0, 50), url: m.port ? `http://127.0.0.1:${m.port}/mcp` : null };
  }
  async startMcp() {
    const m = this.mcpConfig();
    if (!m.enabled || !m.tokenHash) return this.mcpSnapshot();
    await this.stopMcp(false);
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!Number.isInteger(m.port)) { m.port = randomPort(); this.save(); }
      const server = new McpServer({ getIndex: () => this.searchIndex(), getReminders: () => this.reminders(), tokenHash: m.tokenHash, port: m.port, onLog: log => { this.mcpLog = log; this.changed(); } });
      try { await server.start(); this.server = server; this.mcpError = ''; this.changed(); return this.mcpSnapshot(); }
      catch (error) {
        if ((error?.code === 'EADDRINUSE' || error?.code === 'EACCES') && attempt < 4) { m.port = randomPort(); this.save(); continue; }
        this.mcpError = error?.code === 'EADDRINUSE' || error?.code === 'EACCES' ? `Port ${m.port} is in use or reserved by Windows. Choose another port.` : 'The local agent server could not start.';
        this.changed(); return this.mcpSnapshot();
      }
    }
    return this.mcpSnapshot();
  }
  async stopMcp(notify = true) { const s = this.server; this.server = null; if (s) await s.stop(); if (notify) this.changed(); }
  // Turning it on the first time creates the token, returned once.
  async configureMcp({ enabled, port }) {
    if (typeof enabled !== 'boolean') throw new Error('Invalid setting.');
    if (port !== undefined && port !== null && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error('Choose a port between 1024 and 65535.');
    const m = this.mcpConfig();
    let token = null;
    if (Number.isInteger(port)) m.port = port;
    m.enabled = enabled;
    if (enabled && !m.tokenHash) { token = newToken(); m.tokenHash = hashToken(token); }
    this.save();
    if (enabled) await this.startMcp(); else { await this.stopMcp(); this.mcpError = ''; }
    return { ...this.mcpSnapshot(), ...(token ? { token } : {}) };
  }
  // A new token: every connected agent must be given the new one.
  async regenerateToken() {
    const m = this.mcpConfig(), token = newToken();
    m.tokenHash = hashToken(token); this.save();
    if (m.enabled) await this.startMcp();
    return { ...this.mcpSnapshot(), token };
  }
}

module.exports = { Assistant };
