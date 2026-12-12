/**
 * The Starfall keeper: runs the private-settlement contract (docs/SETTLEMENT.md)
 * with nobody at the keyboard.
 *
 *   open draw ──▶ sales close ──▶ reveal its seed and open the next draw
 *   fulfilled ──▶ compute the numbers
 *   drawn     ──▶ decrypt the tickets, settle them a batch (batchSize(), 14) at a time, in order
 *             ──▶ finalise (prizes fixed, operator fee paid; draws in order)
 *   settled   ──▶ pay every winning ticket's entitlement
 *   a deadline missed ──▶ void the draw, then refund every ticket
 *   Starfall v2 also: syndicate prizes ──▶ pay each member its part;
 *             a syndicate unfilled, a draw void, games not bought ──▶ refund each member
 *   told to wind down ──▶ the next draw opens as the final draw: its jackpot
 *             must be won, and what no division takes is paid to every game
 *             in it (refundTicket); then the game has ended
 *
 * Like v0's keeper it keeps no state of its own: seeds are worked out from the
 * organiser secret (DerivedSeeds), tickets are decrypted from the chain with
 * the settlement secret, and sending a step twice is harmless.
 *
 * Two keepers can run one deployment. The primary sends everything; a standby
 * (its own wallet, the same organiser and settlement secrets) sends a step
 * only once it has been due for `takeOverAfterSecs` without the primary
 * sending it. Payments and refunds are split between them (`split`): each
 * sends its share straight away and the other's only once overdue, so both
 * wallets' fees are used and either keeper alone still pays everyone.
 */
import { Starfall } from '@lunardraw/contract';
import { type EngineTiming, type KeeperStatus, reasonOf, StepEngine, type TickReport } from './engine.js';
import { OPENING_MARGIN_SECS, type Schedule } from './schedule.js';
import type { DrawSeeds } from './seeds.js';

const { DrawStatus } = Starfall;
type DrawStatus = Starfall.Contract.DrawStatus;
type TicketPreimage = Starfall.TicketPreimage;
type SealedTicket = Starfall.SealedTicket;
type NextDraw = Starfall.NextDraw;

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

// ------------------------------------------------------------------ view

export type StarfallDrawView = {
  id: bigint;
  status: DrawStatus;
  salesClose: bigint;
  revealDeadline: bigint;
  drawDeadline: bigint;
  /** Last moment to compute the numbers, then (reset when they are) to finish settling. */
  settleDeadline: bigint;
  seedCommitment: Uint8Array;
  oracleKey: { x: bigint; y: bigint };
  /** The revealed seed and the VRF output (all zeros until known). */
  seed: Uint8Array;
  output: Uint8Array;
  numbers: number[];
  moonball: number;
  /**
   * Tickets sold, and how many are settled so far. A ticket is one entry: a
   * standard game, a System or a Pick, settled as one, however many games.
   */
  tickets: bigint;
  settled: bigint;
  /** Games sold (what sales, the fee and the prizes are counted in). */
  games: bigint;
  /** Winning games per division so far (division 1 first). */
  winners: bigint[];
  /** Fixed when the draw is finalised: rollover added to the jackpot, the operator fee, each division's prize per game. */
  carried: bigint;
  fee: bigint;
  prizes: bigint[];
  /** The final draw: its jackpot must be won. */
  final: boolean;
  /** Its jackpot had to be won (a final draw, or after mustBeWonAfter rollovers); fixed when finalised. */
  mustBeWon: boolean;
  /** A finalised final draw's share per game of what no division took (0 otherwise). */
  finalShare: bigint;
  /**
   * Tickets owed money back (a void draw's refunds, a final draw's shares):
   * the indexes not paid yet, and the games paid so far.
   */
  unrefunded: bigint[];
  refundedGames: bigint;
  /**
   * Who bought: games per refund address (the buyer's wallet, 32 bytes in hex), as the tickets
   * record it publicly. In the order first seen.
   */
  buyers?: { address: string; games: bigint; tickets?: number }[];
  /** Starfall v2: the draw's format (numbers 1..range, Moonball 1..moonballs; 1 is none). */
  format?: { range: number; moonballs: number };
  /** Starfall v2: the draw's rung of the ladder (its prize table is that rung's shares). */
  rung?: number;
  /** Starfall v2, fixed when the draw is finalised: the Treasury's share of its sales, what the next jackpot's ceiling couldn't hold (sent to the Treasury), and what the Treasury paid into the next jackpot (into this one for a final draw). */
  treasuryFee?: bigint;
  overflow?: bigint;
  refill?: bigint;
};

/**
 * Starfall v2: a syndicate, with what the keeper needs to refund its members (see
 * syndicateRefundDue): funded once every share is sold; `bought` is games bought.
 */
export type SyndicateView = {
  id: bigint;
  drawId: bigint;
  funded: boolean;
  sharePrice: bigint;
  sold: bigint;
  bought: bigint;
  joinDeadline: bigint;
  members: { index: bigint; shares: bigint; refunded: bigint }[];
};

/** Starfall v2: a member's part of a prize kept for a syndicate, not paid yet (with its amount, which may be 0). */
export type MemberPaymentView = { draw: bigint; id: Uint8Array; payee: number; member: bigint; amount: bigint };

/**
 * A winning ticket's prize: its winning games per division (division 1 first), and who it's paid
 * to: up to 3 payees with their shares (basis points; a share of 0 is an empty slot). A payee's
 * address is its 32 bytes (lo then hi, little-endian); a syndicate's is SYNDICATE_PAYEE_HI with
 * the syndicate's number in lo.
 */
export type EntitlementView = { id: Uint8Array; drawId: bigint; games: bigint[]; paid: boolean; payees?: { lo: bigint; hi: bigint; share: bigint }[] };

/** A Starfall v2 syndicate payee's hi half (its lo is the syndicate's number). */
export const SYNDICATE_PAYEE_HI = (1n << 128n) - 1n;

