'use strict';
// Showcase screenshots from a FICTIONAL demo library (scripts/demo/make_demo_export.cjs).
// Launches the app from source in isolated test mode (PENDANT_TEST_ROOT under
// os.tmpdir(), never the real %LOCALAPPDATA% library), imports the demo export
// through the app's own importExport operation, and writes PNGs to docs/media/.
// Usage: npm run build:ui && node scripts/demo/screenshots.cjs [only1,only2,...]
const { _electron: electron } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { main: makeExport } = require('./make_demo_export.cjs');

const root = path.resolve(__dirname, '..', '..');
const media = path.join(root, 'docs', 'media');
const only = process.argv[2] ? new Set(process.argv[2].split(',')) : null;
const W = 1440, H = 900;
const DAY1 = '2026-11-30', DAY2 = '2026-12-01';

let app, page;
const request = (method, args = {}) => page.evaluate(({ method, args }) => window.pendant.request(method, args), { method, args });
const state = () => request('getState');
const wait = ms => page.waitForTimeout(ms);
const nav = async label => { await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: label, exact: true }).click(); await wait(500); };
async function shot(name) {
  if (only && !only.has(name)) return;
  // Toasts (import notice, etc.) are not part of a showcase.
  await page.evaluate(() => document.querySelectorAll('.toast-stack > *').forEach(t => { t.style.display = 'none'; }));
  await wait(250);
  await page.screenshot({ path: path.join(media, `${name}.png`) });
  console.log('wrote', `docs/media/${name}.png`);
}
const want = name => !only || only.has(name);
const scrollTop = () => page.evaluate(() => { window.scrollTo(0, 0); document.querySelectorAll('*').forEach(el => { if (el.scrollTop) el.scrollTop = 0; }); });

// Local calendar events this week (Mon Nov 30 to Sun Dec 6, 2026); fictional.
const at = (d, h, m = 0) => new Date(2026, 10, 30 + d, h, m).getTime();
const EVENTS = [
  { title: 'Atlas standup', start: at(2, 9, 30), end: at(2, 9, 50) },
  { title: 'Check-up, Dr. Okafor', start: at(3, 9, 15), end: at(3, 10), location: 'Riverside Family Clinic' },
  { title: 'Atlas go/no-go', start: at(3, 10, 30), end: at(3, 11, 30) },
  { title: 'Countertop samples with Luis', start: at(3, 18), end: at(3, 19) },
  { title: 'Atlas launch', start: at(4, 9), end: at(4, 10) },
  { title: 'Trip planning night', start: at(4, 19), end: at(4, 21) },
  { title: 'Ridge loop hike with Sam', start: at(5, 7, 30), end: at(5, 15) },
];

