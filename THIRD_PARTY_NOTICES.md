# Third-party notices — UnWind

UnWind is independent of Limitless, Omi, and BasedHardware. Product names identify compatible hardware and reviewed source; no affiliation or hardware endorsement is claimed.

## Omi / Based Hardware — adapted Limitless packet codec

The Python protocol port is based on reviewed Omi Limitless Dart and Kotlin implementations. Primary reviewed repository commit: `506592ee45749a9dbf60e7099a7d5ce9b949b4b5`; earlier retrieved Kotlin/Dart reference: `31a07230bb2f7cdbb44bd03f952335f9692faf8d`. Source: https://github.com/BasedHardware/omi . Original complete notice is bundled in `licenses/OMI-MIT.txt` and source `docs/licenses/OMI-MIT.txt`.

MIT License  
Copyright (c) 2024 Based Hardware Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Other reverse-engineering work credited

Their published findings informed UnWind's implementation (pinned links in `docs/PROTOCOL.md`).

- **MAkcanca/pendant-cli** (https://github.com/MAkcanca/pendant-cli): the pendant's audio-encryption scheme (`worker/pendant_crypto.py`) and the command, status and FlashPage message schemas.
- **girlflipwebsite-spec/limitless-pendant**: a no-delete downloader and its GATT write-with-response behaviour.
- **Aldrin Jenson**, "Limitless pendant second life" (https://aldrinjenson.com/posts/limitless-pendant-second-life/): a local stored-retrieval report on firmware 1.1.20.

## Bundled speech model

Whisper Tiny weights were converted by SYSTRAN to faster-whisper/CTranslate2. Original OpenAI Whisper and the converted model identify MIT licensing. The original notice is in `licenses/WHISPER-MIT.txt`. Source/model card: https://huggingface.co/Systran/faster-whisper-tiny . The exact revision and per-file hashes are recorded in the installed `models/tiny/MODEL_MANIFEST.json` and source `docs/MODEL_MANIFEST.json`. Weights run locally and are not modified. Their inclusion does not guarantee transcription accuracy or suitability for sensitive decisions.

## Runtime and libraries

Official CPython Windows embeddable binaries include their `LICENSE.txt`. Electron carries its MIT license and Chromium notices in the generated application's accompanying license files. React and lucide-react are MIT / ISC respectively; upstream notices are retained in source dependency metadata and the generated notices below. Bleak, faster-whisper, CTranslate2, and many helper libraries are MIT; PyAV uses BSD licensing and includes separately licensed FFmpeg libraries. Cryptography has Apache-2.0/BSD licensing; NumPy BSD licensing; ONNX Runtime MIT licensing. The authoritative installed metadata and full texts are the bundled Python `Lib/site-packages/*.dist-info` license files, native DLL companion notices, and `DEPENDENCIES.json` provenance. Public source repositories include https://github.com/PyAV-Org/PyAV , https://ffmpeg.org/ , https://github.com/SYSTRAN/faster-whisper , https://github.com/OpenNMT/CTranslate2 , https://github.com/hbldh/bleak , and https://github.com/pyca/cryptography .

Do not remove bundled native runtime/license files when redistributing. The package assembler retains wheel license metadata. Broader redistribution should include a dependency/legal review of the exact native builds, especially the FFmpeg build's licensing/source obligations, rather than treating this project MIT license as covering all DLLs. A model/dependency manifest is not a substitute for full license terms. No NVIDIA CUDA/cuDNN runtime is required or bundled for this CPU-only prototype.
