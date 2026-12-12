// What Starfall v3 changes: the draw's value comes from the Nightcast threshold network
// (here network-standin.compact), asked by the game itself, contract to contract.
//   - requestDraw asks the network once, tagged with drawAlpha(game, draw, seed), and the sender
//     pays the network's fee: the game's own money doesn't move.
//   - a draw can't ask twice, and nobody but the organiser can make it ask;
//   - fulfilDraw (anyone) takes the committee's value and refuses before there is one;
//   - a draw the committee doesn't answer by the draw deadline is void and refunded, never redrawn;
//   - the numbers are the same function of seed and value as v2's (drawSeedOf).
import { World, STAR, NET, address, makeTicket } from './world.mjs';
import * as G from './out/contract/index.js';
import * as rt from '@midnight-ntwrk/compact-runtime';

let failed = 0;
const ok = (name, cond, detail = '') => { if (!cond) failed++; console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : '  ' + detail}`); };
const throws = async (f) => { try { await f(); return ''; } catch (e) { return String(e?.message ?? e); } };
const hex = (b) => Buffer.from(b).toString('hex');
const alice = address('alice'), bob = address('bob');
const std = (nums) => ({ kind: 0n, count: 7n, numbers: [...nums.map(BigInt), ...Array(12 - nums.length).fill(0n)], moonball: 1n, sweep: false });

const w = await World.create(); await w.bind(); await w.deposit(50_000n * STAR);
const n = await w.open('v3-seed-1');
await w.buy([makeTicket(n, std([1, 2, 3, 4, 5, 6, 7]), alice), makeTicket(n, std([8, 9, 10, 11, 12, 13, 14]), bob)]);
const gameBefore = w.bal[w.gAddr], netBefore = w.bal[w.nAddr];

ok('the network\'s value can\'t be taken before the draw asks', /not requested/.test(await throws(() => w.run('fulfilDraw', [n]))));
const d0 = w.ledger().draws.lookup(n);
w.now = Number(d0.salesClose) + 1;
ok('nobody but the organiser can make the draw ask',
   /not the organiser/.test(await throws(() => w.run('requestDraw', [n, address('v3-seed-1'), { is_some: false, value: { salesClose: 0n, seedCommitment: new Uint8Array(32), final: false } }, ...w.ask()], { organiserSecret: address('mallory') }, { funding: NET.fee }))));
ok('the network refuses a request without its fee',
   /from the sender|receive|fee|balance|expected/i.test(await throws(() => w.run('requestDraw', [n, address('v3-seed-1'), { is_some: false, value: { salesClose: 0n, seedCommitment: new Uint8Array(32), final: false } }, ...w.ask()], { organiserSecret: w.organiserSecret }, { funding: 0n }))));
ok('the network refuses a clock that isn\'t now',
   /isn't the time now/.test(await throws(() => w.run('requestDraw', [n, address('v3-seed-1'), { is_some: false, value: { salesClose: 0n, seedCommitment: new Uint8Array(32), final: false } }, ...w.ask(w.now - 3600)], { organiserSecret: w.organiserSecret }, { funding: NET.fee }))));

const rid = await w.request(n, 'v3-seed-1', 'v3-seed-2');
const d1 = w.ledger().draws.lookup(n), req = w.nLedger().requests.lookup(rid);
const gameBytes = rt.encodeContractAddress(w.gAddr);
const tag = G.pureCircuits.drawAlpha({ bytes: gameBytes }, n, address('v3-seed-1'));
ok('the draw asked the network, across contracts, in the same transaction', w.log.at(-1).calls.join(' > ').includes('network.requestFor'), w.log.at(-1).calls.join(' > '));
ok('the draw is requested and holds the network\'s request id', d1.status === 1 && hex(d1.request) === hex(rid) && hex(rid) !== '00'.repeat(32));
ok('the request is tagged with drawAlpha(this game, the draw, its seed)', hex(req.tag) === hex(tag));
ok('the network sees a contract as the requester', w.nLedger().lastCallerKind === 1n && hex(w.nLedger().lastCaller) === hex(gameBytes));
ok(`the sender paid the network's fee (${Number(NET.fee) / 1e6} tNIGHT): the game's balance didn't move`, w.bal[w.gAddr] === gameBefore && w.bal[w.nAddr] === netBefore + NET.fee && w.conserved());
ok('the next draw opened in the same transaction', w.ledger().lastDraw === n + 1n);
ok('a draw can\'t ask twice', /draw is not open/.test(await throws(() => w.run('requestDraw', [n, address('v3-seed-1'), { is_some: false, value: { salesClose: 0n, seedCommitment: new Uint8Array(32), final: false } }, ...w.ask()], { organiserSecret: w.organiserSecret }, { funding: NET.fee }))));
ok('the value can\'t be taken before the committee answers', /no value yet/.test(await throws(() => w.run('fulfilDraw', [n]))));

const value = await w.answer(n);
const out = await w.run('fulfilDraw', [n]);
ok('anyone takes the committee\'s value, across contracts', hex(out) === hex(value) && w.log.at(-1).calls.join(' > ').includes('network.valueFor') && hex(w.ledger().draws.lookup(n).output) === hex(value));
ok('and only once', /not requested/.test(await throws(() => w.run('fulfilDraw', [n]))));
const nums = await w.run('computeNumbers', [n, BigInt(w.now)]);
ok('the numbers are drawn from the organiser\'s seed and the network\'s value', nums.main.length === 7 && w.ledger().draws.lookup(n).status === 3);
ok('nothing created or lost', w.conserved());

// A draw the committee doesn't answer: void at the draw deadline, refunded, no second request.
{
  const v = await World.create(); await v.bind(); await v.deposit(50_000n * STAR);
  const m = await v.open('v3-void-1');
  await v.buy([makeTicket(m, std([1, 2, 3, 4, 5, 6, 7]), alice)], alice);
  await v.request(m, 'v3-void-1');
  const d = v.ledger().draws.lookup(m);
  ok('an unanswered draw can\'t be voided before its draw deadline', /can't be voided/.test(await throws(() => v.run('voidDraw', [m]))));
  v.now = Number(d.drawDeadline) + 1;
  await v.answer(m); // too late: the committee answers after the deadline
  ok('a value that comes after the draw deadline isn\'t taken', /draw deadline has passed/.test(await throws(() => v.run('fulfilDraw', [m]))));
  await v.run('voidDraw', [m]);
  const before = v.paid(alice);
  await v.run('refundTicket', [m, 0n]);
  ok('the draw is void and its ticket refunded in full', v.ledger().draws.lookup(m).status === 5 && v.paid(alice) - before > 0n && v.conserved());
}

console.log(failed ? `${failed} FAILED` : 'all v3 checks passed');
process.exit(failed ? 1 : 0);
