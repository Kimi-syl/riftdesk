/**
 * Overlay layouts: data model, defaults, validation/import, and the persisted
 * store (localStorage key `riftdesk.layouts.v1`). Pure logic lives here so the
 * editor UI, the overlay renderer and the tests all share one source of truth.
 */

import { comboLabel } from './keys';
import { appStorage, readJSON, writeJSON, type KeyValueStore } from './storage';

export type OverlayItemType = 'key' | 'mouse' | 'look';
export type OverlayColor = 'lime' | 'cyan' | 'pink' | 'amber' | 'violet';
export type MouseButtonName = 'left' | 'right' | 'middle';

export interface OverlayItem {
  id: string;
  type: OverlayItemType;
  label: string;
  /** Percent of the stage: left edge, top edge, width, height. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** For `key` items: 1–5 physical key codes pressed together. */
  keys?: string[];
  /** For `mouse` items. */
  button?: MouseButtonName;
  color?: OverlayColor;
  /** Label size in px at a 100% overlay scale. */
  fontSize?: number;
}

export interface Layout {
  id: string;
  name: string;
  items: OverlayItem[];
  /** 0.15–1.0 overlay opacity for this layout. */
  opacity?: number;
}

export interface LayoutStoreData {
  version: 1;
  activeLayoutId: string;
  layouts: Layout[];
}

export const LAYOUTS_STORAGE_KEY = 'riftdesk.layouts.v1';
export const LAYOUTS_VERSION = 1 as const;

export const MIN_ITEM_SIZE = 5;
export const MAX_LAYOUTS = 64;
export const MAX_ITEMS_PER_LAYOUT = 80;
export const MAX_KEYS_PER_ITEM = 5;
export const MAX_LAYOUT_NAME = 48;
export const MAX_LABEL_LENGTH = 24;
export const MIN_OPACITY = 0.15;
export const MAX_OPACITY = 1;
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 72;
export const DEFAULT_FONT_SIZE = 15;
export const DEFAULT_ITEM_COLOR: OverlayColor = 'lime';

export const OVERLAY_COLORS: readonly OverlayColor[] = ['lime', 'cyan', 'pink', 'amber', 'violet'];
export const MOUSE_BUTTON_NAMES: readonly MouseButtonName[] = ['left', 'right', 'middle'];
export const ITEM_TYPES: readonly OverlayItemType[] = ['key', 'mouse', 'look'];

export const BUILTIN_FPS_ID = 'builtin-fps-twin-thumb';
export const BUILTIN_WASD_ID = 'builtin-wasd-essentials';

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

let idCounter = 0;

