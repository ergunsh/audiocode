#!/usr/bin/env bash
# Called only by the release and verification workflows on GitHub runners.
set -euo pipefail
installer="$RUNNER_TEMP/install-blood.sh"
curl -fsSL --retry 3 https://raw.githubusercontent.com/anomalyco/blood/f8aafa0a0107b6367426a711f2c04c5a873538fd/tools/install/install.sh -o "$installer"
echo "274a4dcb8b763c0f565110f77aa764f26b1d46dd071cbed569ecf195ede8adb3  $installer" | shasum -a 256 -c -
sh "$installer" --version 0.0.23
echo "$HOME/.blood/bin" >> "$GITHUB_PATH"
if [[ "$RUNNER_OS" == Linux ]]; then
  if ! cc=$(command -v clang-19 || command -v clang-18 || command -v clang-17 || command -v clang-16); then
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends clang-16 lld-16
    cc=$(command -v clang-16)
  fi
  tools=$(dirname "$(realpath "$cc")")
  if [[ ! -x "$tools/ld.lld" || ! -x "$tools/wasm-ld" ]]; then
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends "lld-${cc##*-}"
  fi
  test -x "$tools/ld.lld"
  test -x "$tools/wasm-ld"
  echo "$tools" >> "$GITHUB_PATH"
  echo "BLOOD_CC=$cc" >> "$GITHUB_ENV"
fi