// A stand-in for a local OpenAI-compatible server (NOT a model): it streams a
// fixed answer for the chat-dock shot, citing excerpt numbers the app sent.
const MODEL = 'qwen3-8b';
const DANA = [
  'Dana gave you feedback in both directions:',
  '',
  '- **What is working:** the way you ran launch planning was excellent; people know what is happening and when {excellent}.',
  '- **What to try:** you tend to hold back your opinion until the end of big meetings {hold back your opinion}, so share a rough first take early {Try sharing a first take}.',
  '- **Your ask in return:** you offered to write the onboarding checklist and share it by Friday {I will write up the onboarding}.',
  '',
  'Dana also suggested taking Friday afternoon off after the launch {take Friday afternoon off}.',
].join('\n');
function stubServer() {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: MODEL }] })); }
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) { res.writeHead(404); return res.end('{}'); }
      const messages = JSON.parse(body || '{}').messages || [];
      const prompt = String(messages[messages.length - 1]?.content || '');
      const rows = [...prompt.matchAll(/^\[(\d+)\] (.*)$/gm)].map(m => [m[1], m[2]]);
      const answer = DANA.replace(/\{([^}]+)\}/g, (_, needle) => { const row = rows.find(r => r[1].includes(needle)); return row ? `[${row[0]}]` : ''; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const words = answer.split(/(?<= )/);
      let i = 0;
      const tick = () => {
        if (i >= words.length) { res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n'); return res.end(); }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: words.slice(i, i + 6).join('') } }] }) + '\n\n'); i += 6; setTimeout(tick, 15);
      };
      tick();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function openDay(day) {
  // The Captures page opens on today; step back to the demo day with the date picker if present.
  await page.evaluate(day => { window.__demoDay = day; }, day);
  const input = page.locator('input[type="date"]').first();
  if (await input.count()) { await input.fill(day); await input.dispatchEvent('change'); await wait(600); return true; }
  return false;
}

(async () => {
  const exportDir = makeExport();
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unwind-demo-'));
  fs.mkdirSync(media, { recursive: true });
  const stub = await stubServer();
  const env = { ...process.env, PENDANT_TEST_ROOT: testRoot, PENDANT_TEST_IMPORT_DIR: exportDir, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' };
  try {
    app = await electron.launch({ args: ['--no-sandbox', root], env, timeout: 60000 });
    page = await app.firstWindow();
    await page.waitForFunction(() => !!window.pendant, undefined, { timeout: 30000 });
    await app.evaluate(({ BrowserWindow }, [w, h]) => { const win = BrowserWindow.getAllWindows()[0]; win.unmaximize(); win.setContentSize(w, h); win.center(); }, [W, H]);
    const imported = await request('importExport');
    if (!imported?.imported?.recordings) throw new Error('Demo import failed: ' + JSON.stringify(imported?.imported || imported).slice(0, 300));
    console.log('imported', JSON.stringify(imported.imported));
    await request('setCategoryList', { categories: ['Work', 'Family', 'Health', 'Ideas', 'Home'] });
    await request('setSettings', { display: { theme: 'light' } });
    await request('setSettings', { aiEnabled: true, aiEndpoint: `http://127.0.0.1:${stub.address().port}/v1`, aiModel: MODEL, embedModel: 'off' });
    await wait(1500);

    if (process.env.DEMO_EXPLORE) {
      await nav('Captures');
      await page.screenshot({ path: path.join(os.tmpdir(), 'unwind-explore.png') });
      console.log((await page.locator('main').innerText()).slice(0, 4000));
      return;
    }

    // (a) Captures day view: the most recent demo day opens first.
    await nav('Captures'); await scrollTop();
    await shot('captures');

    // (b) The long podcast capture expanded, scrolled mid-transcript so the floating "Show less" pill shows.
    if (want('captures-expanded')) {
      await page.getByRole('button', { name: /^Show all \d+ lines$/ }).filter({ hasText: '129' }).first().click();
      await wait(500);
      await page.evaluate(() => { const el = [...document.querySelectorAll('li[id^="line-"]')].find(li => li.textContent.includes('Okay. Editing timeline?')); el?.scrollIntoView({ block: 'center' }); });
      await wait(700);
      await shot('captures-expanded');
      await page.getByRole('button', { name: /^Show less/ }).first().click().catch(() => {});
      await wait(400);
    }

    // (e) Search for a word in several captures.
    if (want('search')) {
      await scrollTop();
      const box = page.getByRole('searchbox', { name: 'Search captures' });
      await box.fill('Friday'); await box.press('Enter'); await wait(1500);
      await shot('search');
      await box.fill(''); await box.press('Escape'); await wait(500);
    }

    // (d) Floating chat dock "About:" the 1:1 capture, answered by the stub server.
    if (want('chat')) {
      await nav('Captures'); await scrollTop();
      const card = page.locator('.page-content').getByRole('button', { name: 'Ask', exact: true }).nth(2);
      await card.scrollIntoViewIfNeeded(); await card.click(); await wait(600);
      const dock = page.getByRole('dialog', { name: 'Ask chat' });
      await dock.locator('textarea').fill('What feedback did Dana give me?');
      await dock.getByRole('button', { name: 'Send question' }).click();
      await dock.locator('.chat-dock-sources').waitFor({ timeout: 30000 });
      await wait(800);
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('.page-content h1,.page-content h2,.page-content h3,.page-content h4')].find(e => e.textContent.trim().startsWith('1:1 with Dana'));
        let p = el?.parentElement; while (p && !(/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight)) p = p.parentElement;
        const scroller = p || document.scrollingElement;
        scroller.scrollTop += el.getBoundingClientRect().top - (p ? p.getBoundingClientRect().top : 0) - 150;
      });
      await wait(500);
      await shot('chat');
      await dock.getByRole('button', { name: 'Close chat' }).click(); await wait(300);
    }

    // (c) Ask page with a saved chat, its answer and Sources; (g) its Export menu open.
    if (want('ask') || want('export-menu')) {
      await nav('Ask');
      await page.getByRole('button', { name: /What did I promise to do this week\?/ }).first().click(); await wait(800);
      await scrollTop(); await wait(300);
      await shot('ask');
      await page.locator('.ask-head-tools').getByRole('button', { name: /Export/ }).click(); await wait(400);
      await shot('export-menu');
      await page.keyboard.press('Escape');
    }

    // (f) Calendar with a few local events this week.
    if (want('calendar') || want('calendar-week') || want('calendar-list')) {
      for (const e of EVENTS) await request('calendarCreate', { event: e });
      await nav('Calendar'); await wait(800);
      const view = async name => { await page.locator('.calendar-view').getByRole('button', { name }).click(); await wait(500); };
      await view('Month');
      if (want('calendar')) await shot('calendar');
      if (want('calendar-week')) { await view('Week'); await shot('calendar-week'); }
      if (want('calendar-list')) { await view('List'); await shot('calendar-list'); }
      await view('Month');
    }

    // Reminders gathered from the demo's action items; Meetings from the demo calendar events.
    // (No Pendant health shot: test mode has no pendant, so it would only show the empty state.)
    if (want('reminders')) { await nav('Reminders'); await scrollTop(); await wait(600); await shot('reminders'); }
    if (want('meetings')) { await nav('Meetings'); await scrollTop(); await wait(600); await shot('meetings'); }

    // Dark mode Captures.
    if (want('captures-dark')) {
      await request('setSettings', { display: { theme: 'dark' } });
      await nav('Captures'); await scrollTop(); await wait(600);
      await shot('captures-dark');
    }
  } finally {
    if (app) await app.close().catch(() => {});
    stub.close();
    fs.rmSync(testRoot, { recursive: true, force: true });
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
