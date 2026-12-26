#!/usr/bin/env bash
set -euo pipefail
BUN_VERSION=1.3.14
cd "$(dirname "$0")/.."
if [[ $(bun --version 2>/dev/null) != "$BUN_VERSION" ]]; then
  echo "Building duckpanel requires Bun $BUN_VERSION" >&2
  exit 1
fi

if (( $# == 0 )); then
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  arch=$(uname -m)
  case "$os" in mingw*|msys*|cygwin*) os=windows ;; esac
  case "$arch" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; esac
  set -- "$os-$arch"
fi

mkdir -p standalone
for target in "$@"; do
  out="standalone/duckpanel-$target"
  case "$target" in
    darwin-arm64|darwin-x64|linux-arm64) runtime=bun-$target ;;
    linux-x64) runtime=bun-linux-x64-baseline ;;
    windows-x64) runtime=bun-windows-x64-baseline; out+=.exe ;;
    *) echo "Unknown target: $target" >&2; exit 2 ;;
  esac
  bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --target="$runtime" --outfile "$out" src/standalone.ts >/dev/null
  echo "$out $(wc -c < "$out" | tr -d ' ') bytes"
done
