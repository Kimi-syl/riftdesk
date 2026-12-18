/**
 * Touch/mouse overlay: renders the active layout's items over the stream.
 * Pointer Events only — no click handlers — so every finger is an independent
 * source (`pad:<itemId>:<pointerId>`) and holds are refcounted by the
 * InputStateManager. The look pad accumulates fractional relative deltas.
 */

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Crosshair } from 'lucide-react';
import { itemDisplayLabel, type Layout, type OverlayItem } from '../lib/layouts';
import { LookAccumulator } from '../lib/look';
import type { MouseButton } from '../lib/protocol';
import { useLatest } from '../lib/hooks';

export interface OverlayInputApi {
  pressKeys(keys: string[], source: string): void;
  releaseKeys(keys: string[], source: string): void;
  pressButton(button: MouseButton, source: string): void;
  releaseButton(button: MouseButton, source: string): void;
  /** Send one relative look delta (already integer, already scaled). */
  look(dx: number, dy: number): void;
}

export interface OverlayProps {
  layout: Layout;
  /** Render the items at all (overlay enabled and not editing). */
  visible: boolean;
  /** Accept new presses (connected, host input enabled, no modal/editor, not pointer-locked). */
  interactive: boolean;
  sensitivity: number;
  /** Multiplier for item label font sizes so labels scale with the viewport. */
  fontScale: number;
  api: OverlayInputApi;
  /** Bumped by the Session whenever it force-releases all input. */
  resetSignal: number;
}

type Tracker =
  | { kind: 'key'; itemId: string; keys: string[] }
  | { kind: 'mouse'; itemId: string; button: MouseButton }
  | { kind: 'look'; itemId: string; x: number; y: number; acc: LookAccumulator };

function sourceFor(itemId: string, pointerId: number): string {
  return `pad:${itemId}:${pointerId}`;
}