const le16 = (v: bigint): Buffer => {
  const b = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) b[i] = Number((v >> BigInt(8 * i)) & 0xffn);
  return b;
};

/** A payee's address: 32 bytes in hex, or "syndicate:<n>" for a Starfall v2 syndicate. */
export const payeeAddress = (p: { lo: bigint; hi: bigint }): string =>
  p.hi === SYNDICATE_PAYEE_HI ? `syndicate:${p.lo}` : Buffer.concat([le16(p.lo), le16(p.hi)]).toString('hex');

/** Who bought in a draw, by refund address, kept while its ticket count stays the same (tickets never change once bought). */
const buyersSeen = new Map<string, { address: string; games: bigint; tickets: number }[]>();
const buyersOf = (l: Starfall.Ledger, id: bigint, tickets: bigint): { address: string; games: bigint; tickets: number }[] => {
  if (tickets === 0n) return [];
  const first = l.tickets.member(ticketKeyOf(id, 0n)) ? Buffer.from(l.tickets.lookup(ticketKeyOf(id, 0n)).commitment).toString('hex') : '';
  const key = `${id}:${tickets}:${first}`;
  const kept = buyersSeen.get(key);
  if (kept) return kept;
  const by = new Map<string, { games: bigint; tickets: number }>();
  for (let i = 0n; i < tickets; i++) {
    const k = ticketKeyOf(id, i);
    if (!l.tickets.member(k)) continue;
    const rec = l.tickets.lookup(k);
    const a = Buffer.from((rec.refundTo as { bytes: Uint8Array }).bytes).toString('hex');
    const was = by.get(a) ?? { games: 0n, tickets: 0 };
    by.set(a, { games: was.games + rec.games, tickets: was.tickets + 1 });
  }
  const out = [...by].map(([address, b]) => ({ address, ...b }));
  for (const k of buyersSeen.keys()) if (k.startsWith(`${id}:`)) buyersSeen.delete(k);
  buyersSeen.set(key, out);
  return out;
};

export type StarfallView = {
  lastDraw: bigint;
  minSales: bigint;
  maxSales: bigint;
  ticketPrice: bigint;
  feePerGame: bigint;
  revealWindow: bigint;
  drawWindow: bigint;
  settleWindow: bigint;
  /** Most tickets a draw may sell (purchases past it fail with "draw is full"). */
  maxTicketsPerDraw: bigint;
  /** Rollover waiting for the next draw to be finalised, in STAR. */
  carry: bigint;
  /** Shortest sales period of a final draw. */
  finalSales: bigint;
  /** A final draw has given everything out: no draw can open again. */
  ended: boolean;
  /** Jackpot rollovers in a row before a draw's jackpot must be won (0: never), and the rollovers so far. */
  mustBeWonAfter: bigint;
  rollovers: bigint;
  oracleKeyReady: boolean;
  oracleKeyChange?: { key: { x: bigint; y: bigint }; at: bigint; approved: boolean };
  /** The key tickets are encrypted to. */
  settlementKey: { x: bigint; y: bigint };
  draws: StarfallDrawView[];
  entitlements: EntitlementView[];
  /** Starfall v2 only. */
  syndicates?: SyndicateView[];
  memberPayments?: MemberPaymentView[];
  /** Starfall v2: the format ladder, where the game is on it, and the Treasury (absent on v1). */
  adaptive?: AdaptiveView;
};

/** Starfall v2: one rung of the format ladder (numbers 1..numbers, Moonball 1..moonball; 1 is none). */
export type RungView = { numbers: number; moonball: number; odds: bigint; shares: number[] };
/** Starfall v2: the ladder, the rung draws open on now and the one the game is headed for, and the Treasury. */
export type AdaptiveView = {
  ladder: RungView[];
  rung: number;
  aim: number;
  /** What the Treasury tops the next jackpot up to (STAR), and the most a jackpot may hold per combination of a rung's odds. */
  floor: bigint;
  ceilingPerCombination: bigint;
  /** Draws per jackpot the ladder steers to, and how often (in draws) it moves. */
  targetDraws: number;
  retargetEvery: number;
  treasuryPerGame: bigint;
  treasury: string;
};

/** Key of a draw's ticket in the ledger's `tickets` map (the contract's ticketKey). */
export const ticketKeyOf = (drawId: bigint, index: bigint): bigint => drawId * 4_294_967_296n + index;

