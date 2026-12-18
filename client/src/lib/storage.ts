/** Tiny safe storage abstraction over localStorage with an in-memory fallback. */

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function createMemoryStore(initial?: Record<string, string>): KeyValueStore {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

/** localStorage if usable (Safari private mode can throw), else memory. */
export function createBrowserStore(): KeyValueStore {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const probe = '__riftdesk_probe__';
      window.localStorage.setItem(probe, '1');
      window.localStorage.removeItem(probe);
      return window.localStorage;
    }
  } catch {
    /* fall through to memory */
  }
  return createMemoryStore();
}

let shared: KeyValueStore | null = null;

/** Shared app storage. Resolved lazily so tests can import modules freely. */
export function appStorage(): KeyValueStore {
  if (!shared) shared = createBrowserStore();
  return shared;
}

/** Test seam: swap the shared storage instance. */
export function setAppStorage(store: KeyValueStore | null): void {
  shared = store;
}

export function readJSON<T>(store: KeyValueStore, key: string, fallback: T): T {
  try {
    const raw = store.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeJSON(store: KeyValueStore, key: string, value: unknown): boolean {
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function readNumber(store: KeyValueStore, key: string, fallback: number): number {
  const raw = store.getItem(key);
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function readBool(store: KeyValueStore, key: string, fallback: boolean): boolean {
  const raw = store.getItem(key);
  if (raw === null) return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return fallback;
}

export function readString(store: KeyValueStore, key: string, fallback: string): string {
  return store.getItem(key) ?? fallback;
}
