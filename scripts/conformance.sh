#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
contract=${DUCKPANEL_CONTRACT:-$(./scripts/contract.sh)}
(cd packages/web && npm run build) >&2
node "$contract/dist/cli.js" --adapter "node packages/web/conformance/adapter.mjs" | tee docs/conformance/contract-1.3.txt

(cd packages/server && npm run build) >&2
runtimes=(node deno bun workerd)
pids=()
for runtime in "${runtimes[@]}"; do
  case "$runtime" in
    node|bun) adapter="$runtime packages/server/conformance/adapter.mjs" ;;
    deno) adapter="deno run -A packages/server/conformance/adapter.mjs" ;;
    workerd) adapter="node packages/server/conformance/workerd-bridge.mjs" ;;
  esac
  node "$contract/dist/cli.js" --adapter "$adapter" >"docs/conformance/contract-1.3-server-$runtime.txt" &
  pids+=("$!")
done

result=0
for i in "${!runtimes[@]}"; do
  wait "${pids[$i]}" || result=1
  echo "Server (${runtimes[$i]})" >&2
  cat "docs/conformance/contract-1.3-server-${runtimes[$i]}.txt"
done

(cd packages/electron && npm run build) >&2
node "$contract/dist/cli.js" --adapter "node packages/electron/conformance/adapter.mjs" | tee docs/conformance/contract-1.3-electron.txt || result=1

(cd packages/react-native && npm run build) >&2
node "$contract/dist/cli.js" --adapter "node packages/react-native/conformance/adapter.mjs" | tee docs/conformance/contract-1.3-react-native.txt || result=1

for attempt in {0..50}; do
  leaked=$(ps -axo pid=,command= | awk 'index($0, ENVIRON["PWD"] "/") && /workerd/')
  [[ -z "$leaked" ]] && break
  if (( attempt == 50 )); then
    printf 'Leaked workerd processes:\n%s\n' "$leaked" >&2
    result=1
    break
  fi
  sleep 0.1
done
exit "$result"
