// Opt-in pendant encryption: main-process sanitizers and pure UI helpers.
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path'), fs = require('node:fs');
const esbuild = require('esbuild');
const root = path.join(__dirname, '..');
// React stays external so the component and react-dom/server share one React.
function load(entry) {
  const out = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'empty' }, external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'], logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
const { safeEncryptionStatus, recoveryInput, lastGroupInput, tokenInput, safeRecoveryKeys, safePrepared, ENCRYPTION_OFF } = require('../electron/encryption.cjs');
const ui = load('src/protection.ts');
const KEY = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567-ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567'; // gitleaks:allow (a made-up alphabet key)
const ON = { ...ENCRYPTION_OFF, enabled: true, hasKey: true, keyCount: 1, bound: true, enabledAt: 1700000000000 };

test('status is whitelisted and typed; secrets and junk never pass', () => {
  assert.deepEqual(safeEncryptionStatus(null), ENCRYPTION_OFF);
  const s = safeEncryptionStatus({ ...ON, lastArm: { result: 'armed', at: 1700000000500 }, private: 'secret', recoveryKey: KEY, keyCount: 1e9 });
  assert.equal(s.enabled, true);
  assert.deepEqual(s.lastArm, { result: 'armed', at: 1700000000500 });
  assert.equal(s.keyCount, 0);
  assert.equal(JSON.stringify(s).includes('secret'), false);
  assert.equal(JSON.stringify(s).includes(KEY), false);
  assert.equal(safeEncryptionStatus({ ...ON, lastArm: { result: 'hacked', at: 5 } }).lastArm, null);
  assert.deepEqual(safeEncryptionStatus({ ...ON, lastArm: { result: 'sent', at: 1700000000500 } }).lastArm, { result: 'sent', at: 1700000000500 });
  const evidence = { result: 'verified', at: 1700000060000, pageClock: 1700000030000, pushedAt: 1700000000400, source: 'audio', restartAt: null };
  assert.deepEqual(safeEncryptionStatus({ ...ON, lastArm: { result: 'sent', at: 1700000000500 }, lastEvidence: { ...evidence, private: 'secret' } }).lastEvidence, evidence);
  assert.equal(safeEncryptionStatus({ ...ON, lastArm: { result: 'sent', at: 1700000000500 }, lastEvidence: { ...evidence, result: 'maybe' } }).lastEvidence, null);
  assert.equal(safeEncryptionStatus({ ...ON, lastArm: null, lastEvidence: evidence }).lastEvidence, null, 'evidence belongs to a push');
  assert.equal(safeEncryptionStatus({ ...ON, lastArm: { result: 'sent', at: 1700000000500 }, lastEvidence: { ...evidence, result: 'restart_gap', restartAt: 1700000020000 } }).lastEvidence.restartAt, 1700000020000);
  assert.equal(safeEncryptionStatus({ ...ON, enabled: 'yes' }).enabled, false);
  for (const result of ['write_failed', 'no_device_info']) assert.equal(safeEncryptionStatus({ ...ON, lastArm: { result, at: 1700000000500 } }).lastArm.result, result);
  assert.equal(safeEncryptionStatus({ ...ON, lastArm: { result: 'sent', at: 1700000000500, pushedAt: 1700000000400 } }).lastArm.pushedAt, 1700000000400);
  assert.equal(safeEncryptionStatus({ ...ON, lastArm: { result: 'sent', at: 1700000000500, pushedAt: 'x' } }).lastArm.pushedAt, undefined);
  assert.equal(safeEncryptionStatus({ ...ON, armRetriesUsed: true }).armRetriesUsed, true);
  assert.equal(safeEncryptionStatus({ ...ON, armRetriesUsed: 1 }).armRetriesUsed, false);
});

