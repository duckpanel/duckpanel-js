#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
unset npm_config_allow_scripts
DUCKPANEL_CONTRACT=${DUCKPANEL_CONTRACT:-$(./scripts/contract.sh)}
export DUCKPANEL_CONTRACT
cd packages/cli
npm ci
npm run build
build=$(./scripts/build-standalone.sh)
echo "$build"
DUCKPANEL_BIN="$PWD/${build%% *}" npx vitest run --testTimeout=60000
