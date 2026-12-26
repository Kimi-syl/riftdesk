/**
 * User preferences: sensitivity, overlay visibility, canvas tap-to-click,
 * system audio playback, volume and keep-awake.
 * Persisted under the documented storage keys; subscribable for React.
 */

import { clamp } from './protocol';
import { appStorage, readBool, readNumber, type KeyValueStore } from './storage';

export const SENSITIVITY_KEY = 'riftdesk.sensitivity';
export const OVERLAY_ENABLED_KEY = 'riftdesk.overlay.enabled';
export const CANVAS_TAP_CLICK_KEY = 'riftdesk.canvas.tapClick';
export const SOUND_ENABLED_KEY = 'riftdesk.audio.enabled';
export const SOUND_VOLUME_KEY = 'riftdesk.audio.volume';
export const KEEP_AWAKE_KEY = 'riftdesk.keepAwake';
export const TOUCH_MODE_KEY = 'riftdesk.touchMode';

/** How touches on the remote screen are mapped: where you touch, or a relative trackpad. */
export type TouchMode = 'direct' | 'touchpad';

export const MIN_SENSITIVITY = 0.2;
export const MAX_SENSITIVITY = 5;
export const DEFAULT_SENSITIVITY = 1;
export const DEFAULT_VOLUME = 0.8;

export interface Prefs {
  sensitivity: number;
  overlayEnabled: boolean;
  canvasTapClick: boolean;
  soundOn: boolean;
  volume: number;
  keepAwake: boolean;
  touchMode: TouchMode;
}

export function clampSensitivity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SENSITIVITY;
  return Math.round(clamp(value, MIN_SENSITIVITY, MAX_SENSITIVITY) * 100) / 100;
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.round(clamp(value, 0, 1) * 100) / 100;
}

export function defaultPrefs(): Prefs {
  return {
    sensitivity: DEFAULT_SENSITIVITY,
    overlayEnabled: true,
    canvasTapClick: true,
    soundOn: true,
    volume: DEFAULT_VOLUME,
    keepAwake: true,
    touchMode: 'direct',
  };
}

function readTouchMode(value: string | null): TouchMode {
  return value === 'touchpad' ? 'touchpad' : 'direct';
}

export function loadPrefs(storage: KeyValueStore): Prefs {
  return {
    sensitivity: clampSensitivity(readNumber(storage, SENSITIVITY_KEY, DEFAULT_SENSITIVITY)),
    overlayEnabled: readBool(storage, OVERLAY_ENABLED_KEY, true),
    canvasTapClick: readBool(storage, CANVAS_TAP_CLICK_KEY, true),
    soundOn: readBool(storage, SOUND_ENABLED_KEY, true),
    volume: clampVolume(readNumber(storage, SOUND_VOLUME_KEY, DEFAULT_VOLUME)),
    keepAwake: readBool(storage, KEEP_AWAKE_KEY, true),
    touchMode: readTouchMode(storage.getItem(TOUCH_MODE_KEY)),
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

  private write(key: string, value: string): void {
    try {
      this.storage.setItem(key, value);
    } catch {
      /* ignore quota errors */
    }
  }

  setSensitivity(value: number): void {
    const sensitivity = clampSensitivity(value);
    if (sensitivity === this.prefs.sensitivity) return;
    this.write(SENSITIVITY_KEY, String(sensitivity));
    this.commit({ ...this.prefs, sensitivity });
  }

  setOverlayEnabled(enabled: boolean): void {
    if (enabled === this.prefs.overlayEnabled) return;
    this.write(OVERLAY_ENABLED_KEY, enabled ? 'true' : 'false');
    this.commit({ ...this.prefs, overlayEnabled: enabled });
  }

  setCanvasTapClick(enabled: boolean): void {
    if (enabled === this.prefs.canvasTapClick) return;
    this.write(CANVAS_TAP_CLICK_KEY, enabled ? 'true' : 'false');
    this.commit({ ...this.prefs, canvasTapClick: enabled });
  }

  setSoundOn(enabled: boolean): void {
    if (enabled === this.prefs.soundOn) return;
    this.write(SOUND_ENABLED_KEY, enabled ? 'true' : 'false');
    this.commit({ ...this.prefs, soundOn: enabled });
  }

  setVolume(value: number): void {
    const volume = clampVolume(value);
    if (volume === this.prefs.volume) return;
    this.write(SOUND_VOLUME_KEY, String(volume));
    this.commit({ ...this.prefs, volume });
  }

  setKeepAwake(enabled: boolean): void {
    if (enabled === this.prefs.keepAwake) return;
    this.write(KEEP_AWAKE_KEY, enabled ? 'true' : 'false');
    this.commit({ ...this.prefs, keepAwake: enabled });
  }

  setTouchMode(mode: TouchMode): void {
    const next: TouchMode = mode === 'touchpad' ? 'touchpad' : 'direct';
    if (next === this.prefs.touchMode) return;
    this.write(TOUCH_MODE_KEY, next);
    this.commit({ ...this.prefs, touchMode: next });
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
