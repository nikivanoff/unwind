#!/usr/bin/env python3
"""Structural verification only: does not launch Windows or prove Bluetooth works."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('exe', type=Path)
parser.add_argument('--sevenzip', default=shutil.which('7zz') or shutil.which('7z'))
parser.add_argument('--allow-no-google', action='store_true', help='accept a build without Google calendar sign-in')
parser.add_argument('--unsigned', action='store_true', help='accept an unsigned build (UNWIND_UNSIGNED=1)')
args = parser.parse_args()
if not args.sevenzip:
    parser.error('Supply --sevenzip with a trusted 7-Zip executable')
exe = args.exe.resolve()
version = json.loads((ROOT / 'package.json').read_text())['version']

def command(*parts):
    result = subprocess.run([str(p) for p in parts], capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    return result.stdout

def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

SIGNER = os.environ.get('UNWIND_SIGNER', 'CN=Nik Ivanoff')  # whose signature a signed build must carry
signed_files = {}

def signature(path):
    """Authenticode status and signer subject of a file (PowerShell Get-AuthenticodeSignature)."""
    script = ("$s = Get-AuthenticodeSignature -LiteralPath $env:SIGNED_FILE; "
              "[pscustomobject]@{status=[string]$s.Status; subject=[string]$s.SignerCertificate.Subject; "
              "timestamped=[bool]$s.TimeStamperCertificate} | ConvertTo-Json -Compress")
    result = subprocess.run(['powershell', '-NoProfile', '-Command', script], capture_output=True, text=True,
                            env={**os.environ, 'SIGNED_FILE': str(path)})
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    return json.loads(result.stdout)

def our_signature(path):
    """The build's own Authenticode signature: Valid, the expected signer, timestamped."""
    found = signature(path)
    if found['status'] != 'Valid' or not found['subject'].startswith(SIGNER + ',') or not found['timestamped']:
        raise AssertionError(f'{path.name}: expected a valid, timestamped signature by {SIGNER}, got {found["status"]}')
    return SIGNER  # the report keeps the signer's name only, not the certificate's address fields

def compare_tree(source, target):
    """Every file byte for byte, except an .exe the build signed: the source copy is unsigned
    and the bundled copy carries the build's signature."""
    count = 0
    for source_file in source.rglob('*'):
        if not source_file.is_file():
            continue
        destination = target / source_file.relative_to(source)
        if not destination.is_file():
            raise AssertionError('Missing bundled file: ' + str(source_file.relative_to(ROOT)))
        if digest(source_file) != digest(destination):
            relative = source_file.relative_to(ROOT).as_posix()
            if source_file.suffix.lower() != '.exe' or signature(source_file)['status'] != 'NotSigned':
                raise AssertionError('Different bundled file: ' + relative)
            signed_files[relative] = our_signature(destination)
        count += 1
    return count

def amd64(path):
    with path.open('rb') as stream:
        if stream.read(2) != b'MZ':
            raise AssertionError('Not a PE file')
        stream.seek(0x3c)
        stream.seek(struct.unpack('<I', stream.read(4))[0])
        if stream.read(4) != b'PE\0\0' or struct.unpack('<H', stream.read(2))[0] != 0x8664:
            raise AssertionError('Expected Windows AMD64 payload')

