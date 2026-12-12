/**
 * The site feed (`lunardraw-feed/1`) for the Starfall settlement contract:
 * the format the Lunardraw site was designed around, with settlement
 * progress (`batches_done` of `batches`), the settlement deadline and refunds
 * of void draws. Unlike v0's feed it has no `contract` tag on the game, so
 * the site runs every check, the prize and rollover checks included.
 */
import { Starfall } from '@lunardraw/contract';
import type { FeedDraw } from './feed.js';
import { mustBeWonStatus, payeeAddress, type StarfallDrawView, type StarfallView } from './starfall.js';
import type { Purchase } from './purchase-log.js';
import type { StepRecord } from './step-times.js';

const { DrawStatus } = Starfall;

/** Starfall v2: a draw's numbers are 1..numbers and its Moonball 1..moonball (1: no Moonball). */
export type FeedFormat = { numbers: number; moonball: number };

export type StarfallFeedDraw = Omit<FeedDraw, 'status' | 'claim_deadline'> & {
  status: FeedDraw['status'] | 'settling';
  /** Starfall v2: the draw's format, its rung of the ladder and its prize table (the rung's shares, basis points). */
  format?: FeedFormat;
  rung?: number;
  allocation_bp?: number[];
  /** Starfall v2, a settled draw: the Treasury's share of its sales, the overflow sent to the Treasury, and the Treasury's top-up (STAR). */
  treasury_fee_star?: number;
  overflow_star?: number;
  refill_star?: number;
  /** Settlement batches in all (ceil(tickets / batch size, 22)) and proven so far. */
  batches?: number;
  batches_done?: number;
  /** After this the draw voids and refunds (numbers, then settlement). */
  settle_deadline?: string;
  /** Void draws: games refunded so far. A final draw: games whose share is paid so far. */
  refunded?: number;
  /** The final draw: its jackpot must be won (an unwon one falls to the next division with a winner). */
  final?: true;
  /** A settled draw whose jackpot had to be won (a final draw, or after must_be_won_after rollovers). */
  must_be_won?: true;
  /** A settled final draw: what each game sold gets of the money no division took (paid to its refund address). */
  final_share_star?: number;
  /** Tickets sold: entries, each a standard game, a System or a Pick (games_sold counts their games). */
  tickets?: number;
  /**
   * When each step happened, as the keeper saw it (its pass after the step
   * landed, so up to its poll interval late; `drawn_at` is exact). For the
   * site's "how long does a draw take" per step.
   */
  timeline?: { revealed_at?: string; answered_at?: string; drawn_at?: string; settled_at?: string; voided_at?: string };
  /**
   * The transactions of the draw's steps that this keeper sent (`open`,
   * `reveal`, `numbers`, `finalise`, `void`), by step: the site links its
   * record check to `numbers` and its settlement check to `finalise`.
   */
  tx?: Partial<Record<'open' | 'reveal' | 'value' | 'numbers' | 'finalise' | 'void', string>>;
  /**
   * Who bought: games per buyer, by the refund address its tickets name (a wallet's 32 bytes in
   * hex). Public on the chain; for the agent directory and the leaderboard.
   */
  buyers?: FeedBuyer[];
  /**
   * A settled draw's prizes by payee and division: a wallet's 32 bytes in hex, or
   * "syndicate:<n>" for a syndicate's pot (shared by its members). `star` is the payee's share.
   */
  payouts?: FeedPayout[];
};

export type FeedBuyer = { address: string; games: number };
export type FeedPayout = { address: string; division: number; games: number; star: number };

