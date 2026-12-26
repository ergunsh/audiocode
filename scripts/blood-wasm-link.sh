#!/bin/sh
# LLVM's wasm linker needs an explicit memory budget and the host imports.
exec "${AUDIOCODE_WASM_LD:-wasm-ld}" "$@" --allow-undefined --export-memory --max-memory=536870912 -z stack-size=4194304
