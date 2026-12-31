#!/usr/bin/env bash
set -euo pipefail
unset npm_config_allow_scripts
DUCKPANEL_CONTRACT=${DUCKPANEL_CONTRACT:-$PWD/$(./scripts/contract.sh)}
export DUCKPANEL_CONTRACT
(cd packages/server && npm ci && npx tsc --noEmit && npm test && npm audit --audit-level=critical)
(cd packages/node && npm ci && npm test && npm audit --audit-level=critical)
(cd packages/web && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
(cd packages/react && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
(cd packages/vue && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
(cd packages/svelte && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
(cd packages/angular && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
(cd packages/react-native && npm ci && npm test && npx tsc --noEmit && npm run build && npm audit --audit-level=critical)
(cd packages/electron && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
(cd packages/cli && npm ci && npx tsc --noEmit && npm run build && npx vitest run && npm audit --audit-level=critical)
./scripts/conformance.sh
