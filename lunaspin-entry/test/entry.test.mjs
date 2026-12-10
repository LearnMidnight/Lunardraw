// The private-entry contract, run in memory (Compact's runtime, no chain). Needs the compiled
// contract: `npm run compact` first. Without it these tests are skipped (the CI job compiles).
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  generateHostKeys, giveawayIdOf, issuerCommitmentOf, nullifierOf, openAsHost, passLeafOf, randomSecret, sealedFingerprintOf,
  sealForHost, ticketOf, toHex,
} from '../src/keys.mjs';
import { Practice } from '../src/practice.mjs';

const compiled = existsSync(new URL('../src/managed/entry/contract/index.js', import.meta.url));
const rt = compiled ? await import('@midnight-ntwrk/compact-runtime') : null;
const C = compiled ? await import('../src/managed/entry/contract/index.js') : null;
// the same in-memory contract the browser's practice mode uses
class Sim extends Practice {
  constructor(issuerSecret) {
    super(rt, C, issuerSecret);
  }
}

describe('private entry contract', { skip: compiled ? false : 'not compiled (npm run compact)' }, () => {
  test('the contract and src/keys.mjs compute the same fingerprints', async () => {
    for (let i = 0; i < 5; i++) {
      const a = randomSecret();
      const g = randomSecret();
      assert.deepEqual(C.pureCircuits.passLeafOf(a), await passLeafOf(a));
      assert.deepEqual(C.pureCircuits.ticketOf(a), await ticketOf(a));
      assert.deepEqual(C.pureCircuits.issuerCommitmentOf(a), await issuerCommitmentOf(a));
      assert.deepEqual(C.pureCircuits.nullifierOf(a, g), await nullifierOf(a, g));
    }
  });

  test('a pass on the list enters once per giveaway, and its entry shows no pass', async () => {
    const sim = new Sim(randomSecret());
    const passes = [randomSecret(), randomSecret(), randomSecret()];
    for (const p of passes) sim.addPass(await passLeafOf(p));
    const g = await giveawayIdOf('abc12345');
    const h = await giveawayIdOf('xyz98765');
    const ticket = await ticketOf(randomSecret());

    const n = sim.enter(passes[1], g, ticket);
    assert.deepEqual(n, await nullifierOf(passes[1], g));
    const l = sim.ledger();
    assert.equal(l.entryCount, 1n);
    assert.ok(l.used.member(n));
    const e = l.entries.lookup(n);
    assert.deepEqual(e.giveaway, g);
    assert.deepEqual(e.ticket, ticket);
    assert.equal(e.seq, 0n);
    // nothing public is the pass or its fingerprint
    const leaf = await passLeafOf(passes[1]);
    for (const v of [n, e.giveaway, e.ticket]) {
      assert.notDeepEqual(v, passes[1]);
      assert.notDeepEqual(v, leaf);
    }

    assert.throws(() => sim.enter(passes[1], g, ticket), /already entered this giveaway/);
    assert.equal(sim.ledger().entryCount, 1n, 'a refused entry changes nothing');
    // the same pass can enter another giveaway; other passes can enter this one
    sim.enter(passes[1], h, await ticketOf(randomSecret()));
    sim.enter(passes[0], g, await ticketOf(randomSecret()));
    assert.equal(sim.ledger().entryCount, 3n);
  });

  test('a pass that is not on the list cannot enter, even with another pass’s path', async () => {
    const sim = new Sim(randomSecret());
    const real = randomSecret();
    sim.addPass(await passLeafOf(real));
    const g = await giveawayIdOf('abc12345');
    const stranger = randomSecret();
    assert.throws(() => sim.enter(stranger, g, randomSecret()), /not on the list/);
    const realPath = sim.ledger().passes.findPathForLeaf(await passLeafOf(real));
    assert.throws(() => sim.enter(stranger, g, randomSecret(), { passPath: realPath }), /another pass/);
  });

  test('a path made before more passes were added still works', async () => {
    const sim = new Sim(randomSecret());
    const mine = randomSecret();
    sim.addPass(await passLeafOf(mine));
    const early = sim.ledger().passes.findPathForLeaf(await passLeafOf(mine));
    for (let i = 0; i < 4; i++) sim.addPass(await passLeafOf(randomSecret()));
    sim.enter(mine, await giveawayIdOf('abc12345'), randomSecret(), { passPath: early });
    assert.equal(sim.ledger().entryCount, 1n);
  });

  test('only the issuer adds passes and closes; a closed giveaway takes no entries', async () => {
    const sim = new Sim(randomSecret());
    const pretender = { issuerSecret: randomSecret() };
    assert.throws(() => sim.addPass(randomSecret(), pretender), /not the issuer/);
    const a = randomSecret();
    const b = randomSecret();
    sim.addPass(await passLeafOf(a));
    sim.addPass(await passLeafOf(b));
    const g = await giveawayIdOf('abc12345');
    sim.enter(a, g, randomSecret());
    assert.throws(() => sim.close(g, pretender), /not the issuer/);
    sim.close(g);
    assert.ok(sim.ledger().closed.member(g));
    assert.throws(() => sim.enter(b, g, randomSecret()), /closed/);
    sim.enter(b, await giveawayIdOf('another1'), randomSecret());
  });

  test('after the draw: the issuer marks the winner, and only the ticket’s holder claims, once', async () => {
    const sim = new Sim(randomSecret());
    const people = [0, 1, 2].map(() => ({ pass: randomSecret(), ticket: randomSecret() }));
    for (const p of people) sim.addPass(await passLeafOf(p.pass));
    const g = await giveawayIdOf('abc12345');
    for (const p of people) p.entry = sim.enter(p.pass, g, await ticketOf(p.ticket));
    const winner = people[1];
    const pretender = { issuerSecret: randomSecret() };

    // not before the giveaway closes; never by anyone but the issuer
    assert.throws(() => sim.setWinner(winner.entry), /isn't closed yet/);
    sim.close(g);
    assert.throws(() => sim.setWinner(winner.entry, pretender), /not the issuer/);
    assert.throws(() => sim.setWinner(randomSecret()), /no such entry/);
    sim.setWinner(winner.entry);
    assert.throws(() => sim.setWinner(winner.entry), /already been marked/);
    assert.ok(sim.ledger().won.member(winner.entry));

    // the winner seals their address for the host and claims with the fingerprint
    const host = await generateHostKeys();
    const ctx = `giveaway:abc12345|entry:${toHex(winner.entry)}`;
    const sealed = await sealForHost(host.publicJwk, 'Sam Winner\n12 Moon Street', ctx);
    const fp = await sealedFingerprintOf(sealed);
    assert.throws(() => sim.claim(people[0].entry, people[0].ticket, fp), /didn't win/);
    assert.throws(() => sim.claim(winner.entry, people[0].ticket, fp), /isn't the winning ticket/);
    assert.throws(() => sim.claim(winner.entry, randomSecret(), fp), /isn't the winning ticket/);
    sim.claim(winner.entry, winner.ticket, fp);
    assert.throws(() => sim.claim(winner.entry, winner.ticket, randomSecret()), /already been claimed/);

    // the host checks what they received against the chain, then opens it
    assert.deepEqual(sim.claimOf(winner.entry), fp);
    assert.deepEqual(await sealedFingerprintOf(sealed), sim.claimOf(winner.entry));
    assert.equal(await openAsHost(host.privateJwk, sealed, ctx), 'Sam Winner\n12 Moon Street');
    assert.equal(sim.claimOf(people[0].entry), null);
  });
});

