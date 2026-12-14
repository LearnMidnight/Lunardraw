/**
 * Buying a Starfall v3 ticket from the command line (`./lunardraw starfall-v3 buy`): which draw is
 * on sale, the games (QuickPicks, or sets given as text, checked against the draw's own format),
 * and the ticket paid to the buyer's wallet. Pure, so it is checked without a chain; the command
 * itself is in starfall-v3-commands.ts. v3's game is v2's with the oracle replaced, so a ticket is
 * v2's (ticketOf).
 */
import type { StarfallView } from '@lunardraw/keeper';
import { parseV2Lines } from './starfall-v2-agent.js';
import { payeeOf, quickPickIn, ticketOf } from './starfall-v2-player.js';

/** DUST, in specks, a purchase waits for: its fee is about 1 DUST, so 2 leaves room. */
export const V3_BUY_DUST_SPECKS = 2n * 10n ** 15n;

/** DUST in specks, as text ("1.234 DUST"). */
export const dustText = (specks: bigint) => `${(Number(specks) / 1e15).toLocaleString('en', { maximumFractionDigits: 3 })} DUST`;

/** A purchase must land well before sales close: proving it takes a minute or two, and the clock can lag. */
export const V3_SALES_MARGIN_SECS = 600;

export type V3Format = { range: number; moonballs: number };
export type V3Game = { numbers: number[]; moonball: number };

/** The draw on sale with at least `marginSecs` of sales left, or undefined. */
export const drawOnSale = (view: StarfallView, nowSecs: number, marginSecs = V3_SALES_MARGIN_SECS) => {
  const now = BigInt(Math.floor(nowSecs));
  return view.draws.find((d) => d.status === 0 && d.salesClose > now + BigInt(marginSecs));
};

/** Why no draw can be bought into, in words. */
export const noDrawReason = (view: StarfallView, nowSecs: number, marginSecs = V3_SALES_MARGIN_SECS): string => {
  const now = BigInt(Math.floor(nowSecs));
  const open = view.draws.find((d) => d.status === 0);
  if (!open) return 'no draw is on sale right now (the keeper opens the next one when the last is revealed)';
  if (open.salesClose <= now) return `draw ${open.id}'s sales have closed`;
  return `draw ${open.id}'s sales close in ${Number(open.salesClose - now)} s, too close to buy safely (at least ${marginSecs} s are needed): wait for the next draw`;
};

/** A set given as text, checked against the draw's format: 7 different numbers from 1 to the range, and a Moonball. */
export const checkGame = (g: V3Game, f: V3Format): V3Game => {
  const numbers = [...g.numbers].sort((a, b) => a - b);
  if (numbers.length !== 7 || new Set(numbers).size !== 7) throw new Error(`a game is 7 different numbers: ${g.numbers.join(',')}`);
  if (numbers.some((n) => !Number.isInteger(n) || n < 1 || n > f.range)) throw new Error(`this draw's numbers are 1 to ${f.range}: ${g.numbers.join(',')}`);
  const top = Math.max(1, f.moonballs);
  if (!Number.isInteger(g.moonball) || g.moonball < 1 || g.moonball > top) {
    throw new Error(top === 1 ? `this draw has no Moonball choice: leave it off, or +1 (not +${g.moonball})` : `this draw's Moonball is 1 to ${top} (not ${g.moonball})`);
  }
  return { numbers, moonball: g.moonball };
};

/** The games to buy: `lines` as text ("2,4,8,10,14,16,19; 1,3,5,9,11,16,19+1"), or `games` QuickPicks. 1 to 12. */
export const gamesFor = (o: { games?: number; lines?: string }, f: V3Format, pick?: (n: number) => number): V3Game[] => {
  if (o.lines !== undefined) {
    const games = parseV2Lines(o.lines).map((g) => checkGame(g, f));
    if (games.length < 1 || games.length > 12) throw new Error(`a ticket holds 1 to 12 games, not ${games.length}`);
    return games;
  }
  const n = o.games ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error('--games takes 1 to 12');
  return Array.from({ length: n }, () => quickPickIn(f, pick));
};

const NO_PAYEE = { lo: 0n, hi: 0n, share: 0n };

/** The ticket: the games in one draw, every prize paid to the buyer's wallet. */
export const v3TicketOf = (drawId: bigint, games: V3Game[], buyer: Uint8Array) => ticketOf(drawId, games, [payeeOf(buyer), NO_PAYEE, NO_PAYEE]);
