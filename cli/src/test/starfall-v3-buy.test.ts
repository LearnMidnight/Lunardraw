/**
 * Buying a Starfall v3 ticket without a chain: which draw is on sale, the games, and the ticket.
 */
import { describe, expect, it } from 'vitest';
import type { StarfallView } from '@lunardraw/keeper';
import { checkGame, drawOnSale, dustText, gamesFor, noDrawReason, V3_BUY_DUST_SPECKS, V3_SALES_MARGIN_SECS, v3TicketOf } from '../starfall-v3-buy.js';

const NOW = 1_765_700_000;
const viewOf = (draws: { id: bigint; status: number; salesClose: bigint }[]) => ({ draws }) as unknown as StarfallView;
const F = { range: 20, moonballs: 1 };

describe('the draw a v3 ticket goes into', () => {
  it('is the one on sale with time left to prove and land the purchase', () => {
    const v = viewOf([
      { id: 5n, status: 3, salesClose: BigInt(NOW - 100) },
      { id: 6n, status: 0, salesClose: BigInt(NOW + 3600) },
    ]);
    expect(drawOnSale(v, NOW)?.id).toBe(6n);
  });

  it('is none when sales close too soon, or nothing is on sale, and says why', () => {
    const soon = viewOf([{ id: 6n, status: 0, salesClose: BigInt(NOW + V3_SALES_MARGIN_SECS - 1) }]);
    expect(drawOnSale(soon, NOW)).toBeUndefined();
    expect(noDrawReason(soon, NOW)).toMatch(/too close/);
    const none = viewOf([{ id: 6n, status: 1, salesClose: BigInt(NOW - 10) }]);
    expect(drawOnSale(none, NOW)).toBeUndefined();
    expect(noDrawReason(none, NOW)).toMatch(/no draw is on sale/);
  });
});

describe('the games on a v3 ticket', () => {
  it('are QuickPicks in the draw\'s format by default: 7 different numbers in range, sorted', () => {
    const games = gamesFor({ games: 3 }, F);
    expect(games).toHaveLength(3);
    for (const g of games) {
      expect(new Set(g.numbers).size).toBe(7);
      expect(g.numbers.every((n) => n >= 1 && n <= 20)).toBe(true);
      expect([...g.numbers].sort((a, b) => a - b)).toEqual(g.numbers);
      expect(g.moonball).toBe(1);
    }
    expect(gamesFor({}, F)).toHaveLength(1);
  });

  it('can be given as text, sorted and checked against the draw\'s format', () => {
    expect(gamesFor({ lines: '19,2,4,8,10,14,16; 1,3,5,9,11,16,19+1' }, F)).toEqual([
      { numbers: [2, 4, 8, 10, 14, 16, 19], moonball: 1 },
      { numbers: [1, 3, 5, 9, 11, 16, 19], moonball: 1 },
    ]);
    expect(() => gamesFor({ lines: '2,4,8,10,14,16,21' }, F)).toThrow(/1 to 20/);
    expect(() => gamesFor({ lines: '2,2,8,10,14,16,19' }, F)).toThrow(/different/);
    expect(() => gamesFor({ lines: '2,4,8,10,14,16,19+3' }, F)).toThrow(/no Moonball choice/);
    expect(checkGame({ numbers: [1, 2, 3, 4, 5, 6, 7], moonball: 12 }, { range: 35, moonballs: 20 }).moonball).toBe(12);
    expect(() => gamesFor({ games: 13 }, F)).toThrow(/1 to 12/);
    expect(() => gamesFor({ lines: Array(13).fill('1,2,3,4,5,6,7').join(';') }, F)).toThrow(/1 to 12/);
  });
});

describe('a v3 ticket', () => {
  it('holds the games in that draw, every prize paid to the buyer', () => {
    const me = new Uint8Array(32).map((_, i) => i + 1);
    const games = [{ numbers: [2, 4, 8, 10, 14, 16, 19], moonball: 1 }, { numbers: [1, 3, 5, 9, 11, 16, 19], moonball: 1 }];
    const t = v3TicketOf(7n, games, me) as unknown as { drawId: bigint; payees: { share: bigint }[]; entry: { numbers: bigint[] }; lines: { numbers: bigint[] }[] };
    expect(t.drawId).toBe(7n);
    expect(t.payees.map((p) => p.share)).toEqual([10000n, 0n, 0n]);
    expect(t.entry.numbers.slice(0, 7)).toEqual([2n, 4n, 8n, 10n, 14n, 16n, 19n]);
    expect(t.lines[0]!.numbers.slice(0, 7)).toEqual([1n, 3n, 5n, 9n, 11n, 16n, 19n]);
  });
});

describe('the DUST a purchase waits for', () => {
  it('is 2 DUST (a fee is about 1), said in DUST', () => {
    expect(V3_BUY_DUST_SPECKS).toBe(2_000_000_000_000_000n);
    expect(dustText(V3_BUY_DUST_SPECKS)).toBe('2 DUST');
    expect(dustText(1_234_567_000_000_000n)).toBe('1.235 DUST');
    expect(dustText(0n)).toBe('0 DUST');
  });
});
