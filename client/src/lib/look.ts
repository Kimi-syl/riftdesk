/**
 * Relative look accumulator. Pointer-lock deltas and look-pad deltas both pass
 * through here: the raw delta is scaled by sensitivity, the integer part is
 * sent (clamped to the protocol limit ±2048) and the fractional remainder is
 * kept for the next event so slow movements still add up. Overflow past the
 * per-message clamp is dropped instead of banked — a single huge raw delta
 * (e.g. a pointer-lock flick) must not keep replaying ±2048 for many events.
 */

import { MAX_REL_DELTA } from './protocol';

export interface LookDelta {
  dx: number;
  dy: number;
}

function splitAxis(total: number): { send: number; rest: number } {
  if (!Number.isFinite(total)) return { send: 0, rest: 0 };
  if (total > MAX_REL_DELTA) return { send: MAX_REL_DELTA, rest: 0 };
  if (total < -MAX_REL_DELTA) return { send: -MAX_REL_DELTA, rest: 0 };
  const send = Math.trunc(total);
  // Normalize -0 (from truncating tiny negatives) so the wire never carries -0.
  return { send: send === 0 ? 0 : send, rest: total - send };
}

export class LookAccumulator {
  private remX = 0;
  private remY = 0;

  /** Add a raw delta, scaled by sensitivity; returns integer deltas to send. */
  add(rawDx: number, rawDy: number, sensitivity: number): LookDelta {
    const s = Number.isFinite(sensitivity) ? sensitivity : 1;
    const x = this.remX + (Number.isFinite(rawDx) ? rawDx : 0) * s;
    const y = this.remY + (Number.isFinite(rawDy) ? rawDy : 0) * s;
    const sx = splitAxis(x);
    const sy = splitAxis(y);
    this.remX = sx.rest;
    this.remY = sy.rest;
    return { dx: sx.send, dy: sy.send };
  }

  /** Current fractional remainder (for tests/diagnostics). */
  get remainder(): LookDelta {
    return { dx: this.remX, dy: this.remY };
  }

  reset(): void {
    this.remX = 0;
    this.remY = 0;
  }
}

/** One-shot helper for tests and simple call sites. */
export function accumulateLook(
  remainder: LookDelta,
  rawDx: number,
  rawDy: number,
  sensitivity: number,
): { dx: number; dy: number; remainder: LookDelta } {
  const x = remainder.dx + rawDx * sensitivity;
  const y = remainder.dy + rawDy * sensitivity;
  const sx = splitAxis(x);
  const sy = splitAxis(y);
  return { dx: sx.send, dy: sy.send, remainder: { dx: sx.rest, dy: sy.rest } };
}
