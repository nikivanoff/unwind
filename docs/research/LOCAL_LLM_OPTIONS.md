# Local LLM options for Pendant Local

Status: research, 2026-11-26. No code changed. Facts cite sources inline; anything marked **(est.)** is my inference and has not been measured.

## TL;DR: recommendation

| Decision | Primary | Fallback |
|---|---|---|
| (a) Desktop runtime | **llama.cpp `llama-server`** (official Windows Vulkan x64 build), spawned by Electron main on 127.0.0.1 | node-llama-cpp in-process (same engine, same GGUF files) |
| (b) Default bundled model | **Qwen3.5-2B-Instruct, GGUF Q4_K_M (~1.28 GB)** | Gemma 4 E2B-it (Q4, ~3 GB) |
| (b') Optional "better quality" download | **Qwen3.5-4B Q4_K_M (~2.8 GB)** | Gemma 4 E4B-it (Q4, ~5.1-5.4 GB) |
| (c) Embedding model ("Ask") | **Qwen3-Embedding-0.6B GGUF** (Q8 ~0.64 GB, Apache-2.0), served by the same llama-server | EmbeddingGemma-300M (smaller, Gemma license) |
| (d) Mobile | **llama.cpp on device with the same Qwen3.5 GGUF** (one model family/format everywhere) | Gemma 4 E2B via Google LiteRT-LM; Apple Foundation Models / Gemini Nano as "zero-download" extras |

Estimated added installer size: about **1.3-1.4 GB** (llama-server Vulkan build ~40 MB compressed + Qwen3.5-2B Q4_K_M 1.28 GB). The embedding model (+0.4-0.64 GB) should be an opt-in download when "Ask" ships. Shipping the model as a separate first-run sidecar file, rather than inside the portable .exe, is strongly advised (see Risks).

Why this combination: Apache-2.0 everywhere (model, embedder, and llama.cpp is MIT), a single GGUF format across Windows, iOS and Android, native JSON-schema-constrained decoding, and a 2B model that fits the 5-30 s CPU budget for a ~2k-token prompt.

---

## 1. Runtimes

| Runtime | Windows backends | Package size (Win x64) | Structured output | License | Health (Nov 2026) | Mobile |
|---|---|---|---|---|---|---|
| **llama.cpp / llama-server** | CPU, Vulkan (NVIDIA/AMD/Intel), CUDA, ROCm, SYCL, OpenVINO | cpu zip 25.3 MB; vulkan zip 39.2 MB; cuda-12.4 zip 359.7 MB + cudart 391.4 MB ([GitHub API, release b12780, 2026-11-26](https://github.com/ggml-org/llama.cpp/releases)) | GBNF grammar, `--json-schema`, per-request `json_schema`; OpenAI-compatible chat, embeddings and rerank routes; `--api-key`; `/health` returns 503 while loading and 200 when ready ([server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)). Optional llguidance backend ([docs](https://sources.debian.org/src/llama.cpp/8461%2Bdfsg-1/docs/llguidance.md)) | MIT | Very active: several builds per day (b12779 and b12780 on the same day, per GitHub API) | Same release ships android-arm64 (82.9 MB) and an iOS/macOS xcframework (74.8 MB) |
| **node-llama-cpp** | CPU, Vulkan, CUDA prebuilt binaries for win-x64 ([package.json 3.18.1](https://cdn.jsdelivr.net/npm/node-llama-cpp@3.18.1/package.json)) | Prebuilt per-backend npm packages | Enforces a JSON schema at generation time; grammar support ([ecosyste.ms](https://packages.ecosyste.ms/registries/npmjs.org/packages/node-llama-cpp)) | MIT | Active (3.x series) | No; desktop only |
| **llama-cpp-python** | CPU or GPU, but you build the wheel yourself or pick a variant | Wheel plus DLLs | JSON schema and grammar | MIT | Slowing down: the last release found was 0.3.23 on 2026-05-11 ([pepy](https://www.pepy.tech/projects/llama-cpp-python), [ecosyste.ms](https://packages.ecosyste.ms/api/v1/registries/pypi.org/packages/llama-cpp-python)), while upstream releases daily | No |
| **ONNX Runtime GenAI** | CPU, DirectML, WinML execution providers | NuGet/pip packages; ONNX models must be converted per model | llguidance: JSON schema, regex, Lark grammars ([constrained decoding guide](https://www.mintlify.com/microsoft/onnxruntime-genai/guides/constrained-decoding)) | MIT | Still 0.x preview, "subject to change" ([MS Learn](https://learn.microsoft.com/en-us/windows/ai/new-windows-ml/run-genai-onnx-models)); 0.14.1 on 2026-06-02 ([NuGet](https://www.nuget.org/packages/Microsoft.ML.OnnxRuntimeGenAI.Managed/)). DirectML is in "sustained engineering" and new work goes to Windows ML ([MS Learn](https://learn.microsoft.com/en-ca/windows/ai/directml/dml-min-app), [PR #25901](https://app.semanticdiff.com/gh/microsoft/onnxruntime/pull/25901/overview)) | ORT Mobile exists, but the GenAI mobile path is less mature |
| **MLC LLM** | Vulkan, CUDA, CPU (TVM-compiled) | Per-model compiled libraries | JSON schema (XGrammar) | Apache-2.0 | Active: commits in Nov 2026, v0.20.0 ([aiwiki](https://aiwiki.ai/wiki/mlc_llm)); a community thread has asked whether it is abandoned ([TVM forum](https://discuss.tvm.apache.org/t/is-mlc-llm-abandoned/18321)) | iOS and Android SDKs, but every model needs a compile step |
| **LiteRT-LM (Google)** | CPU and GPU on Windows (Intel Lunar Lake numbers published) ([Gemma 4 page](https://developers.google.com/edge/litert-lm/models/gemma-4)) | `.litertlm` model files | Not documented on the model page | Apache-2.0 | Active; replaces the MediaPipe LLM Inference API, which is deprecated on Android and iOS ([guide](https://developers.google.com/edge/mediapipe/solutions/genai/llm_inference)) | First-class Kotlin and Swift |
| **ExecuTorch 1.0** | Desktop is possible, but mobile is the focus | Small runtime; models exported per target | Not built in | BSD | GA in 2025 ([PyTorch blog](https://pytorch.org/blog/introducing-executorch-1-0/)) | Android (XNNPACK, Vulkan, QNN) and iOS (CoreML, XNNPACK) ([docs](https://docs.pytorch.org/executorch/1.0/ios-examples.html)) |

**Verdict.** llama.cpp is the only option that offers all of the following at once: small Windows binaries, vendor-neutral GPU support through Vulkan, built-in JSON-schema decoding, an OpenAI-style HTTP API, embeddings from the same process, a permissive license, a daily release cadence, and official Android and iOS artifacts. ORT GenAI ties you to ONNX conversions and a preview API. MLC needs per-model compilation. LiteRT-LM is the strongest mobile-first alternative but supports only a few models.

Note: the GitHub "latest" pointer currently resolves to a `v1.1.0` tag that contains only `nightly-tag.txt`. Pin a specific `bNNNNN` build in the app's build script instead of fetching "latest".

## 2. Small models (0.5B-4B)

| Model | Q4 size | RAM (est.) | CPU decode | Instr./JSON | Multilingual | License | Official mobile build |
|---|---|---|---|---|---|---|---|
| **Qwen3.5-2B** (Mar 2026) | Q4_K_M ~1.28 GB (one third-party GGUF listing, unverified; the 4-bit total is consistent with [AA](https://artificialanalysis.ai/articles/qwen3-5-small-models)) | Under 2 GB at 4-bit ([Artificial Analysis](https://artificialanalysis.ai/articles/qwen3-5-small-models)) | About 2x the 4B (est.) | Non-thinking by default; hybrid Gated DeltaNet + attention; 262K context ([model card](https://huggingface.co/Qwen/Qwen3.5-2B)) | 201 languages and dialects ([card](https://huggingface.co/Qwen/Qwen3.5-2B)) | Apache-2.0 | None from Qwen, but GGUF runs on llama.cpp mobile; Qwen positions 0.8B/2B for mobile ([aibase](https://news.aibase.com/news/25854)) |
| **Qwen3.5-4B** | Q4_K_M ~2.78 GB ([HF](https://huggingface.co/AlexAtomic/qwen35-4b-GGUF), [bartowski](https://huggingface.co/bartowski/Qwen_Qwen3.5-4B-GGUF)) | About 3 GB at 4-bit ([AA](https://artificialanalysis.ai/articles/qwen3-5-small-models)) | 8.4-9.8 tok/s generation and 58 tok/s prompt on a 4-core Xeon ([bench](https://deemwar-products.github.io/llama-cpu-benchmarks/article-engines), [json](https://deemwar-products.github.io/llama-cpu-benchmarks/api/summary.json)) | Qwen3-4B scored 95/100 on constraint following in a small community test ([OMNIX](https://huggingface.co/datasets/LemOneLabs/OMNIX_Benchmarks_Latest)) | 201 | Apache-2.0 | Same as above |
| **Qwen3.5-0.8B** | Under 1 GB (est.) | Under 2 GB ([AA](https://artificialanalysis.ai/articles/qwen3-5-small-models)) | Fast | Likely too weak for topic segmentation (est.) | 201 | Apache-2.0 | Same as above |
| **Gemma 4 E2B** (Apr 2026) | GGUF Q4_K_M 3.0-3.4 GB ([unsloth](https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/blob/main/gemma-4-E2B-it-Q4_K_M.gguf), [prithivMLmods](https://huggingface.co/prithivMLmods/gemma-4-E2B-it-GGUF)); `.litertlm` 2.58 GB | 3.5 GB peak on Windows Lunar Lake CPU | 30 tok/s CPU and 48 tok/s GPU on Lunar Lake via LiteRT-LM ([Google](https://developers.google.com/edge/litert-lm/models/gemma-4)) | Strong; 128K context ([HF card](https://huggingface.co/google/gemma-4-E2B)) | 140+ languages (Gemma family) | **Apache-2.0** (new for Gemma 4) ([Google blog](https://blog.google/innovation-and-ai/technology/developers-tools/gemma-4/?hl=de)) | **Yes:** LiteRT-LM Android and iOS, 52-56 tok/s on phone GPUs ([Google dev blog](https://developers.googleblog.com/en/blazing-fast-on-device-genai-with-litert-lm/)) |
| **Gemma 4 E4B** | GGUF 5.1-5.4 GB ([unsloth](https://huggingface.co/unsloth/gemma-4-E4B-it-GGUF/blob/main/gemma-4-E4B-it-UD-Q4_K_XL.gguf)); `.litertlm` 3.65 GB | 9.4 GB peak on Lunar Lake CPU (LiteRT-LM) | 8.6 tok/s on a 4-core Xeon ([bench](https://deemwar-products.github.io/llama-cpu-benchmarks/article-engines)); 17 tok/s on Lunar Lake CPU | 100/100 schema compliance in OMNIX (small sample) | Same as E2B | Apache-2.0 | Yes (LiteRT-LM) |
| **LFM2.5-2.6B** (Liquid) | ~1.6 GB (est.) | 2.3 GB peak on iPhone ([AA mobile](https://artificialanalysis.ai/articles/mobile-phone-intelligence-inference)) | Fast | **Best instruction following measured on a phone** (IFBench 59%) ([AA](https://artificialanalysis.ai/articles/mobile-phone-intelligence-inference)) | Fewer languages | **LFM Open License**: free only for entities under $10M annual revenue ([license](https://huggingface.co/LiquidAI/LFM2.5-2.6B/blob/main/LICENSE), [docs](https://docs.liquid.ai/lfm/help/model-license)) | Liquid's LEAP SDK |
| Phi-4-mini (3.8B) | ~2.5 GB | ~3.5 GB | Similar to the 4B models | Good English reasoning | Limited | MIT ([HF](https://huggingface.co/microsoft/Phi-4-mini-instruct)) | No |
| Llama 3.2 1B/3B | 0.8 / 2.0 GB | | | Dated by 2026 | 8 languages | Llama Community License (attribution, 700M MAU cap) ([license](https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct/blob/main/LICENSE.txt)) | ExecuTorch |
| SmolLM3-3B | ~1.9 GB | | | OK | 6 languages | Apache-2.0 ([HF](https://huggingface.co/HuggingFaceTB/SmolLM3-3B)) | No |
| Granite 4.0 Nano (350M-1.5B) | <1 GB | | | Tool and JSON oriented | Limited | Apache-2.0 ([IBM/HF](https://huggingface.co/blog/ibm-granite/granite-4-nano)) | No |

**Latency check for the job** (est., derived from the 4-core Xeon numbers above): a ~2k-token prompt plus ~300 output tokens takes about 35 s prefill + 35 s decode for a 4B model on a weak 4-core CPU, which is over budget. A 2B model roughly halves that, and a modern 8-core laptop is faster again. That puts the **2B in the 5-30 s window on CPU** and makes the 4B suitable for GPU or opt-in use. Measure with `llama-bench` on two or three reference PCs before committing.

**Why Qwen3.5-2B over Gemma 4 E2B as the bundled default:** less than half the file size (1.28 vs ~3 GB GGUF), Apache-2.0, more languages, and non-thinking output by default. Gemma 4 E2B is the better pick if one model must also be the official mobile model through LiteRT-LM, at the cost of about 1.7 GB more installer. LFM2.5 has the best measured instruction following, but its $10M revenue license is a trap for a "possibly commercial" app.

## 3. Embedding models

| Model | Size | Dim | Languages | License | Notes |
|---|---|---|---|---|---|
| **Qwen3-Embedding-0.6B** | Q4_K_M 397 MB, Q8_0 639 MB ([GGUF](https://huggingface.co/Mungert/Qwen3-Embedding-0.6B-GGUF)) | 1024 (MRL), 32K context | 100+ | Apache-2.0 ([Qwen blog](https://qwenlm.github.io/blog/qwen3-embedding)) | MMTEB 64.3-70.7 depending on the source ([card](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)); runs in llama-server `/v1/embeddings` |
| EmbeddingGemma-300M | ~0.2-0.3 GB at Q4/Q8 (est.) | 768, truncatable to 512/256/128 | 100+ | Gemma license (gated), not Apache ([model card](https://ai.google.dev/gemma/docs/embeddinggemma/model_card?hl=en)) | 2K context; Q4_0 loses only 0.3 MMTEB points; no fp16 activations |
| bge-small / gte-small / nomic-embed | 30-140 MB | 384-768 | Mostly English (nomic v2 is multilingual) | MIT / Apache | Smallest option, weaker on non-English |

Pick Qwen3-Embedding-0.6B for license simplicity and quality. Use a second `llama-server` instance in `--embedding` mode, loaded only when indexing or "Ask" runs. Store vectors in SQLite (sqlite-vec) or an equivalent store (not researched here).

## 4. Mobile in 2026

| Option | Platform | Reality |
|---|---|---|
| Apple Foundation Models | iOS 26+, Apple Intelligence devices | Free and zero-download, with guided generation through `@Generable`. **4,096-token limit for the whole session**, covering input, output and schema ([Apple forum](https://developer.apple.com/forums/thread/833642), [TN3193](https://developer.apple.com/tutorials/data/documentation/technotes/tn3193-managing-the-on-device-foundation-model-s-context-window.md)). Enough for title and summary on chunks, but not for full transcripts. |
| ML Kit GenAI Prompt API (Gemini Nano) | Android flagships only (Pixel 9/10, recent Galaxy, Xiaomi, vivo...) ([ML Kit](https://developers.google.com/ml-kit/genai)) | Zero-download where supported, but coverage is fragmented. |
| LiteRT-LM + Gemma 4 E2B | Android + iOS (+ desktop) | Official and fast (52-56 tok/s on GPU) ([Google](https://developers.googleblog.com/en/blazing-fast-on-device-genai-with-litert-lm/)); 2.58 GB model. |
| llama.cpp on device | Android + iOS | Official android-arm64 and xcframework artifacts each release; same GGUF and JSON-schema grammar as desktop. Wrappers such as llama.rn exist for React Native (not evaluated). |
| ExecuTorch / MLC | Android + iOS | Production-grade but each model needs an export or compile step. |

**One family and format across platforms:** llama.cpp + Qwen3.5 GGUF keeps identical prompts, schema grammar and outputs on Windows, Android and iOS. If you later prefer Google's mobile stack, Gemma 4 runs on both llama.cpp (desktop GGUF) and LiteRT-LM (mobile), so the model family stays the same even though the file format differs. Treat Apple FM and Gemini Nano as optional accelerators behind the same internal "LLM provider" interface, not the primary path.

## 5. Integration sketch (Electron main)

**Recommended: spawn `llama-server` as a child process** rather than binding it in-process. A native crash or GPU driver fault then cannot kill the UI. Electron and Node ABI rebuilds disappear. The Python workers can call the same HTTP endpoint. Upgrading means swapping one folder.

```ts
// main/llm.ts (sketch)
const port = await getFreePort();               // bind 127.0.0.1:0, read the port, close
const apiKey = crypto.randomBytes(24).toString('hex');
const exe = path.join(process.resourcesPath, 'llm', hasVulkan ? 'vulkan' : 'cpu', 'llama-server.exe');
const proc = spawn(exe, [
  '-m', modelPath, '--host', '127.0.0.1', '--port', String(port),
  '--api-key', apiKey, '-c', '8192', '-ngl', hasVulkan ? '99' : '0',
  '--threads', String(Math.max(2, os.cpus().length / 2)), '--no-webui',
], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
// Assign the process to a Windows Job Object (or kill on app 'before-quit') so it never orphans.
await pollUntil(() => fetch(`http://127.0.0.1:${port}/health`).then(r => r.status === 200));
// Request: POST /v1/chat/completions with response_format {type:'json_schema', json_schema:{schema}}
//   (or the native json_schema field), temperature 0-0.3, Authorization: Bearer apiKey.
// Hand port and key to the Python workers via env vars; never expose them to the renderer.
```

- GPU selection: try the Vulkan build and fall back to CPU when it fails to start or `/health` never reaches 200. Ship both folders (~65 MB compressed in total). CUDA builds are over 350 MB and not worth bundling.
- Run one job at a time with `--parallel 1`. Use `--sleep-idle`/unload equivalents, or kill the process after N minutes idle, to free 2-3 GB RAM. Lower the process priority so recording and Whisper always win.
- In-process fallback: node-llama-cpp gives typed APIs and schema grammars but must be shipped unpacked from ASAR and adds per-backend prebuilt packages ([node-llama-cpp docs via ecosyste.ms](https://packages.ecosyste.ms/registries/npmjs.org/packages/node-llama-cpp)). If used, run it in a `utilityProcess`, never in main.

## 6. Risks and open questions

1. **Portable .exe size and startup.** Packing 1.3 GB into a self-extracting portable .exe means a slow extraction on every launch. Ship the GGUF as a sidecar file or download it on first run (user opt-in), or switch to an NSIS installer. Decide which.
2. **Qwen3.5 on Vulkan.** The Gated DeltaNet layers had Vulkan correctness and performance issues during 2026 ([#20603](https://github.com/ggml-org/llama.cpp/issues/20603), [#19957](https://github.com/ggml-org/llama.cpp/issues/19957)). CPU is fine. Validate the pinned build on NVIDIA, AMD and Intel iGPU, and keep a CPU fallback.
3. **JSON reliability at 2B.** Grammar decoding guarantees valid JSON but not correct content (topic line numbers, action items). Build a 30-50 transcript eval set and compare Qwen3.5-2B, Gemma 4 E2B and Qwen3.5-4B. Consider splitting the work into two smaller calls (title/summary/actions, then topic boundaries).
4. **8 GB RAM floor.** Whisper + Electron + a 2B model (~2 GB) + KV cache fits. A 4B model plus an embedder at the same time may not. Unload models between jobs.
5. **Mobile context limits.** Apple FM's 4K-token session cap requires chunked prompts. Keep the prompt contract chunk-friendly from day one.
6. **Licenses.** Avoid the LFM (revenue cap) and Llama (attribution, MAU) licenses. EmbeddingGemma carries the Gemma license even though Gemma 4 is Apache. Ship third-party notices (MIT, Apache-2.0).
7. **Unverified numbers.** All CPU speeds here come from third-party benchmarks of mixed quality. Measure with `llama-bench` before freezing defaults.
