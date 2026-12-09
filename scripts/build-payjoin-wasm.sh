#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/../payjoin-send-rs"

echo "Building payjoin-send-rs WASM..."
# The wasm module is cfg(target_arch = "wasm32"); the crate has no wasm feature.
wasm-pack build --target web --release --out-dir ../public/wasm/payjoin

rm -f ../public/wasm/payjoin/.gitignore ../public/wasm/payjoin/package.json

echo "WASM build complete. Output in public/wasm/payjoin/"
ls -lh ../public/wasm/payjoin/
