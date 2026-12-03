'use strict';
const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-capture-'));
const python = process.env.PENDANT_PYTHON || '/tmp/pendant-local-test-venv/bin/python';
const wrapper = path.join(temp, 'test-only-python');
// Mock transport only: all native health checks, Tiny bootstrap, parsing,
// decoding, encrypted storage, and Electron IPC are the real implementation.
fs.writeFileSync(wrapper, `#!${python} -I
import asyncio,os,runpy,sys
from types import SimpleNamespace
import bleak
SERVICE='632de001-604c-446b-a80f-7963e950f3fb'
TX='632de002-604c-446b-a80f-7963e950f3fb'
RX='632de003-604c-446b-a80f-7963e950f3fb'
class TestOnlyScanner:
    @staticmethod
    async def discover(**kwargs):
        device=SimpleNamespace(address='TEST_CAPTURE_ADDRESS',name='Limitless capture fixture')
        return {device.address:(device,SimpleNamespace(local_name=device.name,service_uuids=[SERVICE],rssi=-40))}
class TestOnlyClient:
    def __init__(self,*args,**kwargs):
        self.is_connected=False
        self.writes=0
        chars=[SimpleNamespace(uuid=TX,properties=['write']),SimpleNamespace(uuid=RX,properties=['notify'])]
        service=SimpleNamespace(characteristics=chars)
        self.services=SimpleNamespace(get_service=lambda uuid: service if uuid==SERVICE else None)
    async def connect(self):
        self.is_connected=True
    async def disconnect(self):
        self.is_connected=False
    async def start_notify(self,rx,callback):
        self.callback=callback
    async def write_gatt_char(self,tx,data,**kwargs):
        self.writes+=1
        if self.writes==2 and os.environ.get('PENDANT_TEST_INVALID_NOTIFICATION')=='1':
            asyncio.get_running_loop().call_soon(self.callback,None,bytearray([0]))
bleak.BleakScanner=TestOnlyScanner
bleak.BleakClient=TestOnlyClient
runpy.run_path(sys.argv[-1],run_name='__main__')
`, { mode: 0o755 });
let app, page;
const results = [];
async function request(method, args = {}) {
  return page.evaluate(({ method, args }) => window.pendant.request(method, args), { method, args });
}
async function until(check, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const state = await request('getState');
    if (check(state)) return state;
    await page.waitForTimeout(100);
  }
  throw new Error('Capture test state timed out');
}
async function scenario(invalid) {
  const dataRoot = path.join(temp, invalid ? 'invalid' : 'silent');
  const exportPath = path.join(temp, invalid ? 'invalid.json' : 'silent.json');
  app = await electron.launch({ args: ['--no-sandbox', root], env: {
    ...process.env, PENDANT_PYTHON: wrapper, PENDANT_TEST_ROOT: dataRoot,
    PENDANT_TEST_EXPORT: exportPath, PENDANT_TEST_INVALID_NOTIFICATION: invalid ? '1' : '0',
    HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
  }, timeout: 60000 });
  page = await app.firstWindow();
  await page.waitForFunction(() => !!window.pendant);
  let state = await until(s => s.runtime.ready && !s.runtime.starting && !s.runtime.transcriptionStarting);
  assert.equal(state.runtime.capabilities.capture, true);
  await request('setSettings', { autoSync: false, autoTranscribe: false }); // This fixture validates live no-audio behavior only.
  assert.equal(state.runtime.capabilities.transcription, true);
  assert.equal(state.runtime.transcriptionBootstrappedBeforeInput, true);
  assert.ok(state.settings.modelPath.endsWith(path.join('models', 'tiny')));
  // Observe actual IPC requests; do not replace the renderer's frozen bridge.
  await app.evaluate(({ ipcMain }) => {
    const handler = ipcMain._invokeHandlers.get('pendant:request');
    if (!handler) throw new Error('Pendant IPC handler is unavailable');
    globalThis.__captureTestRequests = [];
    ipcMain.removeHandler('pendant:request');
    ipcMain.handle('pendant:request', (event, method, args) => {
      globalThis.__captureTestRequests.push(method);
      return handler(event, method, args);
    });
  });
  await page.getByRole('button', { name: 'Device', exact: true }).click();
  await page.getByRole('button', { name: 'Scan for devices', exact: true }).click();
  await page.getByRole('button', { name: 'Connect to Limitless capture fixture', exact: true }).click();
  await until(s => s.device.status === 'connected' && !s.device.storageLoading);
  await page.getByRole('button', { name: 'Start PC stream', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.getByRole('checkbox').nth(0).check();
  await modal.getByRole('checkbox').nth(1).check();
  await modal.getByRole('button', { name: 'Confirm & start', exact: true }).click();
  state = await until(s => s.capture.active);
  const sid = state.capture.sessionId;
  await page.getByText('Waiting for pendant audio. No audio frames received yet.', { exact: true }).waitFor();
  await page.waitForTimeout(700);
  assert.equal((await request('getState')).capture.frames, 0);
  await page.getByRole('button', { name: 'Stop & save PC stream', exact: true }).click();
  state = await until(s => !s.capture.active && s.sessions.some(x => x.id === sid && x.status !== 'recording'));
  const session = state.sessions.find(x => x.id === sid);
  assert.equal(session.bytes, 0);
  assert.equal(session.audioAvailable, false);
  assert.equal(session.journalRetained, true);
  const journal = path.join(dataRoot, 'private/audio', sid + '.journal');
  assert.ok(fs.existsSync(journal));
  assert.ok(!fs.existsSync(path.join(dataRoot, 'private/audio', sid + '.enc')));
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  // The capture modal selected this session already; ensure the real detail view rendered.
  await page.locator('.detail-panel .player-message').getByText('No playable audio saved; encrypted journal retained.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Play audio', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Transcribe audio', exact: true }).isEnabled(), false);
  assert.ok(!(await page.locator('body').innerText()).includes('ENOENT'));
  assert.ok(!(await page.locator('.recording-preview').innerText()).includes('Audio saved.'));
  await page.getByRole('button', { name: 'Export recording', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: /Original audio/ }).isEnabled(), false);
  assert.equal(await page.getByRole('button', { name: /Structured JSON/ }).isEnabled(), true);
  await page.getByRole('button', { name: /Structured JSON/ }).click();
  await until(() => fs.existsSync(exportPath));
  assert.equal(JSON.parse(fs.readFileSync(exportPath, 'utf8')).id, sid);
  await page.getByRole('button', { name: 'Edit recording title', exact: true }).click();
  await page.getByRole('textbox', { name: 'Recording title', exact: true }).fill('Retained journal metadata');
  await page.getByRole('button', { name: 'Save title', exact: true }).click();
  await until(s => s.sessions.find(x => x.id === sid)?.title === 'Retained journal metadata');
  const calls = await app.evaluate(() => globalThis.__captureTestRequests);
  assert.equal(calls.filter(x => x === 'getAudio').length, 0, 'Zero-byte selection must never auto-request audio');
  assert.equal(calls.filter(x => x === 'transcribe').length, 0);
  await page.getByRole('button', { name: 'Delete recording', exact: true }).click();
  await page.getByText(/including any retained encrypted journal/).waitFor();
  await page.getByRole('button', { name: 'Keep recording', exact: true }).click();
  assert.ok(fs.existsSync(journal));
  await page.getByRole('button', { name: 'Delete recording', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete recording', exact: true }).click();
  await until(s => !s.sessions.some(x => x.id === sid));
  assert.ok(!fs.existsSync(journal));
  results.push(`${invalid ? 'Invalid notification' : 'No notifications'}: zero-byte capture retains journal, does not request/play/transcribe/export audio, and permits JSON/title edit/confirmed deletion`);
  await app.close();
  app = null;
}
(async () => {
  try {
    await scenario(false);
    await scenario(true);
    console.log(JSON.stringify({ pass: true, platform: process.platform, tests: results }, null, 2));
  } finally {
    if (app) await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
