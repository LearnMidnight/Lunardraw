# LunaSpin private entry

Enter a LunaSpin giveaway without giving anyone your details. LunaSpin holds no email and no address. The entrant's own device keeps their secrets, and Midnight only sees proofs.

Status: **v0, a first design and contract for Preprod.** Nothing is deployed. The plan it belongs to is "LunaSpin for every website" (the project's plan doc, section "Private entry with Midnight").

## How it works

| Step | Who | What happens | What becomes public |
| --- | --- | --- | --- |
| 1. Pass | The person, once | Proves they're a real person (an X, Discord or Telegram account, or an email checked once). Their device makes a pass secret and sends its fingerprint, `passLeafOf(secret)`; LunaSpin, the issuer, adds it with `addPass` | The fingerprint, in the `passes` tree |
| 2. Enter | Their device | Calls `enter(giveaway, ticket)`. The proof shows "my pass is in the tree" (the path is a private witness; only the root is checked) and gives the nullifier `nullifierOf(secret, giveaway)` | The nullifier, the giveaway, a ticket fingerprint and the entry's place in the order. Not which pass |
| 3. Close | LunaSpin | `closeGiveaway(giveaway)`; no entries after that | That it's closed |
| 4. Draw | LunaSpin + Nightcast | The giveaway's tickets, in entry order, become a LunaSpin private list; Nightcast's number picks the winners, with the usual certificate. LunaSpin marks each winning entry with `setWinner(nullifier)` (issuer only, after the close) | The certificate, the winning entries' codes |
| 5. Did I win? | Their device | Compares the winning tickets with its own | Nothing |
| 6. Claim | The winner's device | `claim(nullifier, addressFingerprint)`: proves it holds the secret behind the winning entry's ticket, without revealing it, and records the fingerprint of the sealed address. Once per winning entry | The fingerprint only |
| 7. Prize | The winner's browser, then the host | Seals the address with `sealForHost` (bound to the giveaway and entry) so only the host's key opens it; LunaSpin passes it on off chain; the host checks it against the fingerprint on Midnight (`sealedFingerprintOf`), then opens it | Nothing (LunaSpin can't read or change it) |

**One entry per pass per giveaway:** the same pass in the same giveaway always gives the same nullifier, and `enter` refuses a nullifier it has seen. A nullifier can't be traced back to its pass without the pass secret, so the issuer, who knows which person has which pass fingerprint, still can't tell which pass made an entry. That's the point of the tree: the proof says "one of the passes", never which.

## Files

- `src/entry.compact`: the contract. One deployment serves every giveaway.
  - Ledger: `issuer`, `passes` (a `HistoricMerkleTree<20>`, room for 1,048,576 passes; proofs against an older root still count), `used`, `entries`, `entryCount`, `closed`, `won` (winning entries) and `claims` (winning entry → the sealed address's fingerprint).
  - Circuits: `addPass`, `closeGiveaway`, `setWinner` (issuer only), `enter` and `claim`.
- `src/keys.mjs`: the same fingerprints in JavaScript (browser and Node), the giveaway id from a LunaSpin code, and the sealed address. Sealing is ECDH P-256 with a fresh key each time, HKDF-SHA-256 and AES-256-GCM. It's bound to a context (giveaway and entry), so a sealed address can't be moved to another one. `sealedFingerprintOf(sealed)` = SHA-256(pad32("lunaspin:sealed:v1") ‖ the sealed JSON) is what a claim records.
- `src/witnesses.mjs`: the private inputs. The device works out its path from its own copy of the public tree, so its place in the tree is never sent.
- `src/practice.mjs`: the contract run in memory with Compact's runtime (no chain, no proofs). The tests use it, and so does the test page's practice mode, so the page runs exactly the circuits the tests check.
- `src/browser.mjs` (with `src/engine.mjs`): the browser bundle, built by `npm run build` to `dist/lunaspin-entry.js` (`window.LunaSpinEntry`) and `dist/lunaspin-entry.wasm`. Call `await LunaSpinEntry.init(wasmUrl)` once, then `LunaSpinEntry.practice(issuerSecret)`. Compact's runtime uses the WebAssembly as soon as it loads, so `engine.mjs` is only loaded after `init()`. It needs the compiled contract, so CI builds it.
- On a plain-http page (a Local test site) the browser has no Web Crypto: the fingerprints then use `@noble/hashes`, and the sealed address `@noble/curves` (P-256), `@noble/hashes` (HKDF) and `@noble/ciphers` (AES-GCM), all 2.5.0. Same algorithms, same format: either side opens what the other sealed (tested both ways).
- `test/keys.test.mjs`: the fingerprints against an independent SHA-256; sealing round trip; wrong key, wrong context and a changed byte are refused; Web Crypto and the noble fallback open each other's sealed addresses; a public key off the curve is refused; the sealed address's fingerprint.
- `test/bundle.test.mjs`: the browser bundle run as a page runs it (its own global scope, then `init()`), after `npm run compact && npm run build`.
- `test/entry.test.mjs`: the contract in memory, run after `npm run compact`. Checks:
  - the contract and `keys.mjs` agree;
  - one entry per pass per giveaway;
  - nothing public is the pass;
  - a pass not on the list is refused, even with another pass's path;
  - an older path still works;
  - only the issuer adds passes and closes giveaways;
  - a closed giveaway is refused;
  - only the issuer marks a winner, only after the close, once per entry;
  - only the holder of the winning ticket's secret claims, once; a losing entry can't; the host checks the fingerprint, then opens the address.
- `.github/workflows/lunaspin-entry.yml`: compiles with the main CI's compiler, builds the browser bundle and runs all three test files. It fails if any tests are skipped, and keeps the bundle as a download (`lunaspin-entry-browser`, 14 days).
- `.github/workflows/lunaspin-entry-keys.yml`: the full build with proving and verifier keys (`npm run compact:keys`), each circuit's key sizes, the tests on that build, and the keys with their SHA-256 sums as a download (`lunaspin-entry-keys`, 30 days). Run it by hand from the Actions tab; it also runs when the contract changes on main.

## Honest limits (v0)

- **Whoever makes the proof sees the pass secret.** For full privacy, the entrant's own device makes it. If LunaSpin's proof server makes it, LunaSpin could link entries to passes. The first Preprod version may use our prover and must say so; proving on the device is the next step. To find out: what Midnight's wallets and browser tooling offer for local proving today.
- **Fees.** Entrants have no wallet, so LunaSpin sends the transaction and pays its fee. This works like Starfall's relayed buys, with a limit per pass and per giveaway.
- **A pass proves one account, not one human.** Someone with two X accounts can hold two passes, as with any giveaway.
- **No withdrawing a pass yet.** A later version could add a "spent passes" set or a new tree.
- **A lost device means a lost pass and lost entries,** unless the secret is backed up (a Midnight wallet, or a saved backup code).
- **No email reminders.** Winners check back, or get pinged where they entered (X, Discord, Telegram).
- **Automatic prize shipping and "LunaSpin can't read the address" don't mix.** A sealed address is opened in the host's browser at their Approve step.

## Next

1. CI compiles the contract and runs the in-memory tests (done, #136). The full keys and the browser bundle are built by CI.
2. A LunaSpin test page in practice mode (the contract in the browser); then deploy on Preprod with a test issuer key and switch the page to it.
3. The draw and the claim in the contract (`setWinner`, `claim`), with the sealed address and its fingerprint; in the test page's practice mode. Then on Preprod: seal a closed giveaway's tickets into a LunaSpin private list, using the rules the certificate already checks.
4. The host's Approve step, and the winner's device keeping its ticket secret safely until it claims.
5. Proving on the entrant's device.
