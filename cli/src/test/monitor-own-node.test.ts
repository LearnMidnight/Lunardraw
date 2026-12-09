import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, decide, digest, emptyState, evaluate, type Inputs } from '../monitor.js';
import { readOwnNode } from '../monitor-command.js';
import { type OwnNodeInput, ownNodeAlerts, ownNodeDigest, trackOwnNode } from '../monitor-own-node.js';

const MIN = 60_000;
const NOW = Date.parse('2026-12-09T11:40:00Z');
const NODE = 'http://100.74.218.21:9944';
const INDEXER = 'http://100.74.218.21:8088/api/v4/graphql';
const up = (best: number, peers = 9, height?: number): OwnNodeInput => ({
  nodeUrl: NODE,
  indexerUrl: INDEXER,
  node: { peers, isSyncing: true, best },
  ...(height === undefined ? { indexerError: 'fetch failed: connect ECONNREFUSED' } : { indexer: { height } }),
});
const down: OwnNodeInput = { nodeUrl: NODE, indexerUrl: INDEXER, nodeError: 'fetch failed: connect ETIMEDOUT', indexerError: 'fetch failed: connect ETIMEDOUT' };
const keys = (a: { key: string }[]) => a.map((x) => x.key).sort();

describe('our own node: what is kept between runs', () => {
  it('notes when the block last moved, and keeps it while the node is away', () => {
    let t = trackOwnNode(undefined, up(100, 9, 50), NOW);
    expect(t).toEqual({ best: 100, bestMovedAt: NOW, indexer: 50, indexerMovedAt: NOW, nodeSeenAt: NOW });
    t = trackOwnNode(t, up(100, 9, 50), NOW + 5 * MIN);
    expect(t.bestMovedAt).toBe(NOW);
    expect(t.nodeSeenAt).toBe(NOW + 5 * MIN);
    t = trackOwnNode(t, up(130, 9, 60), NOW + 10 * MIN);
    expect([t.best, t.bestMovedAt, t.indexer, t.indexerMovedAt]).toEqual([130, NOW + 10 * MIN, 60, NOW + 10 * MIN]);
    t = trackOwnNode(t, down, NOW + 15 * MIN);
    expect([t.best, t.nodeSeenAt]).toEqual([130, NOW + 10 * MIN]);
  });
});

describe('our own node: alerts', () => {
  it('nothing while the node and the indexer move', () => {
    const t = trackOwnNode(undefined, up(2_373_622, 13, 1_452_499), NOW);
    expect(ownNodeAlerts(up(2_373_622, 13, 1_452_499), t, NOW)).toEqual([]);
  });

  it("the Optiplex off or unreachable: one alert, not a second for the indexer (9 Dec's power cut)", () => {
    let t = trackOwnNode(undefined, up(2_373_000, 13, 1_452_000), NOW);
    t = trackOwnNode(t, down, NOW + 5 * MIN);
    const a = ownNodeAlerts(down, t, NOW + 5 * MIN);
    expect(keys(a)).toEqual(['ownnode:down']);
    expect(a[0].title).toContain("isn't answering");
    expect(a[0].detail).toContain('ETIMEDOUT');
    expect(a[0].detail).toContain('last answered 5 minutes ago');
    expect(a[0].detail).toContain('power cut');
    expect(a[0].check?.[0]).toBe('tailscale ping -c 3 100.74.218.21');
  });

  it('no peers', () => {
    const inp = up(500, 0, 400);
    expect(keys(ownNodeAlerts(inp, trackOwnNode(undefined, inp, NOW), NOW))).toEqual(['ownnode:peers']);
  });

  it("stuck on one block for 15 minutes while answering (7 Dec's arena bug), not before", () => {
    const inp = up(3_744_991, 1, 3_744_000);
    let t = trackOwnNode(undefined, inp, NOW);
    t = trackOwnNode(t, inp, NOW + 10 * MIN);
    expect(keys(ownNodeAlerts(inp, t, NOW + 10 * MIN))).toEqual([]);
    t = trackOwnNode(t, inp, NOW + 15 * MIN);
    const a = ownNodeAlerts(inp, t, NOW + 15 * MIN);
    expect(keys(a)).toContain('ownnode:stuck');
    const stuck = a.find((x) => x.key === 'ownnode:stuck')!;
    expect(stuck.title).toBe('Our own Midnight node has been on block 3744991 for 15 minutes');
    expect(stuck.detail).toContain('arena');
  });

  it('the indexer down while the node answers', () => {
    const inp = up(1000, 9);
    expect(keys(ownNodeAlerts(inp, trackOwnNode(undefined, inp, NOW), NOW))).toEqual(['ownnode:indexer-down']);
  });

  it('a still indexer counts only when the node is ahead of it (it waits for the node otherwise, as on 8 Dec)', () => {
    // waiting: the node is behind the indexer (resyncing), so the indexer can't move
    let inp = up(900_000, 9, 1_335_499);
    let t = trackOwnNode(undefined, inp, NOW);
    for (let m = 5; m <= 60; m += 5) {
      inp = up(900_000 + m * 3000, 9, 1_335_499);
      t = trackOwnNode(t, inp, NOW + m * MIN);
    }
    expect(keys(ownNodeAlerts(inp, t, NOW + 60 * MIN))).toEqual([]);
    // the node is now far ahead and the indexer still hasn't moved for 30 minutes
    inp = up(1_500_000, 9, 1_335_499);
    t = trackOwnNode({ ...t, indexerMovedAt: NOW + 30 * MIN }, inp, NOW + 60 * MIN);
    expect(keys(ownNodeAlerts(inp, t, NOW + 60 * MIN))).toEqual(['ownnode:indexer-stuck']);
    // level with the node (at the tip, waiting for the next block): fine
    inp = up(1_335_520, 9, 1_335_499);
    expect(keys(ownNodeAlerts(inp, t, NOW + 60 * MIN))).toEqual([]);
  });

  it('without --own-indexer, nothing about the indexer', () => {
    const inp: OwnNodeInput = { nodeUrl: NODE, node: { peers: 9, isSyncing: false, best: 10 } };
    expect(ownNodeAlerts(inp, trackOwnNode(undefined, inp, NOW), NOW)).toEqual([]);
    expect(ownNodeDigest(inp, {}).join('\n')).not.toContain('indexer');
  });
});

