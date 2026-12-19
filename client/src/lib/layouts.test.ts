import { describe, expect, it } from 'vitest';
import {
  BUILTIN_FPS_ID,
  BUILTIN_WASD_ID,
  LAYOUTS_STORAGE_KEY,
  LayoutStore,
  MAX_KEYS_PER_ITEM,
  MAX_LABEL_LENGTH,
  MAX_LAYOUTS,
  MAX_OPACITY,
  MIN_OPACITY,
  clampFontSize,
  clampOpacity,
  clampRect,
  createBuiltinLayouts,
  createDefaultStore,
  createKeyItem,
  createLookItem,
  createMouseItem,
  defaultLabelFor,
  itemDisplayLabel,
  parseLayoutStoreJSON,
  sanitizeKeys,
  validateLayoutStore,
} from './layouts';
import { createMemoryStore } from './storage';

function freshStore() {
  const storage = createMemoryStore();
  return { storage, store: new LayoutStore(storage) };
}

describe('built-in layouts', () => {
  it('default store validates cleanly', () => {
    const result = validateLayoutStore(createDefaultStore());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.activeLayoutId).toBe(BUILTIN_FPS_ID);
      expect(result.value.layouts.map((l) => l.id)).toEqual([BUILTIN_FPS_ID, BUILTIN_WASD_ID]);
      expect(result.warnings).toEqual([]);
    }
  });

  it('FPS Twin-Thumb includes keys, mouse buttons and a look pad, all inside the stage', () => {
    const fps = createBuiltinLayouts()[0];
    expect(fps.name).toBe('FPS Twin-Thumb');
    const types = new Set(fps.items.map((i) => i.type));
    expect(types).toEqual(new Set(['key', 'mouse', 'look']));
    for (const item of fps.items) {
      expect(item.x).toBeGreaterThanOrEqual(0);
      expect(item.y).toBeGreaterThanOrEqual(0);
      expect(item.x + item.w).toBeLessThanOrEqual(100);
      expect(item.y + item.h).toBeLessThanOrEqual(100);
      expect(item.w).toBeGreaterThanOrEqual(5);
      expect(item.h).toBeGreaterThanOrEqual(5);
    }
    const ids = fps.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    // default key bindings are supported codes
    expect(fps.items.find((i) => i.id === 'fps-w')?.keys).toEqual(['KeyW']);
    expect(fps.items.find((i) => i.id === 'fps-look')?.type).toBe('look');
  });
});

describe('rect / opacity / font clamping', () => {
  it('clampRect keeps items inside the stage and above the minimum size', () => {
    expect(clampRect({ x: -10, y: 200, w: 20, h: 20 })).toEqual({ x: 0, y: 80, w: 20, h: 20 });
    expect(clampRect({ x: 50, y: 50, w: 1, h: 1 })).toEqual({ x: 50, y: 50, w: 5, h: 5 });
    expect(clampRect({ x: 95, y: 95, w: 20, h: 20 })).toEqual({ x: 80, y: 80, w: 20, h: 20 });
    expect(clampRect({ x: NaN, y: NaN, w: NaN, h: NaN })).toEqual({ x: 0, y: 0, w: 10, h: 10 });
  });

  it('clampOpacity and clampFontSize enforce their ranges', () => {
    expect(clampOpacity(0)).toBe(MIN_OPACITY);
    expect(clampOpacity(5)).toBe(MAX_OPACITY);
    expect(clampOpacity(0.456)).toBe(0.46);
    expect(clampOpacity(NaN)).toBe(1);
    expect(clampFontSize(2)).toBe(8);
    expect(clampFontSize(500)).toBe(72);
    expect(clampFontSize(14.6)).toBe(15);
  });
});

