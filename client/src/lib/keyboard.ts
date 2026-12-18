/**
 * Keyboard capture controller. Pure logic (no DOM): the Session wires real
 * window keydown/keyup events into these methods, tests call them directly.
 *
 * Rules (docs/ARCHITECTURE.md):
 *  - forward supported physical keys as e.code with source "kbd"
 *  - ignore auto-repeat
 *  - ignore events originating from editable elements
 *  - preventDefault for supported keys while capture is enabled
 *  - release every held key when capture turns off or the page loses focus
 */

import type { InputStateManager } from './inputState';
import { isModifierCode, isSupportedKeyCode } from './keys';

export const KEYBOARD_SOURCE = 'kbd';

export interface KeyEventLike {
  code: string;
  repeat?: boolean;
  /** True when the event came from an input/textarea/select/contenteditable. */
  editable?: boolean;
}

export class KeyboardCapture {
  private enabled = false;
  /** Codes currently held through keyboard capture. */
  private readonly held = new Set<string>();

  constructor(
    private readonly manager: InputStateManager,
    private readonly options: { supported?: (code: string) => boolean } = {},
  ) {}

  get isEnabled(): boolean {
    return this.enabled;
  }

  get heldCodes(): string[] {
    return [...this.held];
  }

  private isSupported(code: string): boolean {
    return (this.options.supported ?? isSupportedKeyCode)(code);
  }

  /** Enable capture. Returns false if it was already enabled. */
  enable(): boolean {
    if (this.enabled) return false;
    this.enabled = true;
    return true;
  }

  /** Disable capture and release everything captured so far. */
  disable(): string[] {
    if (!this.enabled && this.held.size === 0) return [];
    this.enabled = false;
    return this.releaseAll();
  }

  /**
   * Handle a keydown. Returns true when the caller should call
   * preventDefault() on the DOM event.
   */
  handleKeyDown(ev: KeyEventLike): boolean {
    const { code, repeat = false, editable = false } = ev;
    if (!code || editable) return false;
    if (repeat) {
      // Auto-repeat: never send a duplicate down, but keep swallowing the key
      // for supported codes while capture is on.
      return this.enabled && this.isSupported(code);
    }
    if (!this.enabled) return false;
    if (!this.isSupported(code)) return false;
    if (this.held.has(code)) return true;
    this.held.add(code);
    this.manager.pressKey(code, KEYBOARD_SOURCE);
    return true;
  }

  /**
   * Handle a keyup. Releases are processed even while capture is off or the
   * target is editable, so a key held before focus moved can never stick.
   * Returns true when the caller should call preventDefault().
   */
  handleKeyUp(ev: KeyEventLike): boolean {
    const { code, editable = false } = ev;
    if (!code) return false;
    if (!this.held.has(code)) {
      return this.enabled && !editable && this.isSupported(code);
    }
    this.held.delete(code);
    this.manager.releaseKey(code, KEYBOARD_SOURCE);
    return this.enabled && !editable && this.isSupported(code);
  }

  /** Release every held key (blur, visibility change, pagehide, socket close). */
  releaseAll(): string[] {
    const codes = [...this.held];
    this.held.clear();
    for (const code of codes) this.manager.releaseKey(code, KEYBOARD_SOURCE);
    return codes;
  }

  /** True if the code is currently held via keyboard capture. */
  isHeld(code: string): boolean {
    return this.held.has(code);
  }
}

export { isModifierCode, isSupportedKeyCode };
