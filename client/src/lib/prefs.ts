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
export const VIDEO_CODEC_KEY = 'riftdesk.video.codec';
export const STREAM_PRESET_KEY = 'riftdesk.video.preset';
export const MAX_RESOLUTION_KEY = 'riftdesk.video.maxRes';
export const BITRATE_MBPS_KEY = 'riftdesk.video.bitrateMbps';
export const JPEG_QUALITY_KEY = 'riftdesk.video.jpegQuality';
export const TARGET_FPS_KEY = 'riftdesk.video.targetFps';

/** How touches on the remote screen are mapped: where you touch, or a relative trackpad. */
export type TouchMode = 'direct' | 'touchpad';
export type VideoCodecPref = 'auto' | 'h264' | 'jpeg';
export type StreamPresetPref = 'gaming' | 'balanced' | 'text';
export type MaxResolutionPref = 'native' | '1080p' | '720p';
export type TargetFpsPref = 30 | 60;

export const MIN_SENSITIVITY = 0.2;
export const MAX_SENSITIVITY = 5;
export const DEFAULT_SENSITIVITY = 1;
export const DEFAULT_VOLUME = 0.8;
export const MIN_BITRATE_MBPS = 2;
export const MAX_BITRATE_MBPS = 25;
export const DEFAULT_BITRATE_MBPS = 8;
export const MIN_JPEG_QUALITY = 30;
export const MAX_JPEG_QUALITY = 95;
export const DEFAULT_JPEG_QUALITY = 70;

export function resolutionBoundsFor(pref: MaxResolutionPref): { maxWidth: number; maxHeight: number } {
  if (pref === '720p') return { maxWidth: 1280, maxHeight: 720 };
  if (pref === '1080p') return { maxWidth: 1920, maxHeight: 1080 };
  return { maxWidth: 0, maxHeight: 0 };
}

export interface Prefs {
  sensitivity: number;
  overlayEnabled: boolean;
  canvasTapClick: boolean;
  soundOn: boolean;
  volume: number;
  keepAwake: boolean;
  touchMode: TouchMode;
  videoCodec: VideoCodecPref;
  streamPreset: StreamPresetPref;
  maxResolution: MaxResolutionPref;
  bitrateMbps: number;
  jpegQuality: number;
  targetFps: TargetFpsPref;
}

export function clampSensitivity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SENSITIVITY;
  return Math.round(clamp(value, MIN_SENSITIVITY, MAX_SENSITIVITY) * 100) / 100;
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.round(clamp(value, 0, 1) * 100) / 100;
}

export function clampBitrateMbps(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BITRATE_MBPS;
  return Math.round(clamp(value, MIN_BITRATE_MBPS, MAX_BITRATE_MBPS));
}

export function clampJpegQuality(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_JPEG_QUALITY;
  return Math.round(clamp(value, MIN_JPEG_QUALITY, MAX_JPEG_QUALITY));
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
    videoCodec: 'auto',
    streamPreset: 'balanced',
    maxResolution: '1080p',
    bitrateMbps: DEFAULT_BITRATE_MBPS,
    jpegQuality: DEFAULT_JPEG_QUALITY,
    targetFps: 60,
  };
}

function readTouchMode(value: string | null): TouchMode {
  return value === 'touchpad' ? 'touchpad' : 'direct';
}

function readVideoCodec(value: string | null): VideoCodecPref {
  if (value === 'h264' || value === 'jpeg') return value;
  return 'auto';
}

function readStreamPreset(value: string | null): StreamPresetPref {
  if (value === 'gaming' || value === 'text') return value;
  return 'balanced';
}

function readMaxResolution(value: string | null): MaxResolutionPref {
  if (value === 'native' || value === '720p') return value;
  return '1080p';
}

function readTargetFps(value: string | null): TargetFpsPref {
  return value === '30' ? 30 : 60;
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
    videoCodec: readVideoCodec(storage.getItem(VIDEO_CODEC_KEY)),
    streamPreset: readStreamPreset(storage.getItem(STREAM_PRESET_KEY)),
    maxResolution: readMaxResolution(storage.getItem(MAX_RESOLUTION_KEY)),
    bitrateMbps: clampBitrateMbps(readNumber(storage, BITRATE_MBPS_KEY, DEFAULT_BITRATE_MBPS)),
    jpegQuality: clampJpegQuality(readNumber(storage, JPEG_QUALITY_KEY, DEFAULT_JPEG_QUALITY)),
    targetFps: readTargetFps(storage.getItem(TARGET_FPS_KEY)),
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

  setVideoCodec(codec: VideoCodecPref): void {
    const next: VideoCodecPref = codec === 'h264' || codec === 'jpeg' ? codec : 'auto';
    if (next === this.prefs.videoCodec) return;
    this.write(VIDEO_CODEC_KEY, next);
    this.commit({ ...this.prefs, videoCodec: next });
  }

  setStreamPreset(preset: StreamPresetPref): void {
    const next: StreamPresetPref = preset === 'gaming' || preset === 'text' ? preset : 'balanced';
    // Apply sensible preset defaults alongside the preset name.
    const updates: Partial<Prefs> =
      next === 'gaming'
        ? { streamPreset: next, targetFps: 60, bitrateMbps: 10, maxResolution: '1080p', jpegQuality: 60 }
        : next === 'text'
          ? { streamPreset: next, targetFps: 30, bitrateMbps: 8, maxResolution: 'native', jpegQuality: 85 }
          : { streamPreset: next, targetFps: 60, bitrateMbps: 6, maxResolution: '1080p', jpegQuality: 70 };
    this.write(STREAM_PRESET_KEY, next);
    this.write(TARGET_FPS_KEY, String(updates.targetFps));
    this.write(BITRATE_MBPS_KEY, String(updates.bitrateMbps));
    this.write(MAX_RESOLUTION_KEY, updates.maxResolution!);
    this.write(JPEG_QUALITY_KEY, String(updates.jpegQuality));
    this.commit({ ...this.prefs, ...updates });
  }

  setMaxResolution(res: MaxResolutionPref): void {
    const next: MaxResolutionPref = res === 'native' || res === '720p' ? res : '1080p';
    if (next === this.prefs.maxResolution) return;
    this.write(MAX_RESOLUTION_KEY, next);
    this.commit({ ...this.prefs, maxResolution: next });
  }

  setBitrateMbps(value: number): void {
    const next = clampBitrateMbps(value);
    if (next === this.prefs.bitrateMbps) return;
    this.write(BITRATE_MBPS_KEY, String(next));
    this.commit({ ...this.prefs, bitrateMbps: next });
  }

  setJpegQuality(value: number): void {
    const next = clampJpegQuality(value);
    if (next === this.prefs.jpegQuality) return;
    this.write(JPEG_QUALITY_KEY, String(next));
    this.commit({ ...this.prefs, jpegQuality: next });
  }

  setTargetFps(fps: TargetFpsPref): void {
    const next: TargetFpsPref = fps === 30 ? 30 : 60;
    if (next === this.prefs.targetFps) return;
    this.write(TARGET_FPS_KEY, String(next));
    this.commit({ ...this.prefs, targetFps: next });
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