export function makeId(prefix: string): string {
  idCounter += 1;
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(36)
    .padStart(4, '0');
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}${rand}`;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keep an item rect inside the stage and at least MIN_ITEM_SIZE big. */
export function clampRect(rect: { x: number; y: number; w: number; h: number }): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  const w = clampNumber(Number.isFinite(rect.w) ? rect.w : 10, MIN_ITEM_SIZE, 100);
  const h = clampNumber(Number.isFinite(rect.h) ? rect.h : 10, MIN_ITEM_SIZE, 100);
  const x = clampNumber(Number.isFinite(rect.x) ? rect.x : 0, 0, 100 - w);
  const y = clampNumber(Number.isFinite(rect.y) ? rect.y : 0, 0, 100 - h);
  return { x: round2(x), y: round2(y), w: round2(w), h: round2(h) };
}

export function clampOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return round2(clampNumber(value, MIN_OPACITY, MAX_OPACITY));
}

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_FONT_SIZE;
  return Math.round(clampNumber(value, MIN_FONT_SIZE, MAX_FONT_SIZE));
}

/** Trim + cap a label; falls back to the derived label when empty. */
export function sanitizeLabel(label: unknown, fallback: string): string {
  const raw = typeof label === 'string' ? label.trim() : '';
  return (raw || fallback).slice(0, MAX_LABEL_LENGTH);
}

export function defaultMouseLabel(button: MouseButtonName): string {
  return button === 'left' ? 'LMB' : button === 'right' ? 'RMB' : 'MMB';
}

/** Label shown on an item: its own label, or one derived from its binding. */
export function itemDisplayLabel(item: OverlayItem): string {
  if (item.label) return item.label;
  if (item.type === 'key') return item.keys && item.keys.length > 0 ? comboLabel(item.keys) : 'Key';
  if (item.type === 'mouse') return defaultMouseLabel(item.button ?? 'left');
  return 'Look';
}

export function defaultLabelFor(item: Pick<OverlayItem, 'type' | 'keys' | 'button'>): string {
  if (item.type === 'key') return item.keys && item.keys.length > 0 ? comboLabel(item.keys) : 'Key';
  if (item.type === 'mouse') return defaultMouseLabel(item.button ?? 'left');
  return 'Look';
}

/* ------------------------------------------------------------------ */
/* Item factories                                                      */
/* ------------------------------------------------------------------ */

export interface ItemRectInput {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

function withId(): string {
  return makeId('item');
}

export function createKeyItem(keys: readonly string[], rect: ItemRectInput = {}, label?: string): OverlayItem {
  const clean = sanitizeKeys(keys);
  const safeKeys = clean.length > 0 ? clean : ['Space'];
  const r = clampRect({ x: rect.x ?? 44, y: rect.y ?? 44, w: rect.w ?? 10, h: rect.h ?? 15 });
  return {
    id: withId(),
    type: 'key',
    label: sanitizeLabel(label, comboLabel(safeKeys)),
    keys: safeKeys,
    color: 'lime',
    fontSize: DEFAULT_FONT_SIZE,
    ...r,
  };
}

export function createMouseItem(button: MouseButtonName = 'left', rect: ItemRectInput = {}, label?: string): OverlayItem {
  const r = clampRect({ x: rect.x ?? 70, y: rect.y ?? 48, w: rect.w ?? 11, h: rect.h ?? 17 });
  return {
    id: withId(),
    type: 'mouse',
    label: sanitizeLabel(label, defaultMouseLabel(button)),
    button,
    color: 'pink',
    fontSize: DEFAULT_FONT_SIZE,
    ...r,
  };
}

export function createLookItem(rect: ItemRectInput = {}, label?: string): OverlayItem {
  const r = clampRect({ x: rect.x ?? 68, y: rect.y ?? 32, w: rect.w ?? 27, h: rect.h ?? 46 });
  return {
    id: withId(),
    type: 'look',
    label: sanitizeLabel(label, 'Look'),
    color: 'cyan',
    fontSize: 13,
    ...r,
  };
}

/** Dedupe, trim and cap a key combo (1–5 codes). */
export function sanitizeKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  const out: string[] = [];
  for (const k of keys) {
    if (typeof k !== 'string') continue;
    const code = k.trim();
    if (!code || out.includes(code)) continue;
    out.push(code);
    if (out.length >= MAX_KEYS_PER_ITEM) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Built-in layouts                                                    */
/* ------------------------------------------------------------------ */

function keyItem(
  id: string,
  label: string,
  keys: string[],
  x: number,
  y: number,
  w: number,
  h: number,
  color: OverlayColor = 'lime',
): OverlayItem {
  return { id, type: 'key', label, keys, x, y, w, h, color, fontSize: 15 };
}

export function createBuiltinFpsLayout(): Layout {
  return {
    id: BUILTIN_FPS_ID,
    name: 'FPS Twin-Thumb',
    opacity: 1,
    items: [
      keyItem('fps-tab', 'Tab', ['Tab'], 3, 13, 9, 11, 'cyan'),
      keyItem('fps-w', 'W', ['KeyW'], 8, 26, 9, 13),
      keyItem('fps-a', 'A', ['KeyA'], 2, 41, 9, 13),
      keyItem('fps-s', 'S', ['KeyS'], 8, 41, 9, 13),
      keyItem('fps-d', 'D', ['KeyD'], 14, 41, 9, 13),
      keyItem('fps-shift', 'Shift', ['ShiftLeft'], 2, 56, 11, 12, 'amber'),
      keyItem('fps-space', 'Space', ['Space'], 14, 56, 14, 12, 'amber'),
      keyItem('fps-e', 'E', ['KeyE'], 24, 26, 9, 13),
      keyItem('fps-q', 'Q', ['KeyQ'], 31, 26, 9, 13),
      keyItem('fps-r', 'R', ['KeyR'], 24, 41, 9, 13),
      keyItem('fps-1', '1', ['Digit1'], 31, 41, 8, 12, 'violet'),
      keyItem('fps-2', '2', ['Digit2'], 39.5, 41, 8, 12, 'violet'),
      keyItem('fps-3', '3', ['Digit3'], 48, 41, 8, 12, 'violet'),
      keyItem('fps-esc', 'Esc', ['Escape'], 88, 13, 8, 10, 'amber'),
      {
        id: 'fps-rmb',
        type: 'mouse',
        label: 'RMB',
        button: 'right',
        color: 'pink',
        fontSize: 14,
        x: 57,
        y: 28,
        w: 10,
        h: 16,
      },
      {
        id: 'fps-lmb',
        type: 'mouse',
        label: 'LMB',
        button: 'left',
        color: 'pink',
        fontSize: 14,
        x: 57,
        y: 46,
        w: 10,
        h: 16,
      },
      {
        id: 'fps-look',
        type: 'look',
        label: 'Look',
        color: 'cyan',
        fontSize: 13,
        x: 69,
        y: 30,
        w: 26,
        h: 44,
      },
    ],
  };
}

export function createBuiltinWasdLayout(): Layout {
  return {
    id: BUILTIN_WASD_ID,
    name: 'WASD Essentials',
    opacity: 1,
    items: [
      keyItem('wasd-w', 'W', ['KeyW'], 6, 30, 11, 15),
      keyItem('wasd-a', 'A', ['KeyA'], 1, 47, 11, 15),
      keyItem('wasd-s', 'S', ['KeyS'], 6, 47, 11, 15),
      keyItem('wasd-d', 'D', ['KeyD'], 11, 47, 11, 15),
      keyItem('wasd-shift', 'Shift', ['ShiftLeft'], 1, 65, 12, 12, 'amber'),
      keyItem('wasd-space', 'Space', ['Space'], 14, 65, 15, 12, 'amber'),
      keyItem('wasd-e', 'E', ['KeyE'], 20, 30, 10, 14),
      {
        id: 'wasd-rmb',
        type: 'mouse',
        label: 'RMB',
        button: 'right',
        color: 'pink',
        fontSize: 14,
        x: 58,
        y: 28,
        w: 10,
        h: 16,
      },
      {
        id: 'wasd-lmb',
        type: 'mouse',
        label: 'LMB',
        button: 'left',
        color: 'pink',
        fontSize: 14,
        x: 58,
        y: 46,
        w: 10,
        h: 16,
      },
      {
        id: 'wasd-look',
        type: 'look',
        label: 'Look',
        color: 'cyan',
        fontSize: 13,
        x: 70,
        y: 30,
        w: 27,
        h: 46,
      },
    ],
  };
}

export function createBuiltinLayouts(): Layout[] {
  return [createBuiltinFpsLayout(), createBuiltinWasdLayout()];
}

export function createDefaultStore(): LayoutStoreData {
  return {
    version: LAYOUTS_VERSION,
    activeLayoutId: BUILTIN_FPS_ID,
    layouts: createBuiltinLayouts(),
  };
}

/* ------------------------------------------------------------------ */
/* Validation / import                                                 */
/* ------------------------------------------------------------------ */

export type ValidationResult =
  | { ok: true; value: LayoutStoreData; warnings: string[] }
  | { ok: false; errors: string[] };

function fail(errors: string[]): ValidationResult {
  return { ok: false, errors };
}

function validateItem(raw: unknown, path: string, errors: string[], warnings: string[]): OverlayItem | null {
  if (!isRecord(raw)) {
    errors.push(`${path}: item must be an object.`);
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) errors.push(`${path}.id: must be a non-empty string.`);

  const type = raw.type;
  if (type !== 'key' && type !== 'mouse' && type !== 'look') {
    errors.push(`${path}.type: must be "key", "mouse" or "look" (got ${JSON.stringify(type)}).`);
    return null;
  }

  const nums: Record<'x' | 'y' | 'w' | 'h', number> = { x: 0, y: 0, w: 10, h: 10 };
  let rectOk = true;
  for (const k of ['x', 'y', 'w', 'h'] as const) {
    const v = raw[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${path}.${k}: must be a number (percent 0–100).`);
      rectOk = false;
    } else {
      nums[k] = v;
    }
  }

  let keys: string[] | undefined;
  if (type === 'key') {
    if (!Array.isArray(raw.keys) || raw.keys.length === 0) {
      errors.push(`${path}.keys: key items need 1–${MAX_KEYS_PER_ITEM} key codes.`);
    } else {
      const cleaned = sanitizeKeys(raw.keys);
      if (cleaned.length !== raw.keys.length) {
        warnings.push(`${path}.keys: removed duplicate/empty keys.`);
      }
      if (cleaned.length === 0) errors.push(`${path}.keys: key items need 1–${MAX_KEYS_PER_ITEM} key codes.`);
      else keys = cleaned;
    }
  }

  let button: MouseButtonName | undefined;
  if (type === 'mouse') {
    if (raw.button !== 'left' && raw.button !== 'right' && raw.button !== 'middle') {
      errors.push(`${path}.button: must be "left", "right" or "middle".`);
    } else {
      button = raw.button;
    }
  }

  let color: OverlayColor | undefined;
  if (raw.color !== undefined) {
    if (typeof raw.color === 'string' && (OVERLAY_COLORS as readonly string[]).includes(raw.color)) {
      color = raw.color as OverlayColor;
    } else {
      errors.push(`${path}.color: must be one of ${OVERLAY_COLORS.join(', ')}.`);
    }
  }

  let fontSize: number | undefined;
  if (raw.fontSize !== undefined) {
    if (typeof raw.fontSize !== 'number' || !Number.isFinite(raw.fontSize)) {
      errors.push(`${path}.fontSize: must be a number.`);
    } else {
      const clamped = clampFontSize(raw.fontSize);
      if (clamped !== raw.fontSize) warnings.push(`${path}.fontSize: clamped to ${clamped}.`);
      fontSize = clamped;
    }
  }

  if (!rectOk || (errors.length > 0 && !id)) return null;

  const rect = clampRect(nums);
  const fallback = defaultLabelFor({ type, keys, button });
  const label = sanitizeLabel(raw.label, fallback);
  const item: OverlayItem = {
    id,
    type,
    label,
    ...rect,
    color: color ?? (type === 'key' ? 'lime' : type === 'mouse' ? 'pink' : 'cyan'),
    fontSize: fontSize ?? (type === 'look' ? 13 : DEFAULT_FONT_SIZE),
  };
  if (type === 'key') item.keys = keys;
  if (type === 'mouse') item.button = button;
  return item;
}

