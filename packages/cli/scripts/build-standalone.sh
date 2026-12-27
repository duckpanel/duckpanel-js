#!/usr/bin/env bash
# Builds the self-contained duckpanel files into packages/cli/standalone (git-ignored).
# With no argument: all five targets and their SHA256SUMS. With target names: only those files.
# A target other than this machine's own makes Bun download that platform's runtime once.
set -euo pipefail
BUN_VERSION=1.3.14
ALL=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64)
cd "$(dirname "$0")/.."
if [[ $(bun --version 2>/dev/null) != "$BUN_VERSION" ]]; then
  echo "Building duckpanel requires Bun $BUN_VERSION" >&2
  exit 1
fi

all=false
if (( $# == 0 )); then
  all=true
  set -- "${ALL[@]}"
  rm -rf standalone
fi

mkdir -p standalone
# Checksums are written only by a full build, so one of a few files must not leave old ones.
rm -f standalone/SHA256SUMS
for target in "$@"; do
  out="standalone/duckpanel-$target"
  case "$target" in
    darwin-arm64|darwin-x64|linux-arm64) runtime=bun-$target ;;
    # Baseline: runs on any x64 processor, which older build machines and emulators need.
    # (Bun has no separate baseline runtime for macOS x64.)
    linux-x64) runtime=bun-linux-x64-baseline ;;
    windows-x64) runtime=bun-windows-x64-baseline; out+=.exe ;;
    *) echo "Unknown target: $target" >&2; exit 2 ;;
  esac
  # Reading .env and bunfig.toml is off: the command reads only the real environment.
  bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --target="$runtime" --outfile "$out" src/standalone.ts >/dev/null
  echo "$out $(wc -c < "$out" | tr -d ' ') bytes"
done

if $all; then
  (cd standalone && shasum -a 256 duckpanel-* > SHA256SUMS)
  echo "standalone/SHA256SUMS"
fi