test('inputs are validated before reaching the worker', () => {
  assert.equal(recoveryInput(KEY.toLowerCase()), KEY.toLowerCase());
  assert.throws(() => recoveryInput('<script>'));
  assert.throws(() => recoveryInput(42));
  assert.equal(lastGroupInput(' 4567 '), '4567');
  for (const typed of ['QX 7M', 'QX-7M', 'qx7m', ' q x - 7 m ']) assert.equal(lastGroupInput(typed).toUpperCase(), 'QX7M', typed);
  assert.throws(() => lastGroupInput('QX-7'));
  assert.throws(() => lastGroupInput('QX7M!'));
  assert.throws(() => lastGroupInput('45678'));
  assert.equal(tokenInput('a'.repeat(32)), 'a'.repeat(32));
  assert.throws(() => tokenInput('nope'));
  assert.deepEqual(safePrepared({ recoveryKey: KEY, token: 'b'.repeat(32), extra: 1 }), { recoveryKey: KEY, token: 'b'.repeat(32) });
  assert.throws(() => safePrepared({ recoveryKey: 'short', token: 'b'.repeat(32) }));
  assert.deepEqual(safeRecoveryKeys({ keys: [{ recoveryKey: KEY, createdAt: 1700000000000, current: true }, { recoveryKey: 'bad' }] }), [{ recoveryKey: KEY, createdAt: 1700000000000, current: true }]);
});

test('preload allows exactly the encryption operations main implements', () => {
  const preload = fs.readFileSync(path.join(root, 'electron/preload.cjs'), 'utf8'), main = fs.readFileSync(path.join(root, 'electron/main.cjs'), 'utf8');
  for (const method of ['encryptionPrepare', 'encryptionEnable', 'encryptionResume', 'encryptionDisable', 'encryptionShowRecovery', 'encryptionRestore']) {
    assert.ok(preload.includes(`'${method}'`), method);
    assert.ok(main.includes(`async ${method}(`), method);
  }
  // Re-armed on every connection, after the clock is set and before status/copy.
  assert.equal((main.match(/await syncPendantClock\((native|worker)\);\n\s*await armPendantEncryption\(\1\);/g) || []).length, 2);
});

test('last-group confirmation and restore shape follow the worker rules', () => {
  assert.equal(ui.lastGroupMatches(KEY, '4567'), true);
  assert.equal(ui.lastGroupMatches(KEY, ' 4567 '), true);
  assert.equal(ui.lastGroupMatches(KEY, 'ABCD'), false);
  const qx = KEY.slice(0, -4) + 'QX7M';
  for (const typed of ['QX 7M', 'QX-7M', 'qx7m']) {
    assert.equal(ui.lastGroupMatches(qx, typed), true, typed);
    assert.equal(lastGroupInput(ui.cleanGroup(typed)).toUpperCase(), 'QX7M', 'main accepts what the renderer accepts: ' + typed);
  }
  assert.equal(ui.lastGroupMatches(KEY, ''), false);
  const lower = 'aaaa-bbbb-' + 'cccc-'.repeat(13) + 'dddd';
  assert.equal(ui.lastGroupMatches(lower.toUpperCase(), 'dddd'), true, 'case does not matter');
  assert.equal(ui.lastGroupMatches('OOII', '0011'), true, 'printed look-alikes');
  assert.deepEqual(ui.recoveryGroups(KEY).length, 16);
  assert.equal(ui.recoveryLooksComplete(KEY), true);
  assert.equal(ui.recoveryLooksComplete(KEY.replace(/-/g, ' ').toLowerCase()), true);
  assert.equal(ui.recoveryLooksComplete(KEY.slice(0, -1)), false);
  assert.equal(ui.recoveryLooksComplete(KEY.slice(0, -1) + '9'), false, '9 is not base32');
});