function validateLayout(
  raw: unknown,
  index: number,
  errors: string[],
  warnings: string[],
): Layout | null {
  const path = `layouts[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${path}: must be an object.`);
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) errors.push(`${path}.id: must be a non-empty string.`);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) errors.push(`${path}.name: must be a non-empty string.`);
  else if (name.length > MAX_LAYOUT_NAME) errors.push(`${path}.name: must be at most ${MAX_LAYOUT_NAME} characters.`);

  let opacity: number | undefined;
  if (raw.opacity !== undefined) {
    if (typeof raw.opacity !== 'number' || !Number.isFinite(raw.opacity)) {
      errors.push(`${path}.opacity: must be a number between ${MIN_OPACITY} and ${MAX_OPACITY}.`);
    } else {
      opacity = clampOpacity(raw.opacity);
    }
  }

  let items: OverlayItem[] = [];
  if (!Array.isArray(raw.items)) {
    errors.push(`${path}.items: must be an array.`);
  } else {
    if (raw.items.length > MAX_ITEMS_PER_LAYOUT) {
      errors.push(`${path}.items: at most ${MAX_ITEMS_PER_LAYOUT} items per layout.`);
    }
    const seen = new Set<string>();
    raw.items.forEach((rawItem, i) => {
      const itemPath = `${path}.items[${i}]`;
      const before = errors.length;
      const item = validateItem(rawItem, itemPath, errors, warnings);
      if (errors.length > before || !item) return;
      if (seen.has(item.id)) {
        errors.push(`${itemPath}.id: duplicate item id "${item.id}".`);
        return;
      }
      seen.add(item.id);
      items.push(item);
    });
  }

  if (!id || !name) return null;
  const layout: Layout = { id, name, items };
  if (opacity !== undefined) layout.opacity = opacity;
  return layout;
}

