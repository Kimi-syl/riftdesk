/** React bindings for the singleton stores + a couple of small DOM hooks. */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getLayoutStore, type Layout, type LayoutStore, type LayoutStoreData } from './layouts';
import { getPrefsStore, type Prefs, type PrefsStore } from './prefs';

export interface LayoutsBinding {
  store: LayoutStore;
  data: LayoutStoreData;
  layout: Layout;
}

export function useLayouts(): LayoutsBinding {
  const store = getLayoutStore();
  const data = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const layout = data.layouts.find((l) => l.id === data.activeLayoutId) ?? data.layouts[0];
  return { store, data, layout };
}

export interface PrefsBinding {
  store: PrefsStore;
  prefs: Prefs;
}

export function usePrefs(): PrefsBinding {
  const store = getPrefsStore();
  const prefs = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { store, prefs };
}

export function useMediaQuery(query: string): boolean {
  const get = () => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    try {
      return window.matchMedia(query).matches;
    } catch {
      return false;
    }
  };
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    let mql: MediaQueryList;
    try {
      mql = window.matchMedia(query);
    } catch {
      return;
    }
    const onChange = () => setMatches(mql.matches);
    onChange();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    // Safari < 14
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, [query]);
  return matches;
}

/** A value that follows a ref-free "latest" pattern, for callbacks used in listeners. */
export function useLatest<T>(value: T): { current: T } {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

/** Observe an element's content box size. */
export function useElementSize<T extends HTMLElement>(): [
  (node: T | null) => void,
  { width: number; height: number },
] {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const observerRef = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: T | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const box = entry.contentRect;
      setSize((prev) =>
        Math.abs(prev.width - box.width) < 0.5 && Math.abs(prev.height - box.height) < 0.5
          ? prev
          : { width: box.width, height: box.height },
      );
    });
    observer.observe(node);
    observerRef.current = observer;
    setSize({ width: node.clientWidth, height: node.clientHeight });
  }, []);
  return [ref, size];
}

/** rAF-throttled callback: the latest args win, the call happens at most once per frame. */
export function useRafThrottle<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  const fnRef = useLatest(fn);
  const frameRef = useRef<number | null>(null);
  const argsRef = useRef<A | null>(null);
  const scheduleRef = useRef<() => void>(() => {});
  scheduleRef.current = () => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      const args = argsRef.current;
      argsRef.current = null;
      if (args) fnRef.current(...args);
    });
  };
  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    },
    [],
  );
  return useCallback((...args: A) => {
    argsRef.current = args;
    scheduleRef.current();
  }, []);
}
