#!/usr/bin/env bash
# Called only by the release and verification workflows on GitHub runners.
set -euo pipefail
installer="$RUNNER_TEMP/install-blood.sh"
curl -fsSL --retry 3 https://raw.githubusercontent.com/anomalyco/blood/f8aafa0a0107b6367426a711f2c04c5a873538fd/tools/install/install.sh -o "$installer"
echo "274a4dcb8b763c0f565110f77aa764f26b1d46dd071cbed569ecf195ede8adb3  $installer" | shasum -a 256 -c -
sh "$installer" --version 0.0.23
echo "$HOME/.blood/bin" >> "$GITHUB_PATH"
if [[ "$RUNNER_OS" == Linux ]]; then
  # Keep the glibc 2.35 baseline. Jammy's default archives do not provide
  # the required Clang and LLD pair on either runner architecture.
  key="$RUNNER_TEMP/llvm.asc"
  curl -fsSL --retry 3 https://apt.llvm.org/llvm-snapshot.gpg.key -o "$key"
  echo "8b2a587ffd672c4687e7581dad4b2f6c1bb2ad6b480cd9771ba2ff48e0b8c75d  $key" | shasum -a 256 -c -
  sudo install -m 0644 "$key" /usr/share/keyrings/audiocode-llvm.asc
  echo 'deb [signed-by=/usr/share/keyrings/audiocode-llvm.asc] https://apt.llvm.org/jammy/ llvm-toolchain-jammy-19 main' |
    sudo tee /etc/apt/sources.list.d/audiocode-llvm.list >/dev/null
  sudo apt-get -o Acquire::Retries=3 update
  sudo apt-get -o Acquire::Retries=3 install -y --no-install-recommends clang-19 lld-19
  tools=/usr/lib/llvm-19/bin
  cc="$tools/clang"
  test -x "$cc"
  test -x "$tools/ld.lld"
  test -x "$tools/wasm-ld"
  echo "$tools" >> "$GITHUB_PATH"
  echo "BLOOD_CC=$cc" >> "$GITHUB_ENV"
fi
