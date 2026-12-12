/**
 * Starfall v3's keeper side without a chain: the time stamp and answering time a draw's request
 * carries (the network contract checks both), and the keeper's view of a v3 ledger, which has no
 * oracle key.
 */
import { describe, expect, it } from 'vitest';
import { requestStamp } from '../starfall-v3.js';

describe('a Starfall v3 request', () => {
  const t = { slack: 600n, answerSecs: 6_000n };

  it('is stamped a lead ahead of the clock, inside the network\'s slack', () => {
    const { now } = requestStamp(1_000_000_000_000, 240, t);
    expect(now).toBe(1_000_000_240n);
    expect(() => requestStamp(1_000_000_000_000, 600, t)).toThrow(/slack/);
  });

  it('names the answering time its deadline falls in, as the network checks: bucket x answer <= stamp + answer < (bucket + 1) x answer', () => {
    for (const ms of [1_765_584_000_000, 1_765_589_999_000, 1_765_590_000_000, 1_765_600_123_456]) {
      const { now, bucket } = requestStamp(ms, 240, t);
      const deadline = now + t.answerSecs;
      expect(bucket * t.answerSecs <= deadline).toBe(true);
      expect(deadline < (bucket + 1n) * t.answerSecs).toBe(true);
    }
  });
});
