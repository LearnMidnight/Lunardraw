/**
 * `./lunardraw monitor`: one check, then exit (a systemd timer runs it every
 * 5 minutes; see monitor.ts for what it checks and deploy/systemd for the
 * timer). Reads systemd, the status files, the feed and the disk; emails
 * through Resend (https://resend.com) with the API key in --mail-key.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { StarfallFeed } from '@lunardraw/keeper';
import { DEFAULT_CONFIG, decide, digest, type Email, emptyState, evaluate, type GameInput, type HealthInput, type Inputs, type MonitorConfig, type MonitorState, noteRestarts, planRestarts, type ServiceInput, type Unit } from './monitor.js';
import type { ServiceStatus } from './status-file.js';
import { type OracleStatus, parseSoak, type SoakRun } from './monitor-nightcast.js';
import { type OwnNodeInput, trackOwnNode } from './monitor-own-node.js';

export const MONITOR_USAGE = `usage: ./lunardraw monitor --feed <file> --status-dir <dir> --to <address> --from <address> --mail-key <file>
       [--units <unit,unit,...>] [--runs <unit,unit,...>] [--game <spec>]... [--skip-classic]
       [--health <name=url,...>] [--may-restart <unit,...>] [--nightcast-status <file>] [--soak-log <file>] [--state <file>] [--min-dust <DUST>] [--digest-hour <0-23|-1>] [--tz <zone>]
       [--own-node <url>] [--own-indexer <url>]
       [--dry-run] [--test]

Checks Starfall once and emails what needs a person: a service stopped or restarting over and over,
the keeper or the oracle not reporting, stuck, failing transactions, unsynced or low on DUST, a draw
close to its reveal, oracle or settlement deadline, a draw voided, the site feed stale, the disk
nearly full. A problem is emailed once seen on two runs in a row, reminded every 6 hours while it
lasts, and followed by a "resolved" email; a summary comes every day at --digest-hour (default 8).

--status-dir holds keeper.json and oracle.json, written by the keeper and the oracle started with
--status <dir>/keeper.json and --status <dir>/oracle.json. --units are the systemd units to watch
(default lunardraw-proof, lunardraw-starfall-keeper, lunardraw-starfall-oracle). --mail-key is a file
holding a Resend API key (sending access). --health are HTTP health endpoints to check, named after
their unit (e.g. nightcast-mcp=http://127.0.0.1:6350/health): an alert when one doesn't answer, isn't ok,
or reports canRequest false (Nightcast's MCP server, which LunaSpin's spins go through). --nightcast-status is
the Nightcast oracle's status file (NIGHTCAST_STATUS_FILE) and --soak-log LunaSpin's hourly test log: alerts for a
low bond or wallet, a missed request, a failed top-up and failing test spins.

--game watches another game run beside Classic (repeat it for more), with its own feed, keeper and oracle:
  --game "v2=Starfall v2,feed=<file>,keeper=<unit>:<status file>,oracle=<unit>:<status file>"
Its status files get the same checks as Classic's (reporting, passes, failing transactions, sync, DUST), and its
feed the same draw checks; its alerts are named after it ("Starfall v2: draw 3 isn't revealed yet…"). Put its
units in --units too. --skip-classic leaves out Classic's keeper.json and oracle.json (once Classic has ended;
drop --feed as well). --runs are units that run for a window each day and then stop, such as the house agents
(lunardraw-agent-v2@nova): only a failed last run is reported, once, and "resolved" when the next window starts.

A health endpoint that answers { ok: false, restart: ["<unit>"], problem: "…" } (LunaSpin's
/wp-json/lunardraw/v1/lunaspin/health does, when spins are stuck) gets that unit restarted, if it's
named in --may-restart, at most once every 20 minutes per unit, with a notice by email.

--own-node is the RPC address (http) of a Midnight node of our own and --own-indexer its indexer's GraphQL
address (e.g. http://100.74.218.21:9944 and http://100.74.218.21:8088/api/v4/graphql, over Tailscale): alerts
when the node doesn't answer, has no peers or takes no new block for 15 minutes, and when the indexer doesn't
answer or stands still for 30 minutes while the node is ahead of it.

--dry-run prints the email instead of sending it and leaves the state alone; --test sends a test email and exits.`;

const DEFAULT_UNITS = ['lunardraw-proof', 'lunardraw-starfall-keeper', 'lunardraw-starfall-oracle'];
const SERVICE_UNITS: Record<string, string> = { keeper: 'lunardraw-starfall-keeper', oracle: 'lunardraw-starfall-oracle' };

/** systemd's view of a unit (`systemctl show`). */
export const parseShow = (name: string, out: string): Unit => {
  const kv = Object.fromEntries(
    out
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  return { name, active: kv.ActiveState || 'unknown', sub: kv.SubState ?? '', restarts: Number(kv.NRestarts) || 0 };
};

const readUnit = (name: string): Unit => {
  try {
    return parseShow(name, execFileSync('systemctl', ['show', name, '-p', 'ActiveState', '-p', 'SubState', '-p', 'NRestarts'], { encoding: 'utf8' }));
  } catch (err) {
    return { name, active: 'unknown', sub: err instanceof Error ? err.message.split('\n')[0] : String(err), restarts: 0 };
  }
};

/** A `--game` spec: `<id>=<title>,feed=<file>,keeper=<unit>:<status file>,oracle=<unit>:<status file>`. */
export type GameSpec = { id: string; title: string; feed: string; keeper: { unit: string; path: string }; oracle: { unit: string; path: string } };

export const parseGame = (v: string): GameSpec => {
  const [head, ...rest] = v.split(',').map((x) => x.trim());
  const eq = (head ?? '').indexOf('=');
  const id = eq > 0 ? head.slice(0, eq) : '';
  const title = eq > 0 ? head.slice(eq + 1).trim() : '';
  if (!/^[a-z0-9-]+$/.test(id) || !title) throw new Error(`--game starts with <id>=<title> (id: lower-case letters, digits, -), not "${head}"`);
  const kv: Record<string, string> = {};
  for (const x of rest) {
    const i = x.indexOf('=');
    if (i < 1) throw new Error(`--game ${id}: "${x}" isn't key=value`);
    kv[x.slice(0, i)] = x.slice(i + 1);
  }
  const unitFile = (k: 'keeper' | 'oracle') => {
    const s = kv[k] ?? '';
    const i = s.indexOf(':');
    if (i < 1 || !s.slice(i + 1).startsWith('/')) throw new Error(`--game ${id} needs ${k}=<unit>:<absolute status file>`);
    return { unit: s.slice(0, i), path: s.slice(i + 1) };
  };
  if (!kv.feed?.startsWith('/')) throw new Error(`--game ${id} needs feed=<absolute file>`);
  return { id, title, feed: kv.feed, keeper: unitFile('keeper'), oracle: unitFile('oracle') };
};

const postJson = async (url: string, body: unknown, fetcher: typeof fetch): Promise<unknown> => {
  const res = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};
const why = (e: unknown) => {
  const c = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : '';
  return `${e instanceof Error ? e.message : String(e)}${c}`;
};

/** Ask our own node (`system_health`, `chain_getHeader`) and indexer (`block { height }`) where they are. */
export const readOwnNode = async (nodeUrl: string, indexerUrl: string | undefined, fetcher: typeof fetch = fetch): Promise<OwnNodeInput> => {
  const out: OwnNodeInput = { nodeUrl, indexerUrl };
  const rpc = async (method: string) => {
    const r = (await postJson(nodeUrl, { id: 1, jsonrpc: '2.0', method, params: [] }, fetcher)) as { result?: unknown; error?: { message?: string } };
    if (r.error || r.result === undefined) throw new Error(r.error?.message ?? `no result from ${method}`);
    return r.result;
  };
  try {
    const health = (await rpc('system_health')) as { peers?: unknown; isSyncing?: unknown };
    const header = (await rpc('chain_getHeader')) as { number?: unknown };
    const best = typeof header.number === 'string' ? Number.parseInt(header.number, 16) : Number.NaN;
    if (typeof health.peers !== 'number' || !Number.isFinite(best)) throw new Error('an answer without peers or a block number');
    out.node = { peers: health.peers, isSyncing: health.isSyncing === true, best };
  } catch (e) {
    out.nodeError = why(e);
  }
  if (indexerUrl) {
    try {
      const r = (await postJson(indexerUrl, { query: '{ block { height } }' }, fetcher)) as { data?: { block?: { height?: unknown } } };
      const height = r.data?.block?.height;
      if (typeof height !== 'number') throw new Error('an answer without a block height');
      out.indexer = { height };
    } catch (e) {
      out.indexerError = why(e);
    }
  }
  return out;
};

/** `--health name=url,name=url` → [{ name, url }]. */
export const parseHealth = (v: string | undefined): { name: string; url: string }[] =>
  (v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const i = x.indexOf('=');
      if (i < 1 || !/^https?:\/\//.test(x.slice(i + 1))) throw new Error(`--health takes name=url, not "${x}"`);
      return { name: x.slice(0, i), url: x.slice(i + 1) };
    });

/** Fetch one health endpoint (10 s at most). */
export const readHealth = async (name: string, url: string, fetcher: typeof fetch = fetch): Promise<HealthInput> => {
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let body: Record<string, unknown> | undefined;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { name, url, error: `HTTP ${res.status}, not JSON` };
    }
    return res.ok ? { name, url, body } : { name, url, body, error: `HTTP ${res.status}` };
  } catch (err) {
    return { name, url, error: err instanceof Error ? err.message : String(err) };
  }
};

