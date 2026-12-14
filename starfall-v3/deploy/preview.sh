#!/usr/bin/env bash
# Starfall v3 on Midnight Preview, from the Lunardraw VM, as root: the test game for the Nightcast
# threshold network running there (Nightcast's network/threshold/vm/pnet.sh). Kept apart from
# everything live: its own checkout (/root/Lunardraw-v3: the live /root/Lunardraw and v2's
# /root/Lunardraw-v2 are left alone), its own keys and wallet (/root/nightcast-preview/starfall-v3),
# the Preview proof server (127.0.0.1:6305, container preview-proof) and its own process name.
#
#   bash preview.sh setup          the checkout at /root/Lunardraw-v3 (main), built; the v3 contracts
#                                  compiled with their keys (10-20 minutes the first time); the network
#                                  contract's build copied from /root/Nightcast-preview; every v3 check
#   bash preview.sh wallet         the keeper's own wallet (made once; prints its address)
#   bash preview.sh deploy         a rehearsal deployment: Treasury and game, bound to the network
#                                  contract, locked and checked, 100 tNIGHT deposited, from the Preview
#                                  wallet. Test keys made and kept in $DATA/keys (mode 600)
#   bash preview.sh keeper-start   the keeper in the background (started again if it stops): a draw
#                                  every $EVERY seconds, each one's value asked of the network
#   bash preview.sh keeper-stop    stop it (only this keeper)
#   bash preview.sh keeper-log [n] whether it is running, and the end of its log
#   bash preview.sh status         the draws, and any request waiting on the network
#   bash preview.sh player-wallet  a test player's own wallet (made once; prints its address: send it
#                                  tNIGHT from the Preview wallet, as the line it prints says)
#   bash preview.sh buy [games]    one ticket in the draw on sale from the player's wallet: [games]
#                                  QuickPicks (1 by default), or LINES="2,4,8,10,14,16,19; ..." for
#                                  your own. Not within 30 minutes after a draw time: the keeper's
#                                  numbers proof then needs most of the proof server's memory.
#                                  A new wallet's first purchase waits (up to DUST_WAIT=90 minutes)
#                                  until it has made 2 DUST for the fee
#
# Prints no secrets.
set -euo pipefail
V3=/root/Lunardraw-v3
BRANCH="${BRANCH:-main}"
CC="${COMPACTC:-/root/compactc-0.36/compactc}"
NETOUT=/root/Nightcast-preview/network/threshold/check/out-net
NETRECORD=/root/nightcast-preview/threshold/preview-stage14.json
DATA=/root/nightcast-preview/starfall-v3
PREVIEW_WALLET=/root/nightcast-preview/wallet.secret
KEEPER_WALLET=$DATA/keeper-wallet.secret
PLAYER_WALLET=$DATA/player-wallet.secret
PORT=6305
EVERY="${EVERY:-10800}"
OUT="$V3/starfall-v3/deploy/out"
export PATH="/root/.local/bin:$PATH"
say() { printf '\n== %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run this as root on the VM"
proof_up() { curl -sf "http://127.0.0.1:$PORT/health" >/dev/null || die "the Preview proof server on $PORT isn't answering: bash /root/Nightcast-preview/network/threshold/vm/pnet.sh proof-start"; }
net_contract() { node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).contractAddress)' "$NETRECORD"; }
keeper_running() { pgrep -f "starfall-v3-keeper-loop" >/dev/null || pgrep -f "Lunardraw-v3/cli/dist/main.js starfall-v3 keeper --network preview" >/dev/null; }