/** Validate and normalize untrusted layout-store data (import / localStorage). */
export function validateLayoutStore(raw: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(raw)) return fail(['The file must contain a JSON object.']);
  if (raw.version !== LAYOUTS_VERSION) {
    errors.push(`version: expected ${LAYOUTS_VERSION} (got ${JSON.stringify(raw.version)}).`);
  }
  if (!Array.isArray(raw.layouts)) {
    errors.push('layouts: must be an array of layouts.');
    return fail(errors);
  }
  if (raw.layouts.length === 0) {
    errors.push('layouts: must contain at least one layout.');
    return fail(errors);
  }
  if (raw.layouts.length > MAX_LAYOUTS) errors.push(`layouts: at most ${MAX_LAYOUTS} layouts.`);

  const layouts: Layout[] = [];
  const seenLayoutIds = new Set<string>();
  raw.layouts.forEach((rawLayout, i) => {
    const before = errors.length;
    const layout = validateLayout(rawLayout, i, errors, warnings);
    if (errors.length > before || !layout) return;
    if (seenLayoutIds.has(layout.id)) {
      errors.push(`layouts[${i}].id: duplicate layout id "${layout.id}".`);
      return;
    }
    seenLayoutIds.add(layout.id);
    layouts.push(layout);
  });

  if (errors.length > 0) return fail(errors);

  let activeLayoutId = typeof raw.activeLayoutId === 'string' ? raw.activeLayoutId : '';
  if (!layouts.some((l) => l.id === activeLayoutId)) {
    if (activeLayoutId) warnings.push(`activeLayoutId "${activeLayoutId}" was not found; using "${layouts[0].id}".`);
    activeLayoutId = layouts[0].id;
  }

  return {
    ok: true,
    value: { version: LAYOUTS_VERSION, activeLayoutId, layouts },
    warnings,
  };
}

