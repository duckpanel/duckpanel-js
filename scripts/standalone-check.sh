#!/usr/bin/env bash
# Builds the five self-contained duckpanel files and checks them. Not part of check.sh: it needs
# Bun, and Docker for the Linux files. Every run of a built file talks to 127.0.0.1 only.
set -euo pipefail
cd "$(dirname "$0")/.."
unset npm_config_allow_scripts
DUCKPANEL_CONTRACT=${DUCKPANEL_CONTRACT:-$(./scripts/contract.sh)}
export DUCKPANEL_CONTRACT
# The Linux files run in this image, one digest per platform, with no network at all.
NODE_AMD64=node@sha256:1e2a191da7ef812346099744c3eabe9206ad21fdde53e9c2f5d2eaa76aeb60e0
NODE_ARM64=node@sha256:d7c0d0e26a08caae4633b9be54935402065f0fa12746fbeabc4ce59a2e19c365

cd packages/cli
npm ci
npm run build
./scripts/build-standalone.sh

(cd standalone && shasum -a 256 -c SHA256SUMS)
[[ $(wc -l < standalone/SHA256SUMS | tr -d ' ') == 5 ]]
kind() {
  file -b "standalone/$1" | grep -Eq "$2" || { echo "$1 is not a $2 file" >&2; exit 1; }
}
kind duckpanel-darwin-arm64 'Mach-O 64-bit executable arm64'
kind duckpanel-darwin-x64 'Mach-O 64-bit executable x86_64'
kind duckpanel-linux-x64 'ELF 64-bit LSB.*x86-64'
kind duckpanel-linux-arm64 'ELF 64-bit LSB.*aarch64'
kind duckpanel-windows-x64.exe 'PE32\+ executable.*x86-64'

ran=()
# The whole command-level suite, against one file this machine can run.
suite() {
  DUCKPANEL_BIN="$PWD/standalone/duckpanel-$1" npx vitest run --testTimeout=60000
  ran+=("$1: command-level suite")
}
# The short run in a container that has no network: the stand-in server is inside it.
container() {
  docker run --rm --network none --platform "$2" \
    -v "$PWD/standalone:/standalone:ro" -v "$PWD/scripts/standalone-smoke.mjs:/smoke.mjs:ro" \
    "$3" node /smoke.mjs "/standalone/duckpanel-$1"
  ran+=("$1: short run in a container")
}

# The same short run on this machine. The macOS x64 file gets this one under Rosetta, not the
# suite: Rosetta offers no AVX, so Bun prints a warning before the command's own output there.
short() {
  node scripts/standalone-smoke.mjs "standalone/duckpanel-$1"
  ran+=("$1: short run")
}

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    suite darwin-arm64
    if arch -x86_64 /usr/bin/true 2>/dev/null; then short darwin-x64; fi ;;
  Darwin-x86_64) suite darwin-x64 ;;
  Linux-x86_64) suite linux-x64 ;;
  Linux-aarch64) suite linux-arm64 ;;
esac
if docker info >/dev/null 2>&1; then
  container linux-x64 linux/amd64 "$NODE_AMD64"
  container linux-arm64 linux/arm64 "$NODE_ARM64"
fi

echo
echo "Built and checksummed: $(ls standalone | grep -c '^duckpanel-') files"
for line in ${ran[@]+"${ran[@]}"}; do echo "Run: $line"; done
echo "Not run here: windows-x64 (built only), and any target not listed above"
