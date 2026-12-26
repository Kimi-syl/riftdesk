/**
 * Host address normalization and derived URLs.
 *
 * Users type things like `192.168.1.20`, `192.168.1.20:47800`,
 * `https://pc.local`, `http://10.0.0.5:9000/`. We normalize to a base origin
 * with an explicit port: `http://192.168.1.20:47800`. Explicit schemes and
 * ports are preserved; a missing port becomes the RiftDesk default 47800.
 */

import { DEFAULT_HOST_PORT } from './protocol';

export const TOKEN_KEY_PREFIX = 'riftdesk.token.';

export class HostUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostUrlError';
  }
}

const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

/**
 * Normalize user input to `scheme://host:port` (no trailing slash, no path).
 * Throws HostUrlError with a friendly message on invalid input.
 */
export function normalizeHostInput(raw: string): string {
  const input = (raw ?? '').trim();
  if (!input) throw new HostUrlError('Enter the host address shown on the PC.');
  if (/\s/.test(input)) throw new HostUrlError('A host address cannot contain spaces.');

  const schemeMatch = SCHEME_RE.exec(input);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      throw new HostUrlError('Only http:// and https:// host addresses are supported.');
    }
  } else if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(input) && !/^\[/i.test(input) && !/^[^:]+:\d+(\/|$)/.test(input)) {
    // Something like "ftp:foo" or "javascript:..." — reject other schemes.
    throw new HostUrlError('Only http:// and https:// host addresses are supported.');
  }

  const candidate = schemeMatch ? input : `http://${input}`;

  // Validate an explicitly typed port before URL parsing so users get a clear
  // message for out-of-range ports instead of a generic parse failure.
  const afterScheme = candidate.replace(SCHEME_RE, '');
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? '';
  const portMatch = /:(\d{1,5})$/.exec(authority);
  if (portMatch) {
    const n = Number(portMatch[1]);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new HostUrlError('That port number is not valid (use 1–65535).');
    }
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new HostUrlError('That does not look like a host address. Try something like 192.168.1.20:47800.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HostUrlError('Only http:// and https:// host addresses are supported.');
  }
  if (!url.hostname) throw new HostUrlError('That address is missing a host name or IP.');

  // URL drops default ports like :80, so use the typed port when present.
  const port = portMatch ? String(Number(portMatch[1])) : String(DEFAULT_HOST_PORT);

  const host = url.hostname; // lowercase; IPv6 literals keep their brackets
  return `${url.protocol}//${host}:${port}`;
}

/** True when the value is already a normalized base URL. */
export function isNormalizedHostBase(value: string): boolean {
  return /^https?:\/\/[^/?#\s]+:\d{1,5}$/.test(value);
}

/** Normalize without throwing; returns null for invalid input. */
export function tryNormalizeHostInput(raw: string): string | null {
  try {
    return normalizeHostInput(raw);
  } catch {
    return null;
  }
}

/** `ws://…/ws?token=…` (or `wss://…` for https hosts). */
export function wsUrlFor(base: string, token: string): string {
  const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/+$/, '');
  return `${wsBase}/ws?token=${encodeURIComponent(token)}`;
}

/** `ws://…/ws/audio?token=…` — dedicated system-audio stream for a session (or `wss://…`). */
export function audioWsUrlFor(base: string, token: string): string {
  const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/+$/, '');
  return `${wsBase}/ws/audio?token=${encodeURIComponent(token)}`;
}

/** Absolute API URL for a base, or a same-origin path when base is ''. */
export function apiUrl(base: string, path: string): string {
  const cleanBase = base.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

/** Storage key for a host's pairing token. `base` must be a normalized origin. */
export function tokenStorageKey(base: string): string {
  return `${TOKEN_KEY_PREFIX}${base.replace(/\/+$/, '')}`;
}

/** True if a normalized base points at the page's own origin. */
export function isSameOriginBase(base: string, locationOrigin?: string): boolean {
  const origin = locationOrigin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  try {
    return new URL(base).origin === origin;
  } catch {
    return false;
  }
}

/** Turn a page origin (e.g. `http://localhost:5173`) into a normalized base. */
export function baseFromLocation(origin: string): string {
  return origin.replace(/\/+$/, '');
}

/** Human-friendly display of a base: strips the default RiftDesk port. */
export function displayHostBase(base: string): string {
  try {
    const url = new URL(base);
    if (url.port === String(DEFAULT_HOST_PORT)) return `${url.protocol}//${url.hostname}`;
    return `${url.protocol}//${url.hostname}:${url.port}`;
  } catch {
    return base;
  }
}