test('badge and state text say on, off, sent, verified, not encrypting, restarted or new key needed', () => {
  const at = 1700000000000, fmt = n => `T${n - at}`;
  assert.deepEqual(ui.encryptionBadge(ui.ENCRYPTION_OFF), { label: 'OFF', tone: '' });
  assert.match(ui.encryptionStateText(ui.ENCRYPTION_OFF, fmt), /off\. The pendant stores recordings without encryption/);
  assert.match(ui.encryptionStateText({ ...ui.ENCRYPTION_OFF, hasKey: true, keyCount: 2 }, fmt), /keeps 2 keys/);
  assert.match(ui.encryptionStateText({ ...ui.ENCRYPTION_OFF, hasKey: true, keyCount: 2 }, fmt), /Turning it on again uses the recovery key you already saved/);
  const sent = { ...ON, armedThisConnection: true, lastArm: { result: 'sent', at: at + 5 } };
  assert.deepEqual(ui.encryptionBadge(sent), { label: 'ON', tone: '' });
  assert.equal(ui.encryptionStateText(sent, fmt, { connected: true }), 'Protection is on. Key sent to the pendant at T5; it will be confirmed from the next recording.');
  assert.equal(ui.encryptionStateText({ ...sent, lastArm: { result: 'armed', at: at + 5 } }, fmt), 'Protection is on. Key sent to the pendant at T5; it will be confirmed from the next recording.');
  const verified = { ...sent, lastEvidence: { result: 'verified', at: at + 60, pageClock: at + 30, source: 'audio', restartAt: null } };
  assert.deepEqual(ui.encryptionBadge(verified), { label: 'ON', tone: 'mint' });
  assert.equal(ui.encryptionStateText(verified, fmt, { connected: true }), 'Protection is on. Recordings since T5 are encrypted (checked T60).');
  const plain = { ...sent, lastEvidence: { result: 'not_encrypting', at: at + 60, pageClock: at + 30, source: 'audio', restartAt: null } };
  assert.deepEqual(ui.encryptionBadge(plain), { label: 'ON · NOT ENCRYPTING', tone: 'red' });
  assert.match(ui.encryptionStateText(plain, fmt, { connected: true }), /^Warning: the pendant recorded without encryption at T30, after the key was sent at T5 and without restarting/);
  assert.deepEqual(ui.encryptionBadge({ ...plain, armedThisConnection: false }), { label: 'ON · NOT ENCRYPTING', tone: 'red' }, 'the warning stays after disconnecting');
  const gap = { ...sent, lastEvidence: { result: 'restart_gap', at: at + 60, pageClock: at + 40, source: 'audio', restartAt: at + 35 } };
  assert.equal(ui.encryptionBadge(gap).tone, 'amber');
  assert.notEqual(ui.encryptionBadge(gap).tone, 'red', 'a restart is the documented gap, not an error');
  assert.match(ui.encryptionStateText(gap, fmt), /restarted at T35, after the key was sent at T5\. As after any restart, it records without encryption until the key is sent again when the pendant next connects/);
  assert.doesNotMatch(ui.encryptionStateText(gap, fmt), /Warning/);
  const earlier = { ...sent, armedThisConnection: false };
  assert.deepEqual(ui.encryptionBadge(earlier), { label: 'ON · WAITING FOR PENDANT', tone: 'amber' }, 'a persisted push is not this connection');
  assert.equal(ui.encryptionStateText(earlier, fmt), 'Protection is on. Key last sent at T5. The key is sent again when the pendant next connects; until then, recordings made after a pendant restart are not protected.');
  assert.match(ui.encryptionStateText(earlier, fmt, { connected: true }), /sent again before the next copy/, 'connected, but a copy was running when it connected');
  assert.match(ui.encryptionStateText({ ...verified, armedThisConnection: false }, fmt), /checked encrypted at T60\. The key is sent again when the pendant next connects/);
  const unconfirmed = { ...ON, lastArm: { result: 'unconfirmed', at: at + 7 } };
  assert.equal(ui.encryptionBadge(unconfirmed).tone, 'amber');
  assert.match(ui.encryptionStateText(unconfirmed, fmt, { connected: true }), /Delivery of the key could not be confirmed at T7\. The key is sent again before the next copy/);
  assert.match(ui.encryptionStateText({ ...unconfirmed, armedThisConnection: true }, fmt), /Key sent to the pendant at T7; this Bluetooth link cannot confirm delivery/);
  for (const s of [sent, verified, gap, earlier, unconfirmed, { ...ON }]) {
    for (const link of [{}, { connected: true }]) assert.doesNotMatch(ui.encryptionStateText(s, fmt, link), /did not confirm|may not be protected/, 'a missing reply is never reported as a failure');
  }
  assert.match(ui.encryptionStateText({ ...ON }, fmt), /^Protection is on\. The key is sent to the pendant when the pendant next connects\.$/);
  assert.match(ui.encryptionStateText({ ...ON }, fmt, { connected: true }), /before the next copy/);
  assert.deepEqual(ui.encryptionBadge({ ...ON, lastArm: null }), { label: 'ON · WAITING FOR PENDANT', tone: 'amber' }, 'never armed yet: the same label always has the same (cautious) tone');
  const changed = { ...ON, deviceKeyChanged: at + 9, lastArm: { result: 'device_changed', at: at + 9 } };
  assert.equal(ui.encryptionBadge(changed).label, 'NEW KEY NEEDED');
  assert.match(ui.encryptionStateText(changed, fmt), /different device key at T9.*Nothing was sent.*new recovery key/);
  assert.match(ui.encryptionStateText({ ...ON, lastArm: { result: 'unsupported', at } }, fmt), /did not report an encryption key/);
  assert.equal(ui.encryptionBadge({ ...ON, lastArm: { result: 'unsupported', at } }).label, 'ON · NOT SUPPORTED');
  assert.equal(ui.encryptionBadge({ ...ON, unreadable: true }).label, 'KEY FILE UNREADABLE');
});