describe('item factories and labels', () => {
  it('createKeyItem derives the label from the combo and caps keys at 5', () => {
    const item = createKeyItem(['ShiftLeft', 'KeyW', 'KeyW', '', 'KeyA', 'KeyB', 'KeyC', 'KeyD']);
    expect(item.type).toBe('key');
    expect(item.keys).toEqual(['ShiftLeft', 'KeyW', 'KeyA', 'KeyB', 'KeyC']);
    expect(item.keys).toHaveLength(MAX_KEYS_PER_ITEM);
    expect(item.label).toBe('Shift+W+A+B+C');
    expect(item.color).toBe('lime');
  });

  it('falls back to Space when no keys are given', () => {
    expect(createKeyItem([]).keys).toEqual(['Space']);
  });

  it('createMouseItem / createLookItem produce sensible defaults', () => {
    const lmb = createMouseItem('left');
    expect(lmb).toMatchObject({ type: 'mouse', button: 'left', label: 'LMB', color: 'pink' });
    const rmb = createMouseItem('right', { x: 70, y: 10, w: 12, h: 18 }, 'Fire');
    expect(rmb).toMatchObject({ label: 'Fire', button: 'right', x: 70, y: 10, w: 12, h: 18 });
    const look = createLookItem();
    expect(look).toMatchObject({ type: 'look', label: 'Look', color: 'cyan' });
    expect(look.keys).toBeUndefined();
    expect(look.button).toBeUndefined();
  });

  it('itemDisplayLabel falls back to bindings for empty labels', () => {
    expect(itemDisplayLabel({ id: 'a', type: 'key', label: '', x: 0, y: 0, w: 10, h: 10, keys: ['ShiftLeft', 'KeyW'] })).toBe('Shift+W');
    expect(itemDisplayLabel({ id: 'a', type: 'mouse', label: '', x: 0, y: 0, w: 10, h: 10, button: 'middle' })).toBe('MMB');
    expect(itemDisplayLabel({ id: 'a', type: 'look', label: '', x: 0, y: 0, w: 10, h: 10 })).toBe('Look');
    expect(itemDisplayLabel({ id: 'a', type: 'key', label: 'Jump', x: 0, y: 0, w: 10, h: 10, keys: ['Space'] })).toBe('Jump');
  });

  it('defaultLabelFor mirrors the label rules', () => {
    expect(defaultLabelFor({ type: 'key', keys: ['ControlLeft', 'KeyC'] })).toBe('Ctrl+C');
    expect(defaultLabelFor({ type: 'mouse', button: 'right' })).toBe('RMB');
    expect(defaultLabelFor({ type: 'look' })).toBe('Look');
  });

  it('sanitizeKeys trims, dedupes and caps', () => {
    expect(sanitizeKeys([' KeyW ', 'KeyW', 'KeyE'])).toEqual(['KeyW', 'KeyE']);
    expect(sanitizeKeys('KeyW')).toEqual([]);
    expect(sanitizeKeys([1, null, 'KeyA'])).toEqual(['KeyA']);
  });
});

describe('validateLayoutStore', () => {
  const base = () => createDefaultStore();

  it('rejects non-objects and wrong versions', () => {
    expect(validateLayoutStore(null).ok).toBe(false);
    expect(validateLayoutStore([]).ok).toBe(false);
    const badVersion = validateLayoutStore({ ...base(), version: 2 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.errors.join(' ')).toMatch(/version/);
  });

  it('rejects an empty layouts array', () => {
    const result = validateLayoutStore({ version: 1, activeLayoutId: 'x', layouts: [] });
    expect(result.ok).toBe(false);
  });

  it('reports clear paths for invalid items', () => {
    const store = base();
    store.layouts[0].items[0] = { ...store.layouts[0].items[0], type: 'banana' as never };
    const result = validateLayoutStore(store);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]).toContain('layouts[0].items[0].type');
      expect(result.errors[0]).toMatch(/banana/);
    }
  });

  it('rejects duplicate item ids and duplicate layout ids', () => {
    const dupItem = base();
    dupItem.layouts[0].items[1].id = dupItem.layouts[0].items[0].id;
    const r1 = validateLayoutStore(dupItem);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errors.join(' ')).toMatch(/duplicate item id/);

    const dupLayout = base();
    dupLayout.layouts[1].id = dupLayout.layouts[0].id;
    const r2 = validateLayoutStore(dupLayout);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors.join(' ')).toMatch(/duplicate layout id/);
  });

  it('requires keys on key items and a valid button on mouse items', () => {
    const noKeys = base();
    delete (noKeys.layouts[0].items.find((i) => i.type === 'key') as { keys?: string[] }).keys;
    const r1 = validateLayoutStore(noKeys);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errors.join(' ')).toMatch(/keys/);

    const badButton = base();
    badButton.layouts[0].items.find((i) => i.type === 'mouse')!.button = 'side' as never;
    const r2 = validateLayoutStore(badButton);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors.join(' ')).toMatch(/button/);
  });

  it('rejects non-numeric rects and bad colors/font sizes', () => {
    const badRect = base();
    (badRect.layouts[0].items[0] as { x: unknown }).x = '10';
    const r1 = validateLayoutStore(badRect);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errors.join(' ')).toMatch(/\.x: must be a number/);

    const badColor = base();
    badColor.layouts[0].items[0].color = 'red' as never;
    const r2 = validateLayoutStore(badColor);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors.join(' ')).toMatch(/color/);

    const badFont = base();
    (badFont.layouts[0].items[0] as { fontSize: unknown }).fontSize = 'big';
    expect(validateLayoutStore(badFont).ok).toBe(false);
  });

  it('clamps out-of-range geometry and reports warnings', () => {
    const store = base();
    const item = store.layouts[0].items[0];
    item.x = -5;
    item.y = 300;
    item.w = 500;
    const result = validateLayoutStore(store);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const fixed = result.value.layouts[0].items[0];
      expect(fixed.w).toBe(100);
      expect(fixed.x).toBe(0);
      expect(fixed.y).toBe(100 - fixed.h);
    }
  });

  it('falls back to the first layout when activeLayoutId is unknown', () => {
    const result = validateLayoutStore({ ...base(), activeLayoutId: 'gone' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.activeLayoutId).toBe(BUILTIN_FPS_ID);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  });

  it('normalizes missing labels and opacity', () => {
    const store = base();
    delete (store.layouts[0].items[0] as { label?: string }).label;
    delete store.layouts[0].opacity;
    const result = validateLayoutStore(store);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.layouts[0].items[0].label).toBeTruthy();
      expect(result.value.layouts[0].items[0].label.length).toBeLessThanOrEqual(MAX_LABEL_LENGTH);
    }
  });

  it('parseLayoutStoreJSON rejects invalid JSON without throwing', () => {
    const r = parseLayoutStoreJSON('{not json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/not valid JSON/);
    expect(parseLayoutStoreJSON('null').ok).toBe(false);
  });
});

