import { describe, expect, it } from 'vitest';
import {
  MAX_RECENT_HOSTS,
  RECENT_HOSTS_KEY,
  addRecentHost,
  clearRecentHosts,
  loadRecentHosts,
  relativeTime,
  removeRecentHost,
  sanitizeRecentHosts,
} from './recentHosts';
import { createMemoryStore } from './storage';

describe('recent hosts', () => {
  it('adds hosts newest first, dedupes and caps the list', () => {
    const storage = createMemoryStore();
    addRecentHost(storage, { base: 'http://192.168.1.10:47800', name: 'Desk' }, 1000);
    addRecentHost(storage, { base: 'http://192.168.1.11:47800', name: 'Laptop' }, 2000);
    addRecentHost(storage, { base: 'http://192.168.1.10:47800', name: 'Desk (renamed)' }, 3000);
    const list = loadRecentHosts(storage);
    expect(list.map((h) => h.base)).toEqual(['http://192.168.1.10:47800', 'http://192.168.1.11:47800']);
    expect(list[0].name).toBe('Desk (renamed)');
    expect(list[0].lastUsedAt).toBe(3000);
  });

  it('caps at MAX_RECENT_HOSTS and can remove/clear', () => {
    const storage = createMemoryStore();
    for (let i = 0; i < 10; i++) addRecentHost(storage, { base: `http://10.0.0.${i}:47800` }, i);
    expect(loadRecentHosts(storage)).toHaveLength(MAX_RECENT_HOSTS);
    const removed = removeRecentHost(storage, 'http://10.0.0.9:47800');
    expect(removed.some((h) => h.base === 'http://10.0.0.9:47800')).toBe(false);
    clearRecentHosts(storage);
    expect(loadRecentHosts(storage)).toEqual([]);
  });

  it('sanitizes corrupted storage', () => {
    expect(sanitizeRecentHosts(null)).toEqual([]);
    expect(sanitizeRecentHosts([{ base: 'not a url' }, { base: 'http://ok:47800', name: 'ok' }, 'x'])).toEqual([
      { base: 'http://ok:47800', name: 'ok', lastUsedAt: 0 },
    ]);
    const storage = createMemoryStore({ [RECENT_HOSTS_KEY]: '{broken' });
    expect(loadRecentHosts(storage)).toEqual([]);
  });

  it('defaults the name to the host base without the default port', () => {
    const storage = createMemoryStore();
    const list = addRecentHost(storage, { base: 'http://192.168.1.20:47800' }, 5);
    expect(list[0].name).toBe('http://192.168.1.20');
  });

  it('relativeTime formats recent timestamps', () => {
    const now = 10_000_000;
    expect(relativeTime(now - 10_000, now)).toBe('just now');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe('2d ago');
    expect(relativeTime(0, now)).toBe('');
  });
});
