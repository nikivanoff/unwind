'use strict';
// electron-builder sign hook (package.json build.win.signtoolOptions.sign): signs one file
// with Azure Artifact Signing through signtool and Microsoft's Artifact Signing dlib. Chosen
// over win.azureSignOptions because that path installs Microsoft's `sign` dotnet tool, which
// needs a .NET SDK; signtool + dlib needs only the .NET 8 runtime.
//
// Auth and account come only from the environment (AZURE_TENANT_ID, AZURE_CLIENT_ID,
// AZURE_CLIENT_SECRET, AZURE_SIGNING_ENDPOINT/ACCOUNT/PROFILE). Without them the build fails
// rather than ship an unsigned exe, unless UNWIND_UNSIGNED=1 asks for an unsigned build (for
// building your own copy). Tools: UNWIND_SIGNTOOL and UNWIND_SIGN_DLIB, or found under
// %LOCALAPPDATA%\TrustedSigning (where the TrustedSigning module puts the
// Microsoft.Windows.SDK.BuildTools and Microsoft.Trusted.Signing.Client NuGet packages).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The signing account, profile and region endpoint come from the same env file as the
// credentials, so no account-specific value is kept in the repo.
const REQUIRED = ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE'];
const account = env => ({ Endpoint: env.AZURE_SIGNING_ENDPOINT, CodeSigningAccountName: env.AZURE_SIGNING_ACCOUNT, CertificateProfileName: env.AZURE_SIGNING_PROFILE });
const TIMESTAMP = 'http://timestamp.acs.microsoft.com';

function newest(dir, test) {
  if (!dir || !fs.existsSync(dir)) return null;
  const found = [];
  const walk = (d, depth) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory() && depth < 6) walk(p, depth + 1); else if (e.isFile() && test(p)) found.push(p); } };
  walk(dir, 0);
  return found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] || null;
}
function tools() {
  const base = path.join(process.env.LOCALAPPDATA || '', 'TrustedSigning');
  const signtool = process.env.UNWIND_SIGNTOOL || newest(path.join(base, 'Microsoft.Windows.SDK.BuildTools'), p => /[\\/]x64[\\/]signtool\.exe$/i.test(p));
  const dlib = process.env.UNWIND_SIGN_DLIB || newest(path.join(base, 'Microsoft.Trusted.Signing.Client'), p => /[\\/]x64[\\/]Azure\.CodeSigning\.Dlib\.dll$/i.test(p));
  if (!signtool || !dlib) throw new Error('Signing tools not found: set UNWIND_SIGNTOOL and UNWIND_SIGN_DLIB, or install the TrustedSigning PowerShell module.');
  return { signtool, dlib };
}

module.exports = async function sign(configuration) {
  if (process.env.UNWIND_UNSIGNED === '1') return;
  for (const name of REQUIRED)
    if (!process.env[name]) throw new Error(`${name} is not set: set the signing variables, or UNWIND_UNSIGNED=1 for an unsigned build.`);
  const { signtool, dlib } = tools();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unwind-sign-'));
  try {
    const metadata = path.join(dir, 'metadata.json');
    fs.writeFileSync(metadata, JSON.stringify(account(process.env)));
    execFileSync(signtool, ['sign', '/v', '/fd', 'SHA256', '/tr', TIMESTAMP, '/td', 'SHA256', '/dlib', dlib, '/dmdf', metadata, configuration.path], { stdio: 'inherit' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