test('state text: failed writes, no device information, disconnects and evidence about an earlier push', () => {
  const at = 1700000000000, fmt = n => `T${n - at}`;
  const failed = { ...ON, lastArm: { result: 'write_failed', at: at + 7 } };
  assert.equal(ui.encryptionBadge(failed).label, 'ON · WAITING FOR PENDANT');
  assert.equal(ui.encryptionStateText(failed, fmt, { connected: true }), 'Protection is on. Sending the key to the pendant failed at T7. It is sent again before the next copy; until then, recordings made after a pendant restart are not protected.');
  assert.match(ui.encryptionStateText({ ...failed, armRetriesUsed: true }, fmt, { connected: true }), /failed at T7\. It is sent again when the pendant next connects/, 'retries used up on this connection');
  const noInfo = { ...ON, lastArm: { result: 'no_device_info', at: at + 8 } };
  assert.match(ui.encryptionStateText(noInfo, fmt, { connected: true }), /At T8 the pendant did not report its device information, so the key was not sent\. It is tried again before the next copy/);
  assert.doesNotMatch(ui.encryptionStateText(noInfo, fmt, { connected: true }), /Delivery|confirmed/);
  // A cached status from before a disconnect still says sent on this connection.
  const sent = { ...ON, armedThisConnection: true, lastArm: { result: 'sent', at: at + 5, pushedAt: at + 4 } };
  assert.deepEqual(ui.encryptionBadge(sent, { connected: false }), { label: 'ON · WAITING FOR PENDANT', tone: 'amber' });
  assert.equal(ui.encryptionStateText(sent, fmt, { connected: false }), 'Protection is on. Key last sent at T5. The key is sent again when the pendant next connects; until then, recordings made after a pendant restart are not protected.');
  assert.deepEqual(ui.encryptionBadge(sent, { connected: true }), { label: 'ON', tone: '' });
  // Plain audio recorded while away, after the push of an earlier connection; the key went out again since.
  const plain = { ...sent, lastEvidence: { result: 'not_encrypting', at: at + 90, pageClock: at + 2, pushedAt: at + 1, source: 'audio', restartAt: null } };
  assert.equal(ui.encryptionBadge(plain, { connected: true }).label, 'ON · NOT ENCRYPTING');
  assert.match(ui.encryptionStateText(plain, fmt, { connected: true }), /without encryption at T2, after the key was sent at T1 and without restarting in between\. Those recordings on the pendant are not protected\. The key was sent again at T5; this warning stays until a recording shows the pendant encrypting\.$/);
  const gap = { ...sent, lastEvidence: { result: 'restart_gap', at: at + 90, pageClock: at + 3, pushedAt: at + 1, source: 'audio', restartAt: at + 2 } };
  assert.match(ui.encryptionStateText(gap, fmt, { connected: true }), /restarted at T2, after the key was sent at T1\. Recordings made after that restart until the key was sent again at T5 are not protected\.$/);
  const verified = { ...sent, lastEvidence: { result: 'verified', at: at + 90, pageClock: at + 3, pushedAt: at + 1, source: 'audio', restartAt: null } };
  assert.equal(ui.encryptionStateText(verified, fmt, { connected: true }), 'Protection is on. Key sent to the pendant at T5. Recordings since T1 were checked encrypted at T90.');
  assert.equal(ui.encryptionStateText({ ...verified, lastEvidence: { ...verified.lastEvidence, pushedAt: at + 4 } }, fmt, { connected: true }), 'Protection is on. Recordings since T4 are encrypted (checked T90).');
});