const readJson = <T>(path: string): { value?: T; error?: string } => {
  if (!existsSync(path)) return { error: 'no such file' };
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) as T };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
};

const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
};

/** Send through Resend's API. */
export const sendEmail = async (email: Email, opts: { key: string; from: string; to: string[] }, fetcher: typeof fetch = fetch): Promise<string> => {
  const res = await fetcher('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${opts.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: opts.from, to: opts.to, subject: email.subject, text: email.text }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Resend refused the email (${res.status}): ${body.slice(0, 300)}`);
  return (JSON.parse(body) as { id?: string }).id ?? '?';
};

const numberOpt = (v: string | undefined, name: string, fallback: number): number => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
  return n;
};

export const monitor = async (argv: string[]): Promise<number> => {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      feed: { type: 'string' },
      'status-dir': { type: 'string' },
      to: { type: 'string' },
      from: { type: 'string' },
      'mail-key': { type: 'string' },
      units: { type: 'string' },
      runs: { type: 'string' },
      game: { type: 'string', multiple: true },
      'skip-classic': { type: 'boolean', default: false },
      health: { type: 'string' },
      'may-restart': { type: 'string' },
      'nightcast-status': { type: 'string' },
      'soak-log': { type: 'string' },
      'own-node': { type: 'string' },
      'own-indexer': { type: 'string' },
      state: { type: 'string' },
      'min-dust': { type: 'string' },
      'digest-hour': { type: 'string' },
      tz: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      test: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(MONITOR_USAGE + '\n');
    return 0;
  }
  const dry = values['dry-run'];
  if ((!values['status-dir'] && !values.test) || (!dry && (!values.to || !values.from || !values['mail-key']))) throw new Error(MONITOR_USAGE);
  const cfg: MonitorConfig = {
    ...DEFAULT_CONFIG,
    minDust: numberOpt(values['min-dust'], 'min-dust', DEFAULT_CONFIG.minDust),
    digestHour: numberOpt(values['digest-hour'], 'digest-hour', DEFAULT_CONFIG.digestHour),
    tz: values.tz ?? DEFAULT_CONFIG.tz,
  };
  const mail = dry
    ? undefined
    : { key: readFileSync(values['mail-key']!, 'utf8').trim(), from: values.from!, to: values.to!.split(',').map((s) => s.trim()) };
  const send = async (email: Email) => {
    if (!mail) {
      process.stdout.write(`--- would send ---\nSubject: ${email.subject}\n\n${email.text}\n`);
      return;
    }
    const id = await sendEmail(email, mail);
    process.stdout.write(`sent "${email.subject}" (${id})\n`);
  };

  if (values.test) {
    await send({ subject: '✅ Lunardraw monitor: test', text: 'The monitor can send to this address. Alerts and the daily summary will come from here.' });
    return 0;
  }

  const dir = values['status-dir']!;
  const statePath = values.state ?? join(dir, 'monitor-state.json');
  const now = Date.now();
  const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const units = (values.units ? list(values.units) : DEFAULT_UNITS).map(readUnit);
  const runs = list(values.runs).map(readUnit);
  const specs = (values.game ?? []).map(parseGame);
  const service = (id: string, unit: string, path: string, title?: string): ServiceInput => {
    const r = readJson<ServiceStatus>(path);
    return { service: id, unit, path, title, status: r.value, error: r.error };
  };
  const services: ServiceInput[] = [
    ...(values['skip-classic'] ? [] : Object.entries(SERVICE_UNITS).map(([id, unit]) => service(id, unit, join(dir, `${id}.json`)))),
    ...specs.flatMap((g) => [
      service(`${g.id}-keeper`, g.keeper.unit, g.keeper.path, `${g.title}'s keeper`),
      service(`${g.id}-oracle`, g.oracle.unit, g.oracle.path, `${g.title}'s oracle`),
    ]),
  ];
  const games: GameInput[] = specs.map((g) => {
    const r = readJson<StarfallFeed>(g.feed);
    return { id: g.id, title: g.title, feedPath: g.feed, feed: r.value, feedError: r.error, keeperService: `${g.id}-keeper`, keeperUnit: g.keeper.unit, oracleUnit: g.oracle.unit };
  });
  const feed = values.feed ? readJson<StarfallFeed>(values.feed) : undefined;
  let disk: Inputs['disk'];
  try {
    const s = statfsSync('/');
    disk = { path: '/', free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    disk = undefined;
  }
  const health = await Promise.all(parseHealth(values.health).map((h) => readHealth(h.name, h.url)));
  const loaded = readJson<MonitorState>(statePath);
  const state: MonitorState = loaded.value ?? emptyState();
  // restart what a health endpoint says is stuck (only units allowed by --may-restart)
  const allowed = (values['may-restart'] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const [name, units] of planRestarts(health, allowed, state, now)) {
    const h = health.find((x) => x.name === name)!;
    for (const u of units) {
      if (dry) {
        process.stdout.write(`(dry run: would restart ${u})\n`);
        continue;
      }
      try {
        execFileSync('systemctl', ['restart', u], { timeout: 90_000, stdio: 'ignore' });
        (state.autoRestarts ??= {})[u] = now;
        (h.restarted ??= []).push(u);
        process.stdout.write(`restarted ${u} (${name})\n`);
      } catch (err) {
        process.stderr.write(`couldn't restart ${u}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }
  const ncStatus = values['nightcast-status'] ? readJson<OracleStatus>(values['nightcast-status']) : undefined;
  let soak: SoakRun[] | undefined;
  let soakError: string | undefined;
  if (values['soak-log']) {
    try {
      soak = parseSoak(readFileSync(values['soak-log'], 'utf8'));
    } catch (err) {
      soakError = existsSync(values['soak-log']) ? (err instanceof Error ? err.message : String(err)) : undefined; // not there yet: no runs so far
    }
  }
  const nightcast =
    values['nightcast-status'] || values['soak-log']
      ? { statusPath: values['nightcast-status'], status: ncStatus?.value, statusError: ncStatus?.error, soakPath: values['soak-log'], soak, soakError }
      : undefined;
  for (const o of ['own-node', 'own-indexer'] as const) {
    if (values[o] !== undefined && !/^https?:\/\//.test(values[o]!)) throw new Error(`--${o} takes an http(s) address, not "${values[o]}"`);
  }
  if (values['own-indexer'] && !values['own-node']) throw new Error('--own-indexer goes with --own-node');
  const ownNode = values['own-node'] ? await readOwnNode(values['own-node'], values['own-indexer']) : undefined;
  if (ownNode) state.ownNode = trackOwnNode(state.ownNode, ownNode, now);
  const inputs: Inputs = { now, units, runs, services, games, feed: feed?.value, feedPath: values.feed, feedError: feed?.error, disk, health, nightcast, ownNode };

  const alerts = evaluate(inputs, state, cfg);
  const email = decide(alerts, state, now, cfg);
  const daily = digest(inputs, state, cfg);
  noteRestarts(state, units, now);
  state.lastRunAt = now;

  process.stdout.write(alerts.length ? `${alerts.length} alert(s): ${alerts.map((a) => a.key).join(', ')}\n` : 'all good\n');
  if (dry) {
    if (email) await send(email);
    if (daily) await send(daily);
    if (!email && !daily) process.stdout.write('(nothing to send this run)\n');
    return 0;
  }
  // A send that fails is marked unsent, so the next run (5 minutes on) tries it again.
  let failed = false;
  for (const e of [email, daily]) {
    if (!e) continue;
    try {
      await send(e);
    } catch (err) {
      failed = true;
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      // unsend, so the next run tries again
      if (e === daily) state.digestDate = undefined;
      else
        for (const rec of Object.values(state.alerts)) {
          if (rec.lastSentAt !== now) continue;
          if (rec.sentAt === now) rec.sentAt = rec.lastSentAt = undefined;
          else rec.lastSentAt = now - cfg.remindHours * 3_600_000;
        }
    }
  }
  writeJson(statePath, state);
  return failed ? 1 : 0;
};
