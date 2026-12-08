/**
 * `./lunardraw starfall ...`: run the Starfall settlement contract
 * (docs/SETTLEMENT.md) on Midnight. The same files as the v0 commands
 * (organiser, oracle, wallet), plus a settlement key that tickets are
 * encrypted to.
 */
import { webcrypto } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { encodeContractAddress } from '@midnight-ntwrk/compact-runtime';
import { unshieldedToken } from '@midnight-ntwrk/midnight-js-protocol/v9';
import { MidnightBech32m } from '@midnightntwrk/wallet-sdk-address-format';
import { quickPick, Starfall } from '@lunardraw/contract';
import { buildStarfallFeed, DerivedSeeds, DrawOracle, every, isStaleDustProof, mustBeWonStatus, PurchaseLog, STARFALL_DAILY, STARFALL_WEEKLY, StarfallKeeper, type StarfallView, StepTimes, woundDown, writeFeed } from '@lunardraw/keeper';
import { declareFeesAtDustTime, type DustTimeWallet } from './dust-time.js';
import { DustMeter, meterDustFees } from './dust-meter.js';
import { withFreshFees } from './fresh-fees.js';
import { blockfrostServes, compilerInfo, decodedPublicData, localFingerprints, NETWORKS, type Session, walletAddress, walletBalances } from '@nightcast/deploy';
import { openWallet } from './wallet-lock.js';
import { statusWriter } from './status-file.js';
import { buyerProviders, buyWithRetry, proverArg } from './buyer.js';
import {
  fromHex,
  hex,
  iso,
  networkArg,
  oracleKeyFrom,
  organiserSecretFrom,
  proofServerPort,
  publicDataFor,
  readKeyFile,
  forceExit,
  RESTART,
  restartAfter,
  silentAfter,
  stallAfter,
  untilFailingFor,
  untilSilentFor,
  untilStopped,
  walletSeed,
  withSession,
  indexerUrlsFor,
} from './common.js';
import { deadline, dustWait, quietWatch } from './dust-wait.js';
import { homedir } from 'node:os';
import {
  type AgentOptions,
  type AgentStyle,
  describeResult,
  loadAgentState,
  MAX_ROUNDS,
  parseLines,
  planPurchase,
  saveAgentState,
  settledResults,
  drawsPlayed,
  slotOffsetFor,
  voidedDraws,
} from './starfall-agent.js';
import { type Check, currentCommit, formatChecks } from './deployment.js';
import {
  acceptStarfallOracleKey,
  buyGames,
  BuyStopped,
  deployStarfall,
  joinStarfall,
  MidnightStarfallChain,
  readStarfallLedger,
  readStarfallRecord,
  readStarfallView,
  STARFALL_WEEKLY_DEFAULTS,
  type StarfallDeployParams,
  starfallProviders,
  starfallRecordParameters,
  starfallZkConfigPath,
  verifyStarfall,
  writeStarfallRecord,
  onChainCheck,
  pendingReverter,
  type RevertableWallet,
} from './starfall.js';
import { waitForTip, watchSync } from './sync-watch.js';
import { backfillJson, contractActions, heightOfTx, indexerGql, indexerSubscribe, named, namingLike, txIdsByDraw } from './tx-backfill.js';

export const STARFALL_USAGE = `usage: ./lunardraw starfall <command>
  keygen settlement --out <file>
  commitment   --organiser <file>      (an organiser's Starfall commitment: public; for --backup)
  deploy       --network <${NETWORKS.join('|')}> --organiser <file> --backup <file> --oracle <file> --settlement <file> --wallet <file> [--accept]
               [--operator <address>] [--price <STAR>] [--fee <STAR>] [--min-sales <s>] [--max-sales <s>] [--reveal <s>] [--draw <s>] [--settle <s>] [--max-tickets <n>]
               [--final-sales <s>] [--must-be-won-after <rollovers>]
  accept-key   --network <network> --oracle <file> --wallet <file>
  keeper       --network <network> --organiser <file> --settlement <file> --wallet <file> [--daily | --every <seconds>] [--feed <file>]
               [--proof-server-port <port>] [--prove-lead <secs>] [--restart-after <min>] [--stall-after <min>] [--dust-wait <min>]
               [--silent-after <min>] [--status <file>]
  oracle       --network <network> --oracle <file> --wallet <file> [--proof-server-port <port>] [--restart-after <min>] [--stall-after <min>]
               [--dust-wait <min>] [--silent-after <min>] [--status <file>]
  buy          --network <network> --wallet <file> [--pay-to <address>] [--proof-server-port <port> | --prover <url|hosted>]
               [--games <n> | --package <${Object.keys(Starfall.QUICK_PICK_PACKAGES).join('|')}>] [--sweep]
               | [--system <8-12> | --pick <5|6>] [--numbers "<n n n ...>"] [--moonball <1-20> | --sweep]
  agent        --network <network> --wallet <file> --name <name> [--style quickpick|lucky|moonhit|system|mix]
               [--games <n>] [--numbers "<7 numbers>" --moonball <1-20> | --lines "<set>; <set>; ..."] [--rounds <n>]
               [--budget <tNIGHT a draw>] [--max-draws <n>]
               [--daily-limit <tNIGHT a day>] [--buy-every <minutes> [--buy-at <minute>]] [--state <file>] [--proof-server-port <port> | --prover <url|hosted>] [--dust-wait <min>]
  status       --network <network>
  last-draw    --network <network> [--undo]   (the next draw is the final draw, then nothing more opens: see below)
  verify       --network <network>
  backfill-tx  --network <network> --feed <file>
               (the transaction ids of draws from before the keeper kept them, read back from the
               indexer into <file>.backfill.json, which the keeper's feed merges in)
  fingerprints

An agent (\`agent\`) is a player with its own wallet that buys into every draw in its style and reports
what it won; what it bought is kept in --state (default ~/lunardraw-agents/<name>.state.json), so a
restart never buys twice. Styles: quickpick (--games random games), lucky (the same --numbers and
--moonball every draw, or several sets with --lines "3,11,17,23,26,30,34+7; 1,2,3,4,5,6,7+12"),
moonhit (7 random numbers with every Moonball), system (a System 8), mix (a random style each draw,
mostly small QuickPicks). --budget caps one draw's spend (default 60). --rounds <n> buys n purchases'
worth in one go, trimmed to the budget: for an agent that is only started for a while each day.

Deploy defaults: a game costs 1.3 tNIGHT (1 to the prize pool, 0.3 to the operator), sales of
6 hours to 14 days, 1 hour to reveal, 2 hours for the oracle, 1 day to settle once the numbers are
in, at most 10,000 tickets a draw (--max-tickets: keep it below what can be settled within --settle,
about 14 tickets a minute), a final draw sells for at least a week (--final-sales), and after 5 jackpot rollovers in a row the
next draw's jackpot must be won: unwon, it falls to the next prize division with a winner
(--must-be-won-after, 0 for never). The keeper closes draws on Thursdays at 20:00 Brisbane; --daily closes
them every day at 20:00 Brisbane instead (the same contract can switch between the two with a
keeper restart), and --every <seconds> on a fixed period (for short test deployments).

last-draw winds a deployment down before a new one replaces it: the running keeper (it checks every
pass, no restart needed) opens the next draw as the final draw, selling for at least --final-sales.
The draw on sale finishes as usual. The final draw's jackpot must be won: an unwon one falls to the
next prize division with a winner, and what no division takes is shared by every game in it (paid to
each ticket's refund address), so no rollover is left in the contract. Nothing opens after it.
\`status\` says when nothing is left ("wound down: safe to switch"); with no draw on sale, nobody (an
old agent kit, say) can buy into it. --undo, before the final draw opens, lets the keeper carry on
as normal; once it's open, it runs to the end.

The settlement key (keygen settlement) decrypts every ticket so the keeper can settle the draw:
keep its file private, like the organiser's. Its public half goes into the contract at deploy.
--backup takes the backup organiser's secret file, or its Starfall commitment (64 hex characters, from
\`./lunardraw starfall commitment --organiser <file>\` run where the backup's secret is), so its secret can
stay offline. Starfall's commitments differ from v0's: a v0 deployment record's backupCommitment won't do. --operator is where the 0.3 tNIGHT fee per game goes (default:
the deploying wallet).
The keeper works out each draw's seed from the organiser secret, so there is no seeds file.
--status <file> makes the keeper or the oracle rewrite a small health file there every minute (its
wallet's balances, its last pass, failures in a row) for \`./lunardraw monitor\`, which emails alerts.
--prover hosted (or a prover's address) proves buy's and agent's purchases with Lunardraw's player prover
instead of a proof server: no Docker and no proving keys needed. It sees the tickets being bought, never
the draw.
buy buys tickets for the draw on sale, paid to --pay-to (default: your wallet), with refunds to your
wallet if the draw is cancelled; it sends up to 7 tickets per transaction. A ticket is one entry,
and standard games go 12 to a ticket (every QuickPick package is one transaction):
  --games <n> / --package <name>   that many random standard games (QuickPick);
  --numbers "3 9 14 21 27 33 35"   your own standard game (7 numbers), or a System with 8 to 12;
  --system <8-12>                  a System: every 7 of your numbers (random unless --numbers);
  --pick <5|6>                     a Pick: your 5 or 6 numbers completed every way (random unless --numbers);
  --sweep                          Moonball Sweep: every Moonball, 20 times the games (with --games or
                                   --package, each game becomes PowerHit-style).
The Moonball is random unless --moonball. A ticket costs its games x the game price, and settles as
one entry however many games it holds (a Pick 5 with Moonball Sweep is 8,700 games in one ticket).`;

