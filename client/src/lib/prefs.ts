/**
 * User preferences: sensitivity, overlay visibility, canvas tap-to-click.
 * Persisted under the documented storage keys; subscribable for React.
 */

import { clamp } from './protocol';
import { appStorage, readBool, readNumber, type KeyValueStore } from './storage';

export const SENSITIVITY_KEY = 'riftdesk.sensitivity';
export const OVERLAY_ENABLED_KEY = 'riftdesk.overlay.enabled';
export const CANVAS_TAP_CLICK_KEY = 'riftdesk.canvas.tapClick';

export const MIN_SENSITIVITY = 0.2;
export const MAX_SENSITIVITY = 5;
export const DEFAULT_SENSITIVITY = 1;

export interface Prefs {
  sensitivity: number;
  overlayEnabled: boolean;
  canvasTapClick: boolean;
}

export function clampSensitivity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SENSITIVITY;
  return Math.round(clamp(value, MIN_SENSITIVITY, MAX_SENSITIVITY) * 100) / 100;
}

export function defaultPrefs(): Prefs {
  return { sensitivity: DEFAULT_SENSITIVITY, overlayEnabled: true, canvasTapClick: true };
}

export function loadPrefs(storage: KeyValueStore): Prefs {
  return {
    sensitivity: clampSensitivity(readNumber(storage, SENSITIVITY_KEY, DEFAULT_SENSITIVITY)),
    overlayEnabled: readBool(storage, OVERLAY_ENABLED_KEY, true),
    canvasTapClick: readBool(storage, CANVAS_TAP_CLICK_KEY, true),
  };
}

export class PrefsStore {
  private prefs: Prefs;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage: KeyValueStore) {
    this.prefs = loadPrefs(storage);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): Prefs => this.prefs;

  private commit(next: Prefs): void {
    this.prefs = next;
    for (const listener of [...this.listeners]) listener();
  }

  setSensitivity(value: number): void {
    const sensitivity = clampSensitivity(value);
    if (sensitivity === this.prefs.sensitivity) return;
    try {
      this.storage.setItem(SENSITIVITY_KEY, String(sensitivity));
    } catch {
      /* ignore quota errors */
    }
    this.commit({ ...this.prefs, sensitivity });
  }

  setOverlayEnabled(enabled: boolean): void {
    if (enabled === this.prefs.overlayEnabled) return;
    try {
      this.storage.setItem(OVERLAY_ENABLED_KEY, enabled ? 'true' : 'false');
    } catch {
      /* ignore */
    }
    this.commit({ ...this.prefs, overlayEnabled: enabled });
  }

  setCanvasTapClick(enabled: boolean): void {
    if (enabled === this.prefs.canvasTapClick) return;
    try {
      this.storage.setItem(CANVAS_TAP_CLICK_KEY, enabled ? 'true' : 'false');
    } catch {
      /* ignore */
    }
    this.commit({ ...this.prefs, canvasTapClick: enabled });
  }
}

let sharedPrefs: PrefsStore | null = null;

export function getPrefsStore(): PrefsStore {
  if (!sharedPrefs) sharedPrefs = new PrefsStore(appStorage());
  return sharedPrefs;
}

export function setPrefsStore(store: PrefsStore | null): void {
  sharedPrefs = store;
}
