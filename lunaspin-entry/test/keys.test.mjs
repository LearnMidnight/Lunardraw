// The JavaScript fingerprints (checked against an independent SHA-256) and the sealed prize address.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  _sealing, fromHex, generateHostKeys, giveawayIdOf, issuerCommitmentOf, nullifierOf, openAsHost, pad32, passLeafOf,
  randomSecret, sealedFingerprintOf, sealForHost, ticketOf, toHex,
} from '../src/keys.mjs';

const nodeSha = (...parts) => new Uint8Array(createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());

test('pad32 is the UTF-8 bytes then zeros, and refuses a tag over 32 bytes', () => {
  const p = pad32('lunaspin:pass:v1');
  assert.equal(p.length, 32);
  assert.equal(new TextDecoder().decode(p.slice(0, 16)), 'lunaspin:pass:v1');
  assert.ok(p.slice(16).every((b) => b === 0));
  assert.throws(() => pad32('x'.repeat(33)));
});

test('each fingerprint is SHA-256 of its domain tag and parts, one after another', async () => {
  const a = randomSecret();
  const g = randomSecret();
  assert.deepEqual(await passLeafOf(a), nodeSha(pad32('lunaspin:pass:v1'), a));
  assert.deepEqual(await ticketOf(a), nodeSha(pad32('lunaspin:ticket:v1'), a));
  assert.deepEqual(await issuerCommitmentOf(a), nodeSha(pad32('lunaspin:issuer:v1'), a));
  assert.deepEqual(await nullifierOf(a, g), nodeSha(pad32('lunaspin:nullifier:v1'), a, g));
});

test('a nullifier is the same for the same pass and giveaway, and different otherwise', async () => {
  const pass = randomSecret();
  const other = randomSecret();
  const g1 = await giveawayIdOf('abc12345');
  const g2 = await giveawayIdOf('xyz98765');
  assert.deepEqual(await nullifierOf(pass, g1), await nullifierOf(pass, g1));
  assert.notDeepEqual(await nullifierOf(pass, g1), await nullifierOf(pass, g2));
  assert.notDeepEqual(await nullifierOf(pass, g1), await nullifierOf(other, g1));
  // and it is not the pass's fingerprint (which is what the issuer knows)
  assert.notDeepEqual(await nullifierOf(pass, g1), await passLeafOf(pass));
});

test('secrets must be 32 bytes', async () => {
  await assert.rejects(() => passLeafOf(new Uint8Array(31)));
  await assert.rejects(() => nullifierOf(randomSecret(), new Uint8Array(33)));
});

test('a giveaway id is fixed by its code (length-prefixed, so codes cannot run together)', async () => {
  const id = await giveawayIdOf('abc12345');
  const len = Buffer.alloc(4); len.writeUInt32BE(8);
  assert.deepEqual(id, nodeSha(pad32('lunaspin:giveaway:v1'), len, Buffer.from('abc12345')));
  assert.notDeepEqual(await giveawayIdOf('abc1234'), id);
});

test('hex round trip', () => {
  const s = randomSecret();
  assert.deepEqual(fromHex(toHex(s)), s);
  assert.throws(() => fromHex('zz'));
});

test('a sealed address opens only with the host key, unchanged, in its own context', async () => {
  const host = await generateHostKeys();
  const other = await generateHostKeys();
  const address = 'Sam Winner\n12 Moon Street\nBrisbane QLD 4000\nAustralia\n0400 000 000';
  const ctx = 'giveaway:abc12345|ticket:ab01';
  const sealed = await sealForHost(host.publicJwk, address, ctx);
  assert.ok(!sealed.includes('Moon Street'), 'the sealed text does not contain the address');
  assert.equal(await openAsHost(host.privateJwk, sealed, ctx), address);
  // another host's key, another context, or a changed byte: refused
  await assert.rejects(() => openAsHost(other.privateJwk, sealed, ctx));
  await assert.rejects(() => openAsHost(host.privateJwk, sealed, 'giveaway:other|ticket:ab01'));
  const s = JSON.parse(sealed);
  s.ct = (s.ct[0] === 'A' ? 'B' : 'A') + s.ct.slice(1);
  await assert.rejects(() => openAsHost(host.privateJwk, JSON.stringify(s), ctx));
  // two sealings of the same address look different
  assert.notEqual(await sealForHost(host.publicJwk, address, ctx), sealed);
});

test('Web Crypto and the noble fallback seal the same way: each opens what the other sealed', async () => {
  const address = 'Sam Winner\n12 Moon Street\nBrisbane QLD 4000';
  const ctx = 'giveaway:abc12345|entry:ab01';
  for (const [a, b] of [['web', 'noble'], ['noble', 'web'], ['noble', 'noble']]) {
    const host = await _sealing[b].generate();
    const sealed = await _sealing[a].seal(host.publicJwk, address, ctx);
    assert.equal(await _sealing[b].open(host.privateJwk, sealed, ctx), address, `${a} sealed, ${b} opened`);
    await assert.rejects(() => _sealing[b].open(host.privateJwk, sealed, 'giveaway:other|entry:ab01'), `${a}→${b}: wrong context refused`);
    const other = await _sealing[a].generate();
    await assert.rejects(() => _sealing[b].open(other.privateJwk, sealed, ctx), `${a}→${b}: wrong key refused`);
  }
  // a public key that isn't a P-256 point is refused by the fallback
  const host = await _sealing.noble.generate();
  const bad = { ...host.publicJwk, y: host.publicJwk.x };
  await assert.rejects(() => _sealing.noble.seal(bad, address, ctx), /valid P-256/);
});

test('the sealed address fingerprint is SHA-256(pad32 tag || the sealed text)', async () => {
  const host = await generateHostKeys();
  const sealed = await sealForHost(host.publicJwk, 'Ava\n1 Moon St', 'g|e');
  const want = nodeSha(pad32('lunaspin:sealed:v1'), Buffer.from(sealed, 'utf8'));
  assert.deepEqual(await sealedFingerprintOf(sealed), want);
  assert.notDeepEqual(await sealedFingerprintOf(sealed + ' '), want);
});