export type StarfallFeed = {
  schema: 'lunardraw-feed/1';
  network: string;
  generated_at: string;
  sample: false;
  contracts: { starfall: string };
  games: {
    starfall: {
      price_star: number;
      fee_star: number;
      /** Most tickets a draw may sell (the contract's maxTicketsPerDraw); absent for contracts without one. */
      max_tickets_per_draw?: number;
      /** Shortest sales period of a final draw, in seconds (the contract's finalSales). */
      final_sales_secs?: number;
      /** The final draw has given everything out: no draw will open again. */
      ended?: true;
      /** Jackpot rollovers in a row before a draw's jackpot must be won (0: never), and the rollovers so far. */
      must_be_won_after?: number;
      rollovers?: number;
      allocation_bp: number[];
      /** Starfall v2: the format ladder and the Treasury (absent on v1). */
      adaptive?: {
        rung: number;
        aim: number;
        target_draws: number;
        retarget_every: number;
        floor_star: number;
        ceiling_per_combination_star: number;
        treasury_per_game_star: number;
        treasury_contract: string;
        ladder: { numbers: number; moonball: number; odds: number; allocation_bp: number[] }[];
      };
      carry_star: number;
      open?: {
        num: number;
        /** Starfall v2: the draw's format, rung and prize table. */
        format?: FeedFormat;
        rung?: number;
        allocation_bp?: number[];
        sales_close: string;
        reveal_deadline?: string;
        seed_commitment: string;
        games_sold: number;
        tickets: number;
        final?: true;
        /** Its jackpot must be won ('yes'), or will be if the draws before it roll over ('possible'). */
        must_be_won?: 'yes' | 'possible';
        /** Who has bought so far (as a draw's `buyers`). */
        buyers?: FeedBuyer[];
      };
      /** Recent purchases, newest first, as the keeper saw them (PurchaseLog): draw, games, tickets and, where the chain records it, the buying wallet. */
      purchases?: Purchase[];
      draws: StarfallFeedDraw[];
    };
  };
};

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
const iso = (secs: bigint): string => new Date(Number(secs) * 1000).toISOString();
const star = (v: bigint): number => Number(v);
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** The feed's status for a draw, given the chain time. */
export const starfallFeedStatus = (d: StarfallDrawView, nowSecs: number): StarfallFeedDraw['status'] => {
  switch (d.status) {
    case DrawStatus.open:
      return BigInt(Math.floor(nowSecs)) >= d.salesClose ? 'closed' : 'open';
    case DrawStatus.requested:
    case DrawStatus.fulfilled:
      return 'requested';
    case DrawStatus.drawn:
      return d.settled > 0n ? 'settling' : 'drawn';
    case DrawStatus.settled:
      return 'settled';
    default:
      return 'void';
  }
};

