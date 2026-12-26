/**
 * Trackpad-style gestures for touch pointers on the remote screen ("Touchpad" mode).
 *
 * - One finger drag: relative cursor movement (the caller scales CSS px to remote pixels).
 * - One finger tap: left click at the current cursor position (no jump).
 * - One finger hold: left button down; moving then drags, lifting releases.
 * - Two fingers: vertical scroll -> mouse wheel (scrollStepPx per 120-unit notch).
 *
 * Direct-touch mode does not use this class: it maps touches straight to absolute cursor
 * positions (move, then click/drag at the touched point) in Session.
 */

export type TouchpadButton = 'left' | 'right';

export interface TouchpadCallbacks {
  /** Relative cursor movement in CSS pixels since the last event. */
  onMoveRelative(dxCss: number, dyCss: number): void;
  /** Mouse-wheel delta in Windows wheel units (120 per notch; positive = scroll up). */
  onWheel(deltaY: number): void;
  /** Press or release a mouse button for the given unique source. */
  onButton(button: TouchpadButton, down: boolean, source: string): void;
}

export interface TouchpadOptions {
  /** How long a still finger must rest before it becomes a held left button (default 420 ms). */
  holdMs?: number;
  /** Movement in CSS pixels before a touch counts as a drag instead of a tap (default 6). */
  tapSlop?: number;
  /** Vertical CSS-pixel movement of two fingers per 120-unit wheel notch (default 44). */
  scrollStepPx?: number;
}

interface Finger {
  id: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  held: boolean;
  source: string;
}

export class TouchpadGesture {
  private fingers: Finger[] = [];
  private mode: 'idle' | 'single' | 'multi' = 'idle';
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private scrollAccum = 0;
  private scrollMidY = 0;
  private multiMoved = false;

  private readonly holdMs: number;
  private readonly tapSlop: number;
  private readonly scrollStepPx: number;

  constructor(
    private readonly cb: TouchpadCallbacks,
    opts: TouchpadOptions = {},
  ) {
    this.holdMs = opts.holdMs ?? 420;
    this.tapSlop = opts.tapSlop ?? 6;
    this.scrollStepPx = opts.scrollStepPx ?? 44;
  }

  /** True while at least one finger is tracked. */
  get active(): boolean {
    return this.mode !== 'idle';
  }

  down(id: number, x: number, y: number): void {
    if (this.mode === 'idle') {
      this.fingers = [
        { id, startX: x, startY: y, lastX: x, lastY: y, moved: false, held: false, source: `tp:${id}` },
      ];
      this.mode = 'single';
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        if (this.mode === 'single' && this.fingers.length === 1 && !this.fingers[0].moved) {
          this.fingers[0].held = true;
          this.cb.onButton('left', true, this.fingers[0].source);
        }
      }, this.holdMs);
      return;
    }

    if (this.mode === 'single' && this.fingers.length === 1) {
      // Second finger: become a two-finger scroll; cancel any single-finger tap/hold.
      this.clearHoldTimer();
      const first = this.fingers[0];
      if (first.held) {
        first.held = false;
        this.cb.onButton('left', false, first.source);
      }
      this.fingers.push({ id, startX: x, startY: y, lastX: x, lastY: y, moved: true, held: false, source: `tp:${id}` });
      this.mode = 'multi';
      this.multiMoved = false;
      this.scrollAccum = 0;
      this.scrollMidY = (first.lastY + y) / 2;
    }
    // Third and further fingers are ignored until all fingers lift.
  }

  move(id: number, x: number, y: number): void {
    const finger = this.fingers.find((f) => f.id === id);
    if (!finger) return;

    if (this.mode === 'single') {
      if (!finger.moved) {
        if (Math.hypot(x - finger.startX, y - finger.startY) <= this.tapSlop) return;
        finger.moved = true;
        this.clearHoldTimer();
        // Send the whole movement since touch-down, then continue incrementally.
        const dx = x - finger.startX;
        const dy = y - finger.startY;
        finger.lastX = x;
        finger.lastY = y;
        this.cb.onMoveRelative(dx, dy);
        return;
      }
      const dx = x - finger.lastX;
      const dy = y - finger.lastY;
      finger.lastX = x;
      finger.lastY = y;
      if (dx !== 0 || dy !== 0) this.cb.onMoveRelative(dx, dy);
      return;
    }

    if (this.mode === 'multi' && this.fingers.length === 2) {
      finger.lastX = x;
      finger.lastY = y;
      if (!this.multiMoved) {
        const movedEnough = this.fingers.some(
          (f) => Math.hypot(f.lastX - f.startX, f.lastY - f.startY) > this.tapSlop,
        );
        if (!movedEnough) return;
        this.multiMoved = true;
      }
      const other = this.fingers[0] === finger ? this.fingers[1] : this.fingers[0];
      const midY = (finger.lastY + other.lastY) / 2;
      const delta = midY - this.scrollMidY;
      this.scrollMidY = midY;
      this.addScroll(delta);
    }
  }

  up(id: number, cancelled = false): void {
    const finger = this.fingers.find((f) => f.id === id);
    if (!finger) return;

    if (this.mode === 'single') {
      this.clearHoldTimer();
      if (finger.held) {
        finger.held = false;
        this.cb.onButton('left', false, finger.source);
      } else if (!cancelled && !finger.moved) {
        // Tap = click where the cursor already is; do not move it.
        this.cb.onButton('left', true, finger.source);
        this.cb.onButton('left', false, finger.source);
      }
      this.reset();
      return;
    }

    if (this.mode === 'multi') {
      this.fingers = this.fingers.filter((f) => f.id !== id);
      if (this.fingers.length === 0) {
        this.reset();
        return;
      }
      // One finger of a two-finger gesture remains: ignore it until it lifts too.
      this.fingers[0].moved = true;
    }
  }

  /** Abort the current gesture (pointercancel, reconnect, safety release, mode switch). */
  cancel(): void {
    this.clearHoldTimer();
    for (const finger of this.fingers) {
      if (finger.held) {
        finger.held = false;
        this.cb.onButton('left', false, finger.source);
      }
    }
    this.reset();
  }

  private reset(): void {
    this.clearHoldTimer();
    this.fingers = [];
    this.mode = 'idle';
    this.scrollAccum = 0;
    this.scrollMidY = 0;
    this.multiMoved = false;
  }

  private clearHoldTimer(): void {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private addScroll(deltaCss: number): void {
    if (!Number.isFinite(deltaCss) || deltaCss === 0) return;
    this.scrollAccum += deltaCss;
    const units = this.scrollAccum / this.scrollStepPx;
    const whole = units > 0 ? Math.floor(units) : Math.ceil(units);
    if (whole === 0) return;
    this.scrollAccum -= whole * this.scrollStepPx;
    const delta = Math.max(-1200, Math.min(1200, whole * 120));
    if (delta !== 0) this.cb.onWheel(delta);
  }
}
