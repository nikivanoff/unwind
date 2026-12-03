#!/usr/bin/env bash
# Source-only finite verification; no hardware control or external deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="$(node -p "require('./package.json').version")"
export PENDANT_PYTHON="${PENDANT_PYTHON:-/tmp/pendant-local-test-venv/bin/python}"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1
export HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
STAMP="${VERSION//./}"
echo "Node tests ($VERSION)…"
node --test tests/test_*.cjs >"/tmp/node-${STAMP}-final.log" 2>&1
 tail -n 10 "/tmp/node-${STAMP}-final.log"
echo 'Native Python tests…'
"$PENDANT_PYTHON" -m unittest discover -s tests -p 'test_worker*.py' -v >"/tmp/python-${STAMP}-final.log" 2>&1
 tail -n 7 "/tmp/python-${STAMP}-final.log"
echo 'Production TypeScript/Vite build…'
npm run build:ui >"/tmp/ui-${STAMP}-final.log" 2>&1
 tail -n 7 "/tmp/ui-${STAMP}-final.log"
for suite in desktop_stored desktop_capture desktop_connection desktop_smoke desktop_runtime desktop_refinements desktop_polling desktop_autotranscription; do
 echo "Real Electron: $suite…"
 xvfb-run -a node "tests/$suite.cjs" >"/tmp/${suite}-${STAMP}-final.log" 2>&1
 tail -n 5 "/tmp/${suite}-${STAMP}-final.log"
done
echo 'Real Tiny inference with sockets blocked…'
for profile in manual background; do
 PENDANT_RESOURCE_PROFILE="$profile" "$PENDANT_PYTHON" tests/test_offline_transcription.py >"/tmp/offline-${profile}-${STAMP}-final.log" 2>&1
 cat "/tmp/offline-${profile}-${STAMP}-final.log"
done
echo "All finite source/native/desktop/offline checks passed for $VERSION."
