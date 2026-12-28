#!/usr/bin/env bash
# Test both service profiles, leaving the optimized module ready for npm pack.
set -euo pipefail
if [[ ${1:-} == help ]]; then
  echo 'Usage: scripts/wasm/test-lsp.sh'
  exit 0
fi
cd "$(dirname "$0")/../.."
unset WASM_PROFILE WASM_OPT
export WASM_LSP=1

WASM_PROFILE=release WASM_OPT=none scripts/wasm/build.sh
npm --ignore-scripts --prefix npm/wasm test

scripts/wasm/build.sh
npm --ignore-scripts --prefix npm/wasm test
