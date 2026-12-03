#!/usr/bin/env python3
"""Assemble official prebuilt Windows x64 binaries. Does not emulate Windows BLE."""
import hashlib, json, pathlib, urllib.request, zipfile, shutil
ROOT=pathlib.Path(__file__).resolve().parents[1]
VERSION='3.13.17'
URL=f'https://www.python.org/ftp/python/{VERSION}/python-{VERSION}-embed-amd64.zip'
CACHE=ROOT/'runtime/cache'; CACHE.mkdir(parents=True,exist_ok=True)
archive=CACHE/f'python-{VERSION}-embed-amd64.zip'
if not archive.exists():
    print('Downloading official Python Windows runtime',flush=True)
    urllib.request.urlretrieve(URL,archive)
out=ROOT/'runtime/windows'
if out.exists(): shutil.rmtree(out)
out.mkdir(parents=True)
with zipfile.ZipFile(archive) as z: z.extractall(out)
site=out/'Lib/site-packages'; site.mkdir(parents=True)
records=[]
wheels=sorted((ROOT/'runtime/wheels').glob('*.whl'))
if not wheels: raise SystemExit('Run the Windows wheel-resolution command first; see scripts/requirements-windows.txt')
for wheel in wheels:
    with zipfile.ZipFile(wheel) as z:
        for info in z.infolist():
            name=info.filename
            if '..' in pathlib.PurePosixPath(name).parts: raise ValueError('Unsafe wheel path')
            parts=name.split('/')
            # Scripts are unnecessary; map wheel data/purelib or platlib into site-packages.
            if parts[0].endswith('.data'):
                if len(parts)<3 or parts[1] not in {'purelib','platlib'}: continue
                name='/'.join(parts[2:])
            target=site/name
            if info.is_dir(): target.mkdir(parents=True,exist_ok=True);continue
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(z.read(info))
        metadata=next((n for n in z.namelist() if n.endswith('.dist-info/METADATA')),None)
        text=z.read(metadata).decode('utf8') if metadata else ''
        fields={}
        for line in text.splitlines():
            if line.startswith(('Name: ','Version: ','License: ','License-Expression: ','Home-page: ')):
                k,v=line.split(': ',1);fields[k]=v
        records.append({'wheel':wheel.name,'sha256':hashlib.sha256(wheel.read_bytes()).hexdigest(),**fields})
# Embedded interpreter isolation: only its own runtime, vendored dependencies, and script directory.
(out/'python313._pth').write_text('python313.zip\n.\nLib/site-packages\nimport site\n')
manifest={'python':{'version':VERSION,'source':URL,'sha256':hashlib.sha256(archive.read_bytes()).hexdigest()},'wheels':records,'notes':'Target binaries assembled on Linux. Transcription requires the supported Microsoft Visual C++ v14 x64 Redistributable (MSVCP runtime not bundled). Windows launch/WinRT/device tests remain required.'}
# Keep entries other prepare scripts own (the llama.cpp engine from prepare_llm_engine.py).
previous=ROOT/'docs/DEPENDENCIES.json'
if previous.exists():
    old=json.loads(previous.read_text())
    if 'llamaCpp' in old: manifest['llamaCpp']=old['llamaCpp']
previous.write_text(json.dumps(manifest,indent=2)+'\n',newline='\n')
print(f'Windows runtime assembled: {len(wheels)} wheels',flush=True)