export function Overlay({ layout, visible, interactive, sensitivity, fontScale, api, resetSignal }: OverlayProps) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const trackers = useRef<Map<string, Tracker>>(new Map());
  const sensRef = useLatest(sensitivity);
  const apiRef = useLatest(api);
  const interactiveRef = useLatest(interactive);

  const bump = useCallback((itemId: string, delta: number) => {
    setCounts((prev) => {
      const value = (prev[itemId] ?? 0) + delta;
      if (value <= 0) {
        if (!(itemId in prev)) return prev;
        const next = { ...prev };
        delete next[itemId];
        return next;
      }
      return { ...prev, [itemId]: value };
    });
  }, []);

  const releaseSource = useCallback(
    (source: string) => {
      const tracker = trackers.current.get(source);
      if (!tracker) return;
      trackers.current.delete(source);
      if (tracker.kind === 'key') apiRef.current.releaseKeys(tracker.keys, source);
      else if (tracker.kind === 'mouse') apiRef.current.releaseButton(tracker.button, source);
      bump(tracker.itemId, -1);
    },
    [apiRef, bump],
  );

  const releaseAllLocal = useCallback(() => {
    for (const source of [...trackers.current.keys()]) releaseSource(source);
    trackers.current.clear();
    setCounts((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, [releaseSource]);

  // Losing interactivity (host pause, editor, modal, disconnect, pointer lock)
  // or an explicit reset from the Session releases every overlay hold.
  useEffect(() => {
    if (!interactive || !visible) releaseAllLocal();
  }, [interactive, visible, releaseAllLocal]);

  useEffect(() => {
    releaseAllLocal();
  }, [resetSignal, releaseAllLocal]);

  useEffect(() => () => releaseAllLocal(), [releaseAllLocal]);

  const handlePointerDown = (item: OverlayItem) => (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (!interactiveRef.current) return;
    // Pointer Events only: no click, no double-tap zoom, no text selection.
    ev.preventDefault();
    ev.stopPropagation();
    const source = sourceFor(item.id, ev.pointerId);
    if (trackers.current.has(source)) return;
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      /* capture can fail for synthetic pointers; holds still work via bubbling */
    }
    if (item.type === 'key') {
      const keys = item.keys ?? [];
      if (keys.length === 0) return;
      trackers.current.set(source, { kind: 'key', itemId: item.id, keys });
      apiRef.current.pressKeys(keys, source);
    } else if (item.type === 'mouse') {
      const button = item.button ?? 'left';
      trackers.current.set(source, { kind: 'mouse', itemId: item.id, button });
      apiRef.current.pressButton(button, source);
    } else {
      trackers.current.set(source, {
        kind: 'look',
        itemId: item.id,
        x: ev.clientX,
        y: ev.clientY,
        acc: new LookAccumulator(),
      });
    }
    bump(item.id, 1);
  };

  const handlePointerMove = (item: OverlayItem) => (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (item.type !== 'look') return;
    const tracker = trackers.current.get(sourceFor(item.id, ev.pointerId));
    if (!tracker || tracker.kind !== 'look') return;
    ev.preventDefault();
    const dx = ev.clientX - tracker.x;
    const dy = ev.clientY - tracker.y;
    if (dx === 0 && dy === 0) return;
    tracker.x = ev.clientX;
    tracker.y = ev.clientY;
    const delta = tracker.acc.add(dx, dy, sensRef.current);
    if (delta.dx !== 0 || delta.dy !== 0) apiRef.current.look(delta.dx, delta.dy);
  };

  const handleRelease = (item: OverlayItem) => (ev: ReactPointerEvent<HTMLDivElement>) => {
    const source = sourceFor(item.id, ev.pointerId);
    if (!trackers.current.has(source)) return;
    ev.preventDefault();
    releaseSource(source);
  };

  if (!visible) return null;

  return (
    <div className={`overlay-layer ${interactive ? 'is-interactive' : 'is-passive'}`} data-testid="overlay">
      {layout.items.map((item) => {
        const pressed = (counts[item.id] ?? 0) > 0;
        const label = itemDisplayLabel(item);
        const fontPx = Math.max(9, Math.round((item.fontSize ?? 15) * fontScale * 10) / 10);
        const color = item.color ?? (item.type === 'key' ? 'lime' : item.type === 'mouse' ? 'pink' : 'cyan');
        return (
          <div
            key={item.id}
            className={`ov-item ov-${item.type} ov-color-${color} ${pressed ? 'is-pressed' : ''}`}
            data-item-id={item.id}
            data-item-type={item.type}
            data-pressed={pressed ? 'true' : 'false'}
            role="button"
            aria-label={
              item.type === 'key'
                ? `${label} key${item.keys && item.keys.length > 1 ? ' combo' : ''}`
                : item.type === 'mouse'
                  ? `${label} mouse button`
                  : `${label} pad`
            }
            aria-pressed={pressed}
            style={{
              left: `${item.x}%`,
              top: `${item.y}%`,
              width: `${item.w}%`,
              height: `${item.h}%`,
              ['--ov-font' as string]: `${fontPx}px`,
            }}
            onPointerDown={handlePointerDown(item)}
            onPointerMove={handlePointerMove(item)}
            onPointerUp={handleRelease(item)}
            onPointerCancel={handleRelease(item)}
            onLostPointerCapture={handleRelease(item)}
            onContextMenu={(ev) => ev.preventDefault()}
            onDragStart={(ev) => ev.preventDefault()}
          >
            {item.type === 'look' ? (
              <>
                <span className="ov-look-ring" aria-hidden="true">
                  <Crosshair size="1em" />
                </span>
                <span className="ov-label">{label}</span>
              </>
            ) : (
              <span className="ov-label">{label}</span>
            )}
            {item.type === 'key' && item.keys && item.keys.length > 1 && (
              <span className="ov-combo-dots" aria-hidden="true">
                {item.keys.map((k) => (
                  <i key={k} />
                ))}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