test('settings component renders the off state with what it protects and the loss warning', () => {
  const { EncryptionSettings, EncryptionDeviceLine } = load('src/Encryption.tsx');
  const { renderToStaticMarkup } = require('react-dom/server');
  const React = require('react');
  const html = renderToStaticMarkup(React.createElement(EncryptionSettings, { status: null, connected: false }));
  assert.match(html, /Protect recordings on the pendant/);
  assert.match(html, /lost or stolen pendant/);
  assert.match(html, /after the pendant restarts it records without encryption until it reconnects/);
  assert.match(html, /status logs/);
  assert.match(html, /lose both this PC and your recovery key/);
  assert.doesNotMatch(html, /checked=""/, 'off by default');
  assert.doesNotMatch(html, /Show recovery key again/, 'no key yet');
  const on = renderToStaticMarkup(React.createElement(EncryptionSettings, { status: { ...ON, armedThisConnection: true, lastArm: { result: 'sent', at: 1700000000000 } }, connected: true }));
  assert.match(on, /Show recovery key again/);
  assert.match(on, /checked=""/);
  assert.match(renderToStaticMarkup(React.createElement(EncryptionDeviceLine, { status: { ...ON, armedThisConnection: true, lastArm: { result: 'sent', at: 1700000000000 } } })), /Key sent to the pendant at .*confirmed from the next recording/);
  assert.match(renderToStaticMarkup(React.createElement(EncryptionDeviceLine, { status: { ...ON, lastArm: { result: 'sent', at: 1700000000000 } }, connected: true })), /sent again before the next copy/);
  const warned = renderToStaticMarkup(React.createElement(EncryptionDeviceLine, { status: { ...ON, armedThisConnection: true, lastArm: { result: 'sent', at: 1700000000000 }, lastEvidence: { result: 'not_encrypting', at: 1700000060000, pageClock: 1700000030000, source: 'audio', restartAt: null } } }));
  assert.match(warned, /class="auto-connect-summary warn"/);
  assert.match(warned, /recorded without encryption/);
  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.match(app, /<EncryptionDeviceLine status=\{state\.encryption\} connected=\{deviceConnected\} \/>/);
});

test('turning protection on reuses the held key unless a new one is needed', () => {
  assert.equal(ui.enableAction(ui.ENCRYPTION_OFF), 'prepare', 'no key yet: make one with a recovery key');
  const held = { ...ui.ENCRYPTION_OFF, hasKey: true, keyCount: 1, bound: true };
  assert.equal(ui.enableAction(held), 'resume', 'off/on keeps the same key and recovery key');
  assert.equal(ui.enableAction({ ...held, deviceKeyChanged: 1700000000000 }), 'prepare', 'a reset pendant needs a new key');
  assert.equal(ui.enableAction({ ...held, unreadable: true }), 'prepare');
  const source = fs.readFileSync(path.join(root, 'src/Encryption.tsx'), 'utf8');
  assert.match(source, /enableAction\(s\) === 'resume'/);
  assert.match(source, /'encryptionResume'/);
});