/** Parse JSON text and validate it. Never throws. */
export function parseLayoutStoreJSON(text: string): ValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(['The file is not valid JSON.']);
  }
  return validateLayoutStore(parsed);
}

export function serializeLayoutStore(data: LayoutStoreData): string {
  return JSON.stringify(data, null, 2);
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export type ImportResult = { ok: true; warnings: string[] } | { ok: false; errors: string[] };

export class LayoutStore {
  private data: LayoutStoreData;
  private readonly listeners = new Set<() => void>();
  private lastSaveOk = true;

  constructor(
    private readonly storage: KeyValueStore,
    private readonly storageKey: string = LAYOUTS_STORAGE_KEY,
  ) {
    this.data = this.readInitial();
  }

  private readInitial(): LayoutStoreData {
    const raw = readJSON<unknown>(this.storage, this.storageKey, null);
    if (raw === null) return createDefaultStore();
    const result = validateLayoutStore(raw);
    if (result.ok) return result.value;
    // Corrupt/old data: keep the raw copy aside and fall back to defaults.
    try {
      this.storage.setItem(`${this.storageKey}.corrupt`, JSON.stringify(raw));
    } catch {
      /* ignore quota errors */
    }
    return createDefaultStore();
  }

  private commit(next: LayoutStoreData, persist = true): void {
    this.data = next;
    if (persist) {
      this.lastSaveOk = writeJSON(this.storage, this.storageKey, next);
    }
    for (const listener of [...this.listeners]) listener();
  }

  private persistNow(): void {
    this.lastSaveOk = writeJSON(this.storage, this.storageKey, this.data);
  }

  /** True when the last localStorage write succeeded. */
  get saved(): boolean {
    return this.lastSaveOk;
  }

  /** Force a write of the current snapshot (used by the "Save" action). */
  save(): boolean {
    this.persistNow();
    for (const listener of [...this.listeners]) listener();
    return this.lastSaveOk;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): LayoutStoreData => this.data;

  get data_(): LayoutStoreData {
    return this.data;
  }

  get layouts(): Layout[] {
    return this.data.layouts;
  }

  get activeLayout(): Layout {
    return this.data.layouts.find((l) => l.id === this.data.activeLayoutId) ?? this.data.layouts[0];
  }

  getLayout(id: string): Layout | undefined {
    return this.data.layouts.find((l) => l.id === id);
  }

  /* ----------------------------- layouts ----------------------------- */

  setActiveLayout(id: string): boolean {
    if (id === this.data.activeLayoutId) return false;
    if (!this.data.layouts.some((l) => l.id === id)) return false;
    this.commit({ ...this.data, activeLayoutId: id });
    return true;
  }

  uniqueLayoutName(base: string): string {
    const wanted = base.trim().slice(0, MAX_LAYOUT_NAME) || 'Layout';
    const names = new Set(this.data.layouts.map((l) => l.name.toLowerCase()));
    if (!names.has(wanted.toLowerCase())) return wanted;
    for (let n = 2; n < 1000; n++) {
      const suffix = ` ${n}`;
      const candidate = `${wanted.slice(0, MAX_LAYOUT_NAME - suffix.length)}${suffix}`;
      if (!names.has(candidate.toLowerCase())) return candidate;
    }
    return wanted;
  }

  addLayout(name?: string): Layout | null {
    if (this.data.layouts.length >= MAX_LAYOUTS) return null;
    const layout: Layout = {
      id: makeId('layout'),
      name: this.uniqueLayoutName(name && name.trim() ? name : 'New layout'),
      items: [],
      opacity: 1,
    };
    this.commit({ ...this.data, activeLayoutId: layout.id, layouts: [...this.data.layouts, layout] });
    return layout;
  }

  renameLayout(id: string, name: string): boolean {
    const trimmed = name.trim().slice(0, MAX_LAYOUT_NAME);
    if (!trimmed) return false;
    const idx = this.data.layouts.findIndex((l) => l.id === id);
    if (idx < 0 || this.data.layouts[idx].name === trimmed) return false;
    const layouts = this.data.layouts.slice();
    layouts[idx] = { ...layouts[idx], name: trimmed };
    this.commit({ ...this.data, layouts });
    return true;
  }

  duplicateLayout(id: string): Layout | null {
    if (this.data.layouts.length >= MAX_LAYOUTS) return null;
    const idx = this.data.layouts.findIndex((l) => l.id === id);
    if (idx < 0) return null;
    const source = this.data.layouts[idx];
    const copy: Layout = {
      id: makeId('layout'),
      name: this.uniqueLayoutName(`${source.name} copy`),
      items: source.items.map((item) => ({ ...item, id: makeId('item'), keys: item.keys ? [...item.keys] : undefined })),
      opacity: source.opacity ?? 1,
    };
    const layouts = this.data.layouts.slice();
    layouts.splice(idx + 1, 0, copy);
    this.commit({ ...this.data, activeLayoutId: copy.id, layouts });
    return copy;
  }

  deleteLayout(id: string): boolean {
    if (this.data.layouts.length <= 1) return false;
    const idx = this.data.layouts.findIndex((l) => l.id === id);
    if (idx < 0) return false;
    const layouts = this.data.layouts.filter((l) => l.id !== id);
    let activeLayoutId = this.data.activeLayoutId;
    if (activeLayoutId === id) {
      activeLayoutId = layouts[Math.min(idx, layouts.length - 1)].id;
    }
    this.commit({ ...this.data, activeLayoutId, layouts });
    return true;
  }

  setOpacity(layoutId: string, opacity: number): boolean {
    const idx = this.data.layouts.findIndex((l) => l.id === layoutId);
    if (idx < 0) return false;
    const next = clampOpacity(opacity);
    if ((this.data.layouts[idx].opacity ?? 1) === next) return false;
    const layouts = this.data.layouts.slice();
    layouts[idx] = { ...layouts[idx], opacity: next };
    this.commit({ ...this.data, layouts });
    return true;
  }

  /* ------------------------------ items ------------------------------ */

  private withLayoutItems(layoutId: string, mutate: (items: OverlayItem[]) => OverlayItem[] | null): boolean {
    const idx = this.data.layouts.findIndex((l) => l.id === layoutId);
    if (idx < 0) return false;
    const nextItems = mutate(this.data.layouts[idx].items.slice());
    if (nextItems === null) return false;
    const layouts = this.data.layouts.slice();
    layouts[idx] = { ...layouts[idx], items: nextItems };
    this.commit({ ...this.data, layouts });
    return true;
  }

  addItem(layoutId: string, item: OverlayItem): OverlayItem | null {
    let added: OverlayItem | null = null;
    const ok = this.withLayoutItems(layoutId, (items) => {
      if (items.length >= MAX_ITEMS_PER_LAYOUT) return null;
      added = { ...item, ...clampRect(item) };
      return [...items, added];
    });
    return ok ? added : null;
  }

  updateItem(layoutId: string, itemId: string, patch: Partial<OverlayItem>): OverlayItem | null {
    let updated: OverlayItem | null = null;
    const ok = this.withLayoutItems(layoutId, (items) => {
      const idx = items.findIndex((it) => it.id === itemId);
      if (idx < 0) return null;
      const current = items[idx];
      const merged: OverlayItem = { ...current, ...patch, id: current.id, type: current.type };
      // Never let a patch swap the item's type/binding into an invalid shape.
      if (merged.type === 'key') {
        const keys = sanitizeKeys(patch.keys ?? current.keys);
        merged.keys = keys.length > 0 ? keys : current.keys ?? ['Space'];
        delete merged.button;
      } else if (merged.type === 'mouse') {
        merged.button = patch.button ?? current.button ?? 'left';
        delete merged.keys;
      } else {
        delete merged.keys;
        delete merged.button;
      }
      if (patch.label !== undefined) {
        merged.label = sanitizeLabel(patch.label, defaultLabelFor(merged));
      }
      if (patch.color !== undefined && !(OVERLAY_COLORS as readonly string[]).includes(patch.color)) {
        merged.color = current.color ?? DEFAULT_ITEM_COLOR;
      }
      merged.fontSize = clampFontSize(patch.fontSize ?? current.fontSize ?? DEFAULT_FONT_SIZE);
      Object.assign(merged, clampRect(merged));
      updated = merged;
      items[idx] = merged;
      return items;
    });
    return ok ? updated : null;
  }

  removeItem(layoutId: string, itemId: string): boolean {
    return this.withLayoutItems(layoutId, (items) => {
      const idx = items.findIndex((it) => it.id === itemId);
      if (idx < 0) return null;
      items.splice(idx, 1);
      return items;
    });
  }

  duplicateItem(layoutId: string, itemId: string): OverlayItem | null {
    let copy: OverlayItem | null = null;
    const ok = this.withLayoutItems(layoutId, (items) => {
      if (items.length >= MAX_ITEMS_PER_LAYOUT) return null;
      const idx = items.findIndex((it) => it.id === itemId);
      if (idx < 0) return null;
      const source = items[idx];
      copy = {
        ...source,
        id: makeId('item'),
        keys: source.keys ? [...source.keys] : undefined,
        ...clampRect({ x: source.x + 3, y: source.y + 3, w: source.w, h: source.h }),
      };
      items.splice(idx + 1, 0, copy);
      return items;
    });
    return ok ? copy : null;
  }

  /** Restore the built-in layouts (replacing any edited copies), keeping user layouts. */
  resetBuiltins(): boolean {
    const builtins = createBuiltinLayouts();
    const builtinIds = new Set(builtins.map((l) => l.id));
    const userLayouts = this.data.layouts.filter((l) => !builtinIds.has(l.id));
    if (builtins.length + userLayouts.length > MAX_LAYOUTS) return false;
    const layouts = [...builtins, ...userLayouts];
    const activeLayoutId = layouts.some((l) => l.id === this.data.activeLayoutId)
      ? this.data.activeLayoutId
      : layouts[0].id;
    this.commit({ ...this.data, layouts, activeLayoutId });
    return true;
  }

  /* --------------------------- import/export ------------------------- */

  exportJSON(): string {
    return serializeLayoutStore(this.data);
  }

  importJSON(text: string): ImportResult {
    const result = parseLayoutStoreJSON(text);
    if (!result.ok) return { ok: false, errors: result.errors };
    this.commit(result.value);
    return { ok: true, warnings: result.warnings };
  }

  /** Replace everything with defaults (used by tests and "reset everything"). */
  resetAll(): void {
    this.commit(createDefaultStore());
  }
}

let sharedStore: LayoutStore | null = null;

/** Singleton store bound to appStorage(); lazily created. */
export function getLayoutStore(): LayoutStore {
  if (!sharedStore) sharedStore = new LayoutStore(appStorage());
  return sharedStore;
}

/** Test seam: inject a store (or reset to null). */
export function setLayoutStore(store: LayoutStore | null): void {
  sharedStore = store;
}