describe('LayoutStore persistence', () => {
  it('starts with defaults and writes nothing until a change', () => {
    const { storage, store } = freshStore();
    expect(store.activeLayout.id).toBe(BUILTIN_FPS_ID);
    expect(store.layouts).toHaveLength(2);
    expect(storage.getItem(LAYOUTS_STORAGE_KEY)).toBeNull();
  });

  it('persists mutations and reloads them in a new store', () => {
    const { storage, store } = freshStore();
    store.setActiveLayout(BUILTIN_WASD_ID);
    store.renameLayout(BUILTIN_WASD_ID, 'My WASD');
    store.setOpacity(BUILTIN_WASD_ID, 0.5);
    const added = store.addItem(BUILTIN_WASD_ID, createKeyItem(['KeyF'], { x: 30, y: 30, w: 10, h: 12 }, 'Use'));
    expect(added).not.toBeNull();
    store.updateItem(BUILTIN_WASD_ID, added!.id, { x: 40, y: 40, label: 'Interact' });

    const reloaded = new LayoutStore(storage);
    expect(reloaded.activeLayout.id).toBe(BUILTIN_WASD_ID);
    expect(reloaded.activeLayout.name).toBe('My WASD');
    expect(reloaded.activeLayout.opacity).toBe(0.5);
    const item = reloaded.activeLayout.items.find((i) => i.id === added!.id);
    expect(item).toMatchObject({ label: 'Interact', x: 40, y: 40 });
  });

  it('falls back to defaults on corrupt storage and keeps a backup copy', () => {
    const storage = createMemoryStore({ [LAYOUTS_STORAGE_KEY]: '{"version":1,"layouts":"nope"}' });
    const store = new LayoutStore(storage);
    expect(store.layouts).toHaveLength(2);
    expect(storage.getItem(`${LAYOUTS_STORAGE_KEY}.corrupt`)).toContain('"nope"');
  });

  it('notifies subscribers on change and stops after unsubscribe', () => {
    const { store } = freshStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    const before = store.getSnapshot();
    store.setActiveLayout(BUILTIN_WASD_ID);
    expect(calls).toBe(1);
    expect(store.getSnapshot()).not.toBe(before);
    unsubscribe();
    store.setActiveLayout(BUILTIN_FPS_ID);
    expect(calls).toBe(1);
  });
});

