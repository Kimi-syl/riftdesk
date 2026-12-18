import { describe, expect, it } from 'vitest';
import { LookAccumulator, accumulateLook } from './look';
import { MAX_REL_DELTA } from './protocol';

describe('LookAccumulator', () => {
  it('passes integer deltas through when sensitivity is 1', () => {
    const acc = new LookAccumulator();
    expect(acc.add(10, -4, 1)).toEqual({ dx: 10, dy: -4 });
    expect(acc.remainder).toEqual({ dx: 0, dy: 0 });
  });

  it('scales by sensitivity and truncates toward zero', () => {
    const acc = new LookAccumulator();
    expect(acc.add(10, -10, 0.5)).toEqual({ dx: 5, dy: -5 });
    expect(acc.add(3, 3, 0.5)).toEqual({ dx: 1, dy: 1 });
    expect(acc.remainder).toEqual({ dx: 0.5, dy: 0.5 });
  });

  it('accumulates fractional remainders across events (slow movement still counts)', () => {
    const acc = new LookAccumulator();
    const out: number[] = [];
    for (let i = 0; i < 10; i++) out.push(acc.add(1, 0, 0.25).dx);
    expect(out).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0, 0]);
    expect(acc.add(1, 0, 0.25).dx).toBe(0); // 0.5 remainder + 0.25
    expect(acc.add(1, 0, 0.25).dx).toBe(1); // 0.75 + 0.25 = 1
  });

  it('accumulates negative fractional deltas symmetrically', () => {
    const acc = new LookAccumulator();
    const out: number[] = [];
    for (let i = 0; i < 4; i++) out.push(acc.add(-1, 0, 0.25).dx);
    expect(out).toEqual([0, 0, 0, -1]);
  });

  it('clamps each axis to ±2048 and drops the overflow instead of banking it', () => {
    const acc = new LookAccumulator();
    const big = acc.add(5000, -5000, 1);
    expect(big).toEqual({ dx: MAX_REL_DELTA, dy: -MAX_REL_DELTA });
    // A single oversized raw delta (pointer-lock flick) must not keep replaying
    // ±2048 on later events.
    expect(acc.remainder).toEqual({ dx: 0, dy: 0 });
    expect(acc.add(0, 0, 1)).toEqual({ dx: 0, dy: 0 });
  });

  it('still keeps the fractional remainder of in-range deltas', () => {
    const acc = new LookAccumulator();
    expect(acc.add(2047.5, -2047.5, 1)).toEqual({ dx: 2047, dy: -2047 });
    expect(acc.remainder).toEqual({ dx: 0.5, dy: -0.5 });
  });

  it('reset() clears the remainder', () => {
    const acc = new LookAccumulator();
    acc.add(1, 1, 0.5);
    acc.reset();
    expect(acc.remainder).toEqual({ dx: 0, dy: 0 });
    expect(acc.add(1, 1, 0.5)).toEqual({ dx: 0, dy: 0 });
  });

  it('handles non-finite input without poisoning the accumulator', () => {
    const acc = new LookAccumulator();
    expect(acc.add(NaN, Infinity, 1)).toEqual({ dx: 0, dy: 0 });
    expect(acc.add(2, 2, NaN)).toEqual({ dx: 2, dy: 2 });
  });
});

describe('accumulateLook (one-shot helper)', () => {
  it('uses the provided remainder', () => {
    expect(accumulateLook({ dx: 0.5, dy: 0 }, 1, 0, 0.25)).toEqual({
      dx: 0,
      dy: 0,
      remainder: { dx: 0.75, dy: 0 },
    });
  });
});
