#!/usr/bin/env bash
# Compile Starfall v3, its Treasury and the stand-in threshold network with Compact 0.36 and run
# them together in memory.
#   bash starfall-v3/check/run.sh
# The compiler: COMPACTC (a compactc 0.36 binary, or "compact compile" for the Compact tool with
# 0.36 selected); compactc on PATH otherwise.
# The Treasury and the network stand-in are compiled with their keys: the game's cross-contract calls
# check the callee's verifier keys, as the chain does. Starfall itself only needs --skip-zk here.
# (v3 has no deployed build yet, so nothing is compared with a kit as v2's run.sh does.)
set -euo pipefail
cd "$(dirname "$0")"
read -r -a C <<< "${COMPACTC:-compactc}"
"${C[@]}" --version | grep -q '0\.36\.' || { echo "needs Compact 0.36.x (got $("${C[@]}" --version))" >&2; exit 1; }
rm -rf out out-treasury out-network
"${C[@]}" --skip-zk ../src/settlement.compact out
"${C[@]}" ../src/treasury.compact out-treasury
"${C[@]}" network-standin.compact out-network
[ -d node_modules ] || npm install --no-audit --no-fund
node pure.mjs
node game.mjs
node syndicate.mjs
node daily.mjs
node v3.mjs
# keeper.mjs, player.mjs and agent.mjs are v2's (they drive the v2 keeper and its oracle key) and
# aren't run for v3: the v3 keeper asks the network instead and gets its own check when it's written.
echo "Starfall v3: all in-memory checks passed"
