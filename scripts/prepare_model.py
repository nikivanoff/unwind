#!/usr/bin/env python3
"""Build-time only: fetch public MIT Whisper Tiny weights; app never downloads models."""
import hashlib, json, pathlib, urllib.request
ROOT = pathlib.Path(__file__).resolve().parents[1]
REPO = 'Systran/faster-whisper-tiny'
revision = 'd90ca5fe260221311c53c58e660288d3deb8d356'
meta = json.load(urllib.request.urlopen('https://huggingface.co/api/models/' + REPO + '/revision/' + revision))
out = ROOT / 'runtime/models/tiny'
out.mkdir(parents=True, exist_ok=True)
files = [x['rfilename'] for x in meta['siblings'] if x['rfilename'] in {'model.bin','config.json','tokenizer.json','preprocessor_config.json','vocabulary.txt','vocabulary.json','README.md'}]
records=[]
for name in files:
    dest=out/name
    url=f'https://huggingface.co/{REPO}/resolve/{revision}/{name}?download=true'
    print('Downloading model asset:', name, flush=True)
    with urllib.request.urlopen(url, timeout=120) as src, dest.open('wb') as target:
        while block := src.read(1024*1024): target.write(block)
    records.append({'name':name,'bytes':dest.stat().st_size,'sha256':hashlib.sha256(dest.read_bytes()).hexdigest()})
manifest={'repository':REPO,'revision':revision,'license':'MIT','source':'https://huggingface.co/'+REPO,'files':records}
(ROOT/'docs/MODEL_MANIFEST.json').write_text(json.dumps(manifest,indent=2)+'\n')
(out/'MODEL_MANIFEST.json').write_text(json.dumps(manifest,indent=2)+'\n')
print('Bundled model ready', flush=True)