/** The keeper's view of a Starfall ledger. */
export const starfallViewOf = (l: Starfall.Ledger): StarfallView => ({
  lastDraw: l.lastDraw,
  minSales: l.minSales,
  maxSales: l.maxSales,
  ticketPrice: l.ticketPrice,
  feePerGame: l.feePerGame,
  revealWindow: l.revealWindow,
  drawWindow: l.drawWindow,
  settleWindow: l.settleWindow,
  maxTicketsPerDraw: l.maxTicketsPerDraw,
  carry: l.carry,
  finalSales: l.finalSales,
  ended: l.ended,
  mustBeWonAfter: l.mustBeWonAfter,
  rollovers: l.rollovers,
  oracleKeyReady: l.oracleKeyReady,
  oracleKeyChange: l.proposedOracleKey.is_some
    ? { key: { x: l.proposedOracleKey.value.x, y: l.proposedOracleKey.value.y }, at: l.oracleKeyChangeAt, approved: l.oracleKeyApproved }
    : undefined,
  settlementKey: { x: l.settlementKey.x, y: l.settlementKey.y },
  draws: Array.from(l.draws, ([id, d]) => {
    const tickets = l.ticketCount.member(id) ? l.ticketCount.lookup(id) : 0n;
    const p = l.progress.member(id) ? l.progress.lookup(id) : undefined;
    const unrefunded: bigint[] = [];
    let refundedGames = 0n;
    if (d.status === DrawStatus.voided || (d.status === DrawStatus.settled && d.finalShare > 0n)) {
      for (let i = 0n; i < tickets; i++) {
        const key = ticketKeyOf(id, i);
        if (!l.tickets.member(key)) continue;
        const rec = l.tickets.lookup(key);
        if (rec.refunded) refundedGames += rec.games;
        else unrefunded.push(i);
      }
    }
    return {
      id,
      status: d.status,
      salesClose: d.salesClose,
      revealDeadline: d.revealDeadline,
      drawDeadline: d.drawDeadline,
      settleDeadline: d.settleDeadline,
      seedCommitment: d.seedCommitment,
      oracleKey: { x: d.oracleKey.x, y: d.oracleKey.y },
      seed: d.seed,
      output: d.output,
      numbers: d.numbers.map(Number),
      moonball: Number(d.moonball),
      tickets,
      settled: p?.next ?? 0n,
      games: l.gamesSold.member(id) ? l.gamesSold.lookup(id) : 0n,
      winners: p ? [...p.winners] : Array.from({ length: 9 }, () => 0n),
      carried: d.carried,
      fee: d.fee,
      prizes: [...d.prizes],
      final: d.final,
      mustBeWon: d.mustBeWon,
      finalShare: d.finalShare,
      unrefunded,
      refundedGames,
      buyers: buyersOf(l, id, tickets),
    };
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  entitlements: Array.from(l.entitlements, ([id, e]) => ({
    id,
    drawId: e.drawId,
    games: [...e.games],
    paid: e.paid,
    payees: [...e.payees].map((p) => ({ lo: p.lo, hi: p.hi, share: p.share })),
  })),
});

/** A ticket as stored: its commitment and its encryption to the settlement key. */
export type StoredTicket = { commitment: Uint8Array; cipher: SealedTicket };

/** What the Starfall keeper needs from a deployment. */
export interface StarfallChain {
  view(): Promise<StarfallView>;
  /** Chain time in seconds. */
  now(): Promise<number>;
  /** The deployment's address, 32 bytes (tickets commit to it). */
  readonly addressBytes: Uint8Array;
  /** Draw `n`'s tickets, in index order. */
  storedTickets(n: bigint): Promise<StoredTicket[]>;
  /**
   * Organiser only. Each resolves once the transaction is on chain, with its
   * transaction id when the chain knows it (the site's feed links to it).
   */
  openDraw(salesClose: bigint, seedCommitment: Uint8Array, final?: boolean): Promise<string | void>;
  requestDraw(n: bigint, seed: Uint8Array, next?: NextDraw): Promise<string | void>;
  /** Starfall v3, anyone: take the network's value for requested draw `n`. */
  fulfilDraw?(n: bigint): Promise<string | void>;
  /** Anyone. */
  computeNumbers(n: bigint): Promise<string | void>;
  /** Anyone holding the decrypted tickets: settles the next batch. `tickets` is every ticket of the draw, in index order. */
  settleBatch(n: bigint, tickets: readonly TicketPreimage[]): Promise<void>;
  finaliseDraw(n: bigint): Promise<string | void>;
  payEntitlement(id: Uint8Array): Promise<void>;
  voidDraw(n: bigint): Promise<string | void>;
  /** Anyone: a void draw's refund, or a final draw's share. */
  refundTicket(n: bigint, index: bigint): Promise<void>;
  /** Starfall v2, anyone: a member's part of a syndicate's prize (entitlement id, payee 0-2, member index). */
  paySyndicateMember?(id: Uint8Array, payee: number, member: bigint): Promise<void>;
  /** Starfall v2, anyone: what is due back to a syndicate member. */
  refundSyndicate?(syndicate: bigint, member: bigint): Promise<void>;
}

/**
 * The contract's ticket functions the keeper uses: Starfall v1's by default; Starfall v2's
 * (compiled with Compact 0.36) for a v2 deployment.
 */
export type StarfallPure = {
  openTicket(secret: bigint, n: bigint, cipher: SealedTicket): TicketPreimage;
  ticketCommitment(deployment: { bytes: Uint8Array }, t: TicketPreimage): Uint8Array;
  batchSize(): bigint;
  settlementPublicKey(sk: bigint): { x: bigint; y: bigint };
};

/** A {@link Starfall.SettlementSimulator} as a chain: the keeper is its organiser and settler, the oracle its oracle. */
export class StarfallSimulatorChain implements StarfallChain {
  constructor(readonly sim: Starfall.SettlementSimulator) {}

  get addressBytes(): Uint8Array {
    return this.sim.addressBytes;
  }

  async view(): Promise<StarfallView> {
    return starfallViewOf(this.sim.getLedger());
  }

  async now(): Promise<number> {
    return this.sim.now;
  }

  async storedTickets(n: bigint): Promise<StoredTicket[]> {
    return storedTicketsOf(this.sim.getLedger(), n);
  }

  async openDraw(salesClose: bigint, seedCommitment: Uint8Array, final = false): Promise<string | void> {
    this.sim.openDraw(salesClose, seedCommitment, this.sim.organiser, final);
  }

  async requestDraw(n: bigint, seed: Uint8Array, next?: NextDraw): Promise<string | void> {
    if (next) this.sim.requestAndOpenNext(n, seed, next);
    else this.sim.requestDraw(n, seed);
  }

  async fulfilDraw(n: bigint): Promise<void> {
    this.sim.fulfilDraw(n);
  }

  async computeNumbers(n: bigint): Promise<string | void> {
    this.sim.computeNumbers(n);
  }

  async settleBatch(n: bigint, tickets: readonly TicketPreimage[]): Promise<void> {
    this.sim.settleBatch(n, tickets);
  }

  async finaliseDraw(n: bigint): Promise<string | void> {
    this.sim.finaliseDraw(n);
  }

  async payEntitlement(id: Uint8Array): Promise<void> {
    this.sim.payEntitlement(id);
  }

  async voidDraw(n: bigint): Promise<string | void> {
    this.sim.voidDraw(n);
  }

  async refundTicket(n: bigint, index: bigint): Promise<void> {
    this.sim.refundTicket(n, index);
  }
}

/** Draw `n`'s stored tickets from a ledger, in index order. */
export const storedTicketsOf = (l: Starfall.Ledger, n: bigint): StoredTicket[] => {
  const count = l.ticketCount.member(n) ? l.ticketCount.lookup(n) : 0n;
  const out: StoredTicket[] = [];
  for (let i = 0n; i < count; i++) {
    const rec = l.tickets.lookup(ticketKeyOf(n, i));
    out.push({ commitment: rec.commitment, cipher: rec.cipher });
  }
  return out;
};

/**
 * Decrypt draw `n`'s tickets with the settlement secret, checking each
 * against its commitment (a wrong secret, or a corrupt ticket, fails here
 * with a clear message rather than in the proof).
 */
export const decryptTickets = (
  stored: readonly StoredTicket[],
  n: bigint,
  secret: bigint,
  deployment: Uint8Array,
  pure: StarfallPure = Starfall.pureCircuits,
): TicketPreimage[] =>
  stored.map((s, i) => {
    let t: TicketPreimage;
    try {
      t = pure.openTicket(secret, n, s.cipher);
    } catch (err) {
      throw new Error(`ticket ${i} of draw ${n} doesn't decrypt with this settlement secret: ${reasonOf(err)}`);
    }
    if (hex(pure.ticketCommitment({ bytes: deployment }, t)) !== hex(s.commitment)) {
      throw new Error(`ticket ${i} of draw ${n} doesn't match its commitment once decrypted: is this the deployment's settlement secret?`);
    }
    return t;
  });

// ------------------------------------------------------------------ plan

/**
 * Whether a deployment has nothing in progress: every draw settled or void,
 * every entitlement of a settled draw paid (one recorded before a void never
 * is), and every ticket owed money back (a void draw's refunds, a final
 * draw's shares) paid. With no draw open, nobody can buy into it either.
 */
export const idle = (view: StarfallView): boolean => {
  const settled = new Set(view.draws.filter((d) => d.status === DrawStatus.settled).map((d) => d.id));
  return (
    view.draws.every((d) => (d.status === DrawStatus.settled || d.status === DrawStatus.voided) && d.unrefunded.length === 0) &&
    view.entitlements.every((e) => e.paid || !settled.has(e.drawId)) &&
    (view.memberPayments ?? []).every((p) => p.amount === 0n) &&
    // every draw is finished here, so whatever a syndicate is owed back is due now
    syndicateRefunds(view, Number.MAX_SAFE_INTEGER, 0).length === 0
  );
};

/**
 * What refundSyndicate would pay member `m` of syndicate `sy` at chain time `nowSecs` (the
 * contract's rule): its part of all the syndicate's money if the draw is void, else of what
 * wasn't spent on games once sales have closed (or the syndicate is unfilled after its join
 * deadline), less what it has been refunded already.
 */
export const syndicateRefundDue = (
  view: Pick<StarfallView, 'ticketPrice' | 'draws'>,
  sy: SyndicateView,
  m: SyndicateView['members'][number],
  nowSecs: number,
): bigint => {
  const d = view.draws.find((x) => x.id === sy.drawId);
  if (!d || sy.sold === 0n) return 0n;
  const t = BigInt(Math.floor(nowSecs));
  const isVoid = d.status === DrawStatus.voided;
  const unfilled = !sy.funded && t >= sy.joinDeadline;
  const closed = t >= d.salesClose;
  if (!isVoid && !unfilled && !closed) return 0n;
  const funded = sy.sharePrice * sy.sold;
  const amount = isVoid ? funded : funded - view.ticketPrice * sy.bought;
  const due = (amount * m.shares) / sy.sold;
  return due > m.refunded ? due - m.refunded : 0n;
};

/** Every syndicate member owed money back at chain time `nowSecs` (boundaries `marginSecs` past). */
const syndicateRefunds = (view: StarfallView, nowSecs: number, marginSecs: number) => {
  const out: { syndicate: bigint; draw: bigint; member: bigint; amount: bigint }[] = [];
  for (const sy of view.syndicates ?? []) {
    for (const m of sy.members) {
      const amount = syndicateRefundDue(view, sy, m, nowSecs - marginSecs);
      if (amount > 0n) out.push({ syndicate: sy.id, draw: sy.drawId, member: m.index, amount });
    }
  }
  return out;
};

/**
 * Whether a deployment is finished with and safe to replace: idle, and
 * holding no rollover for a later draw (a final draw has given it out, or
 * there was none).
 */
export const woundDown = (view: StarfallView): boolean => idle(view) && (view.ended || view.carry === 0n);

/**
 * Whether draw `id`'s jackpot must be won when it's finalised: 'yes',
 * 'possible' (it depends on draws before it still to be finalised: one whose
 * jackpot is given out starts the count again) or 'no'.
 */
export const mustBeWonStatus = (view: StarfallView, id: bigint): 'yes' | 'possible' | 'no' => {
  const d = view.draws.find((x) => x.id === id);
  if (d?.final) return 'yes';
  if (view.mustBeWonAfter === 0n) return 'no';
  const pending = BigInt(view.draws.filter((x) => x.id < id && x.status !== DrawStatus.settled && x.status !== DrawStatus.voided).length);
  if (pending === 0n) return view.rollovers >= view.mustBeWonAfter ? 'yes' : 'no';
  return view.rollovers + pending >= view.mustBeWonAfter ? 'possible' : 'no';
};

/** The draw under way that is final (opened as final, not yet settled or void), if any. */
const finalUnderway = (view: StarfallView): StarfallDrawView | undefined =>
  view.draws.find((d) => d.final && d.status !== DrawStatus.settled && d.status !== DrawStatus.voided);

export type StarfallStep =
  | { kind: 'open'; final: boolean }
  | { kind: 'reveal'; draw: bigint; openNext: boolean; final: boolean }
  | { kind: 'compute'; draw: bigint }
  /** Starfall v3: take the threshold network's value for a requested draw (anyone, once the committee has answered). */
  | { kind: 'fulfil'; draw: bigint }
  | { kind: 'settle'; draw: bigint; from: bigint; of: bigint }
  | { kind: 'finalise'; draw: bigint }
  | { kind: 'pay'; draw: bigint; id: Uint8Array }
  | { kind: 'void'; draw: bigint; reason: string }
  | { kind: 'refund'; draw: bigint; index: bigint; share?: boolean }
  | { kind: 'member'; draw: bigint; id: Uint8Array; payee: number; member: bigint }
  | { kind: 'syndicateRefund'; draw: bigint; syndicate: bigint; member: bigint };

export type StarfallPlanOptions = {
  /** Seconds to wait after a boundary before acting on it, so block time has passed it too. Default 30. */
  marginSecs: number;
  /** Open a new draw when the last one closes. Off: open nothing (the final draw included). */
  openNew: boolean;
  /**
   * Wind down: the next draw opens as the final draw. Once it has given
   * everything out (or if there's no rollover to give), nothing more opens.
   */
  final?: boolean;
  /** This keeper holds the organiser secret (it may open and reveal). */
  organise: boolean;
  /** This keeper holds the settlement secret (it may settle). */
  settle: boolean;
  /**
   * Starfall v3: a requested draw's value comes from the threshold network, and anyone may take it
   * once the committee has answered: plan a `fulfil` step for each requested draw.
   */
  fulfil?: boolean;
};

const finished = (d: StarfallDrawView | undefined) => d !== undefined && (d.status === DrawStatus.settled || d.status === DrawStatus.voided);

/** The steps due at chain time `now`, most urgent first. Pure. */
export const starfallSteps = (view: StarfallView, now: number, opts: StarfallPlanOptions): StarfallStep[] => {
  const t = BigInt(Math.floor(now));
  const m = BigInt(opts.marginSecs);
  const past = (boundary: bigint) => t >= boundary + m;
  const byId = new Map(view.draws.map((d) => [d.id, d] as const));
  const steps: StarfallStep[] = [];
  let opensNext = false;
  const final = opts.final ?? false;
  // Nothing opens once the game has ended or while a final draw runs. Winding
  // down with no rollover left, nothing needs a final draw: nothing opens.
  const canOpen = opts.openNew && !view.ended && finalUnderway(view) === undefined;

  for (const d of view.draws) {
    switch (d.status) {
      case DrawStatus.open:
        if (past(d.revealDeadline)) steps.push({ kind: 'void', draw: d.id, reason: 'its seed was not revealed in time' });
        else if (opts.organise && past(d.salesClose) && t < d.revealDeadline) {
          const openNext = canOpen && !d.final && d.id === view.lastDraw;
          opensNext ||= openNext;
          steps.push({ kind: 'reveal', draw: d.id, openNext, final: openNext && final });
        }
        break;
      case DrawStatus.requested:
        if (past(d.drawDeadline)) steps.push({ kind: 'void', draw: d.id, reason: opts.fulfil ? 'the network did not answer in time' : 'the oracle did not answer in time' });
        else if (opts.fulfil && t < d.drawDeadline) steps.push({ kind: 'fulfil', draw: d.id });
        break;
      case DrawStatus.fulfilled:
        if (past(d.settleDeadline)) steps.push({ kind: 'void', draw: d.id, reason: 'its numbers were not computed in time' });
        else if (t < d.settleDeadline) steps.push({ kind: 'compute', draw: d.id });
        break;
      case DrawStatus.drawn:
        if (past(d.settleDeadline)) steps.push({ kind: 'void', draw: d.id, reason: 'it was not settled in time' });
        else if (t < d.settleDeadline) {
          if (d.settled < d.tickets) {
            if (opts.settle) steps.push({ kind: 'settle', draw: d.id, from: d.settled, of: d.tickets });
          } else if (d.id === 1n || finished(byId.get(d.id - 1n))) {
            // Draws finalise in order, so the rollover always goes to the next draw.
            steps.push({ kind: 'finalise', draw: d.id });
          }
        }
        break;
      case DrawStatus.settled:
        for (const e of view.entitlements) if (e.drawId === d.id && !e.paid) steps.push({ kind: 'pay', draw: d.id, id: e.id });
        for (const index of d.unrefunded) steps.push({ kind: 'refund', draw: d.id, index, share: true });
        // A part of nothing is skipped: the contract would record it and send nothing.
        for (const p of view.memberPayments ?? []) {
          if (p.draw === d.id && p.amount > 0n) steps.push({ kind: 'member', draw: d.id, id: p.id, payee: p.payee, member: p.member });
        }
        break;
      case DrawStatus.voided:
        for (const index of d.unrefunded) steps.push({ kind: 'refund', draw: d.id, index });
        break;
      default:
        break;
    }
  }

  for (const r of syndicateRefunds(view, now, opts.marginSecs)) steps.push({ kind: 'syndicateRefund', draw: r.draw, syndicate: r.syndicate, member: r.member });

  // Nothing selling and nothing about to open one: open a draw directly. That
  // includes a last draw whose reveal was missed: it is voided in this same
  // pass (its void comes first: the contract won't open a draw while the
  // previous one is selling), so the next draw opens straight after it rather
  // than a pass of refunds later.
  const last = byId.get(view.lastDraw);
  const lastMissedReveal = last !== undefined && last.status === DrawStatus.open && past(last.revealDeadline);
  // Winding down, a final draw opens only once the rollover is known and isn't
  // zero (every draw finished, so it's final); one already announced by a
  // reveal (above) opens regardless.
  const needsFinal = !final || (view.draws.every((d) => finished(d) || (d.id === view.lastDraw && lastMissedReveal)) && view.carry > 0n);
  if (
    opts.organise && canOpen && !opensNext && needsFinal &&
    (view.lastDraw === 0n || (last !== undefined && last.status !== DrawStatus.open) || lastMissedReveal)
  ) {
    steps.push({ kind: 'open', final });
  }
  // Most urgent first: reveals have the shortest deadline and only the
  // organiser can send them; voids come before opening (a missed reveal's void
  // makes room for the next draw); settling has a deadline too; payments and
  // refunds have none.
  const rank: Record<StarfallStep['kind'], number> = { reveal: 0, void: 1, open: 2, fulfil: 3, settle: 3, finalise: 4, compute: 5, pay: 6, refund: 7, member: 8, syndicateRefund: 9 };
  return steps
    .map((step, i) => ({ step, i }))
    .sort((a, b) => rank[a.step.kind] - rank[b.step.kind] || a.i - b.i)
    .map(({ step }) => step);
};

export const starfallStepKey = (s: StarfallStep, lastDraw: bigint): string => {
  switch (s.kind) {
    case 'open':
      return `open after ${lastDraw}`;
    case 'settle':
      return `settle ${s.draw} from ${s.from}`;
    case 'pay':
      return `pay ${hex(s.id)}`;
    case 'refund':
      return `refund ${s.draw} #${s.index}`;
    case 'member':
      return `member ${hex(s.id)} ${s.payee} #${s.member}`;
    case 'syndicateRefund':
      return `syndicate refund ${s.syndicate} #${s.member}`;
    default:
      return `${s.kind} ${s.draw}`;
  }
};

export const describeStarfallStep = (s: StarfallStep, batchSize = 25n): string => {
  switch (s.kind) {
    case 'open':
      return s.final ? 'open the final draw' : 'open a new draw';
    case 'reveal':
      return `reveal draw ${s.draw}'s seed${s.openNext ? (s.final ? ' and open the final draw' : ' and open the next draw') : ''}`;
    case 'compute':
      return `compute draw ${s.draw}'s numbers`;
    case 'fulfil':
      return `take draw ${s.draw}'s value from the network`;
    case 'settle': {
      const to = s.from + batchSize < s.of ? s.from + batchSize : s.of;
      return `settle draw ${s.draw}'s tickets ${s.from + 1n}-${to} of ${s.of}`;
    }
    case 'finalise':
      return `finalise draw ${s.draw}`;
    case 'pay':
      return `pay a winning ticket of draw ${s.draw} (${hex(s.id).slice(0, 12)}...)`;
    case 'void':
      return `void draw ${s.draw}: ${s.reason}`;
    case 'refund':
      return s.share ? `pay ticket ${s.index}'s share of final draw ${s.draw}` : `refund ticket ${s.index} of void draw ${s.draw}`;
    case 'member':
      return `pay syndicate member ${s.member} its part of a draw ${s.draw} prize (${hex(s.id).slice(0, 12)}..., payee ${s.payee})`;
    case 'syndicateRefund':
      return `refund syndicate ${s.syndicate}'s member ${s.member} (draw ${s.draw})`;
  }
};

// ------------------------------------------------------------------ roles

/** Which payments and refunds are this keeper's: those whose share (0 .. of-1) is `index`. */
export type Split = { index: number; of: number };

/** The share a payment or refund falls in, of `of` shares; undefined for other steps. */
export const shareOf = (s: StarfallStep, of: number): number | undefined => {
  if (s.kind === 'pay') return Buffer.from(s.id).readUInt32BE(0) % of;
  if (s.kind === 'refund') return Number(s.index % BigInt(of));
  if (s.kind === 'member') return Number((BigInt(Buffer.from(s.id).readUInt32BE(0)) + s.member) % BigInt(of));
  if (s.kind === 'syndicateRefund') return Number((s.syndicate + s.member) % BigInt(of));
  return undefined;
};

export type StarfallRole = 'primary' | 'standby';

/** Whether a step is this keeper's to send straight away. */
export const isMine = (s: StarfallStep, role: StarfallRole, split: Split): boolean => {
  const share = shareOf(s, split.of);
  return share === undefined ? role === 'primary' : share === split.index;
};

// ------------------------------------------------------------------ keeper

/** The steps of a draw whose transactions the site's feed links to (`tx` in the feed). */
export type StarfallTxStep = 'open' | 'reveal' | 'value' | 'numbers' | 'finalise' | 'void';

export type StarfallKeeperOptions = EngineTiming & {
  chain: StarfallChain;
  schedule: Schedule;
  /** The organiser's seeds. Without them this keeper doesn't open or reveal draws. */
  seeds?: DrawSeeds;
  /** The settlement secret. Without it this keeper doesn't settle. */
  settlementSecret?: bigint;
  /** The contract's ticket functions (default Starfall v1's; Starfall v2's for a v2 deployment). */
  pure?: StarfallPure;
  /** Default primary. A standby sends the primary's steps only once they're overdue. */
  role?: StarfallRole;
  /**
   * This keeper's share of the payments and refunds. Default: all of them
   * for a primary ({ index: 0, of: 1 }), the second of two for a standby
   * ({ index: 1, of: 2 }). With two keepers, give the primary { index: 0, of: 2 }.
   */
  split?: Split;
  /** How long a step that isn't this keeper's must be due before it sends it (seconds). Default 300. */
  takeOverAfterSecs?: number;
  /** Payments and refunds sent in one pass at most, so urgent steps aren't kept waiting. Default 5. */
  paymentsPerPass?: number;
  marginSecs?: number;
  /**
   * Open a new draw when the last one closes (default true). A function is
   * asked every pass, so a running keeper can be told to wind down: it then
   * reveals the draw on sale without opening another, and carries on settling,
   * paying and refunding until nothing is left (see `woundDown`).
   */
  openNew?: boolean | (() => boolean);
  /**
   * Wind down with a final draw (default false): the next draw opens as the
   * final draw, selling for at least the contract's finalSales, and its jackpot
   * must be won. Asked every pass. Once it has given everything out the game
   * has ended. Without a rollover to give out, nothing more opens.
   */
  finalDraw?: boolean | (() => boolean);
  onView?: (view: StarfallView, nowSecs: number) => void;
  /** Called with the id of each draw step this keeper sends (the feed's `tx`). */
  onTx?: (draw: bigint, step: StarfallTxStep, txId: string) => void;
  /**
   * Starfall v3: whether the threshold network has answered requested draw `n`. Given, the keeper
   * plans a `fulfil` step for each requested draw and sends it once this says yes (the chain's
   * `fulfilDraw`); until then the step waits, and the draw goes void at its deadline as before.
   */
  networkAnswered?: (n: bigint) => Promise<boolean>;
  /** Step kinds to run in the background (see the v0 keeper). */
  background?: StarfallStep['kind'][];
  /** At most this many background proofs at once, and the gap between them (see the engine). */
  backgroundLimit?: number;
  backgroundGapMs?: number;
};

const silent = { info() {}, warn() {}, error() {} };

export class StarfallKeeper {
  private readonly engine: StepEngine<StarfallView, StarfallStep>;
  private readonly warned = new Set<string>();
  /** Decrypted tickets by draw, kept while the draw settles. */
  private readonly decrypted = new Map<bigint, TicketPreimage[]>();
  private readonly pure: StarfallPure;
  private readonly batchSize: bigint;
  private settleKeyOk = true;
  private readonly finalDraw: () => boolean;
  private readonly openNew: () => boolean;
  readonly role: StarfallRole;
  readonly split: Split;

  constructor(private readonly options: StarfallKeeperOptions) {
    this.pure = options.pure ?? Starfall.pureCircuits;
    this.batchSize = this.pure.batchSize();
    this.role = options.role ?? 'primary';
    this.split = options.split ?? (this.role === 'primary' ? { index: 0, of: 1 } : { index: 1, of: 2 });
    const { index, of } = this.split;
    if (!Number.isInteger(of) || of < 1 || !Number.isInteger(index) || index < 0 || index >= of) {
      throw new Error('split: index must be 0 to of-1');
    }
    const marginSecs = options.marginSecs ?? 30;
    const openNew = (): boolean => {
      const o = options.openNew ?? true;
      return typeof o === 'function' ? o() : o;
    };
    const finalDraw = (): boolean => {
      const f = options.finalDraw ?? false;
      return typeof f === 'function' ? f() : f;
    };
    this.finalDraw = finalDraw;
    this.openNew = openNew;
    this.engine = new StepEngine<StarfallView, StarfallStep>({
      ...options,
      read: () => Promise.all([options.chain.view(), options.chain.now()]),
      beforePlan: (view) => this.beforePlan(view),
      plan: (view, now) =>
        starfallSteps(view, now, {
          marginSecs,
          openNew: openNew(),
          final: finalDraw(),
          organise: options.seeds !== undefined,
          settle: options.settlementSecret !== undefined && this.settleKeyOk,
          fulfil: options.networkAnswered !== undefined,
        }),
      key: (step, view) => starfallStepKey(step, view.lastDraw),
      describe: (step) => describeStarfallStep(step, this.batchSize),
      run: (step, view, now) => this.run(step, view, now),
      mine: (step) => isMine(step, this.role, this.split),
      takeOverAfterMs: (options.takeOverAfterSecs ?? 300) * 1000,
      bulk: { kinds: ['pay', 'refund', 'member', 'syndicateRefund'], perPass: options.paymentsPerPass ?? 5 },
    });
  }

  private get logger() {
    return this.options.logger ?? silent;
  }

  /** Pass a sent step's transaction id on (when the chain gave one); a failing listener never stops the keeper. */
  private noteTx(draw: bigint, step: StarfallTxStep, txId: string | void): void {
    if (typeof txId !== 'string' || !txId) return;
    try {
      this.options.onTx?.(draw, step, txId);
    } catch (err) {
      this.logger.warn(`couldn't note draw ${draw}'s ${step} transaction: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private warnOnce(key: string, level: 'info' | 'warn' | 'error', msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger[level](msg);
  }

  tick(): Promise<TickReport> {
    return this.engine.tick();
  }

  status(): KeeperStatus {
    return this.engine.status();
  }

  inProgress(): string[] {
    return this.engine.inProgress();
  }

  start(): void {
    this.engine.start();
  }

  stop(): Promise<void> {
    return this.engine.stop();
  }

  settled(): Promise<void> {
    return this.engine.settled();
  }

  private async beforePlan(view: StarfallView): Promise<void> {
    if (view.oracleKeyChange) {
      const c = view.oracleKeyChange;
      this.warnOnce(
        `key change ${c.key.x}:${c.key.y}:${c.at}`,
        'warn',
        `an oracle key change is pending: it can take effect ${c.approved ? 'now (the current oracle approved it)' : `from ${new Date(Number(c.at) * 1000).toISOString()}`}; ` +
          'draws already open keep their key. If you did not propose this, the organiser secret may be compromised.',
      );
    }
    if (this.options.settlementSecret !== undefined) {
      const k = this.pure.settlementPublicKey(this.options.settlementSecret);
      this.settleKeyOk = k.x === view.settlementKey.x && k.y === view.settlementKey.y;
      if (!this.settleKeyOk) {
        this.warnOnce('settlement key', 'error', "the settlement secret given isn't this deployment's (its public key differs), so this keeper won't settle");
      }
    }
    const stopping = !this.openNew();
    const final = this.finalDraw();
    if (woundDown(view) && (stopping || final || view.ended)) {
      this.warnOnce(
        'wound down',
        'info',
        `wound down: no draw is open and nothing is left to settle, pay or refund (${view.draws.length} draw(s), the last ${view.lastDraw}` +
          `${view.ended ? '; the final draw gave out the rollover' : ''}). Nothing more will happen on this deployment: it is safe to switch to a new one.`,
      );
    } else if (final && !view.ended) {
      const f = finalUnderway(view);
      if (f) this.warnOnce(`final ${f.id}`, 'info', `winding down: draw ${f.id} is the final draw (its jackpot must be won); nothing opens after it`);
      else this.warnOnce('winding down', 'info', 'winding down: the next draw to open will be the final draw; its jackpot must be won');
    } else if (stopping) {
      this.warnOnce('stopping', 'info', 'not opening draws; finishing the draws in progress');
    }
    // Keep decrypted tickets only while their draw is still being settled.
    for (const id of this.decrypted.keys()) {
      const d = view.draws.find((x) => x.id === id);
      if (!d || d.status !== DrawStatus.drawn) this.decrypted.delete(id);
    }
  }

  private async ticketsOf(n: bigint, count: bigint): Promise<TicketPreimage[]> {
    const cached = this.decrypted.get(n);
    if (cached && BigInt(cached.length) === count) return cached;
    const stored = await this.options.chain.storedTickets(n);
    if (BigInt(stored.length) !== count) throw new Error(`draw ${n} shows ${count} tickets but ${stored.length} were read; the indexer may be catching up`);
    const tickets = decryptTickets(stored, n, this.options.settlementSecret!, this.options.chain.addressBytes, this.pure);
    this.decrypted.set(n, tickets);
    this.logger.info(`decrypted draw ${n}'s ${tickets.length} ticket(s)`);
    return tickets;
  }

  private async run(step: StarfallStep, view: StarfallView, now: number): Promise<boolean> {
    const { chain, schedule } = this.options;
    const nextClose = (final: boolean) => {
      const nowSecs = Math.floor(now);
      if (!final) {
        const close = schedule(now, Number(view.minSales));
        if (close - BigInt(nowSecs) > view.maxSales) {
          throw new Error(`the schedule's next close (${new Date(Number(close) * 1000).toISOString()}) is beyond the contract's longest sales period`);
        }
        return close;
      }
      // A final draw sells for at least finalSales: the schedule's first close
      // after that, or else the first hour after it.
      const min = Number(view.finalSales > view.minSales ? view.finalSales : view.minSales);
      const scheduled = schedule(now, min);
      const close = scheduled - BigInt(nowSecs) <= view.maxSales ? scheduled : BigInt(Math.ceil((nowSecs + min + OPENING_MARGIN_SECS) / 3600) * 3600);
      if (close - BigInt(nowSecs) > view.maxSales) throw new Error("the final draw's shortest sales period leaves no close time within the longest one");
      return close;
    };
    const keyReady = (): boolean => {
      // Starfall v3 has no oracle key: its draws are answered by the network.
      if (view.oracleKeyReady || this.options.networkAnswered) return true;
      this.warnOnce('no oracle key', 'error', 'the oracle has not accepted its key yet, so no draw can open');
      return false;
    };
    switch (step.kind) {
      case 'open': {
        if (!keyReady()) return false;
        const close = nextClose(step.final);
        const sealed = await this.options.seeds!.forDraw(view.lastDraw + 1n);
        this.noteTx(view.lastDraw + 1n, 'open', await chain.openDraw(close, sealed.commitment, step.final));
        this.logger.info(`opened ${step.final ? 'the final draw, ' : ''}draw ${view.lastDraw + 1n}, selling until ${new Date(Number(close) * 1000).toISOString()}`);
        return true;
      }
      case 'reveal': {
        const d = view.draws.find((x) => x.id === step.draw)!;
        const seed = await this.options.seeds!.find(d.seedCommitment, d.id);
        if (!seed) {
          this.warnOnce(
            `no seed ${step.draw}`,
            'error',
            `draw ${step.draw}'s seed doesn't come from this organiser secret, so it can't be revealed; it will be voided and refunded after ` +
              `${new Date(Number(d.revealDeadline) * 1000).toISOString()}, and a new draw opened`,
          );
          return false;
        }
        if (step.openNext && keyReady()) {
          const close = nextClose(step.final);
          const sealed = await this.options.seeds!.forDraw(view.lastDraw + 1n);
          const id = await chain.requestDraw(step.draw, seed, { salesClose: close, seedCommitment: sealed.commitment, final: step.final });
          this.noteTx(step.draw, 'reveal', id);
          this.noteTx(view.lastDraw + 1n, 'open', id); // the same transaction opens the next draw
          this.logger.info(`opened ${step.final ? 'the final draw, ' : ''}draw ${view.lastDraw + 1n}, selling until ${new Date(Number(close) * 1000).toISOString()}`);
        } else {
          this.noteTx(step.draw, 'reveal', await chain.requestDraw(step.draw, seed));
        }
        return true;
      }
      case 'fulfil': {
        if (!chain.fulfilDraw) throw new Error('this chain takes no value from a network');
        if (!(await this.options.networkAnswered!(step.draw))) return false; // the committee hasn't answered yet
        this.noteTx(step.draw, 'value', await chain.fulfilDraw(step.draw));
        this.logger.info(`took draw ${step.draw}'s value from the network`);
        return true;
      }
      case 'compute':
        this.noteTx(step.draw, 'numbers', await chain.computeNumbers(step.draw));
        return true;
      case 'settle': {
        const tickets = await this.ticketsOf(step.draw, step.of);
        await chain.settleBatch(step.draw, tickets);
        return true;
      }
      case 'finalise':
        this.noteTx(step.draw, 'finalise', await chain.finaliseDraw(step.draw));
        this.decrypted.delete(step.draw);
        return true;
      case 'pay':
        await chain.payEntitlement(step.id);
        return true;
      case 'void':
        this.noteTx(step.draw, 'void', await chain.voidDraw(step.draw));
        return true;
      case 'refund':
        await chain.refundTicket(step.draw, step.index);
        return true;
      case 'member':
        if (!chain.paySyndicateMember) throw new Error('this chain has no syndicates');
        await chain.paySyndicateMember(step.id, step.payee, step.member);
        return true;
      case 'syndicateRefund':
        if (!chain.refundSyndicate) throw new Error('this chain has no syndicates');
        await chain.refundSyndicate(step.syndicate, step.member);
        return true;
    }
  }
}
