# Starfall v3

Starfall v2 with its draws answered by the Nightcast threshold network instead of an oracle key.
When a draw's seed is revealed, the game itself asks the network contract for a value
(`requestFor`, contract to contract, tagged with the game, the draw and its seed), and the sender
of that transaction pays the network's fee. Once the network's committee has answered, anyone takes
the value (`fulfilDraw`, which reads `valueFor` across contracts). Everything else is v2's: see
[../starfall-v2/README.md](../starfall-v2/README.md) and [docs/ADAPTIVE.md](../docs/ADAPTIVE.md).

It is the threshold network's test game on Midnight Preview. Nothing live uses it.

| Folder | What |
|---|---|
| `src/` | The contracts: `settlement.compact` (the game; 15 circuits, no oracle key) and `treasury.compact` (v2's) |
| `check/` | Both contracts and a stand-in for the network run together in memory: `bash starfall-v3/check/run.sh` (v2's checks plus `v3.mjs`; CI job `starfall-v3`) |
| `deploy/` | `deploy.mjs` (offline, throwaway, rehearsal, deploy; the game sealed to a network contract given with `--network-contract`) and `preview.sh`, which runs it all on the VM against the Preview network |

The keeper is Starfall's (`keeper/`) with an optional step for v3, taking a requested draw's value
once the network has answered, on the v3 chain adapter (`cli/src/starfall-v3.ts`):
`./lunardraw starfall-v3 keeper` and `./lunardraw starfall-v3 status`.

## On Preview (the VM)

The network: Nightcast's `network/threshold/vm/pnet.sh` (its own checkout, operators and proof
server). Then, as root:

```
bash /root/Lunardraw-v3/starfall-v3/deploy/preview.sh setup          # checkout, build, compile (first time: clone it there)
bash /root/Lunardraw-v3/starfall-v3/deploy/preview.sh wallet         # the keeper's wallet; send it tNIGHT
bash /root/Lunardraw-v3/starfall-v3/deploy/preview.sh deploy         # a rehearsal deployment, from the Preview wallet
bash /root/Lunardraw-v3/starfall-v3/deploy/preview.sh keeper-start   # a draw every 3 hours
bash /root/Lunardraw-v3/starfall-v3/deploy/preview.sh status
```
