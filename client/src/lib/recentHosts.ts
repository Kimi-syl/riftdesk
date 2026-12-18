/** Recently used hosts, persisted as `riftdesk.recentHosts`. */

import { readJSON, writeJSON, type KeyValueStore } from './storage';
import { displayHostBase } from './url';

export const RECENT_HOSTS_KEY = 'riftdesk.recentHosts';
export const MAX_RECENT_HOSTS = 6;

export interface RecentHost {
  /** Normalized base URL (scheme://host:port). */
  base: string;
  name: string;
  /** Epoch ms of the last successful connection / pairing. */
  lastUsedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeRecentHosts(raw: unknown): RecentHost[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentHost[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const base = typeof entry.base === 'string' ? entry.base.trim().replace(/\/+$/, '') : '';
    if (!base || seen.has(base)) continue;
    if (!/^https?:\/\/[^/?#\s]+$/i.test(base)) continue;
    seen.add(base);
    out.push({
      base,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 60) : displayHostBase(base),
      lastUsedAt: typeof entry.lastUsedAt === 'number' && Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : 0,
    });
    if (out.length >= MAX_RECENT_HOSTS) break;
  }
  return out.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

export function loadRecentHosts(storage: KeyValueStore): RecentHost[] {
  return sanitizeRecentHosts(readJSON<unknown>(storage, RECENT_HOSTS_KEY, []));
}

export function saveRecentHosts(storage: KeyValueStore, hosts: RecentHost[]): void {
  writeJSON(storage, RECENT_HOSTS_KEY, hosts.slice(0, MAX_RECENT_HOSTS));
}

/** Add or refresh a host at the top of the list. Returns the new list. */
export function addRecentHost(
  storage: KeyValueStore,
  host: { base: string; name?: string },
  now: number = Date.now(),
): RecentHost[] {
  const base = host.base.replace(/\/+$/, '');
  if (!base) return loadRecentHosts(storage);
  const existing = loadRecentHosts(storage);
  const prev = existing.find((h) => h.base === base);
  const next: RecentHost = {
    base,
    name: host.name?.trim() ? host.name.trim().slice(0, 60) : prev?.name ?? displayHostBase(base),
    lastUsedAt: now,
  };
  const merged = [next, ...existing.filter((h) => h.base !== base)].slice(0, MAX_RECENT_HOSTS);
  saveRecentHosts(storage, merged);
  return merged;
}

export function removeRecentHost(storage: KeyValueStore, base: string): RecentHost[] {
  const next = loadRecentHosts(storage).filter((h) => h.base !== base);
  saveRecentHosts(storage, next);
  return next;
}

export function clearRecentHosts(storage: KeyValueStore): void {
  saveRecentHosts(storage, []);
}

/** Compact relative time for the recent-hosts list. */
export function relativeTime(timestamp: number, now: number = Date.now()): string {
  if (!timestamp) return '';
  const diff = Math.max(0, now - timestamp);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return 'just now';
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`;
  return new Date(timestamp).toLocaleDateString();
}