describe('LayoutStore layout operations', () => {
  it('adds, renames, duplicates and deletes layouts', () => {
    const { store } = freshStore();
    const created = store.addLayout('Racing')!;
    expect(created.name).toBe('Racing');
    expect(store.activeLayout.id).toBe(created.id);
    expect(store.addLayout('Racing')!.name).toBe('Racing 2');

    expect(store.renameLayout(created.id, '  Rally  ')).toBe(true);
    expect(store.getLayout(created.id)?.name).toBe('Rally');
    expect(store.renameLayout(created.id, '   ')).toBe(false);

    store.addItem(created.id, createKeyItem(['KeyW'], {}, 'Go'));
    const sourceItemId = store.getLayout(created.id)!.items[0].id;
    const copy = store.duplicateLayout(created.id);
    expect(copy).not.toBeNull();
    expect(copy!.name).toBe('Rally copy');
    expect(copy!.items).toHaveLength(1);
    expect(copy!.items[0].id).not.toBe(sourceItemId);
    expect(store.activeLayout.id).toBe(copy!.id);

    expect(store.deleteLayout(copy!.id)).toBe(true);
    expect(store.getLayout(copy!.id)).toBeUndefined();
  });

  it('never deletes the last layout', () => {
    const { store } = freshStore();
    store.deleteLayout(BUILTIN_WASD_ID);
    expect(store.layouts).toHaveLength(1);
    expect(store.deleteLayout(BUILTIN_FPS_ID)).toBe(false);
    expect(store.layouts).toHaveLength(1);
  });

  it('caps layouts at MAX_LAYOUTS so saved data always reloads', () => {
    const { store, storage } = freshStore();
    while (store.layouts.length < MAX_LAYOUTS) {
      expect(store.addLayout()).not.toBeNull();
    }
    expect(store.layouts).toHaveLength(MAX_LAYOUTS);
    expect(store.addLayout()).toBeNull();
    expect(store.duplicateLayout(store.activeLayout.id)).toBeNull();
    expect(store.layouts).toHaveLength(MAX_LAYOUTS);

    const saved = storage.getItem(LAYOUTS_STORAGE_KEY);
    expect(saved).not.toBeNull();
    expect(validateLayoutStore(JSON.parse(saved!)).ok).toBe(true);
    expect(new LayoutStore(storage).layouts).toHaveLength(MAX_LAYOUTS);
  });

  it('refuses to reset built-ins when that would exceed the layout cap', () => {
    const { store } = freshStore();
    store.deleteLayout(BUILTIN_WASD_ID);
    store.deleteLayout(BUILTIN_FPS_ID);
    while (store.layouts.length < MAX_LAYOUTS) {
      expect(store.addLayout()).not.toBeNull();
    }
    expect(store.resetBuiltins()).toBe(false);
    expect(store.layouts).toHaveLength(MAX_LAYOUTS);
  });

  it('picks a sensible neighbour as active layout when deleting the active one', () => {
    const { store } = freshStore();
    store.setActiveLayout(BUILTIN_FPS_ID);
    store.deleteLayout(BUILTIN_FPS_ID);
    expect(store.activeLayout.id).toBe(BUILTIN_WASD_ID);
  });

  it('clamps opacity into range and ignores no-op changes', () => {
    const { store } = freshStore();
    expect(store.setOpacity(BUILTIN_FPS_ID, 0.01)).toBe(true);
    expect(store.activeLayout.opacity).toBe(MIN_OPACITY);
    expect(store.setOpacity(BUILTIN_FPS_ID, MIN_OPACITY)).toBe(false);
    store.setOpacity(BUILTIN_FPS_ID, 9);
    expect(store.activeLayout.opacity).toBe(MAX_OPACITY);
  });

  it('resetBuiltins restores built-ins while keeping user layouts', () => {
    const { store } = freshStore();
    const user = store.addLayout('Mine')!;
    store.renameLayout(BUILTIN_FPS_ID, 'Hacked');
    store.updateItem(BUILTIN_FPS_ID, 'fps-w', { keys: ['KeyZ'], label: 'Z' });
    store.resetBuiltins();
    expect(store.getLayout(BUILTIN_FPS_ID)?.name).toBe('FPS Twin-Thumb');
    expect(store.getLayout(BUILTIN_FPS_ID)?.items.find((i) => i.id === 'fps-w')?.keys).toEqual(['KeyW']);
    expect(store.getLayout(user.id)?.name).toBe('Mine');
    expect(store.activeLayout.id).toBe(user.id);
  });
});

