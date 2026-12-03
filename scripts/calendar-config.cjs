'use strict';
// electron-builder beforePack hook (package.json build.beforePack): writes the calendar
// config the app bundles (build-config/calendar-oauth.json, gitignored) from the committed
// client ids (config/calendar-oauth.json) plus the Google desktop client secret from the
// environment (UNWIND_GOOGLE_CLIENT_SECRET, set for the build only). The secret is never
// kept in the repo.
//
// Google's token endpoint needs the secret even with PKCE, so a build without it bundles
// no Google entry: Connect then says Google is not set up in this version, instead of
// failing at Google's sign-in. Microsoft needs only its client id.
// Run directly to see what would be bundled: node scripts/calendar-config.cjs
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'config', 'calendar-oauth.json');
const OUT = path.join(ROOT, 'build-config', 'calendar-oauth.json');

function bundled(committed, env) {
  const out = { _comment: 'Generated at build time by scripts/calendar-config.cjs (docs/CALENDAR_SETUP.md).' };
  if (committed?.microsoft?.clientId) out.microsoft = { clientId: committed.microsoft.clientId };
  const secret = String(env.UNWIND_GOOGLE_CLIENT_SECRET || '').trim();
  if (committed?.google?.clientId && secret) out.google = { clientId: committed.google.clientId, clientSecret: secret };
  return out;
}

function write(env = process.env, { source = SOURCE, out = OUT, log = console.log } = {}) {
  const committed = JSON.parse(fs.readFileSync(source, 'utf8'));
  if (committed?.google?.clientSecret) throw new Error('config/calendar-oauth.json must not hold the Google client secret; it comes from UNWIND_GOOGLE_CLIENT_SECRET.');
  const value = bundled(committed, env);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(value, null, 2) + '\n');
  const providers = ['google', 'microsoft'].filter(p => value[p]);
  log(`calendar config: ${providers.join(', ') || 'none'} bundled${committed?.google?.clientId && !value.google ? ' (Google left out: UNWIND_GOOGLE_CLIENT_SECRET is not set)' : ''}`);
  return providers;
}

module.exports = async function beforePack() { write(); };
Object.assign(module.exports, { bundled, write, OUT, SOURCE });
if (require.main === module) write();
