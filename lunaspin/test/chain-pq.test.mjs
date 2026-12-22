// The chain check for Nightcast PQ (the single-operator post-quantum oracle, Nightcast network/pq-oracle),
// against a contract state built here with Midnight's own on-chain runtime in the layout the PQ contract
// uses: its requests at [0][0], each an 11-field cell. Nightcast's pq-oracle check confirms that layout
// against the compiled contract; a real spin on Preview confirms it end to end.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as rt from '../node_modules/@midnightntwrk/onchain-runtime-v4/midnight_onchain_runtime_wasm_bg.js';
import { DEPLOYMENTS, checkSpin, fromHex, init, pad32, readRequest, requestIdFor, toHex } from '../src/chain.js';

const wasm = readFileSync(new URL('../node_modules/@midnightntwrk/onchain-runtime-v4/midnight_onchain_runtime_wasm_bg.wasm', import.meta.url));
await init(wasm);
const dep = DEPLOYMENTS['preview-pq'];
const sha = (...parts) => toHex(createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());

const le = (n, width) => {
  const out = new Uint8Array(width);
  let v = BigInt(n);
  for (let i = 0; i < width; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
};
/** A state atom as the ledger keeps it: without its trailing zero bytes. */
const trim = (b) => { let n = b.length; while (n > 0 && b[n - 1] === 0) n--; return b.slice(0, n); };
const bytesAtom = (b) => ({ atom: trim(b), align: { tag: 'atom', value: { tag: 'bytes', length: b.length } } });

const requester = sha('requester commitment');
const seed = sha('the list and rules');
const tag = 'lunaspin|v1';
const output = sha('the oracle answer');
const requestId = await requestIdFor({ contract: dep.contract, requester, tag, seed });

/** A PQ request: status, requester, tag, oracleKey, deadline, output, fee, collateral, refundTo, payout, term. */
const requestCell = (o = {}) => {
  const fields = [
    bytesAtom(le(o.status ?? 1, 1)),
    bytesAtom(fromHex(requester)),
    bytesAtom(pad32(tag)),
    bytesAtom(fromHex(o.oracleKey ?? dep.oracleKey)),
    bytesAtom(le(1_800_000_600, 8)),
    bytesAtom(fromHex(o.output ?? output)),
    bytesAtom(le(100_000, 16)),
    bytesAtom(le(1_000_000, 16)),
    bytesAtom(fromHex(sha('refund'))),
    bytesAtom(fromHex(sha('payout'))),
    bytesAtom(le(1, 8)),
  ];
  return rt.StateValue.newCell({ value: fields.map((f) => f.atom), alignment: fields.map((f) => f.align) });
};

const stateWith = (cells) => {
  let map = new rt.StateMap();
  for (const [id, cell] of cells) map = map.insert({ value: [trim(fromHex(id))], alignment: [{ tag: 'atom', value: { tag: 'bytes', length: 32 } }] }, cell);
  const inner = rt.StateValue.newArray().arrayPush(rt.StateValue.newMap(map)).arrayPush(rt.StateValue.newNull());
  const root = rt.StateValue.newArray().arrayPush(inner).arrayPush(rt.StateValue.newNull());
  const cs = new rt.ContractState();
  cs.data = new rt.ChargedState(root);
  return toHex(cs.serialize());
};

const fx = { state: stateWith([[requestId, requestCell()]]), spin: { requestId, seed, tag, output } };

test('a PQ request reads as one: 11 fields, its oracle key a 32-byte commitment', () => {
  const r = readRequest(fx.state, requestId);
  assert.equal(r.kind, 'pq');
  assert.equal(r.status, 'fulfilled');
  assert.equal(r.requester, requester);
  assert.equal(r.tag, toHex(pad32(tag)));
  assert.equal(r.oracleKey, dep.oracleKey);
  assert.equal(r.deadline, 1_800_000_600);
  assert.equal(r.output, output);
  assert.equal(r.fee, '100000');
  assert.equal(r.collateral, '1000000');
});

test('a spin answered by the PQ oracle passes every check', async () => {
  const r = await checkSpin(fx.state, fx.spin, dep);
  assert.deepEqual(r.checks, { id: true, fulfilled: true, output: true, tag: true, oracleKey: true });
  assert.equal(r.ok, true);
});

test('a request under another key fails, and so does a v1 deployment against a PQ request', async () => {
  const other = stateWith([[requestId, requestCell({ oracleKey: sha('another key') })]]);
  const r = await checkSpin(other, fx.spin, dep);
  assert.equal(r.checks.oracleKey, false);
  assert.equal(r.ok, false);
  const v1 = await checkSpin(fx.state, fx.spin, { contract: dep.contract, oracleKey: { x: '1', y: '2' } });
  assert.equal(v1.checks.oracleKey, false);
});

test('another output, a pending request, or another seed fails', async () => {
  assert.equal((await checkSpin(fx.state, { ...fx.spin, output: sha('nicer') }, dep)).checks.output, false);
  const pending = stateWith([[requestId, requestCell({ status: 0, output: '00'.repeat(32) })]]);
  const p = await checkSpin(pending, fx.spin, dep);
  assert.equal(p.status, 'pending');
  assert.equal(p.ok, false);
  assert.equal((await checkSpin(fx.state, { ...fx.spin, seed: sha('other list') }, dep)).checks.id, false);
});

test('a request that is not there is reported missing', async () => {
  const r = await checkSpin(fx.state, { ...fx.spin, requestId: sha('nothing') }, dep);
  assert.deepEqual({ ok: r.ok, found: r.found, status: r.status }, { ok: false, found: false, status: 'missing' });
});

test('the Preprod PQ deployment is listed with a hex key, so it is checked as PQ', () => {
  const d = DEPLOYMENTS['preprod-pq'];
  assert.equal(d.kind, 'pq');
  assert.match(d.contract, /^[0-9a-f]{64}$/);
  assert.match(d.oracleKey, /^[0-9a-f]{64}$/);
  assert.notEqual(d.contract, dep.contract);
});

test('a cell of any other size is refused, not misread', () => {
  const odd = rt.StateValue.newCell({ value: [new Uint8Array([1]), new Uint8Array([2])], alignment: [{ tag: 'atom', value: { tag: 'bytes', length: 1 } }, { tag: 'atom', value: { tag: 'bytes', length: 1 } }] });
  assert.throws(() => readRequest(stateWith([[requestId, odd]]), requestId), /not a Nightcast request \(2 fields\)/);
});
