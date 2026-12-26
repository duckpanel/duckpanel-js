#!/usr/bin/env bash
set -euo pipefail
unset npm_config_allow_scripts
(cd packages/electron && npm ci && npm run build && node -e "require('electron')")
(cd packages/electron/test/packaging && npm ci --ignore-scripts && node --test packaging.mjs)
