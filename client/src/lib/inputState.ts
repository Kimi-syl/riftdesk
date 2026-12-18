/**
 * Input state manager — the single source of truth for locally-held keys and
 * mouse buttons. Multiple input sources (keyboard capture, overlay pads,
 * pointer lock, canvas) can hold the same code at once. The host refcounts by
 * source (see docs/PROTOCOL.md): every (code, source) hold is announced with
 * its own key-down and released with its own key-up, and the host emits the
 * physical key-up when the last source lets go.
 */

import {
  keyMessage,
  mouseButtonMessage,
  releaseAllMessage,
  type KeyMessage,
  type MouseButton,
  type MouseButtonMessage,
  type ReleaseAllMessage,
} from './protocol';

export type InputOutbound = KeyMessage | MouseButtonMessage | ReleaseAllMessage;

export const MOUSE_BUTTONS: readonly MouseButton[] = ['left', 'middle', 'right'];

function emptySources(): Set<string> {
  return new Set<string>();
}

export class InputStateManager {
  /** key code → sources currently holding it */
  private readonly keys = new Map<string, Set<string>>();
  /** mouse button → sources currently holding it */
  private readonly buttons = new Map<MouseButton, Set<string>>();

  constructor(private readonly emit: (msg: InputOutbound) => void) {}

  /* ------------------------------ queries ------------------------------ */

  isKeyHeld(code: string): boolean {
    const sources = this.keys.get(code);
    return !!sources && sources.size > 0;
  }

  isButtonHeld(button: MouseButton): boolean {
    const sources = this.buttons.get(button);
    return !!sources && sources.size > 0;
  }

  isKeyHeldBy(code: string, source: string): boolean {
    return this.keys.get(code)?.has(source) ?? false;
  }

  isButtonHeldBy(button: MouseButton, source: string): boolean {
    return this.buttons.get(button)?.has(source) ?? false;
  }

  heldKeyCodes(): string[] {
    return [...this.keys.entries()].filter(([, s]) => s.size > 0).map(([code]) => code);
  }

  heldButtons(): MouseButton[] {
    return MOUSE_BUTTONS.filter((b) => this.isButtonHeld(b));
  }

  /** All distinct sources that currently hold at least one key or button. */
  heldSources(): string[] {
    const sources = new Set<string>();
    for (const set of this.keys.values()) for (const s of set) sources.add(s);
    for (const set of this.buttons.values()) for (const s of set) sources.add(s);
    return [...sources];
  }

  hasHeldInput(): boolean {
    return this.keys.size > 0 || this.buttons.size > 0;
  }

  /* ------------------------------- keys -------------------------------- */

  /** Adds a hold for (code, source). Returns true when a key-down was emitted. */
  pressKey(code: string, source: string): boolean {
    if (!code || !source) return false;
    let sources = this.keys.get(code);
    if (!sources) {
      sources = emptySources();
      this.keys.set(code, sources);
    }
    if (sources.has(source)) return false;
    sources.add(source);
    this.emit(keyMessage('down', code, source));
    return true;
  }

  /** Removes a hold for (code, source). Returns true when a key-up was emitted. */
  releaseKey(code: string, source: string): boolean {
    const sources = this.keys.get(code);
    if (!sources || !sources.has(source)) return false;
    sources.delete(source);
    if (sources.size === 0) this.keys.delete(code);
    this.emit(keyMessage('up', code, source));
    return true;
  }

  /** Release a key held by every source (used by the editor / panic paths). */
  forceReleaseKey(code: string): void {
    const sources = this.keys.get(code);
    if (!sources || sources.size === 0) return;
    this.keys.delete(code);
    for (const source of [...sources]) this.emit(keyMessage('up', code, source));
  }

  /* ------------------------------ buttons ------------------------------ */

  /** Adds a hold for (button, source). Returns true when a button-down was emitted. */
  pressButton(button: MouseButton, source: string): boolean {
    if (!button || !source) return false;
    let sources = this.buttons.get(button);
    if (!sources) {
      sources = emptySources();
      this.buttons.set(button, sources);
    }
    if (sources.has(source)) return false;
    sources.add(source);
    this.emit(mouseButtonMessage('down', button, source));
    return true;
  }

  /** Removes a hold for (button, source). Returns true when a button-up was emitted. */
  releaseButton(button: MouseButton, source: string): boolean {
    const sources = this.buttons.get(button);
    if (!sources || !sources.has(source)) return false;
    sources.delete(source);
    if (sources.size === 0) this.buttons.delete(button);
    this.emit(mouseButtonMessage('up', button, source));
    return true;
  }

  forceReleaseButton(button: MouseButton): void {
    const sources = this.buttons.get(button);
    if (!sources || sources.size === 0) return;
    this.buttons.delete(button);
    for (const source of [...sources]) this.emit(mouseButtonMessage('up', button, source));
  }

  /* ------------------------------ combos ------------------------------- */

  /** Press every code in the combo under one source. Returns codes newly pressed. */
  holdKeys(codes: readonly string[], source: string): string[] {
    const pressed: string[] = [];
    for (const code of codes) {
      if (this.pressKey(code, source)) pressed.push(code);
    }
    return pressed;
  }

  /** Release every code in the combo under one source. Returns codes actually released. */
  releaseKeys(codes: readonly string[], source: string): string[] {
    const released: string[] = [];
    for (const code of [...codes].reverse()) {
      if (this.releaseKey(code, source)) released.push(code);
    }
    return released;
  }

  /* ------------------------------ bulk ops ----------------------------- */

  /** Release everything held by one source (pointer cancel, capture off, …). */
  releaseSource(source: string): { keys: string[]; buttons: MouseButton[] } {
    const keys: string[] = [];
    const buttons: MouseButton[] = [];
    for (const [code, sources] of [...this.keys.entries()]) {
      if (!sources.has(source)) continue;
      sources.delete(source);
      if (sources.size === 0) this.keys.delete(code);
      this.emit(keyMessage('up', code, source));
      keys.push(code);
    }
    for (const [button, sources] of [...this.buttons.entries()]) {
      if (!sources.has(source)) continue;
      sources.delete(source);
      if (sources.size === 0) this.buttons.delete(button);
      this.emit(mouseButtonMessage('up', button, source));
      buttons.push(button);
    }
    return { keys, buttons };
  }

  /**
   * Release every held key/button and tell the host to do the same.
   * Emits a key-up / button-up for each held input (so sources stay
   * consistent), then a single `releaseAll` message when requested.
   */
  releaseAll(opts: { sendReleaseAll?: boolean } = {}): { keys: string[]; buttons: MouseButton[] } {
    const keys: string[] = [];
    const buttons: MouseButton[] = [];
    for (const [code, sources] of [...this.keys.entries()]) {
      for (const source of [...sources]) this.emit(keyMessage('up', code, source));
      keys.push(code);
    }
    for (const [button, sources] of [...this.buttons.entries()]) {
      for (const source of [...sources]) this.emit(mouseButtonMessage('up', button, source));
      buttons.push(button);
    }
    this.keys.clear();
    this.buttons.clear();
    if (opts.sendReleaseAll) this.emit(releaseAllMessage());
    return { keys, buttons };
  }

  /** Forget all local state without emitting anything (after disconnect). */
  clear(): void {
    this.keys.clear();
    this.buttons.clear();
  }
}
