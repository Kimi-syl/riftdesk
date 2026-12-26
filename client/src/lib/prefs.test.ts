import { describe, expect, it } from 'vitest';
import {
  CANVAS_TAP_CLICK_KEY,
  DEFAULT_SENSITIVITY,
  MAX_SENSITIVITY,
  MIN_SENSITIVITY,
  OVERLAY_ENABLED_KEY,
  PrefsStore,
  SENSITIVITY_KEY,
  TOUCH_MODE_KEY,
  clampSensitivity,
  loadPrefs,
} from './prefs';
import { createMemoryStore } from './storage';

describe('prefs', () => {
  it('clamps sensitivity to 0.2–5.0', () => {
    expect(clampSensitivity(0.01)).toBe(MIN_SENSITIVITY);
    expect(clampSensitivity(99)).toBe(MAX_SENSITIVITY);
    expect(clampSensitivity(1.234)).toBe(1.23);
    expect(clampSensitivity(NaN)).toBe(DEFAULT_SENSITIVITY);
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
    });
  });

  it('reads persisted values and tolerates garbage', () => {
    const storage = createMemoryStore({
      [SENSITIVITY_KEY]: '2.5',
      [OVERLAY_ENABLED_KEY]: 'false',
      [CANVAS_TAP_CLICK_KEY]: '0',
      [TOUCH_MODE_KEY]: 'touchpad',
    });
    expect(loadPrefs(storage)).toEqual({
      sensitivity: 2.5,
      overlayEnabled: false,
      canvasTapClick: false,
      soundOn: true,
      volume: 0.8,
      keepAwake: true,
      touchMode: 'touchpad',
    });
    expect(loadPrefs(createMemoryStore({ [SENSITIVITY_KEY]: 'abc' })).sensitivity).toBe(1);
    expect(loadPrefs(createMemoryStore({ [TOUCH_MODE_KEY]: 'bogus' })).touchMode).toBe('direct');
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

    // out-of-range values are clamped before persisting
    store.setSensitivity(100);
    expect(store.getSnapshot().sensitivity).toBe(MAX_SENSITIVITY);
    expect(new PrefsStore(storage).getSnapshot().sensitivity).toBe(MAX_SENSITIVITY);
  });
});
