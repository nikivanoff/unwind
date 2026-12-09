'use strict';
// Account-specific build settings stay out of the repo: the Google
// calendar client secret is added at build time, and the signing account comes from the
// build environment.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const calendarConfig = require('../scripts/calendar-config.cjs');

const ROOT = path.resolve(__dirname, '..');

test('the committed calendar config holds client ids only, never a client secret', () => {
  const committed = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'calendar-oauth.json'), 'utf8'));
  assert.ok(committed.google?.clientId && committed.microsoft?.clientId);
  assert.equal(JSON.stringify(committed).match(/clientSecret|GOCSPX/i), null);
});

test('the build bundles Google only with its secret from the environment', () => {
  const committed = { google: { clientId: 'g-id' }, microsoft: { clientId: 'm-id' } };
  assert.deepEqual(calendarConfig.bundled(committed, { UNWIND_GOOGLE_CLIENT_SECRET: ' s3cret ' }).google, { clientId: 'g-id', clientSecret: 's3cret' });
  const without = calendarConfig.bundled(committed, {});
  assert.equal(without.google, undefined, 'no secret: Google is left out, so Connect says it is not set up');
  assert.deepEqual(without.microsoft, { clientId: 'm-id' });
});

test('the build refuses a committed config that holds a secret, and writes the bundled file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unwind-cal-'));
  try {
    const source = path.join(dir, 'in.json'), out = path.join(dir, 'out', 'calendar-oauth.json');
    fs.writeFileSync(source, JSON.stringify({ google: { clientId: 'g', clientSecret: 'x' } }));
    assert.throws(() => calendarConfig.write({}, { source, out, log() {} }), /must not hold/);
    fs.writeFileSync(source, JSON.stringify({ google: { clientId: 'g' }, microsoft: { clientId: 'm' } }));
    assert.deepEqual(calendarConfig.write({ UNWIND_GOOGLE_CLIENT_SECRET: 'y' }, { source, out, log() {} }), ['google', 'microsoft']);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).google.clientSecret, 'y');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('electron-builder bundles the generated calendar config through the beforePack hook', () => {
  const build = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build;
  assert.equal(build.beforePack, './scripts/calendar-config.cjs');
  assert.ok(build.extraResources.some(r => r.from === 'build-config/calendar-oauth.json' && r.to === 'calendar-oauth.json'));
  assert.ok(!build.extraResources.some(r => r.from === 'config/calendar-oauth.json'), 'never the committed file');
  assert.match(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), /^build-config\/$/m);
});

test('the signing hook takes its account from the environment, not the source', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'sign-windows.cjs'), 'utf8');
  for (const name of ['AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE']) assert.ok(source.includes(name));
  assert.doesNotMatch(source, /codesigning\.azure\.net|(Endpoint|CodeSigningAccountName|CertificateProfileName)\s*:\s*['"`]/, 'no account value written in the source');
  const envScript = path.join(ROOT, 'scripts', 'sign-env.ps1'); // a local helper, absent from some copies
  if (fs.existsSync(envScript))
    assert.ok(!fs.readFileSync(envScript, 'utf8').includes(path.dirname(path.dirname(ROOT))), 'no absolute path to this machine\'s folders');
});

test('UNWIND_UNSIGNED=1 builds without signing; otherwise missing settings fail the build', async () => {
  const sign = require('../scripts/sign-windows.cjs');
  const saved = { ...process.env };
  try {
    for (const k of Object.keys(process.env)) if (k.startsWith('AZURE_') || k === 'UNWIND_UNSIGNED') delete process.env[k];
    await assert.rejects(() => sign({ path: 'x.exe' }), /AZURE_TENANT_ID is not set/);
    process.env.UNWIND_UNSIGNED = '1';
    await sign({ path: 'x.exe' });
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});

test('package checks record the signer by name only, never the certificate address', () => {
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'verify_portable.py'), 'utf8'), /return SIGNER\b/);
  const checks = fs.readdirSync(path.join(ROOT, 'docs', 'package-checks')).filter(n => n.endsWith('.json'));
  for (const name of checks) {
    const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'package-checks', name), 'utf8'));
    for (const subject of Object.values(report.checks?.signedFiles || {})) assert.doesNotMatch(subject, /,/, name);
  }
});

test('the installer adds a Start menu shortcut and an uninstaller, asks about the desktop, and keeps recordings', () => {
  const nsis = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.nsis;
  assert.equal(nsis.oneClick, false);
  assert.equal(nsis.perMachine, false, 'no administrator prompt');
  assert.equal(nsis.createStartMenuShortcut, true);
  assert.equal(nsis.createDesktopShortcut, false, 'the desktop shortcut is asked, not assumed');
  assert.equal(nsis.deleteAppDataOnUninstall, false, 'uninstalling never deletes recordings');
  const script = fs.readFileSync(path.join(ROOT, nsis.include), 'utf8');
  const install = script.slice(script.indexOf('!macro customInstall'), script.indexOf('!macro customUnInstall'));
  const uninstall = script.slice(script.indexOf('!macro customUnInstall'));
  assert.match(install, /MessageBox MB_YESNO[^\n]*desktop[^\n]*\/SD IDNO IDNO/i, 'asks; a silent install answers No');
  const link = String.raw`"$DESKTOP\${SHORTCUT_NAME}.lnk"`;
  assert.ok(install.includes('CreateShortCut ' + link), 'creates the desktop shortcut on Yes');
  assert.ok(uninstall.includes('Delete ' + link), 'uninstall removes the desktop shortcut');
  const commands = script.split('\n').filter(line => !line.trim().startsWith(';')).join('\n');
  assert.doesNotMatch(commands, /APPDATA|RMDir/i, 'the installer script never touches the data folder');
});
