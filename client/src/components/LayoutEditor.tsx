/**
 * Layout editor. Lives on top of the live stage (percent-positioned items) and
 * in a side panel (bottom sheet on phones). All changes write straight to the
 * persisted LayoutStore (localStorage) — the "Saved" chip reflects that.
 *
 * Input capture and overlay presses are paused by the Session while this is
 * mounted; keyboard recording here is handled locally and never forwarded.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check,
  CircleAlert,
  Copy,
  Crosshair,
  Download,
  Keyboard,
  LayoutGrid,
  Mouse,
  Move,
  Palette,
  PencilRuler,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import {
  DEFAULT_FONT_SIZE,
  MAX_FONT_SIZE,
  MAX_ITEMS_PER_LAYOUT,
  MAX_KEYS_PER_ITEM,
  MAX_LABEL_LENGTH,
  MAX_LAYOUTS,
  MIN_FONT_SIZE,
  MIN_OPACITY,
  OVERLAY_COLORS,
  clampRect,
  createKeyItem,
  createLookItem,
  createMouseItem,
  defaultMouseLabel,
  itemDisplayLabel,
  type MouseButtonName,
  type OverlayColor,
  type OverlayItem,
} from '../lib/layouts';
import { useLatest, useLayouts } from '../lib/hooks';
import { QUICK_KEY_GROUPS, buildCombo, comboLabel, isModifierCode, keyLabel } from '../lib/keys';
import type { ToastTone } from './ToastStack';

export interface LayoutEditorProps {
  onClose: () => void;
  onToast: (message: string, tone?: ToastTone) => void;
  fontScale: number;
}

interface DragState {
  kind: 'move' | 'resize';
  itemId: string;
  pointerId: number;
  startX: number;
  startY: number;
  start: { x: number; y: number; w: number; h: number };
  stageW: number;
  stageH: number;
  moved: boolean;
}

const COLOR_LABELS: Record<OverlayColor, string> = {
  lime: 'Lime',
  cyan: 'Cyan',
  pink: 'Pink',
  amber: 'Amber',
  violet: 'Violet',
};

const MOD_TOGGLES: { code: string; label: string }[] = [
  { code: 'ShiftLeft', label: 'Shift' },
  { code: 'ControlLeft', label: 'Ctrl' },
  { code: 'AltLeft', label: 'Alt' },
];

function itemColor(item: OverlayItem): OverlayColor {
  return item.color ?? (item.type === 'key' ? 'lime' : item.type === 'mouse' ? 'pink' : 'cyan');
}

function TypeGlyph({ item, size = 14 }: { item: OverlayItem; size?: number }) {
  if (item.type === 'key') return <Keyboard size={size} />;
  if (item.type === 'mouse') return <Mouse size={size} />;
  return <Crosshair size={size} />;
}

export function LayoutEditor({ onClose, onToast, fontScale }: LayoutEditorProps) {
  const { store, data, layout } = useLayouts();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(layout.name);
  const [labelDraft, setLabelDraft] = useState('');
  const [recording, setRecording] = useState(false);
  const [heldMods, setHeldMods] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [importErrors, setImportErrors] = useState<string[] | null>(null);

  const layerRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const pendingRef = useRef<{ itemId: string; patch: Partial<OverlayItem> } | null>(null);
  const rafRef = useRef<number | null>(null);

  const selected = useMemo(() => layout.items.find((item) => item.id === selectedId) ?? null, [layout.items, selectedId]);

  const storeRef = useLatest(store);
  const layoutRef = useLatest(layout);
  const selectedRef = useLatest(selected);
  const heldModsRef = useLatest(heldMods);

  /* ----------------------- selection / drafts sync ----------------------- */

  useEffect(() => {
    // Layout switched (or imported / reset): reset transient editor state.
    setSelectedId((prev) => (prev && layout.items.some((item) => item.id === prev) ? prev : null));
    setConfirming(null);
    setRecording(false);
    setHeldMods([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout.id]);

  useEffect(() => {
    if (document.activeElement !== nameInputRef.current) setNameDraft(layout.name);
  }, [layout.id, layout.name]);

  useEffect(() => {
    setLabelDraft(selected?.label ?? '');
    setRecording(false);
    setHeldMods([]);
  }, [selected?.id, selected?.label]);

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(null), 4000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  /* ----------------------------- store writes ---------------------------- */

  const commitPatch = useCallback((itemId: string, patch: Partial<OverlayItem>) => {
    return storeRef.current.updateItem(layoutRef.current.id, itemId, patch);
  }, [storeRef, layoutRef]);

  const schedulePatch = useCallback(
    (itemId: string, patch: Partial<OverlayItem>) => {
      pendingRef.current = { itemId, patch };
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const pending = pendingRef.current;
        pendingRef.current = null;
        if (pending) storeRef.current.updateItem(layoutRef.current.id, pending.itemId, pending.patch);
      });
    },
    [storeRef, layoutRef],
  );

  const flushPatch = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (pending) storeRef.current.updateItem(layoutRef.current.id, pending.itemId, pending.patch);
  }, [storeRef, layoutRef]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (pending) storeRef.current.updateItem(layoutRef.current.id, pending.itemId, pending.patch);
    },
    [storeRef, layoutRef],
  );

  /* ----------------------------- item actions ---------------------------- */

  const handleAddItem = (type: 'key' | 'mouse' | 'look') => {
    const offset = (layout.items.length % 6) * 3;
    let item: OverlayItem;
    if (type === 'key') item = createKeyItem(['KeyF'], { x: 38 + offset, y: 28 + offset, w: 10, h: 14 });
    else if (type === 'mouse') item = createMouseItem('left', { x: 58 + offset, y: 36 + offset, w: 10, h: 15 });
    else item = createLookItem({ x: 66 + offset, y: 26 + offset, w: 24, h: 40 });
    const added = store.addItem(layout.id, item);
    if (added) {
      setSelectedId(added.id);
      setConfirming(null);
    } else {
      onToast(`This layout is full (${MAX_ITEMS_PER_LAYOUT} items max).`, 'warn');
    }
  };

  const handleDuplicateItem = (itemId: string) => {
    const copy = store.duplicateItem(layout.id, itemId);
    if (copy) setSelectedId(copy.id);
    else onToast(`This layout is full (${MAX_ITEMS_PER_LAYOUT} items max).`, 'warn');
  };

  const handleDeleteItem = (itemId: string) => {
    if (store.removeItem(layout.id, itemId)) {
      setSelectedId(null);
      setConfirming(null);
    }
  };

  /* ----------------------------- layout actions -------------------------- */

  const handleNewLayout = () => {
    const created = store.addLayout();
    if (!created) {
      onToast(`Layout limit reached (${MAX_LAYOUTS} layouts max). Delete one first.`, 'warn');
      return;
    }
    setSelectedId(null);
    setNameDraft(created.name);
    setConfirming(null);
    setImportErrors(null);
    onToast(`Created “${created.name}”.`, 'info');
  };

  const handleDuplicateLayout = () => {
    const copy = store.duplicateLayout(layout.id);
    if (copy) {
      setSelectedId(null);
      setNameDraft(copy.name);
      setConfirming(null);
      onToast(`Duplicated as “${copy.name}”.`, 'info');
    } else {
      onToast(`Layout limit reached (${MAX_LAYOUTS} layouts max). Delete one first.`, 'warn');
    }
  };

  const handleDeleteLayout = () => {
    if (confirming !== 'delete-layout') {
      setConfirming('delete-layout');
      return;
    }
    if (store.deleteLayout(layout.id)) {
      onToast(`Deleted “${layout.name}”.`, 'info');
      setSelectedId(null);
      setConfirming(null);
    } else {
      onToast('Keep at least one layout.', 'warn');
      setConfirming(null);
    }
  };

  const handleResetBuiltins = () => {
    if (confirming !== 'reset-builtins') {
      setConfirming('reset-builtins');
      return;
    }
    if (!store.resetBuiltins()) {
      setConfirming(null);
      onToast(`Not enough layout space to restore built-ins (${MAX_LAYOUTS} layouts max). Delete a layout first.`, 'warn');
      return;
    }
    setConfirming(null);
    setImportErrors(null);
    onToast('Built-in layouts restored. Your own layouts were kept.', 'ok');
  };

  /* --------------------------- import / export --------------------------- */

  const handleExport = () => {
    try {
      const blob = new Blob([store.exportJSON()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      anchor.href = url;
      anchor.download = `riftdesk-layouts-${stamp}.json`;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      onToast('Layouts exported as JSON.', 'ok');
    } catch {
      onToast('Could not export layouts in this browser.', 'error');
    }
  };

  const handleImportFile = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    if (file.size > 512 * 1024) {
      setImportErrors(['That file is too large to be a RiftDesk layout export (max 512 KB).']);
      onToast('Import failed — file is too large.', 'error');
      return;
    }
    let text = '';
    try {
      text = await file.text();
    } catch {
      setImportErrors(['Could not read that file.']);
      onToast('Import failed — could not read the file.', 'error');
      return;
    }
    const result = store.importJSON(text);
    if (result.ok) {
      setImportErrors(null);
      setSelectedId(null);
      setConfirming(null);
      onToast(`Imported ${store.layouts.length} layout${store.layouts.length === 1 ? '' : 's'}.`, 'ok');
    } else {
      setImportErrors(result.errors);
      onToast('Import failed — check the details in the panel.', 'error');
    }
  };

  /* ------------------------------ key binding ---------------------------- */

  const applyKeys = useCallback(
    (keys: string[]) => {
      const item = selectedRef.current;
      if (!item || item.type !== 'key' || keys.length === 0) return;
      const capped = keys.slice(0, MAX_KEYS_PER_ITEM);
      const oldAuto = item.keys ? comboLabel(item.keys) : '';
      const labelWasAuto = !item.label || item.label === oldAuto;
      const patch: Partial<OverlayItem> = { keys: capped };
      if (labelWasAuto) patch.label = comboLabel(capped);
      const updated = storeRef.current.updateItem(layoutRef.current.id, item.id, patch);
      if (updated && labelWasAuto) setLabelDraft(updated.label);
    },
    [selectedRef, storeRef, layoutRef],
  );

  // Recording: modifiers are collected while held; the first non-modifier key
  // commits the combo. Esc cancels. Nothing is forwarded to the host.
  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.repeat) return;
      if (ev.code === 'Escape') {
        setRecording(false);
        setHeldMods([]);
        return;
      }
      if (isModifierCode(ev.code)) {
        setHeldMods((prev) => (prev.includes(ev.code) ? prev : [...prev, ev.code]));
        return;
      }
      const combo = buildCombo(heldModsRef.current, ev.code);
      setRecording(false);
      setHeldMods([]);
      applyKeys(combo);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (!isModifierCode(ev.code)) return;
      ev.preventDefault();
      setHeldMods((prev) => prev.filter((code) => code !== ev.code));
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [recording, applyKeys, heldModsRef]);

  const startRecording = () => {
    if (!selected || selected.type !== 'key') return;
    setHeldMods([]);
    setRecording(true);
    setConfirming(null);
  };

  const cancelRecording = () => {
    setRecording(false);
    setHeldMods([]);
  };

  const toggleModifier = (code: string, on: boolean) => {
    if (!selected || selected.type !== 'key') return;
    const keys = selected.keys ?? [];
    const nonMods = keys.filter((k) => !isModifierCode(k));
    const mods = keys.filter(isModifierCode).filter((m) => m !== code);
    if (on) mods.push(code);
    const next = buildCombo(mods, nonMods[0] ?? '');
    if (next.length > 0) applyKeys(next);
  };

  const pickQuickKey = (code: string) => {
    if (!selected || selected.type !== 'key') return;
    const mods = (selected.keys ?? []).filter(isModifierCode);
    applyKeys(buildCombo(mods, code));
  };

  const removeComboKey = (code: string) => {
    if (!selected || selected.type !== 'key') return;
    const next = (selected.keys ?? []).filter((k) => k !== code);
    if (next.length > 0) applyKeys(next);
  };

  const setMouseButton = (button: MouseButtonName) => {
    if (!selected || selected.type !== 'mouse') return;
    const oldAuto = defaultMouseLabel(selected.button ?? 'left');
    const labelWasAuto = !selected.label || selected.label === oldAuto;
    const patch: Partial<OverlayItem> = { button };
    if (labelWasAuto) patch.label = defaultMouseLabel(button);
    const updated = commitPatch(selected.id, patch);
    if (updated && labelWasAuto) setLabelDraft(updated.label);
  };

  const handleLabelChange = (value: string) => {
    setLabelDraft(value);
    if (!selected) return;
    if (value.trim().length > 0) commitPatch(selected.id, { label: value });
  };

  const handleLabelBlur = () => {
    if (selected) setLabelDraft(selected.label);
  };

  /* ------------------------------ drag / resize -------------------------- */

  const beginDrag = (ev: ReactPointerEvent<HTMLElement>, item: OverlayItem, kind: 'move' | 'resize') => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    setSelectedId(item.id);
    const layer = layerRef.current;
    if (!layer) return;
    const rect = layer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
    dragRef.current = {
      kind,
      itemId: item.id,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      start: { x: item.x, y: item.y, w: item.w, h: item.h },
      stageW: rect.width,
      stageH: rect.height,
      moved: false,
    };
  };

  const handleDragMove = (ev: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    ev.preventDefault();
    ev.stopPropagation();
    const dxPx = ev.clientX - drag.startX;
    const dyPx = ev.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dxPx, dyPx) < 3) return;
    drag.moved = true;
    const dxPct = (dxPx / drag.stageW) * 100;
    const dyPct = (dyPx / drag.stageH) * 100;
    if (drag.kind === 'move') {
      const next = clampRect({ x: drag.start.x + dxPct, y: drag.start.y + dyPct, w: drag.start.w, h: drag.start.h });
      schedulePatch(drag.itemId, { x: next.x, y: next.y });
    } else {
      const next = clampRect({ x: drag.start.x, y: drag.start.y, w: drag.start.w + dxPct, h: drag.start.h + dyPct });
      schedulePatch(drag.itemId, { w: next.w, h: next.h });
    }
  };

  const endDrag = (ev: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    flushPatch();
    dragRef.current = null;
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
  };

  /* --------------------------------- render ------------------------------- */

  const opacityPct = Math.round((layout.opacity ?? 1) * 100);
  const itemCount = layout.items.length;
  const saved = store.saved;

  return (
    <>
      <div
        ref={layerRef}
        className="edit-layer"
        data-testid="editor-layer"
        onPointerDown={(ev) => {
          if (ev.target === ev.currentTarget) {
            setSelectedId(null);
            setConfirming(null);
          }
        }}
      >
        {layout.items.map((item) => {
          const isSelected = item.id === selectedId;
          const label = itemDisplayLabel(item);
          const fontPx = Math.max(9, Math.round((item.fontSize ?? DEFAULT_FONT_SIZE) * fontScale * 10) / 10);
          return (
            <div
              key={item.id}
              className={`edit-item ov-color-${itemColor(item)} edit-${item.type} ${isSelected ? 'is-selected' : ''}`}
              data-item-id={item.id}
              data-item-type={item.type}
              data-selected={isSelected ? 'true' : 'false'}
              style={{
                left: `${item.x}%`,
                top: `${item.y}%`,
                width: `${item.w}%`,
                height: `${item.h}%`,
                ['--ov-font' as string]: `${fontPx}px`,
              }}
              onPointerDown={(ev) => beginDrag(ev, item, 'move')}
              onPointerMove={handleDragMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onContextMenu={(ev) => ev.preventDefault()}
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
              {isSelected && (
                <span
                  className="edit-handle"
                  role="button"
                  aria-label={`Resize ${label}`}
                  onPointerDown={(ev) => beginDrag(ev, item, 'resize')}
                  onPointerMove={handleDragMove}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  onLostPointerCapture={endDrag}
                >
                  <Move size={13} />
                </span>
              )}
            </div>
          );
        })}
      </div>

      <aside className="editor-panel glass-strong" data-testid="layout-editor" aria-label="Layout editor">
        <header className="editor-head">
          <div className="editor-head-main">
            <span className="editor-head-icon">
              <PencilRuler size={18} />
            </span>
            <div>
              <h2 className="editor-title">Layout editor</h2>
              <p className="editor-sub">Drag to move · corner handle to resize</p>
            </div>
          </div>
          <div className="editor-head-side">
            <span className={`save-chip ${saved ? 'is-saved' : 'is-error'}`} title="Layouts are stored in this browser (localStorage)">
              {saved ? <Check size={13} /> : <CircleAlert size={13} />}
              {saved ? 'Saved' : 'Not saved'}
            </span>
            <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
              Done
            </button>
          </div>
        </header>

        <div className="editor-scroll">
          {/* ------------------------------ layout ------------------------------ */}
          <section className="editor-section" aria-label="Layout">
            <div className="section-label">
              <LayoutGrid size={14} />
              Layout
            </div>
            <div className="field-row">
              <label className="field field-grow" htmlFor="editor-layout-select">
                <span className="field-label">Active layout</span>
                <select
                  id="editor-layout-select"
                  className="select-input"
                  value={layout.id}
                  onChange={(ev) => {
                    store.setActiveLayout(ev.target.value);
                    setSelectedId(null);
                    setConfirming(null);
                  }}
                >
                  {data.layouts.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field field-grow" htmlFor="editor-layout-name">
                <span className="field-label">Layout name</span>
                <input
                  id="editor-layout-name"
                  ref={nameInputRef}
                  className="text-input text-input-sm"
                  type="text"
                  maxLength={48}
                  value={nameDraft}
                  onChange={(ev) => {
                    setNameDraft(ev.target.value);
                    if (ev.target.value.trim()) store.renameLayout(layout.id, ev.target.value);
                  }}
                  onBlur={() => {
                    if (!nameDraft.trim()) setNameDraft(layout.name);
                    else setNameDraft(layout.name);
                  }}
                />
              </label>
            </div>
            <div className="btn-row">
              <button type="button" className="btn btn-soft btn-sm" onClick={handleNewLayout}>
                <Plus size={14} />
                New layout
              </button>
              <button type="button" className="btn btn-soft btn-sm" onClick={handleDuplicateLayout}>
                <Copy size={14} />
                Duplicate
              </button>
              <button
                type="button"
                className={`btn btn-sm ${confirming === 'delete-layout' ? 'btn-danger-solid' : 'btn-danger'}`}
                onClick={handleDeleteLayout}
                disabled={data.layouts.length <= 1}
                title={data.layouts.length <= 1 ? 'Keep at least one layout' : undefined}
              >
                <Trash2 size={14} />
                {confirming === 'delete-layout' ? 'Confirm delete?' : 'Delete'}
              </button>
            </div>

            <label className="field" htmlFor="editor-opacity">
              <span className="field-label field-label-row">
                <span className="field-label-left">
                  <SlidersHorizontal size={13} />
                  Overlay opacity
                </span>
                <span className="field-value">{opacityPct}%</span>
              </span>
              <input
                id="editor-opacity"
                className="range-input"
                type="range"
                min={Math.round(MIN_OPACITY * 100)}
                max={100}
                step={1}
                value={opacityPct}
                onChange={(ev) => store.setOpacity(layout.id, Number(ev.target.value) / 100)}
              />
            </label>
          </section>

          {/* ------------------------------ add items ---------------------------- */}
          <section className="editor-section" aria-label="Add items">
            <div className="section-label">
              <Plus size={14} />
              Add item
            </div>
            <div className="btn-row">
              <button type="button" className="btn btn-soft btn-sm" onClick={() => handleAddItem('key')}>
                <Keyboard size={14} />
                Add key
              </button>
              <button type="button" className="btn btn-soft btn-sm" onClick={() => handleAddItem('mouse')}>
                <Mouse size={14} />
                Add mouse
              </button>
              <button type="button" className="btn btn-soft btn-sm" onClick={() => handleAddItem('look')}>
                <Crosshair size={14} />
                Add look pad
              </button>
            </div>

            <div className="editor-items" role="listbox" aria-label="Items in this layout">
              {itemCount === 0 && <p className="editor-empty">No items yet. Add a key, mouse button or look pad to get started.</p>}
              {layout.items.map((item) => {
                const isSelected = item.id === selectedId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`editor-item-chip ov-color-${itemColor(item)} ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <TypeGlyph item={item} />
                    <span className="editor-item-chip-label">{itemDisplayLabel(item)}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* ------------------------------ inspector ---------------------------- */}
          <section className="editor-section" aria-label="Selected item">
            <div className="section-label">
              <PencilRuler size={14} />
              {selected ? `Item · ${selected.type === 'key' ? 'Key' : selected.type === 'mouse' ? 'Mouse button' : 'Look pad'}` : 'Item'}
            </div>

            {!selected && <p className="editor-empty">Select an item on the stage or from the list to edit it.</p>}

            {selected && (
              <div className="inspector">
                <label className="field" htmlFor="editor-item-label">
                  <span className="field-label">
                    <Type size={13} /> Label
                  </span>
                  <input
                    id="editor-item-label"
                    className="text-input text-input-sm"
                    type="text"
                    maxLength={MAX_LABEL_LENGTH}
                    value={labelDraft}
                    onChange={(ev) => handleLabelChange(ev.target.value)}
                    onBlur={handleLabelBlur}
                    placeholder={itemDisplayLabel({ ...selected, label: '' })}
                  />
                </label>

                <div className="field">
                  <span className="field-label">
                    <Palette size={13} /> Color
                  </span>
                  <div className="swatch-row" role="group" aria-label="Item color">
                    {OVERLAY_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        className={`swatch swatch-${color} ${itemColor(selected) === color ? 'is-active' : ''}`}
                        aria-label={`${COLOR_LABELS[color]} color`}
                        aria-pressed={itemColor(selected) === color}
                        onClick={() => commitPatch(selected.id, { color })}
                      >
                        <span className="swatch-dot" aria-hidden="true" />
                        <span className="swatch-name">{COLOR_LABELS[color]}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label className="field" htmlFor="editor-item-font">
                  <span className="field-label field-label-row">
                    <span className="field-label-left">
                      <Type size={13} /> Font size
                    </span>
                    <span className="field-value">{selected.fontSize ?? DEFAULT_FONT_SIZE}px</span>
                  </span>
                  <input
                    id="editor-item-font"
                    className="range-input"
                    type="range"
                    min={MIN_FONT_SIZE}
                    max={MAX_FONT_SIZE}
                    step={1}
                    value={selected.fontSize ?? DEFAULT_FONT_SIZE}
                    onChange={(ev) => commitPatch(selected.id, { fontSize: Number(ev.target.value) })}
                  />
                </label>

                {/* ------------------------- binding: key ------------------------ */}
                {selected.type === 'key' && (
                  <div className="binding">
                    <span className="field-label">
                      <Keyboard size={13} /> Keys ({selected.keys?.length ?? 0}/{MAX_KEYS_PER_ITEM})
                    </span>
                    <div className="combo-chips" aria-label="Current key combo">
                      {(selected.keys ?? []).map((code) => (
                        <span key={code} className="combo-chip">
                          <span className="combo-chip-key">{keyLabel(code)}</span>
                          <button
                            type="button"
                            className="combo-chip-x"
                            aria-label={`Remove key ${keyLabel(code)}`}
                            onClick={() => removeComboKey(code)}
                            disabled={(selected.keys?.length ?? 0) <= 1}
                          >
                            <X size={12} />
                          </button>
                        </span>
                      ))}
                    </div>

                    {recording ? (
                      <div className="record-box is-recording" role="status" aria-live="polite">
                        <div className="record-head">
                          <span className="record-dot" aria-hidden="true" />
                          Listening… press a key
                        </div>
                        <p className="record-hint">
                          Hold modifiers (Shift, Ctrl, Alt) then press the main key. Esc cancels.
                        </p>
                        <div className="combo-chips">
                          {heldMods.length === 0 && <span className="record-held-empty">No modifiers held</span>}
                          {heldMods.map((code) => (
                            <span key={code} className="combo-chip combo-chip-held">
                              <span className="combo-chip-key">{keyLabel(code)}</span>
                            </span>
                          ))}
                        </div>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={cancelRecording}>
                          Cancel recording
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="btn btn-soft btn-sm btn-block" onClick={startRecording}>
                        <Keyboard size={14} />
                        Record keys
                      </button>
                    )}

                    <div className="quick-keys">
                      <div className="quick-mods" role="group" aria-label="Modifier keys">
                        {MOD_TOGGLES.map((mod) => {
                          const active = (selected.keys ?? []).includes(mod.code);
                          return (
                            <button
                              key={mod.code}
                              type="button"
                              className={`toggle-chip ${active ? 'is-active' : ''}`}
                              aria-pressed={active}
                              onClick={() => toggleModifier(mod.code, !active)}
                            >
                              {mod.label}
                            </button>
                          );
                        })}
                      </div>
                      {QUICK_KEY_GROUPS.map((group) => (
                        <div key={group.title} className="quick-group">
                          <span className="quick-group-title">{group.title}</span>
                          <div className="quick-key-row">
                            {group.keys.map((code) => (
                              <button
                                key={code}
                                type="button"
                                className={`quick-key ${(selected.keys ?? []).includes(code) ? 'is-active' : ''}`}
                                aria-label={`Set key ${keyLabel(code)}`}
                                onClick={() => pickQuickKey(code)}
                              >
                                {keyLabel(code)}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* ------------------------ binding: mouse ----------------------- */}
                {selected.type === 'mouse' && (
                  <div className="binding">
                    <span className="field-label">
                      <Mouse size={13} /> Mouse button
                    </span>
                    <div className="segmented" role="group" aria-label="Mouse button">
                      {(['left', 'middle', 'right'] as MouseButtonName[]).map((button) => (
                        <button
                          key={button}
                          type="button"
                          className={`segmented-btn ${selected.button === button ? 'is-active' : ''}`}
                          aria-pressed={selected.button === button}
                          onClick={() => setMouseButton(button)}
                        >
                          {button === 'left' ? 'Left' : button === 'middle' ? 'Middle' : 'Right'}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* ------------------------- binding: look ----------------------- */}
                {selected.type === 'look' && (
                  <div className="binding">
                    <span className="field-label">
                      <Crosshair size={13} /> Look pad
                    </span>
                    <p className="editor-note">
                      Dragging on the look pad sends relative mouse movement. Sensitivity is set in Settings; the pad
                      accumulates fractional deltas so slow drags still register.
                    </p>
                  </div>
                )}

                <div className="btn-row">
                  <button type="button" className="btn btn-soft btn-sm" onClick={() => handleDuplicateItem(selected.id)}>
                    <Copy size={14} />
                    Duplicate
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${confirming === `delete-item:${selected.id}` ? 'btn-danger-solid' : 'btn-danger'}`}
                    onClick={() => {
                      if (confirming !== `delete-item:${selected.id}`) {
                        setConfirming(`delete-item:${selected.id}`);
                        return;
                      }
                      handleDeleteItem(selected.id);
                    }}
                  >
                    <Trash2 size={14} />
                    {confirming === `delete-item:${selected.id}` ? 'Confirm delete?' : 'Delete item'}
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* ------------------------------ data -------------------------------- */}
          <section className="editor-section" aria-label="Layouts file">
            <div className="section-label">
              <Download size={14} />
              Backup &amp; share
            </div>
            <div className="btn-row">
              <button type="button" className="btn btn-soft btn-sm" onClick={handleExport}>
                <Download size={14} />
                Export JSON
              </button>
              <button type="button" className="btn btn-soft btn-sm" onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} />
                Import JSON
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                className="visually-hidden"
                aria-label="Import layouts file"
                tabIndex={-1}
                onChange={(ev) => void handleImportFile(ev)}
              />
              <button
                type="button"
                className={`btn btn-sm ${confirming === 'reset-builtins' ? 'btn-danger-solid' : 'btn-ghost'}`}
                onClick={handleResetBuiltins}
              >
                <RotateCcw size={14} />
                {confirming === 'reset-builtins' ? 'Confirm reset?' : 'Reset built-ins'}
              </button>
            </div>
            {importErrors && (
              <div className="banner banner-error" role="alert">
                <CircleAlert size={16} />
                <div>
                  <strong>Import failed.</strong>
                  <ul className="import-errors">
                    {importErrors.slice(0, 6).map((message, i) => (
                      <li key={i}>{message}</li>
                    ))}
                    {importErrors.length > 6 && <li>…and {importErrors.length - 6} more problems.</li>}
                  </ul>
                </div>
              </div>
            )}
            <p className="editor-note">
              Layouts are saved automatically in this browser. Export to move them to another device — imports are
              validated before anything is replaced.
            </p>
          </section>
        </div>
      </aside>
    </>
  );
}
