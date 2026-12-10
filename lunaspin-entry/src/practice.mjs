// LunaSpin private entry: the contract run in memory with Compact's runtime (no chain, no proofs).
// The tests use it, and so does the browser bundle's practice mode (LunaSpin's test page), so the
// page runs exactly the circuits the tests check. On Preprod the same calls become transactions.
//
//   const p = new Practice(runtime, contractModule, issuerSecret);
//   p.addPass(leaf); p.enter(passSecret, giveaway, ticket); p.close(giveaway);
//   p.setWinner(nullifier); p.claim(nullifier, ticketSecret, sealedFingerprint); p.ledger()
//
// `runtime` is @midnight-ntwrk/compact-runtime and `contractModule` the compiled contract
// (src/managed/entry/contract/index.js), passed in so Node and the browser can load them their
// own way.

import { entryWitnesses } from './witnesses.mjs';

const COIN_PUBLIC_KEY = '0'.repeat(64);

export class Practice {
  constructor(runtime, contractModule, issuerSecret) {
    this.rt = runtime;
    this.C = contractModule;
    this.contract = new contractModule.Contract(entryWitnesses);
    this.address = runtime.sampleContractAddress();
    this.issuer = { issuerSecret };
    const out = this.contract.initialState(
      runtime.createConstructorContext({}, COIN_PUBLIC_KEY),
      contractModule.pureCircuits.issuerCommitmentOf(issuerSecret),
    );
    this.state = out.currentContractState;
  }

  /** The contract's public state, as anyone reading Midnight would see it. */
  ledger() {
    const s = this.state;
    return this.C.ledger('data' in s ? s.data : s);
  }

  /** Run one circuit as someone with `privateState`. A failed check throws and changes nothing. */
  run(privateState, call) {
    const ctx = this.rt.createCircuitContext(this.address, COIN_PUBLIC_KEY, this.state, privateState, undefined, undefined, 1_800_000_000);
    const out = call(ctx);
    this.state = out.context.currentQueryContext.state;
    return out.result;
  }

  addPass(leaf, as = this.issuer) {
    return this.run(as, (ctx) => this.contract.impureCircuits.addPass(ctx, leaf));
  }

  close(giveaway, as = this.issuer) {
    return this.run(as, (ctx) => this.contract.impureCircuits.closeGiveaway(ctx, giveaway));
  }

  /** Enter with a pass. Returns the nullifier. `extra` can carry a `passPath` worked out earlier. */
  enter(passSecret, giveaway, ticket, extra = {}) {
    return this.run({ passSecret, ...extra }, (ctx) => this.contract.impureCircuits.enter(ctx, giveaway, ticket));
  }

  /** Mark a winning entry (by its nullifier). Issuer only, after the giveaway has closed. */
  setWinner(entry, as = this.issuer) {
    return this.run(as, (ctx) => this.contract.impureCircuits.setWinner(ctx, entry));
  }

  /** Claim a winning entry with the secret behind its ticket, recording the sealed address's fingerprint. */
  claim(entry, ticketSecret, addressFingerprint) {
    return this.run({ ticketSecret }, (ctx) => this.contract.impureCircuits.claim(ctx, entry, addressFingerprint));
  }

  /** The recorded claim for an entry (the sealed address's fingerprint), or null. */
  claimOf(entry) {
    const l = this.ledger();
    return l.claims.member(entry) ? l.claims.lookup(entry) : null;
  }

  /** Every entry, in order: { nullifier, giveaway, ticket, seq }. Public, like everything in ledger(). */
  entries() {
    const out = [];
    for (const [nullifier, e] of this.ledger().entries) out.push({ nullifier, giveaway: e.giveaway, ticket: e.ticket, seq: e.seq });
    return out.sort((a, b) => (a.seq < b.seq ? -1 : 1));
  }
}