describe('our own node in the monitor', () => {
  const base = (ownNode?: OwnNodeInput): Inputs => ({ now: NOW, units: [], services: [], ownNode });

  it('emails when the Optiplex is unreachable on two runs in a row, and says when it is back', () => {
    const state = emptyState();
    state.ownNode = trackOwnNode(undefined, up(2_373_000, 13, 1_452_000), NOW - 5 * MIN);
    state.ownNode = trackOwnNode(state.ownNode, down, NOW);
    const first = evaluate({ ...base(down), now: NOW }, state);
    expect(decide(first, state, NOW)).toBeUndefined(); // once: maybe a moment's blip
    state.ownNode = trackOwnNode(state.ownNode, down, NOW + 5 * MIN);
    const mail = decide(evaluate({ ...base(down), now: NOW + 5 * MIN }, state), state, NOW + 5 * MIN)!;
    expect(mail.subject).toContain("Our own Midnight node (the Optiplex at home) isn't answering");
    expect(mail.text).toContain('tailscale ping -c 3 100.74.218.21');
    const back = up(2_373_500, 13, 1_452_100);
    state.ownNode = trackOwnNode(state.ownNode, back, NOW + 30 * MIN);
    const resolved = decide(evaluate({ ...base(back), now: NOW + 30 * MIN }, state), state, NOW + 30 * MIN)!;
    expect(resolved.subject.toLowerCase()).toContain('resolved');
  });

  it('the daily summary has a line for the node and one for the indexer', () => {
    const state = emptyState();
    const inp = up(2_373_622, 13, 1_452_499);
    state.ownNode = trackOwnNode(undefined, inp, NOW);
    const d = digest({ ...base(inp), now: NOW }, state, digestCfg())!;
    expect(d.text).toContain('OUR OWN NODE (the Optiplex)');
    expect(d.text).toContain('node: block 2373622, 13 peer(s), catching up');
    expect(d.text).toContain('indexer: block 1452499, 921123 behind the node');
  });
});

/** A config whose summary is due at NOW. */
const digestCfg = () => {
  const hour = Number(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', hour12: false }).format(NOW));
  return { ...DEFAULT_CONFIG, digestHour: hour, tz: 'Australia/Brisbane' };
};

describe('asking our own node', () => {
  const fake = (answers: Record<string, unknown>, fail?: string): typeof fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      if (fail) throw new TypeError('fetch failed', { cause: new Error(fail) });
      const body = JSON.parse(String(init?.body));
      const key = body.method ?? 'graphql';
      return new Response(JSON.stringify(answers[key]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

  it('reads peers, the block (hex) and the indexer height', async () => {
    const f = fake({ system_health: { result: { peers: 9, isSyncing: true, shouldHavePeers: true } }, chain_getHeader: { result: { number: '0x2437f6' } }, graphql: { data: { block: { height: 1452499 } } } });
    expect(await readOwnNode(NODE, INDEXER, f)).toEqual({ nodeUrl: NODE, indexerUrl: INDEXER, node: { peers: 9, isSyncing: true, best: 0x2437f6 }, indexer: { height: 1452499 } });
  });

  it('says why when nothing answers', async () => {
    const r = await readOwnNode(NODE, INDEXER, fake({}, 'connect ETIMEDOUT 100.74.218.21:9944'));
    expect(r.node).toBeUndefined();
    expect(r.nodeError).toBe('fetch failed: connect ETIMEDOUT 100.74.218.21:9944');
    expect(r.indexerError).toContain('fetch failed');
  });

  it('an answer without the expected fields is an error, not a block 0', async () => {
    const r = await readOwnNode(NODE, INDEXER, fake({ system_health: { result: {} }, chain_getHeader: { result: {} }, graphql: { data: { block: null } } }));
    expect(r.node).toBeUndefined();
    expect(r.nodeError).toContain('without peers or a block number');
    expect(r.indexerError).toContain('without a block height');
  });
});
