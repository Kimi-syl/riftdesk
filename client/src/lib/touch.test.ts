import { afterEach, describe, expect, it, vi } from 'vitest';
import { TouchpadGesture, type TouchpadButton } from './touch';

interface Recorder {
  moves: Array<{ dx: number; dy: number }>;
  wheels: number[];
  buttons: Array<{ button: TouchpadButton; down: boolean; source: string }>;
}

function setup(opts: { holdMs?: number; tapSlop?: number; scrollStepPx?: number } = {}) {
  const rec: Recorder = { moves: [], wheels: [], buttons: [] };
  const gesture = new TouchpadGesture(
    {
      onMoveRelative: (dx, dy) => rec.moves.push({ dx, dy }),
      onWheel: (deltaY) => rec.wheels.push(deltaY),
      onButton: (button, down, source) => rec.buttons.push({ button, down, source }),
    },
    opts,
  );
  return { gesture, rec };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('TouchpadGesture', () => {
  it('tap clicks at the current cursor without moving it', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ holdMs: 400 });
    gesture.down(1, 100, 100);
    // A tiny jitter under the slop stays a tap.
    gesture.move(1, 102, 101);
    gesture.up(1);
    expect(rec.moves).toEqual([]);
    expect(rec.buttons).toEqual([
      { button: 'left', down: true, source: 'tp:1' },
      { button: 'left', down: false, source: 'tp:1' },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drag moves relative to the cursor (not absolute) and never clicks', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ tapSlop: 6 });
    gesture.down(7, 100, 100);
    gesture.move(7, 110, 104); // past the slop: emits the whole delta since touch-down
    gesture.move(7, 130, 120);
    gesture.up(7);
    expect(rec.moves).toEqual([
      { dx: 10, dy: 4 },
      { dx: 20, dy: 16 },
    ]);
    expect(rec.buttons).toEqual([]);
  });

  it('touch and hold presses the left button; moving drags and lifting releases', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ holdMs: 420 });
    gesture.down(1, 50, 50);
    vi.advanceTimersByTime(420);
    expect(rec.buttons).toEqual([{ button: 'left', down: true, source: 'tp:1' }]);
    gesture.move(1, 70, 65);
    gesture.up(1);
    expect(rec.moves).toEqual([{ dx: 20, dy: 15 }]);
    expect(rec.buttons).toEqual([
      { button: 'left', down: true, source: 'tp:1' },
      { button: 'left', down: false, source: 'tp:1' },
    ]);
  });

  it('moving before the hold delay cancels the hold and does not click', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ holdMs: 300 });
    gesture.down(1, 0, 0);
    vi.advanceTimersByTime(200);
    gesture.move(1, 30, 0);
    vi.advanceTimersByTime(1000);
    gesture.up(1);
    expect(rec.moves).toEqual([{ dx: 30, dy: 0 }]);
    expect(rec.buttons).toEqual([]);
  });

  it('two fingers scroll with the mouse wheel in 120-unit notches', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ scrollStepPx: 44 });
    gesture.down(1, 100, 100);
    gesture.down(2, 160, 100);
    // Move both fingers down 22px: midpoint moves 22px (< one notch).
    gesture.move(1, 100, 122);
    gesture.move(2, 160, 122);
    expect(rec.wheels).toEqual([]);
    // Another 22px: midpoint +44 → one wheel notch (drag down = scroll up = positive delta).
    gesture.move(1, 100, 144);
    gesture.move(2, 160, 144);
    expect(rec.wheels).toEqual([120]);
    // Swipe up 88px → two negative notches.
    gesture.move(1, 100, 100);
    gesture.move(2, 160, 100);
    gesture.move(1, 100, 56);
    gesture.move(2, 160, 56);
    expect(rec.wheels).toEqual([120, -120, -120]);
    expect(rec.buttons).toEqual([]);
    gesture.up(1);
    gesture.up(2);
  });

  it('a second finger cancels a pending hold and a held button', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ holdMs: 300 });
    gesture.down(1, 10, 10);
    gesture.move(1, 40, 10); // drag so the hold is no longer pending
    gesture.down(2, 60, 10);
    vi.advanceTimersByTime(1000);
    expect(rec.buttons).toEqual([]);
    gesture.up(1);
    gesture.up(2);
    expect(rec.buttons).toEqual([]);
  });

  it('cancel releases a held left button and resets the gesture', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup({ holdMs: 200 });
    gesture.down(1, 0, 0);
    vi.advanceTimersByTime(200);
    gesture.cancel();
    expect(rec.buttons).toEqual([
      { button: 'left', down: true, source: 'tp:1' },
      { button: 'left', down: false, source: 'tp:1' },
    ]);
    expect(gesture.active).toBe(false);
  });

  it('ignores a third finger and ends cleanly when all fingers lift', () => {
    vi.useFakeTimers();
    const { gesture, rec } = setup();
    gesture.down(1, 0, 0);
    gesture.down(2, 50, 0);
    gesture.down(3, 100, 0);
    gesture.move(1, 0, 60);
    gesture.move(2, 50, 60);
    gesture.up(3);
    gesture.up(1);
    gesture.up(2);
    expect(gesture.active).toBe(false);
    expect(rec.wheels.length).toBeGreaterThan(0);
    expect(rec.buttons).toEqual([]);
  });
});