describe('LayoutStore item operations', () => {
  it('adds, updates, duplicates and removes items', () => {
    const { store } = freshStore();
    const layoutId = BUILTIN_FPS_ID;
    const item = createMouseItem('middle', { x: 10, y: 10, w: 12, h: 16 }, 'MMB');
    expect(store.addItem(layoutId, item)).not.toBeNull();
    expect(store.activeLayout.items.some((i) => i.id === item.id)).toBe(true);

    const updated = store.updateItem(layoutId, item.id, { label: 'Middle', color: 'violet', fontSize: 18 });
    expect(updated).toMatchObject({ label: 'Middle', color: 'violet', fontSize: 18 });

    const dup = store.duplicateItem(layoutId, item.id);
    expect(dup).not.toBeNull();
    expect(dup!.id).not.toBe(item.id);
    expect(dup!.x).toBeGreaterThan(item.x);

    expect(store.removeItem(layoutId, item.id)).toBe(true);
    expect(store.removeItem(layoutId, item.id)).toBe(false);
    expect(store.activeLayout.items.some((i) => i.id === item.id)).toBe(false);
  });

  it('updateItem clamps geometry and sanitizes keys/labels', () => {
    const { store } = freshStore();
    const updated = store.updateItem(BUILTIN_FPS_ID, 'fps-w', {
      x: 99,
      y: -10,
      keys: ['ShiftLeft', 'KeyW', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY'],
      label: 'x'.repeat(100),
      fontSize: 999,
    });
    expect(updated).not.toBeNull();
    expect(updated!.x).toBe(100 - updated!.w);
    expect(updated!.y).toBe(0);
    expect(updated!.keys).toHaveLength(MAX_KEYS_PER_ITEM);
    expect(updated!.label).toHaveLength(MAX_LABEL_LENGTH);
    expect(updated!.fontSize).toBe(72);
  });

  it('updateItem cannot change an item type or clear its binding', () => {
    const { store } = freshStore();
    const updated = store.updateItem(BUILTIN_FPS_ID, 'fps-w', { type: 'look' as never, keys: [] });
    expect(updated!.type).toBe('key');
    expect(updated!.keys).toEqual(['KeyW']);
    const mouse = store.updateItem(BUILTIN_FPS_ID, 'fps-lmb', { button: undefined });
    expect(mouse!.type).toBe('mouse');
    expect(mouse!.button).toBe('left');
  });

  it('updateItem on a missing item returns null and does not notify', () => {
    const { store } = freshStore();
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    expect(store.updateItem(BUILTIN_FPS_ID, 'nope', { label: 'x' })).toBeNull();
    expect(store.removeItem(BUILTIN_FPS_ID, 'nope')).toBe(false);
    expect(calls).toBe(0);
  });

  it('rejects an invalid color patch by keeping the current color', () => {
    const { store } = freshStore();
    const updated = store.updateItem(BUILTIN_FPS_ID, 'fps-w', { color: 'red' as never });
    expect(updated!.color).toBe('lime');
  });

  it('respects the max item count', () => {
    const { store } = freshStore();
    const layout = store.addLayout('Many')!;
    for (let i = 0; i < 80; i++) {
      expect(store.addItem(layout.id, createLookItem())).not.toBeNull();
    }
    expect(store.addItem(layout.id, createLookItem())).toBeNull();
    expect(store.activeLayout.items).toHaveLength(80);
  });
});

describe('export / import', () => {
  it('exportJSON round-trips through importJSON', () => {
    const { store: a } = freshStore();
    a.addLayout('Exported');
    a.addItem(a.activeLayout.id, createKeyItem(['ShiftLeft', 'KeyW'], { x: 20, y: 20, w: 12, h: 14 }, 'Sprint'));
    const text = a.exportJSON();
    expect(JSON.parse(text)).toMatchObject({ version: 1 });

    const { store: b } = freshStore();
    const result = b.importJSON(text);
    expect(result).toEqual({ ok: true, warnings: [] });
    expect(b.layouts.map((l) => l.name)).toContain('Exported');
    const imported = b.layouts.find((l) => l.name === 'Exported')!;
    expect(imported.items[0]).toMatchObject({ label: 'Sprint', keys: ['ShiftLeft', 'KeyW'] });
  });

  it('importJSON returns errors and leaves the store untouched on invalid data', () => {
    const { store } = freshStore();
    const before = store.getSnapshot();
    const bad = store.importJSON('{"version":1,"layouts":[]}');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.length).toBeGreaterThan(0);
    expect(store.getSnapshot()).toBe(before);
    expect(store.importJSON('not json').ok).toBe(false);
    expect(store.getSnapshot()).toBe(before);
  });
});
