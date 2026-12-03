#!/usr/bin/env python3
"""Assemble the bundled local AI engine: llama.cpp llama-server (MIT), Windows x64, Vulkan build.

Pinned to release b12774 (= llama.cpp v1.1.0). The archive and the license are checked
against SHA-256 before use. Only the files llama-server needs are copied to runtime/llama
(the CPU backends for every x64 CPU generation, the Vulkan GPU backend, and the OpenMP
runtime); electron-builder packs that folder as resources/llm-engine.
Models are not bundled: the app downloads them with the user's consent (electron/llm_engine.cjs).
"""
import hashlib, json, pathlib, shutil, urllib.request, zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
BUILD = 'b12774'
ARCHIVE = f'llama-{BUILD}-bin-win-vulkan-x64.zip'
URL = f'https://github.com/ggml-org/llama.cpp/releases/download/{BUILD}/{ARCHIVE}'
SHA256 = 'd29a16265d26ef7598209caaf1a544cbfa6abe2858c24b0ce4ae6bff87a76f22'
LICENSE_URL = f'https://raw.githubusercontent.com/ggml-org/llama.cpp/{BUILD}/LICENSE'
LICENSE_SHA256 = '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d'
OPENMP_LICENSE_SHA256 = 'fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4'
CPU_VARIANTS = ['alderlake', 'cannonlake', 'cascadelake', 'cooperlake', 'haswell', 'icelake', 'ivybridge',
                'piledriver', 'sandybridge', 'sapphirerapids', 'skylakex', 'sse42', 'x64', 'zen4']
FILES = ['llama-server.exe', 'llama-server-impl.dll', 'llama-common.dll', 'llama.dll', 'mtmd.dll', 'ggml.dll',
         'ggml-base.dll', 'ggml-vulkan.dll', 'libomp.dll'] + [f'ggml-cpu-{v}.dll' for v in CPU_VARIANTS]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch(url: str, target: pathlib.Path, expected: str) -> bytes:
    if not target.exists():
        print('Downloading', url, flush=True)
        request = urllib.request.Request(url, headers={'User-Agent': 'unwind-build'})
        with urllib.request.urlopen(request, timeout=120) as response:
            target.write_bytes(response.read())
    data = target.read_bytes()
    if sha256(data) != expected:
        target.unlink()
        raise SystemExit(f'{target.name} does not match its pinned SHA-256; deleted it. Nothing was assembled.')
    return data


def main() -> None:
    cache = ROOT / 'runtime/cache/llama'
    cache.mkdir(parents=True, exist_ok=True)
    fetch(URL, cache / ARCHIVE, SHA256)
    license_text = fetch(LICENSE_URL, cache / 'LICENSE-llama.cpp', LICENSE_SHA256)
    out = ROOT / 'runtime/llama'
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    records = []
    with zipfile.ZipFile(cache / ARCHIVE) as archive:
        names = {pathlib.PurePosixPath(n).name: n for n in archive.namelist() if not n.endswith('/')}
        missing = [f for f in FILES if f not in names]
        if missing:
            raise SystemExit(f'The archive is missing {missing}')
        for name in FILES:
            data = archive.read(names[name])
            (out / name).write_bytes(data)
            records.append({'file': name, 'bytes': len(data), 'sha256': sha256(data)})
        openmp = archive.read(names['LICENSE-LLVM-OpenMP'])
    if sha256(openmp) != OPENMP_LICENSE_SHA256:
        raise SystemExit('LICENSE-LLVM-OpenMP does not match its pinned SHA-256.')
    licenses = ROOT / 'docs/licenses'
    (licenses / 'llama.cpp-MIT.txt').write_bytes(license_text)
    (licenses / 'LLVM-OpenMP-Apache-2.0-with-LLVM-exception.txt').write_bytes(openmp)

    manifest_path = ROOT / 'docs/DEPENDENCIES.json'
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    manifest['llamaCpp'] = {
        'name': 'llama.cpp llama-server', 'version': 'v1.1.0', 'build': BUILD, 'license': 'MIT',
        'source': URL, 'sha256': SHA256, 'licenseSource': LICENSE_URL,
        'bundledAs': 'resources/llm-engine', 'files': records,
        'includes': 'libomp.dll (LLVM OpenMP, Apache-2.0 WITH LLVM-exception)',
        'models': 'Not bundled. Downloaded on first use with consent from pinned Hugging Face revisions and checked by SHA-256; see electron/llm_engine.cjs.',
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n', newline='\n')
    total = sum(r['bytes'] for r in records)
    print(f'Local AI engine assembled: {len(records)} files, {total / 1e6:.1f} MB in runtime/llama', flush=True)


if __name__ == '__main__':
    main()