const SETTLEMENT = 'settlement';

/**
 * Starfall's organiser commitment for a secret. Not v0's: the two contracts
 * hash the secret with different domain tags ("starfall:organiser:v1" vs
 * v0's), so the same secret gives different commitments. (The first Starfall
 * deploy on Preprod used v0's by mistake, and its organiser couldn't open a
 * draw.)
 */
export const starfallOrganiserCommitment = (secret: Uint8Array): Uint8Array => Starfall.pureCircuits.organiserCommitmentOf(secret);

/**
 * The backup organiser's Starfall commitment: from its file (which must hold
 * the secret: a public commitment in an organiser file is v0's), or given as
 * 64 hex characters as printed by `./lunardraw starfall commitment`.
 */
const backupCommitmentFrom = (value: string): Uint8Array => {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return fromHex(value);
  const f = readKeyFile(value, 'organiser');
  if (!f.secret) {
    throw new Error(
      `${value} holds only a public commitment, which is v0's. On the machine with the backup's secret file, run ` +
        '`./lunardraw starfall commitment --organiser <backup file>` and give the 64 characters it prints as --backup.',
    );
  }
  return starfallOrganiserCommitment(fromHex(f.secret));
};

/**
 * The keeper's and oracle's providers: fees are paid from the wallet's DUST
 * once it is at the tip (after the circuit is proven, which is when midnight-js
 * balances), and paid again from the same proof if the node calls the fee
 * proof stale. See fresh-fees.ts.
 */
export const freshFees = <P extends Pick<ReturnType<typeof starfallProviders>, 'walletProvider' | 'midnightProvider'>>(
  providers: P,
  wallet: Parameters<typeof waitForTip>[0],
  logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void },
  meter?: DustMeter,
): { providers: P; stuck: Promise<boolean> } => {
  let markStuck: (v: boolean) => void = () => undefined;
  const stuck = new Promise<boolean>((resolve) => (markStuck = resolve));
  const onStuck = () => {
    logger.error("the node still refuses the wallet's fee proofs after paying again: its DUST view is stuck; restarting to resync it");
    markStuck(true);
  };
  return {
    // The meter wraps the node's side, so it measures each fee that was actually paid.
    providers: withFreshFees(meter ? meterDustFees(providers, meter, logger) : providers, { beforeBalance: () => waitForTip(wallet, { logger, timeoutMs: 60_000 }), isStale: isStaleDustProof, logger, onStuck }),
    stuck,
  };
};

/** The settlement key file: the secret scalar (decimal) and its public point. */
export const settlementFrom = (path: string, needSecret: boolean): { pk: { x: bigint; y: bigint }; sk?: bigint } => {
  const f = readKeyFile(path, SETTLEMENT);
  if (f.secret) {
    const sk = BigInt(f.secret);
    return { pk: Starfall.pureCircuits.settlementPublicKey(sk), sk };
  }
  if (needSecret) throw new Error(`${path} has no secret`);
  const pub = f.public as { x: string; y: string };
  return { pk: { x: BigInt(pub.x), y: BigInt(pub.y) } };
};

/** Whether this organiser secret is the one the contract accepts (what `requestDraw` checks). */
export const organiserCheck = (l: Starfall.Ledger, secret: Uint8Array): Check => {
  const mine = hex(starfallOrganiserCommitment(secret));
  const ok = hex(l.organiser) === mine;
  return {
    name: 'the organiser secret can open draws',
    ok,
    detail: ok ? 'its Starfall commitment is the contract\'s organiser' : `the contract's organiser is ${hex(l.organiser)}, this secret's Starfall commitment is ${mine}`,
  };
};