case "${1:-}" in
  setup)
    say "1. Compact 0.36"
    "$CC" --version 2>/dev/null | grep -q '^0\.36\.' || die "no Compact 0.36 at $CC (Starfall v2's setup-vm.sh installs it there; or give COMPACTC=<path>)"
    echo "compactc $("$CC" --version) at $CC"
    compact compile --version >/dev/null 2>&1 || die "the Compact tool (0.31, for the package build) isn't on PATH"
    say "2. The checkout at $V3 ($BRANCH)"
    if [ ! -d "$V3/.git" ]; then git clone --branch "$BRANCH" "$(git -C /root/Lunardraw remote get-url origin)" "$V3"; fi
    cd "$V3"
    git fetch -q origin
    git checkout -q "$BRANCH"
    git pull -q --ff-only origin "$BRANCH"
    git submodule update --init --recursive -q
    echo "at $(git rev-parse --short HEAD) ($(git log -1 --format=%s))"
    say "3. Install and build (a few minutes)"
    npm ci --no-audit --no-fund --loglevel=error
    npm run -s compact >/dev/null
    npm run -s build >/dev/null
    echo "built"
    say "4. The v3 contracts with their keys"
    SRC_HASH="$(cat starfall-v3/src/*.compact | sha256sum | cut -c1-16)-$("$CC" --version)"
    if [ "$(cat "$OUT/.source" 2>/dev/null)" != "$SRC_HASH" ] || [ ! -f "$OUT/settlement/keys/requestDraw.prover" ] || [ ! -f "$OUT/treasury/keys/release.prover" ]; then
      if [ -f "$V3/deployments/starfall-v3-preview.json" ] && [ -f "$OUT/.source" ]; then
        die "the contracts' source changed, but a v3 deployment exists that was deployed from the keys in $OUT; tell Claude (the keys must match the deployment)"
      fi
      mkdir -p "$OUT"
      rm -rf "$OUT/settlement" "$OUT/treasury"
      echo "compiling the Treasury..."
      "$CC" starfall-v3/src/treasury.compact "$OUT/treasury" > "$OUT/treasury.log" 2>&1 || { tail -5 "$OUT/treasury.log"; die "the Treasury didn't compile"; }
      echo "compiling the game with its keys (10-20 minutes)..."
      start=$(date +%s)
      "$CC" starfall-v3/src/settlement.compact "$OUT/settlement" > "$OUT/settlement.log" 2>&1 || { tail -5 "$OUT/settlement.log"; die "the game didn't compile"; }
      echo "$SRC_HASH" > "$OUT/.source"
      echo "compiled in $(( $(date +%s) - start )) s"
    else
      echo "already compiled from this source"
    fi
    say "5. The network contract's build (the one deployed on Preview)"
    [ -f "$NETOUT/keys/requestFor.prover" ] && [ -f "$NETOUT/keys/valueFor.prover" ] || die "$NETOUT has no requestFor/valueFor prover keys: the Preview checkout isn't built (run-net.sh there)"
    rm -rf "$OUT/network" && cp -r "$NETOUT" "$OUT/network"
    echo "$(ls "$OUT/settlement/keys" | grep -c verifier) game circuits, $(ls "$OUT/treasury/keys" | grep -c verifier) Treasury, $(ls "$OUT/network/keys" | grep -c verifier) network; $(du -sh "$OUT" | cut -f1)"
    say "6. Checks: the deploy builds and checks offline, and all of Starfall v3's checks"
    node starfall-v3/deploy/deploy.mjs offline | tail -2
    COMPACTC="$CC" bash starfall-v3/check/run.sh > "$V3/starfall-v3-checks.log" 2>&1 || { grep -E "FAIL|rror" "$V3/starfall-v3-checks.log" | head; die "a check failed (see $V3/starfall-v3-checks.log)"; }
    echo "$(grep -c '^ok' "$V3/starfall-v3-checks.log") checks passed"
    say "Done: Starfall v3 is ready at $V3"
    ;;
  wallet)
    mkdir -p "$DATA" && chmod 700 "$DATA"
    if [ ! -f "$KEEPER_WALLET" ]; then
      node -e 'const fs=require("fs");const c=require("crypto");fs.writeFileSync(process.argv[1],JSON.stringify({role:"wallet",seed:c.randomBytes(32).toString("hex")},null,2)+"\n",{mode:0o600,flag:"wx"})' "$KEEPER_WALLET"
      echo "new keeper wallet: $KEEPER_WALLET"
    else
      echo "the keeper wallet is there already: $KEEPER_WALLET"
    fi
    cd "$V3" && ./lunardraw wallet address --network preview --wallet "$KEEPER_WALLET" | head -1
    ;;
  deploy)
    proof_up
    [ -f "$OUT/network/keys/requestFor.verifier" ] || die "not set up yet: bash $0 setup"
    mkdir -p "$DATA" && chmod 700 "$DATA"
    cd "$V3"
    c=$(net_contract)
    echo "the network contract: $c"
    node starfall-v3/deploy/deploy.mjs rehearsal --network preview --wallet "$PREVIEW_WALLET" --network-contract "$c" \
      --keys "$DATA/keys" --deposit "${DEPOSIT:-100}" --min-sales "${MIN_SALES:-3600}" --proof-server-port "$PORT" \
      --record "$DATA/deployment.json"
    ;;
  keeper-start)
    proof_up
    [ -f "$V3/deployments/starfall-v3-preview.json" ] || die "nothing deployed yet: bash $0 deploy"
    [ -f "$KEEPER_WALLET" ] || die "no keeper wallet yet: bash $0 wallet (and send it tNIGHT)"
    if keeper_running; then echo "the keeper is running already: bash $0 keeper-log"; exit 0; fi
    echo "==== $(date -u '+%Y-%m-%d %H:%M:%S') UTC: started" >> "$DATA/keeper.log"
    cd "$V3"
    # Started again whenever it ends other than when stopped (75: a restart it asked for).
    nohup bash -c 'for n in $(seq 1 50); do ./lunardraw starfall-v3 keeper --network preview --organiser "$1/keys/v3-organiser.secret" --settlement "$1/keys/v3-settlement.secret" --wallet "$2" --every "$3" --proof-server-port "$4" --status "$1/keeper.status.json"; code=$?; [ "$code" = 0 ] && exit 0; echo "== ended with code $code: starting again (start $((n + 1)) of 50)"; sleep 30; done' starfall-v3-keeper-loop "$DATA" "$KEEPER_WALLET" "$EVERY" "$PORT" >> "$DATA/keeper.log" 2>&1 < /dev/null &
    sleep 5
    say "Started in the background (a draw every $EVERY s). Look at it with: bash $0 keeper-log"
    ;;
  keeper-stop)
    pkill -f "starfall-v3-keeper-loop" || true
    pkill -f "Lunardraw-v3/cli/dist/main.js starfall-v3 keeper --network preview" || true
    sleep 3
    if keeper_running; then die "still running: pgrep -af starfall-v3"; fi
    say "Stopped (the Starfall v3 keeper only)"
    ;;
  keeper-log)
    if keeper_running; then say "The keeper is running"; else say "The keeper is not running"; fi
    [ -f "$DATA/keeper.log" ] && grep -vE 'RPC-CORE' "$DATA/keeper.log" | tail -n "${2:-30}"
    ;;
  status)
    cd "$V3" && ./lunardraw starfall-v3 status --network preview
    ;;
  player-wallet)
    mkdir -p "$DATA" && chmod 700 "$DATA"
    if [ ! -f "$PLAYER_WALLET" ]; then
      node -e 'const fs=require("fs");const c=require("crypto");fs.writeFileSync(process.argv[1],JSON.stringify({role:"wallet",seed:c.randomBytes(32).toString("hex")},null,2)+"\n",{mode:0o600,flag:"wx"})' "$PLAYER_WALLET"
      echo "new player wallet: $PLAYER_WALLET"
    else
      echo "the player wallet is there already: $PLAYER_WALLET"
    fi
    cd "$V3"
    addr=$(./lunardraw wallet address --network preview --wallet "$PLAYER_WALLET" | head -1 | grep -oE 'mn_addr_preview1[a-z0-9]+' || true)
    [ -n "$addr" ] || die "couldn't read the player wallet's address"
    echo "address: $addr"
    echo "To fund it (50 tNIGHT: tickets, and DUST for fees): TEAM_OK=1 bash /root/Nightcast-preview/network/threshold/vm/pnet.sh do send:$addr:50"
    ;;
  buy)
    proof_up
    [ -f "$V3/deployments/starfall-v3-preview.json" ] || die "nothing deployed yet: bash $0 deploy"
    [ -f "$PLAYER_WALLET" ] || die "no player wallet yet: bash $0 player-wallet (and send it tNIGHT)"
    m=$(( $(date -u +%s) % 14400 ))
    [ "$m" -ge 1800 ] || [ "${FORCE:-}" = 1 ] || die "a draw time was $((m / 60)) minutes ago: the keeper's numbers proof needs most of the proof server's memory now. Try again in $(( (1800 - m) / 60 + 1 )) minutes"
    cd "$V3"
    if [ -n "${LINES:-}" ]; then
      ./lunardraw starfall-v3 buy --network preview --wallet "$PLAYER_WALLET" --lines "$LINES" --proof-server-port "$PORT" --dust-wait "${DUST_WAIT:-90}"
    else
      ./lunardraw starfall-v3 buy --network preview --wallet "$PLAYER_WALLET" --games "${2:-1}" --proof-server-port "$PORT" --dust-wait "${DUST_WAIT:-90}"
    fi
    ;;
  *) sed -n 2,28p "$0"; exit 2 ;;
esac