/** Build the feed from a view of the Starfall contract at chain time `nowSecs`. */
export const buildStarfallFeed = (
  view: StarfallView,
  opts: { network: string; contract: string; nowSecs: number; generatedAt?: Date; steps?: (id: bigint) => StepRecord | undefined; purchases?: Purchase[] },
): StarfallFeed => {
  const batch = Starfall.pureCircuits.batchSize();
  const draws = [...view.draws].sort((a, b) => (a.id > b.id ? -1 : a.id < b.id ? 1 : 0));
  // A settled draw's carry out is what the next settled draw carried in (void
  // draws pass it on), or the current carry for the latest one.
  const settled = draws.filter((d) => d.status === DrawStatus.settled);
  const carryOut = new Map<bigint, bigint>();
  settled.forEach((d, i) => carryOut.set(d.id, i === 0 ? view.carry : settled[i - 1].carried));

  const ad = view.adaptive;
  // Starfall v2: a draw's numbers, Moonball range, rung and prize table (its rung's shares).
  const formatOf = (d: StarfallDrawView) =>
    d.format
      ? {
          format: { numbers: d.format.range, moonball: d.format.moonballs },
          ...(d.rung !== undefined && ad?.ladder[d.rung] ? { rung: d.rung, allocation_bp: [...ad.ladder[d.rung].shares] } : {}),
        }
      : {};

  const buyersOf = (d: StarfallDrawView): { buyers?: FeedBuyer[] } =>
    d.buyers && d.buyers.length ? { buyers: d.buyers.map((b) => ({ address: b.address, games: Number(b.games) })) } : {};
  // a settled draw's prizes, by payee and division (each payee's share of each winning ticket's prize)
  const payoutsOf = (d: StarfallDrawView): FeedPayout[] => {
    const by = new Map<string, { address: string; division: number; games: number; star: bigint }>();
    for (const e of view.entitlements) {
      if (e.drawId !== d.id || !e.payees) continue;
      for (const p of e.payees) {
        if (p.share === 0n) continue;
        const address = payeeAddress(p);
        e.games.forEach((g, i) => {
          if (g === 0n) return;
          const k = `${address}:${i}`;
          const row = by.get(k) ?? { address, division: i + 1, games: 0, star: 0n };
          row.games += Number(g);
          row.star += (g * (d.prizes[i] ?? 0n) * p.share) / 10_000n;
          by.set(k, row);
        });
      }
    }
    return [...by.values()].map((r) => ({ ...r, star: star(r.star) }));
  };

  const toFeed = (d: StarfallDrawView): StarfallFeedDraw => {
    const out: StarfallFeedDraw = {
      num: Number(d.id),
      ...formatOf(d),
      status: starfallFeedStatus(d, opts.nowSecs),
      sales_close: iso(d.salesClose),
      seed_commitment: hex(d.seedCommitment),
      games_sold: Number(d.games),
      tickets: Number(d.tickets),
      reveal_deadline: iso(d.revealDeadline),
      draw_deadline: iso(d.drawDeadline),
    };
    if (!isZero(d.seed)) out.seed = hex(d.seed);
    if (!isZero(d.output)) out.vrf_output = hex(d.output);
    if (d.status === DrawStatus.fulfilled || d.status === DrawStatus.drawn) out.settle_deadline = iso(d.settleDeadline);
    if (d.status === DrawStatus.drawn || d.status === DrawStatus.settled) {
      out.numbers = d.numbers;
      out.moonball = d.moonball;
      // computeNumbers sets the settlement deadline settleWindow after its clock.
      out.drawn_at = iso(d.settleDeadline - view.settleWindow);
      out.batches = Number(ceilDiv(d.tickets, batch));
      out.batches_done = d.settled >= d.tickets ? out.batches : Number(d.settled / batch);
      out.winners = d.winners.map(Number);
    }
    if (d.status === DrawStatus.settled) {
      out.carried_in_star = star(d.carried);
      out.prizes_star = d.prizes.map(star);
      out.carry_out_star = star(carryOut.get(d.id) ?? 0n);
      if (d.treasuryFee !== undefined) {
        out.treasury_fee_star = star(d.treasuryFee);
        out.overflow_star = star(d.overflow ?? 0n);
        out.refill_star = star(d.refill ?? 0n);
      }
    }
    if (d.final) out.final = true;
    if (d.status === DrawStatus.settled && d.mustBeWon) out.must_be_won = true;
    if (d.status === DrawStatus.voided) out.refunded = Number(d.refundedGames);
    if (d.status === DrawStatus.settled && d.finalShare > 0n) {
      out.final_share_star = star(d.finalShare);
      out.refunded = Number(d.refundedGames);
    }
    const t = opts.steps?.(d.id);
    if (t) {
      const at = (s: number | undefined) => (s === undefined ? undefined : iso(BigInt(s)));
      const timeline = { revealed_at: at(t.revealed), answered_at: at(t.answered), drawn_at: at(t.drawn), settled_at: at(t.settled), voided_at: at(t.voided) };
      const seen = Object.entries(timeline).filter(([, v]) => v !== undefined);
      if (seen.length) out.timeline = Object.fromEntries(seen); // a draw known only from the backfill has ids but no times
      if (t.tx && Object.keys(t.tx).length) out.tx = { ...t.tx };
    }
    Object.assign(out, buyersOf(d));
    if (d.status === DrawStatus.settled) {
      const payouts = payoutsOf(d);
      if (payouts.length) out.payouts = payouts;
    }
    return out;
  };

  // As in v0's feed (which the site is tested against): the newest open draw
  // is `open`, even once its sales have closed and until its seed is revealed.
  const selling = draws.find((d) => d.status === DrawStatus.open);
  return {
    schema: 'lunardraw-feed/1',
    network: opts.network,
    generated_at: (opts.generatedAt ?? new Date()).toISOString(),
    sample: false,
    contracts: { starfall: opts.contract },
    games: {
      starfall: {
        price_star: star(view.ticketPrice),
        fee_star: star(view.feePerGame),
        ...(view.maxTicketsPerDraw !== undefined ? { max_tickets_per_draw: Number(view.maxTicketsPerDraw) } : {}),
        ...(view.finalSales !== undefined ? { final_sales_secs: Number(view.finalSales) } : {}),
        ...(view.ended ? { ended: true as const } : {}),
        ...(view.mustBeWonAfter !== undefined ? { must_be_won_after: Number(view.mustBeWonAfter), rollovers: Number(view.rollovers) } : {}),
        // v2: the prize table of the draw on sale (or of the rung the next draw opens on); each draw carries its own
        allocation_bp: ad ? [...(ad.ladder[selling?.rung ?? ad.rung]?.shares ?? Starfall.POWERBALL_SHARES_BP)] : [...Starfall.POWERBALL_SHARES_BP],
        ...(ad
          ? {
              adaptive: {
                rung: ad.rung,
                aim: ad.aim,
                target_draws: ad.targetDraws,
                retarget_every: ad.retargetEvery,
                floor_star: star(ad.floor),
                ceiling_per_combination_star: star(ad.ceilingPerCombination),
                treasury_per_game_star: star(ad.treasuryPerGame),
                treasury_contract: ad.treasury,
                ladder: ad.ladder.map((g) => ({ numbers: g.numbers, moonball: g.moonball, odds: Number(g.odds), allocation_bp: [...g.shares] })),
              },
            }
          : {}),
        carry_star: star(view.carry),
        open: selling
          ? {
              num: Number(selling.id),
              ...formatOf(selling),
              sales_close: iso(selling.salesClose),
              // the keeper must reveal by then or the draw voids (for the monitor's alert)
              reveal_deadline: iso(selling.revealDeadline),
              seed_commitment: hex(selling.seedCommitment),
              games_sold: Number(selling.games),
              tickets: Number(selling.tickets),
              ...(selling.final ? { final: true as const } : {}),
              ...buyersOf(selling),
              ...(() => {
                const m = mustBeWonStatus(view, selling.id);
                return m === 'no' ? {} : { must_be_won: m };
              })(),
            }
          : undefined,
        ...(opts.purchases ? { purchases: opts.purchases } : {}),
        draws: draws.filter((d) => d !== selling).map(toFeed),
      },
    },
  };
};