/** A 32-byte unshielded address from `mn_addr...` or 64 hex characters. */
export const parseUserAddress = (s: string): Uint8Array => {
  const h = s.replace(/^0x/, '');
  if (/^[0-9a-fA-F]{64}$/.test(h)) return fromHex(h);
  let parsed: MidnightBech32m;
  try {
    parsed = MidnightBech32m.parse(s);
  } catch (err) {
    throw new Error(`${s} is not an address (mn_addr_... or 64 hex characters): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed.type !== 'addr' || parsed.data.length !== 32) throw new Error(`${s} is not an unshielded wallet address (mn_addr_...)`);
  return Uint8Array.from(parsed.data);
};

const walletBytes = (wallet: { unshieldedKeystore: { getAddress(): string } }): Uint8Array => fromHex(wallet.unshieldedKeystore.getAddress());

/**
 * Opens the keeper's or the oracle's wallet, or gives undefined when it has
 * waited for DUST longer than `minutes` (the caller then exits with RESTART;
 * see dust-wait.ts).
 */
export const openServiceWallet = async (session: Session, seed: string | undefined, minutes: number, quietMinutes = 15) => {
  const dust = deadline(minutes, () =>
    session.logger.error(`still no DUST after ${minutes} minutes of waiting (the wallet's view may be stale); restarting to resync it`),
  );
  // Opening logs progress every 30-60 s while the wallet's state moves; silence means the state stream stopped.
  const opening = quietWatch(session, quietMinutes, (m) =>
    session.logger.error(`the wallet has reported nothing for ${m} minutes while opening (its sync stopped); restarting to resync it`),
  );
  try {
    const wallet = await Promise.race([openWallet(opening.session, { seed, onWaitingForDust: dust.start }), dust.late, opening.quiet]);
    // Fees are declared at the time the wallet's DUST view is from (see dust-time.ts).
    if (wallet) declareFeesAtDustTime(wallet as unknown as DustTimeWallet, session.logger);
    return wallet;
  } finally {
    dust.cancel();
    opening.cancel();
  }
};

const STAGE = ['open', 'requested', 'fulfilled', 'drawn', 'settled', 'void'];
const tn = (star: bigint) => `${Number(star) / 1e6} tNIGHT`;

const describeView = (view: StarfallView, nowSecs: number): string => {
  const lines: string[] = [];
  if (!view.oracleKeyReady) lines.push('The oracle key is not active yet; no draw can open.');
  if (view.oracleKeyChange) {
    const c = view.oracleKeyChange;
    lines.push(`An oracle key change is pending: it can take effect ${c.approved ? 'now (approved by the current oracle)' : `from ${iso(c.at)}`}.`);
  }
  if (view.draws.length === 0) lines.push('No draws yet.');
  const batch = Starfall.pureCircuits.batchSize();
  for (const d of view.draws) {
    let stage = STAGE[d.status] ?? String(d.status);
    if (d.status === Starfall.DrawStatus.open && BigInt(Math.floor(nowSecs)) >= d.salesClose) stage = 'closed';
    let extra = '';
    if (d.status === Starfall.DrawStatus.drawn) {
      extra = `  settled ${d.settled}/${d.tickets} (batch ${d.settled / batch + (d.settled < d.tickets ? 1n : 0n)} of ${(d.tickets + batch - 1n) / batch}), deadline ${iso(d.settleDeadline)}`;
    } else if (d.status === Starfall.DrawStatus.settled) {
      const unpaid = view.entitlements.filter((e) => e.drawId === d.id && !e.paid).length;
      const won = d.winners.reduce((a, b) => a + b, 0n);
      extra = `  ${won} winning game(s)${unpaid > 0 ? `, ${unpaid} not paid yet` : ''}; fee ${tn(d.fee)}`;
      if (d.finalShare > 0n) {
        extra += `; ${tn(d.finalShare)} a game to every game${d.unrefunded.length > 0 ? ` (${d.unrefunded.length} ticket(s) still to pay)` : ' (all paid)'}`;
      }
    } else if (d.status === Starfall.DrawStatus.voided) {
      extra = d.unrefunded.length > 0 ? `  ${d.unrefunded.length} ticket(s) still to refund` : '  refunded';
    }
    const numbers = d.status === Starfall.DrawStatus.drawn || d.status === Starfall.DrawStatus.settled ? `  ${d.numbers.join(' ')} + ${d.moonball}` : '';
    if (d.final) stage = `${stage} (final draw)`;
    else if (d.status === Starfall.DrawStatus.settled && d.mustBeWon) stage = `${stage} (jackpot had to be won)`;
    else if (d.status !== Starfall.DrawStatus.settled && d.status !== Starfall.DrawStatus.voided) {
      const m = mustBeWonStatus(view, d.id);
      if (m !== 'no') stage = `${stage} (jackpot ${m === 'yes' ? 'must be won' : 'may have to be won'})`;
    }
    lines.push(`draw ${d.id}  ${stage}  sales close ${iso(d.salesClose)}  ${d.games} game(s) in ${d.tickets} ticket(s)${numbers}${extra}`);
  }
  if (view.ended) lines.push('The final draw has given out the rollover: the game has ended, and no draw will open again.');
  else {
    lines.push(`Rollover into the next draw: ${tn(view.carry)}`);
    if (view.mustBeWonAfter > 0n) lines.push(`Jackpot rollovers in a row: ${view.rollovers} (after ${view.mustBeWonAfter}, the next jackpot must be won)`);
  }
  return lines.join('\n');
};

/** `count` distinct random numbers from 1..35, in increasing order. */
const randomNumbers = (count: number): number[] => {
  const out = new Set<number>();
  const r = new Uint32Array(1);
  while (out.size < count) {
    webcrypto.getRandomValues(r);
    out.add((r[0] % 35) + 1);
  }
  return [...out].sort((a, b) => a - b);
};

const randomMoonball = (): number => {
  const r = new Uint32Array(1);
  webcrypto.getRandomValues(r);
  return (r[0] % 20) + 1;
};

/** How many more tickets a draw can sell before the contract's maxTicketsPerDraw ("draw is full"). */
export const drawRoom = (view: Pick<StarfallView, 'maxTicketsPerDraw'>, draw: { tickets: bigint }): bigint =>
  view.maxTicketsPerDraw > draw.tickets ? view.maxTicketsPerDraw - draw.tickets : 0n;

/**
 * The file that tells a running keeper to wind a deployment down
 * (`starfall last-draw`). Named after the contract, so it never touches the
 * deployment that replaces it.
 */
export const lastDrawMarker = (contractAddress: string): string =>
  join(homedir(), 'lunardraw-state', `starfall-${contractAddress}.last-draw`);

/** What `status` says about a deployment winding down. */
export const windDownStatus = (view: StarfallView): string => {
  if (woundDown(view)) return 'Wound down: no draw is open and nothing is left to settle, pay or refund. Safe to switch to a new deployment.';
  const busy = view.draws.filter((d) => d.status !== Starfall.DrawStatus.settled && d.status !== Starfall.DrawStatus.voided).map((d) => d.id);
  const final = view.draws.find((d) => d.final && d.status !== Starfall.DrawStatus.voided && !(d.status === Starfall.DrawStatus.settled && d.games === 0n));
  const lead = view.ended
    ? 'Winding down: the final draw has given out the rollover.'
    : final
      ? `Winding down: draw ${final.id} is the final draw (its jackpot must be won); nothing opens after it.`
      : 'Winding down: the next draw to open is the final draw (its jackpot must be won).';
  return `${lead} Still in progress: ${busy.length ? `draw ${busy.join(', ')}` : 'payments or refunds'}.`;
};

/**
 * The buy listing: each ticket's entries, "  ticket 1: System 9: 3 5 9 ... + 7 (36 games)", or
 * "  ticket 2, game 3: standard: ..." for a ticket of several standard games.
 */
export const describeTickets = (tickets: readonly Starfall.TicketPreimage[]): string =>
  tickets
    .flatMap((t, i) => {
      const es = Starfall.entriesOf(t);
      return es.map((e, j) => `  ticket ${i + 1}${es.length > 1 ? `, game ${j + 1}` : ''}: ${describeEntry(e)}`);
    })
    .join('\n');

/** The games in the first `n` of a purchase's tickets: what a purchase stopped part way had bought. */
export const entriesBought = (tickets: readonly Starfall.TicketPreimage[], n: number): Starfall.PlainEntry[] =>
  tickets.slice(0, n).flatMap((t) => Starfall.entriesOf(t));

/** An entry for the buy listing: "System 9: 3 5 9 ... + 7 (36 games)". */
export const describeEntry = (e: Starfall.PlainEntry): string =>
  `${Starfall.entryName(e)}: ${[...e.numbers].sort((a, b) => a - b).join(' ')}` +
  `${e.sweep ? ' + every Moonball' : ` + ${e.moonball}`} (${Starfall.gamesOf(e)} game${Starfall.gamesOf(e) === 1 ? '' : 's'})`;

/** The entries `buy` was asked for: QuickPick games (--games/--package), or one chosen entry. */
export const buyEntries = (v: {
  games?: string;
  package?: string;
  system?: string;
  pick?: string;
  numbers?: string;
  moonball?: string;
  sweep?: boolean;
}): Starfall.PlainEntry[] => {
  const quick = v.games !== undefined || v.package !== undefined;
  const single = v.system !== undefined || v.pick !== undefined || v.numbers !== undefined || v.moonball !== undefined;
  if (quick && single) throw new Error('give --games or --package (QuickPick), or one entry (--numbers, --system, --pick, --moonball), not both');
  if (v.system !== undefined && v.pick !== undefined) throw new Error('give --system or --pick, not both');
  if (v.sweep && v.moonball !== undefined) throw new Error('--sweep plays every Moonball: leave out --moonball');
  if (!single) {
    const packages = Starfall.QUICK_PICK_PACKAGES as Record<string, number>;
    if (v.package !== undefined && v.games !== undefined) throw new Error('give --games or --package, not both');
    const count = v.package !== undefined ? packages[v.package] : Number(v.games ?? '1');
    if (count === undefined) throw new Error(`--package must be one of ${Object.keys(packages).join(', ')}`);
    if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error('--games must be 1 to 1000');
    return Array.from({ length: count }, () => ({ ...quickPick(), sweep: v.sweep }));
  }
  const pick = v.pick !== undefined;
  const size = v.system !== undefined ? Number(v.system) : pick ? Number(v.pick) : undefined;
  if (v.system !== undefined && !(Number.isInteger(size) && size! >= 8 && size! <= 12)) throw new Error('--system takes 8 to 12');
  if (pick && !(size === 5 || size === 6)) throw new Error('--pick takes 5 or 6');
  const numbers = v.numbers !== undefined ? v.numbers.split(/[\s,]+/).filter((x) => x !== '').map(Number) : randomNumbers(size ?? 7);
  if (size !== undefined && numbers.length !== size) {
    throw new Error(`${pick ? `--pick ${size}` : `--system ${size}`} needs ${size} numbers; --numbers has ${numbers.length}`);
  }
  const entry: Starfall.PlainEntry = {
    numbers,
    moonball: v.sweep ? undefined : v.moonball !== undefined ? Number(v.moonball) : randomMoonball(),
    pick,
    sweep: v.sweep,
  };
  Starfall.checkEntry(entry);
  return [entry];
};

export const starfall = async (argv: string[]): Promise<number> => {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      network: { type: 'string' },
      wallet: { type: 'string' },
      organiser: { type: 'string' },
      backup: { type: 'string' },
      oracle: { type: 'string' },
      settlement: { type: 'string' },
      out: { type: 'string' },
      every: { type: 'string' },
      feed: { type: 'string' },
      status: { type: 'string' },
      prover: { type: 'string' },
      'proof-server-port': { type: 'string' },
      'restart-after': { type: 'string' },
      'stall-after': { type: 'string' },
      'silent-after': { type: 'string' },
      'dust-wait': { type: 'string' },
      'prove-lead': { type: 'string' },
      accept: { type: 'boolean', default: false },
      operator: { type: 'string' },
      price: { type: 'string' },
      fee: { type: 'string' },
      'min-sales': { type: 'string' },
      'max-sales': { type: 'string' },
      reveal: { type: 'string' },
      draw: { type: 'string' },
      settle: { type: 'string' },
      'max-tickets': { type: 'string' },
      'final-sales': { type: 'string' },
      'must-be-won-after': { type: 'string' },
      daily: { type: 'boolean', default: false },
      games: { type: 'string' },
      package: { type: 'string' },
      system: { type: 'string' },
      pick: { type: 'string' },
      numbers: { type: 'string' },
      moonball: { type: 'string' },
      sweep: { type: 'boolean', default: false },
      'pay-to': { type: 'string' },
      name: { type: 'string' },
      style: { type: 'string' },
      budget: { type: 'string' },
      'daily-limit': { type: 'string' },
      'max-draws': { type: 'string' },
      'buy-every': { type: 'string' },
      'buy-at': { type: 'string' },
      rounds: { type: 'string' },
      lines: { type: 'string' },
      state: { type: 'string' },
      undo: { type: 'boolean', default: false },
    },
  });

  switch (command) {
    case 'keygen': {
      if (positionals[0] !== SETTLEMENT || !values.out) throw new Error('usage: ./lunardraw starfall keygen settlement --out <file>');
      const sk = Starfall.randomScalar();
      const pk = Starfall.pureCircuits.settlementPublicKey(sk);
      const file = { role: SETTLEMENT, secret: sk.toString(), public: { x: pk.x.toString(), y: pk.y.toString() } };
      writeFileSync(values.out, JSON.stringify(file, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      process.stdout.write(`Settlement key written to ${values.out} (keep it private: it decrypts every ticket).\n`);
      return 0;
    }

    case 'commitment': {
      if (!values.organiser) throw new Error('usage: ./lunardraw starfall commitment --organiser <file>');
      const c = hex(starfallOrganiserCommitment(organiserSecretFrom(values.organiser)));
      process.stdout.write(`Starfall organiser commitment (public): ${c}\n`);
      return 0;
    }

    case 'fingerprints': {
      const dir = starfallZkConfigPath();
      process.stdout.write(JSON.stringify({ compiler: compilerInfo(dir), verifierKeys: localFingerprints(dir) }, null, 2) + '\n');
      return 0;
    }

    case 'deploy': {
      const network = networkArg(values.network);
      if (!values.organiser || !values.backup || !values.oracle || !values.settlement) throw new Error(STARFALL_USAGE);
      const oracle = oracleKeyFrom(values.oracle, values.accept);
      const num = (v: string | undefined, d: bigint) => (v === undefined ? d : BigInt(v));
      const organiserSecret = organiserSecretFrom(values.organiser);
      const organiserCommitment = starfallOrganiserCommitment(organiserSecret);
      const backupCommitment = backupCommitmentFrom(values.backup);
      if (hex(organiserCommitment) === hex(backupCommitment)) throw new Error('--backup must be a different organiser from --organiser');
      const settlement = settlementFrom(values.settlement, false);
      const dir = starfallZkConfigPath();
      const fingerprints = localFingerprints(dir);
      return withSession(network, async (session) => {
        const wallet = await openWallet(session, { seed: walletSeed(values.wallet) });
        try {
          const params: StarfallDeployParams = {
            oraclePublicKey: oracle.pk,
            organiserCommitment,
            backupCommitment,
            settlementKey: settlement.pk,
            operator: values.operator ? parseUserAddress(values.operator) : walletBytes(wallet),
            feePerGame: num(values.fee, STARFALL_WEEKLY_DEFAULTS.feePerGame),
            ticketPrice: num(values.price, STARFALL_WEEKLY_DEFAULTS.ticketPrice),
            minSales: num(values['min-sales'], STARFALL_WEEKLY_DEFAULTS.minSales),
            maxSales: num(values['max-sales'], STARFALL_WEEKLY_DEFAULTS.maxSales),
            revealWindow: num(values.reveal, STARFALL_WEEKLY_DEFAULTS.revealWindow),
            drawWindow: num(values.draw, STARFALL_WEEKLY_DEFAULTS.drawWindow),
            settleWindow: num(values.settle, STARFALL_WEEKLY_DEFAULTS.settleWindow),
            maxTicketsPerDraw: num(values['max-tickets'], STARFALL_WEEKLY_DEFAULTS.maxTicketsPerDraw),
            finalSales: num(values['final-sales'], STARFALL_WEEKLY_DEFAULTS.finalSales),
            mustBeWonAfter: num(values['must-be-won-after'], STARFALL_WEEKLY_DEFAULTS.mustBeWonAfter),
          };
          const providers = starfallProviders(session, wallet);
          session.logger.info('Deploying Starfall, locked from the start (nobody can ever change its code)...');
          const deployed = await deployStarfall(providers, params);
          session.logger.info(`Deployed at ${deployed.contractAddress} (tx ${deployed.txId})`);
          let acceptTx: string | undefined;
          if (values.accept && oracle.sk !== undefined) {
            session.logger.info('Activating the oracle key...');
            acceptTx = (await acceptStarfallOracleKey(providers, deployed.contractAddress, oracle.sk)).txId;
          }
          const path = writeStarfallRecord({
            contract: 'starfall',
            network,
            contractAddress: deployed.contractAddress,
            deployedAt: new Date().toISOString(),
            sourceCommit: currentCommit(),
            compiler: compilerInfo(dir),
            parameters: starfallRecordParameters(params),
            transactions: { deploy: deployed.txId, acceptOracleKey: acceptTx },
            verifierKeys: fingerprints,
          });
          process.stdout.write(`\nDeployment record written to ${path}\n`);
          const state = await decodedPublicData(providers.publicDataProvider).queryContractState(deployed.contractAddress);
          const checks = [...verifyStarfall(readStarfallRecord(network), state, fingerprints), organiserCheck(Starfall.ledger(state!.data), organiserSecret)];
          process.stdout.write(`${formatChecks(checks)}\n`);
          if (!acceptTx) process.stdout.write(`\nNext, the oracle activates its key: ./lunardraw starfall accept-key --network ${network} --oracle <file> --wallet <file>\n`);
          return checks.every((c) => c.ok || c.name === 'oracle key accepted') ? 0 : 1;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      });
    }

    case 'accept-key': {
      const network = networkArg(values.network);
      if (!values.oracle) throw new Error(STARFALL_USAGE);
      const { sk } = oracleKeyFrom(values.oracle, true);
      const record = readStarfallRecord(network);
      return withSession(network, async (session) => {
        const wallet = await openWallet(session, { seed: walletSeed(values.wallet) });
        try {
          const { txId } = await acceptStarfallOracleKey(starfallProviders(session, wallet), record.contractAddress, sk!);
          session.logger.info(`Oracle key active (tx ${txId})`);
          writeStarfallRecord({ ...record, transactions: { ...record.transactions, acceptOracleKey: txId } });
          return 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      });
    }

    case 'keeper': {
      const network = networkArg(values.network);
      if (!values.organiser || !values.settlement) throw new Error(STARFALL_USAGE);
      const organiserSecret = organiserSecretFrom(values.organiser);
      const settlement = settlementFrom(values.settlement, true);
      const record = readStarfallRecord(network);
      if (hex(starfallOrganiserCommitment(organiserSecret)) !== record.parameters.organiserCommitment) {
        throw new Error(`${values.organiser} is not this deployment's organiser`);
      }
      if (settlement.pk.x.toString() !== record.parameters.settlementKey.x || settlement.pk.y.toString() !== record.parameters.settlementKey.y) {
        throw new Error(`${values.settlement} is not this deployment's settlement key`);
      }
      if (values.daily && values.every) throw new Error('--daily and --every: choose one');
      const schedule = values.every ? every(Number(values.every)) : values.daily ? STARFALL_DAILY : STARFALL_WEEKLY;
      const seeds = new DerivedSeeds(organiserSecret, encodeContractAddress(record.contractAddress));
      const dustMinutes = dustWait(values['dust-wait']);
      return withSession(network, async (session) => {
        const wallet = await openServiceWallet(session, walletSeed(values.wallet), dustMinutes);
        if (!wallet) return RESTART;
        try {
          // what each transaction costs in DUST, kept beside the status file (or in memory)
          const meter = new DustMeter(values.status ? `${values.status}.fees.json` : undefined);
          const { providers, stuck } = freshFees(starfallProviders(session, wallet), wallet, session.logger, meter);
          // The contract is the judge: its stored organiser must be this secret's Starfall commitment.
          const opens = organiserCheck(await readStarfallLedger(decodedPublicData(providers.publicDataProvider), record.contractAddress), organiserSecret);
          if (!opens.ok) throw new Error(`${values.organiser} can't run this deployment: ${opens.detail}`);
          const base = { organiserSecret };
          const joined = await joinStarfall(providers, record.contractAddress, base);
          const lead = values['prove-lead'] === undefined ? undefined : Number(values['prove-lead']);
          const chain = new MidnightStarfallChain(joined, decodedPublicData(providers.publicDataProvider), providers.privateStateProvider, record.contractAddress, base, lead);
          const feedPath = values.feed;
          // When each draw's steps happened, as seen from here (kept beside the feed across restarts).
          // (with the transaction ids of older draws, read back from the chain by `starfall backfill-tx`)
          const stepTimes = feedPath ? new StepTimes(`${feedPath}.steps.json`, 60, `${feedPath}.backfill.json`) : undefined;
          // Purchases (draw, games, time; never who or which numbers), for the site's live feed.
          const purchases = feedPath ? new PurchaseLog(`${feedPath}.purchases.json`) : undefined;
          const onView = feedPath
            ? (view: StarfallView, nowSecs: number) => {
                stepTimes!.observe(view, nowSecs);
                purchases!.observe(view, nowSecs);
                writeFeed(feedPath, buildStarfallFeed(view, { network, contract: record.contractAddress, nowSecs, steps: stepTimes!.lookup(), purchases: purchases!.recent(20) }));
              }
            : undefined;
          // The numbers and the settlement batches are the big proofs (about
          // 7 GB each on the proof server): run them in the background so
          // reveals and new draws never wait for them, one at a time, with a
          // pause after each so the proof server can be restarted to free its
          // memory (see proof-server.ts).
          // `starfall last-draw` winds this deployment down: checked every pass, so no restart.
          const lastDraw = lastDrawMarker(record.contractAddress);
          const keeper = new StarfallKeeper({
            chain,
            seeds,
            settlementSecret: settlement.sk,
            schedule,
            finalDraw: () => existsSync(lastDraw),
            logger: session.logger,
            onView,
            // each step's transaction id, for the feed's tx (the site's verification links to them)
            onTx: stepTimes ? (draw, step, txId) => stepTimes.noteTx(draw, step, txId) : undefined,
            background: ['compute', 'settle'],
            backgroundLimit: 1,
            backgroundGapMs: 30_000,
          });
          keeper.start();
          session.logger.info(
            `Starfall keeper running for ${record.contractAddress} (${values.every ? `draws every ${values.every} s` : values.daily ? 'daily Starfall, 20:00 Brisbane' : 'weekly Starfall'}` +
              `${feedPath ? `; site feed written to ${feedPath}` : ''}). Press Ctrl+C to stop. ` +
              `To wind it down: ./lunardraw starfall last-draw --network ${network} (it creates ${lastDraw}).`,
          );
          const watchdog = untilFailingFor(restartAfter(values['restart-after']), () => keeper.status().streak, session.logger);
          const sync = watchSync(wallet, { stallMinutes: stallAfter(values['stall-after']), logger: session.logger });
          const silence = untilSilentFor(silentAfter(values['silent-after']), () => keeper.status().lastTickAt, session.logger);
          // health for `./lunardraw monitor` (its alerts)
          const health = values.status
            ? statusWriter(values.status, { service: 'keeper', wallet, pass: () => keeper.status(), nightToken: unshieldedToken().raw, logger: session.logger, fees: () => meter.summary() })
            : undefined;
          const restart = await Promise.race([untilStopped().then(() => false), watchdog.done, sync.stalled, silence.done, stuck]);
          watchdog.cancel();
          sync.stop();
          silence.cancel();
          health?.stop();
          if (restart) forceExit(RESTART);
          session.logger.info('Stopping the keeper...');
          await keeper.stop();
          return restart ? RESTART : 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      }, proofServerPort(values['proof-server-port']), undefined, { service: true });
    }

    case 'oracle': {
      const network = networkArg(values.network);
      if (!values.oracle) throw new Error(STARFALL_USAGE);
      const { sk, pk } = oracleKeyFrom(values.oracle, true);
      const record = readStarfallRecord(network);
      const dustMinutes = dustWait(values['dust-wait']);
      return withSession(network, async (session) => {
        const wallet = await openServiceWallet(session, walletSeed(values.wallet), dustMinutes);
        if (!wallet) return RESTART;
        try {
          // what each transaction costs in DUST, kept beside the status file (or in memory)
          const meter = new DustMeter(values.status ? `${values.status}.fees.json` : undefined);
          const { providers, stuck } = freshFees(starfallProviders(session, wallet), wallet, session.logger, meter);
          const view = await readStarfallView(decodedPublicData(providers.publicDataProvider), record.contractAddress);
          if (!view.oracleKeyReady) throw new Error('the oracle key is not active yet: run `./lunardraw starfall accept-key` first');
          const joined = await joinStarfall(providers, record.contractAddress, { oracleSecretKey: sk });
          const chain = new MidnightStarfallChain(joined, decodedPublicData(providers.publicDataProvider), providers.privateStateProvider, record.contractAddress);
          // A draw needs its answer once a day. Every look is a Blockfrost request on Preprod (15,500 a day at
          // 5 s): look once a minute there, and every 5 s while a draw is waiting for its answer. With an
          // indexer of our own (NIGHTCAST_INDEXER_URL), nothing is metered: every 5 s.
          const pollMs = blockfrostServes(network).indexer ? 60_000 : 5_000;
          const oracle = new DrawOracle({ chain, publicKey: pk, logger: session.logger, pollMs, busyPollMs: 5_000 });
          oracle.start();
          session.logger.info(
            `Starfall draw oracle running for ${record.contractAddress}; looking every ${pollMs / 1000} s${pollMs > 5_000 ? ' (every 5 s while a draw waits for its answer)' : ''}. Press Ctrl+C to stop.`,
          );
          const watchdog = untilFailingFor(restartAfter(values['restart-after']), () => oracle.status().streak, session.logger);
          const sync = watchSync(wallet, { stallMinutes: stallAfter(values['stall-after']), logger: session.logger });
          const silence = untilSilentFor(silentAfter(values['silent-after']), () => oracle.status().lastTickAt, session.logger);
          const health = values.status
            ? statusWriter(values.status, { service: 'oracle', wallet, pass: () => oracle.status(), nightToken: unshieldedToken().raw, logger: session.logger, fees: () => meter.summary() })
            : undefined;
          const restart = await Promise.race([untilStopped().then(() => false), watchdog.done, sync.stalled, silence.done, stuck]);
          watchdog.cancel();
          sync.stop();
          silence.cancel();
          health?.stop();
          if (restart) forceExit(RESTART);
          session.logger.info('Stopping the oracle...');
          await oracle.stop();
          return restart ? RESTART : 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      }, proofServerPort(values['proof-server-port']), undefined, { service: true });
    }

    case 'buy': {
      const network = networkArg(values.network);
      const record = readStarfallRecord(network);
      const entries = buyEntries(values);
      const prover = proverArg(values.prover);
      return withSession(network, async (session) => {
        const wallet = await openWallet(session, { seed: walletSeed(values.wallet) });
        try {
          const providers = buyerProviders(session, wallet, prover);
          const view = await readStarfallView(decodedPublicData(providers.publicDataProvider), record.contractAddress);
          const now = BigInt(Math.floor(Date.now() / 1000));
          const selling = view.draws.find((d) => d.status === Starfall.DrawStatus.open && d.salesClose > now + 120n);
          if (!selling) throw new Error('no draw is on sale right now (or sales close in under 2 minutes): try again when the next one opens');
          const games = entries.reduce((a, e) => a + Starfall.gamesOf(e), 0);
          const cost = view.ticketPrice * BigInt(games);
          const { night } = await walletBalances(wallet);
          if (night < cost) throw new Error(`${games} game(s) cost ${tn(cost)} but the wallet holds ${tn(night)}`);
          const mine = walletBytes(wallet);
          const payTo = values['pay-to'] ? parseUserAddress(values['pay-to']) : mine;
          const tickets = Starfall.ticketsFor(selling.id, entries, payTo);
          const room = drawRoom(view, selling);
          if (BigInt(tickets.length) > room) throw new Error(`draw ${selling.id} is full: room for ${room} more ticket(s), this needs ${tickets.length}`);
          const joined = await joinStarfall(providers, record.contractAddress, {});
          session.logger.info(
            `Buying ${tickets.length} ticket(s), ${games} game(s), for draw ${selling.id} (sales close ${iso(selling.salesClose)}) for ${tn(cost)}, ` +
              `${Math.ceil(tickets.length / Number(Starfall.pureCircuits.maxTickets()))} transaction(s), from ${walletAddress(wallet)}...`,
          );
          const listing = (n: number) => describeTickets(tickets.slice(0, n));
          try {
            // a collision with another purchase (it took the same ticket number) is built again
            await buyWithRetry(joined, providers, record.contractAddress, tickets, mine, selling.salesClose, {
              log: (msg) => session.logger.info(msg),
              onNotLanded: pendingReverter(wallet.wallet as unknown as RevertableWallet, (msg) => session.logger.info(msg)),
            });
          } catch (err) {
            if (!(err instanceof BuyStopped)) throw err;
            process.stdout.write(
              `Stopped after ${err.bought} of ${err.of} ticket(s): ${err.message}.\n` +
                (err.bought > 0 ? `These ${err.bought} are bought for draw ${selling.id} (paid to ${hex(payTo)}):\n${listing(err.bought)}\n` : '') +
                `Check with \`./lunardraw starfall status --network ${network}\`, then run buy again for the rest` +
                (values.games !== undefined || values.package !== undefined
                  ? ` (--games ${games - entriesBought(tickets, err.bought).reduce((a, e) => a + Starfall.gamesOf(e), 0)}).\n`
                  : '.\n'),
            );
            return 1;
          }
          process.stdout.write(
            `Bought ${tickets.length} ticket(s), ${games} game(s), for draw ${selling.id}. Winnings are paid automatically to ${hex(payTo)}; ` +
              `if the draw is cancelled, refunds go to this wallet.\n${listing(tickets.length)}\n`,
          );
          return 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      }, proofServerPort(values['proof-server-port']), prover);
    }

    case 'agent': {
      const network = networkArg(values.network);
      const record = readStarfallRecord(network);
      const name = (values.name ?? '').replace(/[^A-Za-z0-9_-]/g, '');
      if (!name) throw new Error('--name <name> (letters, digits, - and _) names the agent and its state file');
      const styles: AgentStyle[] = ['quickpick', 'lucky', 'moonhit', 'system', 'mix'];
      const style = (values.style ?? 'mix') as AgentStyle;
      if (!styles.includes(style)) throw new Error(`--style must be one of ${styles.join(', ')}`);
      const opts: AgentOptions = {
        name,
        style,
        games: values.games !== undefined ? Number(values.games) : undefined,
        numbers: values.numbers !== undefined ? values.numbers.split(/[\s,]+/).filter((x) => x !== '').map(Number) : undefined,
        moonball: values.moonball !== undefined ? Number(values.moonball) : undefined,
        budget: values.budget !== undefined ? BigInt(Math.round(Number(values.budget) * 1e6)) : undefined,
        maxDraws: values['max-draws'] !== undefined ? Number(values['max-draws']) : 0,
        dailyLimit: values['daily-limit'] !== undefined ? BigInt(Math.round(Number(values['daily-limit']) * 1e6)) : undefined,
        buyEverySecs: values['buy-every'] !== undefined ? Math.round(Number(values['buy-every']) * 60) : undefined,
        rounds: values.rounds !== undefined ? Number(values.rounds) : undefined,
        lines: values.lines !== undefined ? parseLines(values.lines) : undefined,
      };
      if (opts.rounds !== undefined && !(Number.isInteger(opts.rounds) && opts.rounds >= 1 && opts.rounds <= MAX_ROUNDS)) {
        throw new Error(`--rounds takes a whole number from 1 to ${MAX_ROUNDS} (24: a day of hourly purchases in one)`);
      }
      if (opts.lines && style !== 'lucky') throw new Error('--lines goes with --style lucky');
      if (opts.buyEverySecs !== undefined && !(opts.buyEverySecs >= 60)) throw new Error('--buy-every takes minutes, 1 or more (60: each hour)');
      if (values['buy-at'] !== undefined) {
        const at = Number(values['buy-at']);
        if (!opts.buyEverySecs) throw new Error('--buy-at goes with --buy-every');
        if (!(Number.isInteger(at) && at >= 0 && at * 60 < opts.buyEverySecs)) throw new Error(`--buy-at takes a minute from 0 to ${opts.buyEverySecs / 60 - 1}`);
        opts.buyOffsetSecs = at * 60;
      } else if (opts.buyEverySecs) {
        // agents buying in the same minute knock each other's purchases out: each gets its own minute
        opts.buyOffsetSecs = slotOffsetFor(name, opts.buyEverySecs);
      }
      if (style === 'lucky') {
        if (opts.lines) {
          if (!opts.lines.length) throw new Error('--lines needs at least one set, like "3,11,17,23,26,30,34+7"');
          if (opts.numbers || opts.moonball) throw new Error('give --lines, or --numbers with --moonball, not both');
        } else {
          if (!opts.numbers || opts.numbers.length !== 7 || !opts.moonball) throw new Error('--style lucky needs --numbers "<7 numbers>" and --moonball, or --lines "<set>; <set>"');
          Starfall.checkEntry({ numbers: opts.numbers, moonball: opts.moonball });
        }
      }
      const prover = proverArg(values.prover);
      const statePath = values.state ?? `${homedir()}/lunardraw-agents/${name}.state.json`;
      const dustMinutes = values['dust-wait'] === undefined ? 20 : Number(values['dust-wait']);
      return withSession(network, async (session) => {
        const wallet = await openServiceWallet(session, walletSeed(values.wallet), dustMinutes);
        if (!wallet) return RESTART;
        try {
          const providers = buyerProviders(session, wallet, prover);
          const joined = await joinStarfall(providers, record.contractAddress, {});
          const state = loadAgentState(statePath, record.contractAddress);
          const mine = walletBytes(wallet);
          const log = (msg: string) => session.logger.info(`[${name}] ${msg}`);
          log(
            `playing Starfall on ${network} in the ${style} style from ${walletAddress(wallet)}${opts.buyEverySecs ? `, buying every ${opts.buyEverySecs / 60} min (from ${(opts.buyOffsetSecs ?? 0) / 60} min past) while a draw sells` : ''}; ` +
              `${drawsPlayed(state)} draw(s) played so far; state in ${statePath}`,
          );
          let stop = false;
          const stopped = untilStopped().then(() => {
            stop = true;
          });
          // The keeper's watchdogs, for agents too: a pass that never finishes (pixel sat silent
          // for 7 hours on 30 Oct after a wallet sync problem, waiting for a synced state that
          // never came) or a wallet whose sync stops moving restarts the agent.
          let restartCode = 0;
          let lastPassAt = Date.now();
          const restartFor = (fired: boolean) => {
            if (!fired || stop) return;
            restartCode = RESTART;
            stop = true;
            forceExit(RESTART);
          };
          const silence = untilSilentFor(silentAfter(values['silent-after']), () => lastPassAt, session.logger);
          const sync = watchSync(wallet, { stallMinutes: stallAfter(values['stall-after']), logger: session.logger });
          void silence.done.then(restartFor);
          void sync.stalled.then(restartFor);
          let failures = 0;
          let skippedDraw = '';
          // A refused purchase is tried again after a pause, three times a draw at most, so a
          // wallet or node problem doesn't turn into a proof every 30 seconds.
          const attempts = new Map<string, { n: number; nextAt: number }>();
          while (!stop) {
            try {
              const view = await readStarfallView(decodedPublicData(providers.publicDataProvider), record.contractAddress);
              for (const r of settledResults(view, state)) {
                log(`draw ${r.draw}: ${r.numbers.join(' ')} + ${r.moonball}: ${describeResult(r)}${r.won.length ? '; the prize is paid to this wallet by itself' : ''}`);
                state.reported.push(r.draw.toString());
                saveAgentState(statePath, state);
              }
              for (const id of voidedDraws(view, state)) {
                log(`draw ${id} was cancelled: the games are refunded to this wallet`);
                state.reported.push(id.toString());
                saveAgentState(statePath, state);
              }
              const plan = planPurchase(view, Date.now() / 1000, state, opts);
              if (plan && 'skipped' in plan) {
                const selling = view.draws.find((d) => d.status === Starfall.DrawStatus.open);
                const key = selling ? selling.id.toString() : '';
                if (key !== skippedDraw) {
                  skippedDraw = key;
                  log(`sitting out draw ${key}: ${plan.skipped}`);
                }
                if (opts.maxDraws && drawsPlayed(state) >= opts.maxDraws) break;
              } else if (plan && (attempts.get(plan.draw.toString())?.n ?? 0) >= 3) {
                // Three refusals in a row point at a stale wallet view (node error 1010 custom 170,
                // a DUST spend proof built before every DUST event was synced): restart to resync.
                session.logger.error(`[${name}] three purchases for draw ${plan.draw} were refused; restarting to resync the wallet`);
                forceExit(RESTART);
                return RESTART;
              } else if (plan && (attempts.get(plan.draw.toString())?.nextAt ?? 0) > Date.now()) {
                /* waiting out the pause after a refused purchase */
              } else if (plan) {
                const { night, dust } = await walletBalances(wallet);
                if (night < plan.cost || dust <= 0n) {
                  if (plan.draw.toString() !== skippedDraw) {
                    skippedDraw = plan.draw.toString();
                    log(
                      night < plan.cost
                        ? `sitting out draw ${plan.draw}: ${plan.games} game(s) cost ${tn(plan.cost)} but the wallet holds ${tn(night)}`
                        : `sitting out draw ${plan.draw}: the wallet has ${tn(night)} but no DUST yet to pay the fee (it builds up a few minutes after the tNIGHT arrives)`,
                    );
                  }
                } else {
                  // Purchases take the next ticket index, so two built in the same moment can't both
                  // land: agents that started together wait a random 0-90 s before buying.
                  const stagger = Math.floor(Math.random() * 90_000);
                  if (stagger > 0) await Promise.race([new Promise((r) => setTimeout(r, stagger)), stopped]);
                  if (stop) break;
                  const tickets = Starfall.ticketsFor(plan.draw, plan.entries, mine);
                  log(
                    `draw ${plan.draw} (sales close ${iso(plan.salesClose)}): buying ${tickets.length} ticket(s), ${plan.games} game(s), ${tn(plan.cost)}:\n` +
                      describeTickets(tickets),
                  );
                  let bought = tickets.length;
                  let txs = 0;
                  try {
                    txs = await buyGames(joined, providers.privateStateProvider, record.contractAddress, tickets, mine, {
                      onEach: (done, of) => log(`bought ${done} of ${of} ticket(s)`),
                      stopAt: Number(plan.salesClose) - 60,
                      // a purchase that timed out but did land counts (and isn't bought again)
                      onChain: onChainCheck(decodedPublicData(providers.publicDataProvider), record.contractAddress),
                      // and one that didn't gives the wallet its DUST back at once
                      onNotLanded: pendingReverter(wallet.wallet as unknown as RevertableWallet, log),
                    });
                  } catch (err) {
                    if (!(err instanceof BuyStopped)) throw err;
                    bought = err.bought;
                    txs = Math.ceil(err.bought / Number(Starfall.pureCircuits.maxTickets()));
                    const a = attempts.get(plan.draw.toString()) ?? { n: 0, nextAt: 0 };
                    a.n += 1;
                    a.nextAt = Date.now() + 3 * 60_000;
                    attempts.set(plan.draw.toString(), a);
                    log(`stopped after ${err.bought} of ${err.of} ticket(s): ${err.message}${a.n < 3 ? '; trying again in 3 minutes' : ''}`);
                    if (/custom error: 170\b/i.test(err.message)) {
                      log('(the wallet built its fee proof before it had synced every DUST event; a resync fixes it)');
                    }
                  }
                  if (bought > 0) {
                    const entries = entriesBought(tickets, bought);
                    const games = entries.reduce((a, e) => a + Starfall.gamesOf(e), 0);
                    state.purchases.push({ draw: plan.draw.toString(), at: new Date().toISOString(), entries, games, cost: (view.ticketPrice * BigInt(games)).toString(), txs });
                    saveAgentState(statePath, state);
                    attempts.delete(plan.draw.toString()); // a fresh count of refusals for the next purchase
                    log(`in draw ${plan.draw} with ${games} game(s) in ${bought} ticket(s), ${txs} transaction(s)`);
                  }
                  failures = 0;
                }
              }
            } catch (err) {
              failures += 1;
              session.logger.warn(`[${name}] ${err instanceof Error ? err.message : String(err)} (${failures} in a row)`);
              if (failures >= 10) {
                session.logger.error(`[${name}] 10 failures in a row: restarting to resync the wallet`);
                return RESTART;
              }
            }
            lastPassAt = Date.now();
            await Promise.race([new Promise((r) => setTimeout(r, 30_000)), stopped]);
          }
          silence.cancel();
          sync.stop();
          if (restartCode) return restartCode;
          log(opts.maxDraws && drawsPlayed(state) >= opts.maxDraws ? `played ${opts.maxDraws} draw(s); done` : 'stopping');
          return 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      }, proofServerPort(values['proof-server-port']), prover, { service: true });
    }

    case 'status': {
      const network = networkArg(values.network);
      const record = readStarfallRecord(network);
      const view = await readStarfallView(publicDataFor(network), record.contractAddress);
      process.stdout.write(`Starfall on ${network} at ${record.contractAddress}\n${describeView(view, Date.now() / 1000)}\n`);
      if (existsSync(lastDrawMarker(record.contractAddress))) process.stdout.write(windDownStatus(view) + '\n');
      return 0;
    }

    case 'last-draw': {
      const network = networkArg(values.network);
      const record = readStarfallRecord(network);
      const marker = lastDrawMarker(record.contractAddress);
      if (values.undo) {
        rmSync(marker, { force: true });
        process.stdout.write(
          `The keeper opens normal draws on ${record.contractAddress} again (within a minute). A final draw already open runs to the end.\n`,
        );
        return 0;
      }
      mkdirSync(join(homedir(), 'lunardraw-state'), { recursive: true });
      writeFileSync(marker, `last-draw set ${new Date().toISOString()}\n`);
      process.stdout.write(
        `Winding down ${record.contractAddress} on ${network}: the keeper's next draw is the final draw (it checks every minute;\n` +
          `its log says "winding down"). The draw on sale finishes as usual. The final draw sells for at least its notice period and\n` +
          `its jackpot must be won, so the rollover goes to its players; nothing opens after it. Check with\n` +
          `  ./lunardraw starfall status --network ${network}\n` +
          `until it says "Wound down ... Safe to switch". To undo (before the final draw opens): ./lunardraw starfall last-draw --network ${network} --undo\n` +
          `(marker: ${marker})\n`,
      );
      return 0;
    }

    case 'backfill-tx': {
      const network = networkArg(values.network);
      if (!values.feed) throw new Error(STARFALL_USAGE);
      const record = readStarfallRecord(network);
      const urls = indexerUrlsFor(network);
      const gql = indexerGql(urls.http);
      const from = await heightOfTx(gql, record.transactions?.deploy);
      process.stdout.write(
        `Reading every action on ${record.contractAddress} from the indexer, oldest first, from ${from === undefined ? 'the first block' : `block ${from} (the deployment)`}...\n`,
      );
      const actions = await contractActions(gql, indexerSubscribe(urls.ws), record.contractAddress, {
        fromHeight: from,
        onResume: (height, attempt, why) => process.stdout.write(`  ${why}; reconnecting and carrying on from block ${height} (${attempt} of 8)\n`),
        onAction: (a, n) => {
          if (n % 200 === 0) process.stdout.write(`  ${n} actions so far, at block ${a.height}\n`);
        },
      });
      // Name each transaction the way the keeper's own records do (it has noted ids since #64).
      const own: Record<string, { tx?: Record<string, string> }> = existsSync(`${values.feed}.steps.json`)
        ? JSON.parse(readFileSync(`${values.feed}.steps.json`, 'utf8'))
        : {};
      const known = new Set(Object.values(own).flatMap((r) => Object.values(r.tx ?? {})));
      const { naming, matched } = namingLike(actions, known);
      if (known.size && !matched) {
        const sample = actions.find((x) => x.entryPoint === 'computeNumbers');
        process.stdout.write(
          `None of the indexer's names for these transactions matches the keeper's own records, so nothing was written.\n` +
            `  the keeper's: ${[...known].slice(0, 2).join(', ')}\n` +
            (sample ? `  the indexer's for one transaction: hash ${sample.hash}; identifiers ${sample.ids.join(', ') || 'none'}\n` : ''),
        );
        return 1;
      }
      process.stdout.write(
        known.size
          ? `Naming transactions by their ${naming.label}, as the keeper does (${matched} of its ${known.size} records found).\n`
          : `The keeper has no records to compare yet: naming transactions by their ${naming.label}.\n`,
      );
      const ids = txIdsByDraw(named(actions, naming));
      // Where both have a step, they must agree.
      let agree = 0;
      const differ: string[] = [];
      for (const [d, r] of Object.entries(own)) {
        for (const [k, v] of Object.entries(r.tx ?? {})) {
          const b = (ids.get(BigInt(d)) as Record<string, string> | undefined)?.[k];
          if (!b) continue;
          if (b === v) agree++;
          else differ.push(`draw ${d} ${k}: keeper ${v.slice(0, 14)}…, indexer ${b.slice(0, 14)}…`);
        }
      }
      process.stdout.write(`Checked against the keeper's records: ${agree} agree, ${differ.length} differ${differ.length ? ` (${differ.slice(0, 5).join('; ')})` : ''}.\n`);
      if (differ.length) {
        process.stdout.write('Nothing was written: the two should name the same transactions.\n');
        return 1;
      }
      const out = `${values.feed}.backfill.json`;
      writeFileSync(out, backfillJson(ids));
      const steps = [...ids.values()].reduce((n, r) => n + Object.keys(r).length, 0);
      process.stdout.write(`${actions.length} actions; ${steps} step transactions for ${ids.size} draws written to ${out}\n`);
      for (const [id, r] of [...ids.entries()].slice(-3)) process.stdout.write(`  draw ${id}: ${JSON.stringify(r)}\n`);
      return 0;
    }

    case 'verify': {
      const network = networkArg(values.network);
      const record = readStarfallRecord(network);
      const state = await publicDataFor(network).queryContractState(record.contractAddress);
      let local;
      try {
        local = localFingerprints(starfallZkConfigPath());
      } catch {
        local = undefined;
      }
      const checks = verifyStarfall(record, state, local);
      process.stdout.write(`Starfall on ${network} at ${record.contractAddress}\n${formatChecks(checks)}\n`);
      return checks.every((c) => c.ok) ? 0 : 1;
    }

    default:
      process.stdout.write(STARFALL_USAGE + '\n');
      return command && command !== 'help' ? 1 : 0;
  }
};
