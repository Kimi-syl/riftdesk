import { describe, expect, it } from 'vitest';
import {
  CANVAS_TAP_CLICK_KEY,
  DEFAULT_BITRATE_MBPS,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_SENSITIVITY,
  MAX_BITRATE_MBPS,
  MAX_JPEG_QUALITY,
  MAX_SENSITIVITY,
  MIN_BITRATE_MBPS,
  MIN_JPEG_QUALITY,
  MIN_SENSITIVITY,
  OVERLAY_ENABLED_KEY,
  PrefsStore,
  SENSITIVITY_KEY,
  TOUCH_MODE_KEY,
  VIDEO_CODEC_KEY,
  clampBitrateMbps,
  clampJpegQuality,
  clampSensitivity,
  loadPrefs,
  resolutionBoundsFor,
} from './prefs';
import { createMemoryStore } from './storage';

describe('prefs', () => {
  it('clamps sensitivity, bitrate, and jpeg quality', () => {
    expect(clampSensitivity(0.01)).toBe(MIN_SENSITIVITY);
    expect(clampSensitivity(99)).toBe(MAX_SENSITIVITY);
    expect(clampSensitivity(1.234)).toBe(1.23);
    expect(clampSensitivity(NaN)).toBe(DEFAULT_SENSITIVITY);

    expect(clampBitrateMbps(0)).toBe(MIN_BITRATE_MBPS);
    expect(clampBitrateMbps(999)).toBe(MAX_BITRATE_MBPS);
    expect(clampBitrateMbps(NaN)).toBe(DEFAULT_BITRATE_MBPS);

    expect(clampJpegQuality(5)).toBe(MIN_JPEG_QUALITY);
    expect(clampJpegQuality(120)).toBe(MAX_JPEG_QUALITY);
    expect(clampJpegQuality(NaN)).toBe(DEFAULT_JPEG_QUALITY);
  });

  it('maps resolution preferences to pixel bounds', () => {
    expect(resolutionBoundsFor('native')).toEqual({ maxWidth: 0, maxHeight: 0 });
    expect(resolutionBoundsFor('1080p')).toEqual({ maxWidth: 1920, maxHeight: 1080 });
    expect(resolutionBoundsFor('720p')).toEqual({ maxWidth: 1280, maxHeight: 720 });
  });

  it('loads defaults from an empty store', () => {
    const prefs = loadPrefs(createMemoryStore());
    expect(prefs).toEqual({
      sensitivity: 1,
      overlayEnabled: true,
      canvasTapClick: true,
      soundOn: true,
      volume: 0.8,
      keepAwake: true,
      touchMode: 'direct',
      videoCodec: 'auto',
      streamPreset: 'balanced',
      maxResolution: '1080p',
      bitrateMbps: 8,
      jpegQuality: 70,
      targetFps: 60,
    });
  });

  it('reads persisted values and tolerates garbage', () => {
    const storage = createMemoryStore({
      [SENSITIVITY_KEY]: '2.5',
      [OVERLAY_ENABLED_KEY]: 'false',
      [CANVAS_TAP_CLICK_KEY]: '0',
      [TOUCH_MODE_KEY]: 'touchpad',
      [VIDEO_CODEC_KEY]: 'h264',
    });
    expect(loadPrefs(storage)).toEqual({
      sensitivity: 2.5,
      overlayEnabled: false,
      canvasTapClick: false,
      soundOn: true,
      volume: 0.8,
      keepAwake: true,
      touchMode: 'touchpad',
      videoCodec: 'h264',
      streamPreset: 'balanced',
      maxResolution: '1080p',
      bitrateMbps: 8,
      jpegQuality: 70,
      targetFps: 60,
    });
    expect(loadPrefs(createMemoryStore({ [SENSITIVITY_KEY]: 'abc' })).sensitivity).toBe(1);
    expect(loadPrefs(createMemoryStore({ [TOUCH_MODE_KEY]: 'bogus' })).touchMode).toBe('direct');
    expect(loadPrefs(createMemoryStore({ [VIDEO_CODEC_KEY]: 'vp99' })).videoCodec).toBe('auto');
  });

  it('persists updates and notifies subscribers', () => {
    const storage = createMemoryStore();
    const store = new PrefsStore(storage);
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    store.setSensitivity(2.25);
    expect(storage.getItem(SENSITIVITY_KEY)).toBe('2.25');
    expect(store.getSnapshot().sensitivity).toBe(2.25);
    store.setSensitivity(2.25); // no-op
    expect(calls).toBe(1);

    store.setOverlayEnabled(false);
    expect(storage.getItem(OVERLAY_ENABLED_KEY)).toBe('false');
    store.setCanvasTapClick(false);
    expect(storage.getItem(CANVAS_TAP_CLICK_KEY)).toBe('false');
    expect(calls).toBe(3);

    store.setSoundOn(false);
    store.setVolume(1.5);
    store.setKeepAwake(false);
    store.setTouchMode('touchpad');
    expect(storage.getItem('riftdesk.audio.enabled')).toBe('false');
    expect(storage.getItem('riftdesk.audio.volume')).toBe('1');
    expect(storage.getItem('riftdesk.keepAwake')).toBe('false');
    expect(storage.getItem(TOUCH_MODE_KEY)).toBe('touchpad');
    expect(calls).toBe(7);

    store.setTouchMode('touchpad'); // no-op
    store.setTouchMode('bogus' as never); // normalized to direct
    expect(store.getSnapshot().touchMode).toBe('direct');
    expect(calls).toBe(8);

    store.setStreamPreset('gaming');
    expect(store.getSnapshot()).toMatchObject({
      streamPreset: 'gaming',
      targetFps: 60,
      bitrateMbps: 10,
      maxResolution: '1080p',
      jpegQuality: 60,
    });

    store.setStreamPreset('text');
    expect(store.getSnapshot()).toMatchObject({
      streamPreset: 'text',
      targetFps: 30,
      maxResolution: 'native',
      jpegQuality: 85,
    });

    store.setBitrateMbps(50);
    expect(store.getSnapshot().bitrateMbps).toBe(MAX_BITRATE_MBPS);
    store.setJpegQuality(10);
    expect(store.getSnapshot().jpegQuality).toBe(MIN_JPEG_QUALITY);
    store.setVideoCodec('jpeg');
    store.setTargetFps(60);
    store.setMaxResolution('720p');

    // out-of-range values are clamped before persisting
    store.setSensitivity(100);
    expect(store.getSnapshot().sensitivity).toBe(MAX_SENSITIVITY);
    expect(new PrefsStore(storage).getSnapshot().sensitivity).toBe(MAX_SENSITIVITY);
    expect(new PrefsStore(storage).getSnapshot().videoCodec).toBe('jpeg');
    expect(new PrefsStore(storage).getSnapshot().maxResolution).toBe('720p');
  });
});
