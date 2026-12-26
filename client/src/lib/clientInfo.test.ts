import { afterEach, describe, expect, it } from 'vitest';
import { enterFullscreen, supportsFullscreen } from './clientInfo';

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).document;
});

describe('fullscreen on native vs browser', () => {
  it('is unavailable in the Capacitor native shells even if DOM fullscreen exists', async () => {
    const g = globalThis as Record<string, unknown>;
    g.window = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' } };
    g.document = { documentElement: { requestFullscreen: async () => {} } };
    expect(supportsFullscreen()).toBe(false);
    expect(await enterFullscreen()).toBe(false);
  });

  it('is offered in a regular browser with the Fullscreen API', async () => {
    const g = globalThis as Record<string, unknown>;
    g.window = {};
    let called = 0;
    g.document = {
      documentElement: {
        requestFullscreen: async () => {
          called += 1;
        },
      },
    };
    expect(supportsFullscreen()).toBe(true);
    expect(await enterFullscreen()).toBe(true);
    expect(called).toBe(1);
  });

  it('is unavailable in Node / without a document', () => {
    expect(supportsFullscreen()).toBe(false);
  });
});
