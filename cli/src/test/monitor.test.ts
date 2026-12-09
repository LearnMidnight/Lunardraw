import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { StarfallFeed, StarfallFeedDraw } from '@lunardraw/keeper';
import { DEFAULT_CONFIG, decide, digest, emptyState, evaluate, type Inputs, noteRestarts, restartsInHour, type Unit, planRestarts } from '../monitor.js';
import { parseGame, parseHealth, parseShow, readHealth, sendEmail } from '../monitor-command.js';
import { serviceStatus, type ServiceStatus } from '../status-file.js';

const MIN = 60_000;
// 09:00 in Brisbane (UTC+10) on 2 Nov 2026
const NOW = Date.parse('2026-11-01T23:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const DUST = 10n ** 15n;

const unit = (name: string, active = 'active', restarts = 0): Unit => ({ name, active, sub: active === 'active' ? 'running' : 'dead', restarts });
const UNITS = [unit('lunardraw-proof'), unit('lunardraw-starfall-keeper'), unit('lunardraw-starfall-oracle')];

const status = (service: string, over: Partial<ServiceStatus> = {}): ServiceStatus => ({
  schema: 'lunardraw-status/1',
  service,
  pid: 1,
  started_at: iso(NOW - 120 * MIN),
  at: iso(NOW - MIN),
  last_pass_at: iso(NOW - MIN),
  failures: 0,
  wallet: { synced: true, night: String(500_000_000n), dust: String(50n * DUST) },
  ...over,
});

/** null: that service's status file is missing. */
const services = (keeper: Partial<ServiceStatus> | null = {}, oracle: Partial<ServiceStatus> | null = {}) => [
  { service: 'keeper', unit: 'lunardraw-starfall-keeper', path: '/s/keeper.json', status: keeper ? status('keeper', keeper) : undefined },
  { service: 'oracle', unit: 'lunardraw-starfall-oracle', path: '/s/oracle.json', status: oracle ? status('oracle', oracle) : undefined },
];

const draw = (num: number, over: Partial<StarfallFeedDraw>): StarfallFeedDraw => ({
  num,
  status: 'settled',
  sales_close: iso(NOW - 3 * 60 * MIN),
  seed_commitment: 'c',
  games_sold: 4,
  ...over,
});

const feed = (draws: StarfallFeedDraw[], open?: StarfallFeed['games']['starfall']['open'], generated = NOW - MIN): StarfallFeed => ({
  schema: 'lunardraw-feed/1',
  network: 'preprod',
  generated_at: iso(generated),
  sample: false,
  contracts: { starfall: 'f868' },
  games: { starfall: { price_star: 1_200_000, fee_star: 200_000, allocation_bp: [], carry_star: 0, open, draws } },
});

const inputs = (over: Partial<Inputs> = {}): Inputs => ({
  now: NOW,
  units: UNITS,
  services: services(),
  feed: feed([draw(10, {})]),
  feedPath: '/f/feed.json',
  disk: { path: '/', free: 100 * 2 ** 30, total: 200 * 2 ** 30 },
  ...over,
});

const keys = (inp: Inputs, state = { ...emptyState(), lastVoid: 0 }) => evaluate(inp, state).map((a) => a.key);

describe('the monitor', () => {
  it('finds nothing wrong when everything runs', () => {
    expect(keys(inputs())).toEqual([]);
  });

  it("reports a stopped service once, not again as a missing status", () => {
    const inp = inputs({ units: [UNITS[0], UNITS[1], unit('lunardraw-starfall-oracle', 'failed')], services: services({}, null) });
    const alerts = evaluate(inp, { ...emptyState(), lastVoid: 0 });
    expect(alerts.map((a) => a.key)).toEqual(['unit:lunardraw-starfall-oracle']);
    expect(alerts[0].title).toBe('lunardraw-starfall-oracle is not running (failed, dead)');
    expect(alerts[0].check?.[0]).toContain('systemctl status lunardraw-starfall-oracle');
  });

  it('counts restarts within the hour from the samples it keeps', () => {
    const samples = [
      { at: NOW - 70 * MIN, n: 2 },
      { at: NOW - 30 * MIN, n: 4 },
    ];
    expect(restartsInHour(samples, NOW, 6)).toBe(4); // since the last sample over an hour old
    expect(restartsInHour([{ at: NOW - 20 * MIN, n: 1 }], NOW, 3)).toBe(2); // only recent samples: the oldest
    expect(restartsInHour([], NOW, 9)).toBe(0); // nothing to compare
    expect(restartsInHour([{ at: NOW - 70 * MIN, n: 5 }], NOW, 0)).toBe(0); // reset by a manual restart
    const state = emptyState();
    noteRestarts(state, [unit('k', 'active', 1)], NOW - 61 * MIN);
    expect(keys(inputs({ units: [unit('k', 'active', 4)] }), { ...state, lastVoid: 0 })).toEqual(['restarts:k']);
  });

  it('notices a service that stopped reporting, got stuck, keeps failing, lost its sync or runs low', () => {
    expect(keys(inputs({ services: services({ at: iso(NOW - 12 * MIN) }) }))).toEqual(['status:keeper']);
    expect(keys(inputs({ services: services(null) }))).toEqual(['status:keeper']);
    expect(keys(inputs({ services: services({}, { last_pass_at: iso(NOW - 20 * MIN) }) }))).toEqual(['pass:oracle']);
    expect(keys(inputs({ services: services({}, { failures: 5, failing_since: iso(NOW - 11 * MIN) }) }))).toEqual(['failing:oracle']);
    expect(keys(inputs({ services: services({}, { failures: 5, failing_since: iso(NOW - 4 * MIN) }) }))).toEqual([]); // not long enough
    expect(keys(inputs({ services: services({ wallet: { synced: false, night: '5', dust: '0' } }) }))).toEqual(['unsynced:keeper']);
    // a wallet just started is allowed its first sync
    expect(keys(inputs({ services: services({ started_at: iso(NOW - 5 * MIN), wallet: { synced: false, night: '5', dust: '0' } }) }))).toEqual([]);
    const low = evaluate(inputs({ services: services({}, { wallet: { synced: true, night: '7000000', dust: String(DUST / 4n) } }) }), { ...emptyState(), lastVoid: 0 });
    expect(low.map((a) => [a.key, a.title])).toEqual([['dust:oracle', "The oracle's wallet is low on DUST: 0.25 left"]]);
    expect(keys(inputs({ services: services({ wallet: { synced: true, night: '0', dust: '0' } }) }))).toEqual(['night:keeper']);
    // Fees outrunning what the wallet's tNIGHT generates: 7 tNIGHT makes 5 DUST a day; 24 DUST spent in 24 hours.
    const fees = { circuits: { settleBatch: { count: 20, avg_dust: 1.2, last_dust: 1.2 } }, last_24h_dust: 24, last_24h_txs: 20 };
    const hot = evaluate(inputs({ services: services({ wallet: { synced: true, night: '7000000', dust: String(38n * DUST) }, fees }) }), { ...emptyState(), lastVoid: 0 });
    expect(hot.map((a) => a.key)).toEqual(['dustrate:keeper']);
    expect(hot[0].title).toMatch(/spends DUST faster than its tNIGHT makes it: 24.00 a day against 5.00/);
    expect(hot[0].detail).toMatch(/lasts about 2.00 days.*about 51 would cover/);
    // Enough tNIGHT: no alert. Too few transactions to judge: no alert.
    expect(keys(inputs({ services: services({ fees }) }))).toEqual([]);
    expect(keys(inputs({ services: services({ wallet: { synced: true, night: '7000000', dust: String(19n * DUST) }, fees: { ...fees, last_24h_txs: 3 } }) }))).toEqual([]);
  });

  it('warns before a draw misses its reveal, its oracle answer or its settlement', () => {
    const open = { num: 12, sales_close: iso(NOW - 6 * MIN), reveal_deadline: iso(NOW + 4 * MIN), seed_commitment: 'c', games_sold: 3, tickets: 3 };
    expect(keys(inputs({ feed: feed([], open) }))).toEqual(['reveal:12']);
    expect(keys(inputs({ feed: feed([], { ...open, reveal_deadline: iso(NOW + 9 * MIN) }) }))).toEqual([]);
    const asked = draw(11, { status: 'requested', seed: 'ab', draw_deadline: iso(NOW + 20 * MIN), timeline: { revealed_at: iso(NOW - 3 * MIN) } });
    expect(keys(inputs({ feed: feed([asked]) }))).toEqual([]); // the oracle usually takes a few minutes
    expect(keys(inputs({ feed: feed([{ ...asked, timeline: { revealed_at: iso(NOW - 11 * MIN) } }]) }))).toEqual(['oracle:11']);
    expect(keys(inputs({ feed: feed([{ ...asked, draw_deadline: iso(NOW + 4 * MIN) }]) }))).toEqual(['oracle:11']);
    expect(keys(inputs({ feed: feed([{ ...asked, vrf_output: 'ff' }]) }))).toEqual([]); // answered
    const settling = draw(9, { status: 'settling', settle_deadline: iso(NOW + 40 * MIN), batches: 3, batches_done: 1 });
    const alerts = evaluate(inputs({ feed: feed([settling]) }), { ...emptyState(), lastVoid: 0 });
    expect(alerts.map((a) => [a.key, a.title])).toEqual([['settle:9', "Draw 9 isn't settled yet: 40 min before it's cancelled"]]);
    expect(alerts[0].detail).toMatch(/^1 of 3 settlement batches done\. It usually settles within about 10 minutes; 40 min are left/);
  });

  it('warns when a draw is still unsettled 30 minutes after its numbers, long before its deadline', () => {
    const drawn = (m: number, extra = {}) =>
      draw(20, { status: 'settling', settle_deadline: iso(NOW + 20 * 60 * MIN), batches: 2, batches_done: 1, timeline: { drawn_at: iso(NOW - m * MIN) }, ...extra });
    expect(keys(inputs({ feed: feed([drawn(12)]) }))).toEqual([]); // still within the usual time
    const late = evaluate(inputs({ feed: feed([drawn(31)]) }), { ...emptyState(), lastVoid: 0 });
    expect(late.map((a) => [a.key, a.title])).toEqual([['settle:20', "Draw 20 isn't settled 31 min after its numbers"]]);
    expect(late[0].detail).toMatch(/20 h are left before it is cancelled/);
    // every batch done but not finalised: the draw before it is holding it up
    const held = evaluate(inputs({ feed: feed([drawn(45, { batches_done: 2 })]) }), { ...emptyState(), lastVoid: 0 });
    expect(held[0].detail).toMatch(/finalising waits for the draw before it/);
    expect(keys(inputs({ feed: feed([drawn(45, { status: 'settled' })]) }))).toEqual([]);
  });

  it('reports each void draw once, with why, but not the ones there before it started', () => {
    const state = emptyState();
    const voided = draw(7, { status: 'void', seed: 'ab', refunded: 2 });
    expect(evaluate(inputs({ feed: feed([voided]) }), state)).toEqual([]);
    expect(state.lastVoid).toBe(7);
    const next = draw(8, { status: 'void', refunded: 0 });
    const alerts = evaluate(inputs({ feed: feed([next, voided]) }), state);
    expect(alerts.map((a) => [a.key, a.kind, a.title])).toEqual([['void:8', 'notice', "Draw 8 was cancelled: it wasn't revealed in time"]]);
    expect(evaluate(inputs({ feed: feed([next, voided]) }), state)).toEqual([]);
  });

  it('notices a stale feed, unless the keeper is already reported, and a nearly full disk', () => {
    expect(keys(inputs({ feed: feed([], undefined, NOW - 15 * MIN) }))).toEqual(['feed']);
    expect(keys(inputs({ feed: feed([], undefined, NOW - 15 * MIN), services: services({ at: iso(NOW - 15 * MIN) }) }))).toEqual(['status:keeper']);
    expect(keys(inputs({ feed: undefined, feedError: 'no such file' }))).toEqual(['feed']);
    expect(keys(inputs({ disk: { path: '/', free: 3 * 2 ** 30, total: 200 * 2 ** 30 } }))).toEqual(['disk']);
  });

  it('emails a problem seen twice, reminds every 6 hours, and says when it is resolved', () => {
    const state = emptyState();
    const a = { key: 'unit:x', kind: 'problem' as const, title: 'x is not running (failed)', check: ['systemctl status x'] };
    expect(decide([a], state, NOW)).toBeUndefined(); // once: maybe a restart in progress
    const first = decide([a], state, NOW + 5 * MIN)!;
    expect(first.subject).toBe('🔴 Lunardraw: x is not running (failed)');
    expect(first.text).toContain('NEW\n\n• x is not running (failed)\n  $ systemctl status x');
    expect(decide([a], state, NOW + 60 * MIN)).toBeUndefined();
    const reminder = decide([a], state, NOW + 6 * 60 * MIN + 5 * MIN)!;
    expect(reminder.subject).toBe('🔴 Lunardraw: still x is not running (failed)');
    expect(reminder.text).toMatch(/STILL GOING\n\n• x is not running \(failed\) \(since \d\d:\d\d, 6\.1 h\)/);
    const done = decide([], state, NOW + 7 * 60 * MIN)!;
    expect(done.subject).toBe('✅ Lunardraw: resolved: x is not running (failed)');
    expect(state.alerts).toEqual({});
    // a blip seen once and gone is never emailed
    expect(decide([a], state, NOW)).toBeUndefined();
    expect(decide([], state, NOW + 5 * MIN)).toBeUndefined();
  });

  it('emails a notice at once and only once', () => {
    const state = emptyState();
    const n = { key: 'void:8', kind: 'notice' as const, title: 'Draw 8 was cancelled' };
    expect(decide([n], state, NOW)!.subject).toBe('🟡 Lunardraw: Draw 8 was cancelled');
    expect(decide([n], state, NOW + 5 * MIN)).toBeUndefined();
    expect(decide([], state, NOW + 10 * MIN)).toBeUndefined(); // no "resolved" for a notice
  });

  it('sends the daily summary once a day from 8 in the morning, Brisbane time', () => {
    const state = emptyState();
    const early = inputs({ now: Date.parse('2026-11-01T21:30:00Z') }); // 07:30 Brisbane
    expect(digest(early, state, DEFAULT_CONFIG)).toBeUndefined();
    const d = digest(inputs({ feed: feed([draw(10, { sales_close: iso(NOW - 60 * MIN), timeline: { revealed_at: iso(NOW - 50 * MIN), answered_at: iso(NOW - 47 * MIN) } })]) }), state, DEFAULT_CONFIG)!;
    expect(d.subject).toBe('✅ Lunardraw daily: all good');
    expect(d.text).toContain('✓ lunardraw-starfall-oracle: active');
    expect(d.text).toContain('oracle: 50.00 DUST, 500 tNIGHT');
    expect(d.text).toContain('1 settled, 0 voided, 0 in progress');
    expect(d.text).toContain('Oracle: answered 1, typical 3 min, slowest 3 min');
    expect(state.digestDate).toBe('2026-11-02');
    expect(digest(inputs({ now: NOW + 60 * MIN }), state, DEFAULT_CONFIG)).toBeUndefined();
  });

  it('checks health endpoints: an answer that is ok, one that cannot request, one that is down, and its stopped unit', () => {
    const url = 'http://127.0.0.1:6350/health';
    const at = (body?: Record<string, unknown>, error?: string) => inputs({ health: [{ name: 'nightcast-mcp', url, body, error }] });
    expect(keys(at({ ok: true, canRequest: true }))).toEqual([]);
    expect(keys(at({ ok: true, network: 'preprod' }))).toEqual([]); // read-only servers don't say canRequest
    const cant = evaluate(at({ ok: true, canRequest: false }), { ...emptyState(), lastVoid: 0 });
    expect(cant.map((a) => a.key)).toEqual(['health:nightcast-mcp']);
    expect(cant[0].title).toMatch(/can't make requests yet/);
    const down = evaluate(at(undefined, 'fetch failed'), { ...emptyState(), lastVoid: 0 });
    expect(down[0].title).toBe("nightcast-mcp doesn't answer (fetch failed)");
    expect(down[0].check).toContain(`curl -s ${url}`);
    expect(keys(at({ ok: false }))).toEqual(['health:nightcast-mcp']);
    // a stopped unit is reported once, as the unit
    const stopped = inputs({ units: [...UNITS, unit('nightcast-mcp', 'failed')], health: [{ name: 'nightcast-mcp', url, error: 'fetch failed' }] });
    expect(keys(stopped)).toEqual(['unit:nightcast-mcp']);
  });

  it('watches another game beside Classic: its keeper and oracle files, its feed and its draws, named after it', () => {
    const V2 = { id: 'v2', title: 'Starfall v2', feedPath: '/f/feed-v2.json', keeperService: 'v2-keeper', keeperUnit: 'lunardraw-starfall-v2-keeper', oracleUnit: 'lunardraw-starfall-v2-oracle' };
    const v2services = (keeper: Partial<ServiceStatus> | null = {}) => [
      ...services(),
      { service: 'v2-keeper', title: "Starfall v2's keeper", unit: V2.keeperUnit, path: '/s/v2-keeper.json', status: keeper ? status('v2-keeper', keeper) : undefined },
      { service: 'v2-oracle', title: "Starfall v2's oracle", unit: V2.oracleUnit, path: '/s/v2-oracle.json', status: status('v2-oracle') },
    ];
    const units = [...UNITS, unit(V2.keeperUnit), unit(V2.oracleUnit)];
    expect(keys(inputs({ units, services: v2services(), games: [{ ...V2, feed: feed([draw(3, {})]) }] }))).toEqual([]);

    // its keeper's file: the same checks as Classic's, under its own key and name
    const quiet = evaluate(inputs({ units, services: v2services({ at: iso(NOW - 15 * MIN) }), games: [{ ...V2, feed: feed([], undefined, NOW - 15 * MIN) }] }), { ...emptyState(), lastVoid: 0, lastVoids: { v2: 0 } });
    expect(quiet.map((a) => [a.key, a.title])).toEqual([['status:v2-keeper', "Starfall v2's keeper hasn't reported for 15 min"]]); // its stale feed isn't reported again

    // a draw about to miss its reveal: the same draw number as Classic's, a different alert
    const closing = feed([], { num: 3, sales_close: iso(NOW - 30 * MIN), reveal_deadline: iso(NOW + 3 * MIN), tickets: 2 } as StarfallFeed['games']['starfall']['open']);
    const a = evaluate(inputs({ units, services: v2services(), feed: closing, games: [{ ...V2, feed: closing }] }), { ...emptyState(), lastVoid: 0, lastVoids: { v2: 0 } });
    expect(a.map((x) => x.key)).toEqual(['reveal:3', 'v2:reveal:3']);
    expect(a[1].title).toBe("Starfall v2: draw 3 isn't revealed yet: 3 min before it's cancelled");
    expect(a[1].check?.[0]).toContain('journalctl -u lunardraw-starfall-v2-keeper');

    // its void draws: counted apart from Classic's, a notice once, never "resolved"
    const state = { ...emptyState(), lastVoid: 0 };
    expect(evaluate(inputs({ units, services: v2services(), games: [{ ...V2, feed: feed([draw(2, { status: 'void', seed: 'ab' })]) }] }), state)).toEqual([]);
    expect(state.lastVoids).toEqual({ v2: 2 });
    const voided = evaluate(inputs({ units, services: v2services(), games: [{ ...V2, feed: feed([draw(4, { status: 'void', seed: 'ab', refunded: 1 }), draw(2, { status: 'void' })]) }] }), state);
    expect(voided.map((x) => [x.key, x.kind, x.title])).toEqual([['v2:void:4', 'notice', "Starfall v2: draw 4 was cancelled: the oracle didn't answer in time"]]);
    expect(state.lastVoid).toBe(0);
    expect(decide(voided, state, NOW)!.subject).toBe("🟡 Lunardraw: Starfall v2: draw 4 was cancelled: the oracle didn't answer in time");
    expect(decide([], state, NOW + 5 * MIN)).toBeUndefined();

    // the daily summary shows its wallets and its draws
    const d = digest(inputs({ units, services: v2services(), games: [{ ...V2, feed: feed([draw(3, { sales_close: iso(NOW - 60 * MIN) })]) }] }), emptyState(), DEFAULT_CONFIG)!;
    expect(d.text).toContain("Starfall v2's keeper: 50.00 DUST, 500 tNIGHT");
    expect(d.text).toContain('STARFALL V2 DRAWS (last 24 h)\n  1 settled, 0 voided, 0 in progress');
  });

  it('reports a window-run unit only when its last run failed: once, then resolved when it runs again', () => {
    const state = { ...emptyState(), lastVoid: 0 };
    const idle = unit('lunardraw-agent-v2@nova', 'inactive');
    expect(keys(inputs({ runs: [idle, unit('lunardraw-agent-v2@orbit')] }))).toEqual([]);
    const failed = evaluate(inputs({ runs: [unit('lunardraw-agent-v2@pixel', 'failed'), idle] }), state);
    expect(failed.map((a) => [a.key, a.kind, a.title])).toEqual([['failed:lunardraw-agent-v2@pixel', 'notice', "lunardraw-agent-v2@pixel's last run failed"]]);
    expect(decide(failed, state, NOW)!.subject).toBe("🟡 Lunardraw: lunardraw-agent-v2@pixel's last run failed");
    expect(decide(failed, state, NOW + 7 * 60 * MIN)).toBeUndefined(); // no reminders
    expect(decide([], state, NOW + 20 * 60 * MIN)!.subject).toBe("✅ Lunardraw: resolved: lunardraw-agent-v2@pixel's last run failed");
    const d = digest(inputs({ runs: [unit('lunardraw-agent-v2@pixel', 'failed'), idle] }), emptyState(), DEFAULT_CONFIG)!;
    expect(d.text).toContain('✗ lunardraw-agent-v2@pixel: last run failed');
    expect(d.text).toContain('✓ lunardraw-agent-v2@nova: between runs');
    expect(d.subject).toBe('🔴 Lunardraw daily: some problem(s)');
  });

  it('restarts a unit a health endpoint says is stuck (allowed units only, not again within 20 min) and sends one notice', () => {
    const stuck = { name: 'lunaspin', url: 'https://x/health', body: { ok: false, restart: ['nightcast-mcp', 'not-allowed'], problem: 'a spin has waited 6 min to reach Midnight' } };
    const state = { ...emptyState(), lastVoid: 0 };
    const plan = planRestarts([stuck, { name: 'nightcast-mcp', url: 'http://y', body: { ok: true } }], ['nightcast-mcp', 'nightcast-oracle'], state, NOW);
    expect([...plan]).toEqual([['lunaspin', ['nightcast-mcp']]]);
    expect([...planRestarts([{ ...stuck, body: { ok: true, restart: ['nightcast-mcp'] } }], ['nightcast-mcp'], state, NOW)]).toEqual([]);
    expect([...planRestarts([{ ...stuck, error: 'HTTP 500' }], ['nightcast-mcp'], state, NOW)]).toEqual([]);

    // the run that restarted it: a notice at once, and the problem itself titled from the endpoint
    state.autoRestarts = { 'nightcast-mcp': NOW };
    const a = evaluate(inputs({ health: [{ ...stuck, restarted: ['nightcast-mcp'] }] }), state);
    expect(a.map((x) => [x.key, x.kind, x.title])).toEqual([
      [`autorestart:nightcast-mcp:${Math.floor(NOW / MIN)}`, 'notice', 'Restarted nightcast-mcp: a spin has waited 6 min to reach Midnight'],
      ['health:lunaspin', 'problem', 'lunaspin: a spin has waited 6 min to reach Midnight'],
    ]);
    expect(decide(a, state, NOW)!.subject).toBe('🟡 Lunardraw: Restarted nightcast-mcp: a spin has waited 6 min to reach Midnight');
    // not again within 20 minutes; again after
    expect([...planRestarts([stuck], ['nightcast-mcp'], state, NOW + 10 * MIN)]).toEqual([]);
    expect([...planRestarts([stuck], ['nightcast-mcp'], state, NOW + 21 * MIN)]).toEqual([['lunaspin', ['nightcast-mcp']]]);
    // fixed by the restart: the problem was never confirmed, and the notice isn't "resolved"
    expect(decide([], state, NOW + 5 * MIN)).toBeUndefined();
  });

  it('reads --game', () => {
    expect(parseGame('v2=Starfall v2,feed=/f/feed-v2.json,keeper=lunardraw-starfall-v2-keeper:/s/v2-keeper.json,oracle=lunardraw-starfall-v2-oracle:/s/v2-oracle.json')).toEqual({
      id: 'v2',
      title: 'Starfall v2',
      feed: '/f/feed-v2.json',
      keeper: { unit: 'lunardraw-starfall-v2-keeper', path: '/s/v2-keeper.json' },
      oracle: { unit: 'lunardraw-starfall-v2-oracle', path: '/s/v2-oracle.json' },
    });
    expect(() => parseGame('Starfall v2,feed=/f')).toThrow(/<id>=<title>/);
    expect(() => parseGame('v2=V2,feed=/f,keeper=k,oracle=o:/s')).toThrow(/keeper=<unit>:<absolute status file>/);
    expect(() => parseGame('v2=V2,keeper=k:/s,oracle=o:/s')).toThrow(/feed=<absolute file>/);
  });

  it('reads --health and fetches an endpoint', async () => {
    expect(parseHealth('nightcast-mcp=http://127.0.0.1:6350/health, x=https://a.b/h')).toEqual([
      { name: 'nightcast-mcp', url: 'http://127.0.0.1:6350/health' },
      { name: 'x', url: 'https://a.b/h' },
    ]);
    expect(parseHealth(undefined)).toEqual([]);
    expect(() => parseHealth('nightcast-mcp')).toThrow(/name=url/);
    const answer = (status: number, text: string) => (async () => new Response(text, { status })) as unknown as typeof fetch;
    expect(await readHealth('m', 'http://h', answer(200, '{"ok":true,"canRequest":true}'))).toEqual({ name: 'm', url: 'http://h', body: { ok: true, canRequest: true } });
    expect((await readHealth('m', 'http://h', answer(502, 'Bad gateway'))).error).toBe('HTTP 502, not JSON');
    const failing = (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:6350');
    }) as unknown as typeof fetch;
    expect((await readHealth('m', 'http://h', failing)).error).toMatch(/ECONNREFUSED/);
  });

  it("reads systemd's view of a unit and sends through Resend", async () => {
    expect(parseShow('k', 'ActiveState=activating\nSubState=auto-restart\nNRestarts=3\n')).toEqual({ name: 'k', active: 'activating', sub: 'auto-restart', restarts: 3 });
    let sent: { url: string; init: RequestInit } | undefined;
    const ok = (async (url: string, init: RequestInit) => {
      sent = { url, init };
      return new Response('{"id":"abc"}', { status: 200 });
    }) as unknown as typeof fetch;
    expect(await sendEmail({ subject: 's', text: 't' }, { key: 're_x', from: 'a@l.io', to: ['o@l.io'] }, ok)).toBe('abc');
    expect(sent!.url).toBe('https://api.resend.com/emails');
    expect((sent!.init.headers as Record<string, string>).Authorization).toBe('Bearer re_x');
    expect(JSON.parse(String(sent!.init.body))).toEqual({ from: 'a@l.io', to: ['o@l.io'], subject: 's', text: 't' });
    const refused = (async () => new Response('{"message":"domain not verified"}', { status: 403 })) as unknown as typeof fetch;
    await expect(sendEmail({ subject: 's', text: 't' }, { key: 'k', from: 'a', to: ['b'] }, refused)).rejects.toThrow(/403.*not verified/);
  });

  it("loads nothing but Node's own modules (it runs every 5 minutes, apart from main.js)", () => {
    const loads = (file: string) =>
      [...readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').matchAll(/^import (?!type )[^;]*? from '([^']+)'/gm)].map((m) => m[1]);
    const files = ['monitor-main.ts', 'monitor-command.ts', 'monitor.ts', 'status-file.ts', 'monitor-nightcast.ts', 'monitor-own-node.ts'];
    for (const f of files) for (const m of loads(f)) expect(m.startsWith('node:') || files.includes(m.replace(/^\.\//, '').replace(/\.js$/, '.ts')), `${f} loads ${m}`).toBe(true);
  });

  it("writes the service's health from its wallet state and passes", () => {
    const s = serviceStatus(
      'oracle',
      NOW - 10 * MIN,
      NOW,
      { lastTickAt: NOW - 5_000, streak: { failures: 2, since: NOW - 60_000 } },
      { isSynced: true, dust: { balance: () => 3n * DUST }, unshielded: { balances: { night: 9_000_000n } } },
      'night',
    );
    expect(s).toMatchObject({ service: 'oracle', at: iso(NOW), last_pass_at: iso(NOW - 5_000), failures: 2, failing_since: iso(NOW - 60_000), wallet: { synced: true, night: '9000000', dust: String(3n * DUST) } });
    expect(serviceStatus('keeper', NOW, NOW, { streak: { failures: 0 } }, undefined, 'night').wallet).toBeUndefined();
  });
});