with tempfile.TemporaryDirectory(prefix='pendant-package-') as temp:
    temp = Path(temp)
    print('Checking outer NSIS archive...', flush=True)
    command(args.sevenzip, 't', exe)
    command(args.sevenzip, 'x', '-y', '-o' + str(temp / 'outer'), exe)
    payloads = list((temp / 'outer').rglob('app-64.7z'))
    if len(payloads) != 1:
        raise AssertionError('Expected one x64 application payload')
    print('Checking embedded archive...', flush=True)
    command(args.sevenzip, 't', payloads[0])
    unpacked = temp / 'payload'
    command(args.sevenzip, 'x', '-y', '-o' + str(unpacked), payloads[0])
    resources = unpacked / 'resources'
    print('Checking app source and bundled resources...', flush=True)
    javascript = """
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const asar=require('@electron/asar');
const root=process.argv[1], archive=process.argv[2];
const sourcePackage=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
assert.equal(JSON.parse(asar.extractFile(archive,'package.json').toString()).version,sourcePackage.version);
let count=0;
for(const folder of ['electron','dist-ui']){
 function visit(dir){for(const item of fs.readdirSync(dir,{withFileTypes:true})){
  const full=path.join(dir,item.name);if(item.isDirectory())visit(full);else{
   const relative=path.relative(root,full); // asar lookups use the platform separator
   assert.deepEqual(asar.extractFile(archive,relative),fs.readFileSync(full),relative);count++;
  }
 }}visit(path.join(root,folder));
}
console.log(count);
"""
    app_files = int(command('node', '-e', javascript, ROOT, resources / 'app.asar').strip())
    worker_files = compare_tree(ROOT / 'worker', resources / 'worker') if not list((ROOT / 'worker').glob('__pycache__')) else 0
    if worker_files == 0:
        worker_files = 0
        for source in (ROOT / 'worker').rglob('*.py'):
            target = resources / 'worker' / source.relative_to(ROOT / 'worker')
            if not target.exists() or digest(source) != digest(target):
                raise AssertionError('Different worker source: ' + source.name)
            worker_files += 1
    runtime_files = compare_tree(ROOT / 'runtime/windows', resources / 'python')
    model_files = compare_tree(ROOT / 'runtime/models', resources / 'models')
    # Bundled local AI engine (llama.cpp llama-server): exactly the files prepare_llm_engine.py assembled.
    engine_files = compare_tree(ROOT / 'runtime/llama', resources / 'llm-engine')
    if engine_files < 20:
        raise AssertionError('The local AI engine is incomplete; run scripts/prepare_llm_engine.py')
    for name in ('GETTING_STARTED.md', 'USER_GUIDE.md', 'DEPENDENCIES.json'):
        if digest(ROOT / 'docs' / name) != digest(resources / name):
            raise AssertionError('Different bundled document: ' + name)
    # Calendar sign-in config (scripts/calendar-config.cjs): which providers are bundled, never the values.
    calendar = json.loads((resources / 'calendar-oauth.json').read_text())
    calendar_providers = sorted(p for p in ('google', 'microsoft') if (calendar.get(p) or {}).get('clientId'))
    if 'google' in calendar_providers and not calendar['google'].get('clientSecret'):
        raise AssertionError('Google is bundled without its client secret')
    if 'google' not in calendar_providers and not args.allow_no_google:
        raise AssertionError('Google calendar sign-in is not bundled: set UNWIND_GOOGLE_CLIENT_SECRET for the build or pass --allow-no-google')
    amd64(unpacked / 'UnWind.exe')
    amd64(resources / 'python/python.exe')
    amd64(resources / 'llm-engine/llama-server.exe')
    # Signed build: the app, the engine and the outer exe carry the build's signature.
    if not args.unsigned:
        signed_files['UnWind.exe'] = our_signature(unpacked / 'UnWind.exe')
        signed_files[exe.name] = our_signature(exe)
        if 'runtime/llama/llama-server.exe' not in signed_files:
            raise AssertionError('llama-server.exe was not signed by the build')
    report = {'pass': True, 'appVersion': version, 'sha256': digest(exe), 'bytes': exe.stat().st_size,
              'checks': {'nsisArchive': True, 'embeddedArchive': True, 'amd64ElectronAndPython': True,
                         'exactAppFiles': app_files, 'exactWorkerSources': worker_files,
                         'exactRuntimeFiles': runtime_files, 'exactModelFiles': model_files,
                         'exactLlmEngineFiles': engine_files, 'amd64LlmEngine': True,
                         'signedFiles': signed_files, 'calendarProviders': calendar_providers},
              'limitation': 'Structural verification only. Windows launch, DPAPI and physical BLE/audio are not tested. The system Microsoft C++ x64 runtime prerequisite remains.'}
    # The installer (…-Setup.exe) and the portable exe each get their own report.
    kind = '-setup' if '-setup.' in exe.name.lower() else ''
    report['file'] = exe.name
    output = ROOT / 'docs' / 'package-checks' / ('PACKAGE_CHECK_' + version + kind + '.json')
    output.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2), flush=True)
