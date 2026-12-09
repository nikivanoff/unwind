'use strict';
const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-stored-'));
const python = process.env.PENDANT_PYTHON || '/tmp/pendant-local-test-venv/bin/python';
const wrapper = path.join(temp, 'test-only-python');
// This adapter is never packaged. Native initialization, protobuf parsing,
// real PyAV decoding, encrypted journals/index/ledger, IPC and UI are unchanged.
fs.writeFileSync(wrapper, String.raw`#!${python} -I
import asyncio,json,math,os,runpy,sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,os.environ['PENDANT_TEST_PROJECT']+'/worker')
import bleak
import protocol as p
PACKETS=[bytes.fromhex(x) for x in json.loads(Path(os.environ['PENDANT_TEST_PROJECT']+'/tests/fixtures/synthetic_opus.json').read_text())['packets']]
SERVICE='632de001-604c-446b-a80f-7963e950f3fb'
TX='632de002-604c-446b-a80f-7963e950f3fb'
RX='632de003-604c-446b-a80f-7963e950f3fb'
class TestOnlyScanner:
    @staticmethod
    async def discover(**kwargs):
        d=SimpleNamespace(address='TEST_STORED_ADDRESS',name='Limitless stored fixture')
        return {d.address:(d,SimpleNamespace(local_name=d.name,service_uuids=[SERVICE],rssi=-40))}
class TestOnlyClient:
    def __init__(self,*args,**kwargs):
        self.is_connected=False
        self.address='TEST_STORED_ADDRESS'
        self.oldest,self.newest,self.free=(0,0,100) if os.environ.get('PENDANT_TEST_STORED_MODE')=='empty' else (10,11,10)
        self.rx_index=100
        self.batches=0
        chars=[SimpleNamespace(uuid=TX,properties=['write']),SimpleNamespace(uuid=RX,properties=['notify'])]
        service=SimpleNamespace(characteristics=chars)
        self.services=SimpleNamespace(get_service=lambda uuid: service if uuid==SERVICE else None)
    async def connect(self):
        self.is_connected=True
    async def disconnect(self):
        self.is_connected=False
    async def start_notify(self,rx,callback):
        self.callback=callback
    async def stop_notify(self,rx):
        pass
    def emit(self,payload):
        self.rx_index+=1
        count=math.ceil(len(payload)/400)
        for seq in range(count):
            self.callback(None,bytearray(p.ble_wrapper(self.rx_index,payload[seq*400:(seq+1)*400],seq,count)))
    def status(self):
        vals=(self.oldest,self.newest,7,self.free,100)
        state=b''.join(p.int_field(i,v) for i,v in enumerate(vals,1))
        return p.bytes_field(5,p.bytes_field(5,state)+p.int_field(8,1))
    def page(self,index):
        audio=b''.join(p.bytes_field(3,p.int_field(1,i)+p.bytes_field(2,p.bytes_field(4,packet))) for i,packet in enumerate(PACKETS))
        raw=p.int_field(1,1750000000000+index)+p.int_field(2,1000)+audio
        buf=p.int_field(1,2)+p.int_field(2,7)+p.int_field(3,3)+p.int_field(4,index)+p.int_field(5,index)+p.bytes_field(6,raw)
        return p.bytes_field(2,buf)
    async def send_pages(self):
        await asyncio.sleep(.15)
        mode=os.environ.get('PENDANT_TEST_STORED_MODE','full')
        indexes=[10,11] if mode!='partial' else [11]
        for index in indexes:
            self.emit(self.page(index))
            await asyncio.sleep(.06)
        if mode=='full':
            # A new device page appears after the copied snapshot was fixed.
            self.newest,self.free=12,9
    async def write_gatt_char(self,tx,data,**kwargs):
        fields=p.fields(p.parse_packet(bytes(data)).payload)
        commands=[(n,v) for n,w,v in fields if n!=30]
        req=next(p.fields(v)[0][2] for n,w,v in fields if n==30)
        for n,v in commands:
            detail={'command':n,'response':kwargs.get('response')}
            if n==7:
                detail['throughPage']=p.fields(v)[0][2]
            if n==26:
                detail['brightness']=p.fields(v)[0][2]
            with open(os.environ['PENDANT_TEST_WRITES'],'a') as f:
                f.write(json.dumps(detail)+'\n')
            if n==21:
                self.emit(self.status())
            elif n==14:
                info=p.int_field(1,901)+p.int_field(5,902)+p.int_field(6,3)+p.int_field(16,4)
                self.emit(p.bytes_field(1,info)+p.bytes_field(6,p.int_field(1,req)))
            elif n==8:
                mode=dict((k,value) for k,w,value in p.fields(v))
                if mode.get(1)==1:
                    self.batches+=1
                    asyncio.create_task(self.send_pages())
            elif n==7:
                assert kwargs.get('response') is True
                assert detail['throughPage']==11
                self.oldest,self.newest,self.free=12,12,11
bleak.BleakScanner=TestOnlyScanner
bleak.BleakClient=TestOnlyClient
runpy.run_path(sys.argv[-1],run_name='__main__')
`, { mode: 0o755 });
let app, page;
const checks = [];
async function request(method, args = {}) {
  return page.evaluate(({ method, args }) => window.pendant.request(method, args), { method, args });
}
async function until(check, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const state = await request('getState');
    if (check(state)) return state;
    await page.waitForTimeout(80);
  }
  throw new Error('Stored-sync test state timed out');
}
function writes(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
async function scenario(mode) {
  const dataRoot = path.join(temp, mode);
  const log = path.join(temp, mode + '-writes.jsonl');
  console.log('Starting real Electron stored scenario:', mode);
  app = await electron.launch({ args: ['--no-sandbox', root], env: {
    ...process.env, PENDANT_PYTHON: wrapper, PENDANT_TEST_ROOT: dataRoot,
    PENDANT_TEST_PROJECT: root, PENDANT_TEST_WRITES: log, PENDANT_TEST_STORED_MODE: mode,
    HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
  }, timeout: 60000 });
  page = await app.firstWindow();
  await page.waitForFunction(() => !!window.pendant);
  let state = await until(s => s.runtime.ready && !s.runtime.starting && !s.runtime.transcriptionStarting);
  assert.equal(state.appVersion, '0.3.15');
  await request('setSettings', { autoSync: false, autoTranscribe: false }); // Automatic policy has dedicated polling coverage.
  assert.equal(state.runtime.transcriptionBootstrappedBeforeInput, true);
  await page.getByRole('button', { name: 'Device', exact: true }).click();
  await page.getByRole('button', { name: 'Scan for devices', exact: true }).click();
  await page.getByRole('button', { name: 'Connect to Limitless stored fixture', exact: true }).click();
  state = await until(s => s.device.status === 'connected' && !!s.device.storageReadAt && !s.device.storageLoading);
  assert.equal(state.device.storage.freePages, mode === 'empty' ? 100 : 10);
  assert.equal(state.device.storage.totalPages, 100);
  if (mode !== 'empty') await page.getByText('Pendant storage is nearly full (10% or less free).', { exact: true }).waitFor();
  checks.push(mode + ': fresh capacity and low-space warnings use actual status counters');
  const beforeLED = writes(log).filter(x => x.command === 26).length;
  await page.locator('#pendant-brightness').focus();
  await page.keyboard.press('End');
  for (let i = 0; i < 50; i++) await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(100);
  assert.equal(writes(log).filter(x => x.command === 26).length, beforeLED);
  await page.getByRole('button', { name: 'Apply brightness', exact: true }).click();
  await until(s => s.device.lastSentBrightness === 50);
  await page.getByText('Last sent: 50% · not device-confirmed.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Restore 100%', exact: true }).click();
  await until(s => s.device.lastSentBrightness === 100);
  assert.deepEqual(writes(log).filter(x => x.command === 26).map(x => x.brightness), [50, 100]);
  checks.push(mode + ': brightness is manual, visible-only, and not falsely confirmed');
  await page.getByRole('button', { name: 'Copy stored recordings', exact: true }).click();
  if (mode === 'empty') {
    state = await until(s => !s.capture.active && s.sessions.some(x => x.emptyDevice === true));
    const empty = state.sessions.find(x => x.emptyDevice === true);
    assert.equal(empty.audioAvailable, false);
    assert.equal(empty.bytes, 0);
    assert.equal(empty.evidenceOnly, true);
    assert.equal(empty.status, 'ready');
    assert.equal(writes(log).filter(x => x.command === 7 || x.command === 8).length, 0);
    assert.equal(await page.getByRole('button', { name: 'Free verified synced space', exact: true }).isEnabled(), false);
    checks.push('Empty: fresh empty status creates no WAV, sends no batch/delete command, and is not labelled a failed recording');
    await app.close(); app = null; return;
  }
  state = await until(s => s.capture.active && s.capture.mode === 'stored');
  const sid = state.capture.sessionId;
  if (mode === 'partial') {
    await until(s => s.capture.pages === 1);
    await page.getByRole('button', { name: 'Stop & save stored copy', exact: true }).click();
  }
  state = await until(s => !s.capture.active && s.sessions.some(x => x.id === sid && x.status !== 'recording'));
  const session = state.sessions.find(x => x.id === sid);
  console.log('Stored outcome:', {mode, complete:session.syncComplete, status:session.status, audioAvailable:session.audioAvailable, bytes:session.bytes, error:session.error});
  assert.equal(session.captureMode, 'stored');
  assert.equal(session.syncComplete, mode !== 'partial');
  assert.equal(session.audioAvailable, true);
  assert.equal(session.journalRetained, true);
  assert.ok(session.bytes > 44);
  assert.ok(fs.existsSync(path.join(dataRoot, 'private/audio', sid + '.source')));
  assert.ok(fs.existsSync(path.join(dataRoot, 'private/audio', sid + '.enc')));
  assert.equal(writes(log).filter(x => x.command === 7).length, 0, 'Copying must never release device pages');
  const audio = await request('getAudio', { sessionId: sid });
  const wav = Buffer.from(audio.dataUrl.split(',')[1], 'base64');
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: /Stored pendant copy/ }).first().click();
  await page.getByRole('button', { name: 'Play audio', exact: true }).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('ENOENT'));
  checks.push(mode + ': source-shaped fragmented stored pages become authenticated encrypted originals and real playable WAV without deletion');
  await page.getByRole('button', { name: 'Device', exact: true }).click();
  await until(s => !s.device.storageLoading);
  if (mode === 'dedup') {
    await page.getByRole('button', { name: 'Copy stored recordings', exact: true }).click();
    state = await until(s => !s.capture.active && s.sessions.some(x => x.alreadyCopied === true));
    const unchanged = state.sessions.find(x => x.alreadyCopied === true);
    assert.equal(unchanged.audioAvailable, false);
    assert.equal(unchanged.bytes, 0);
    assert.equal(unchanged.status, 'ready');
    assert.equal(state.sessions.filter(x => x.audioAvailable).length, 1);
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.locator('.recording-card').first().click();
    await page.locator('.detail-panel .player-message').getByText('No new audio: these pages are already in verified local copies.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Play audio', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Device', exact: true }).click();
    await until(s => !s.device.storageLoading);
    checks.push('Dedup: repeat transfer verifies existing sources without duplicate WAV or false audio-saved state');
  }
  if (mode !== 'partial') {
    await page.screenshot({ path: path.join(root, 'docs/screenshots/stored-controls-014.png') });
    await page.getByRole('button', { name: 'Free verified synced space', exact: true }).click();
    state = await until(s => s.notices.some(x => x.includes('status confirmed the change')) && !s.device.storageLoading);
    const releases = writes(log).filter(x => x.command === 7);
    assert.equal(releases.length, 1);
    assert.equal(releases[0].throughPage, 11, 'Page 12, created after the copied snapshot, must remain');
    assert.equal(releases[0].response, true);
    assert.equal(state.device.storage.oldest, 12);
    assert.equal(state.device.storage.newest, 12);
    assert.equal(state.device.storage.freePages, 11);
    assert.ok(fs.existsSync(path.join(dataRoot, 'private/audio', sid + '.enc')));
    checks.push('Full: explicit guarded release excludes newer unsynced page, requests acknowledged GATT write, and verifies reclaimed status');
  } else {
    assert.equal(await page.getByRole('button', { name: 'Free verified synced space', exact: true }).isEnabled(), false);
    await assert.rejects(request('releaseSyncedStorage'), /generation|complete|verified|blocked/i);
    assert.equal(writes(log).filter(x => x.command === 7).length, 0);
    checks.push('Partial: playable prefix is labelled incomplete, release stays blocked, and no delete command is sent');
  }
  await app.close();
  app = null;
}
(async () => {
  try {
    await scenario('full');
    await scenario('partial');
    await scenario('dedup');
    await scenario('empty');
    console.log(JSON.stringify({ pass: true, platform: process.platform, hardware: false, checks }, null, 2));
  } finally {
    if (app) await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
