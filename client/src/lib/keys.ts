/**
 * Supported physical key codes (docs/PROTOCOL.md §3) plus display helpers.
 */

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `Key${c}`);
const DIGITS = '0123456789'.split('').map((d) => `Digit${d}`);
const PUNCTUATION = [
  'Backquote',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Backslash',
  'Semicolon',
  'Quote',
  'Comma',
  'Period',
  'Slash',
  'IntlBackslash',
];
const CONTROL = [
  'Escape',
  'Tab',
  'CapsLock',
  'Enter',
  'Backspace',
  'Space',
  'Insert',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
];
const MODIFIERS = [
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'ContextMenu',
];
const FUNCTION_KEYS = Array.from({ length: 12 }, (_, i) => `F${i + 1}`);
const LOCKS = ['NumLock', 'ScrollLock'];
const NUMPAD = [
  ...'0123456789'.split('').map((d) => `Numpad${d}`),
  'NumpadAdd',
  'NumpadSubtract',
  'NumpadMultiply',
  'NumpadDivide',
  'NumpadDecimal',
  'NumpadEnter',
];

/** Every `KeyboardEvent.code` the host is required to map (protocol §3). */
export const SUPPORTED_KEY_CODES: readonly string[] = [
  ...LETTERS,
  ...DIGITS,
  ...PUNCTUATION,
  ...CONTROL,
  ...MODIFIERS,
  ...FUNCTION_KEYS,
  ...LOCKS,
  ...NUMPAD,
];

const SUPPORTED_SET = new Set(SUPPORTED_KEY_CODES);

/** Modifier codes in canonical combo order (Shift, Ctrl, Alt, Meta; left before right). */
export const MODIFIER_CODES: readonly string[] = [
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
];

const MODIFIER_SET = new Set(MODIFIER_CODES);

export function isSupportedKeyCode(code: string): boolean {
  return SUPPORTED_SET.has(code);
}

export function isModifierCode(code: string): boolean {
  return MODIFIER_SET.has(code);
}

const KEY_LABELS: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  IntlBackslash: '\\',
  Escape: 'Esc',
  Tab: 'Tab',
  CapsLock: 'Caps',
  Enter: 'Enter',
  Backspace: 'Bksp',
  Space: 'Space',
  Insert: 'Ins',
  Delete: 'Del',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  ShiftLeft: 'Shift',
  ShiftRight: 'RShift',
  ControlLeft: 'Ctrl',
  ControlRight: 'RCtrl',
  AltLeft: 'Alt',
  AltRight: 'RAlt',
  MetaLeft: 'Meta',
  MetaRight: 'RMeta',
  ContextMenu: 'Menu',
  NumLock: 'NumLk',
  ScrollLock: 'ScrLk',
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  NumpadMultiply: 'Num*',
  NumpadDivide: 'Num/',
  NumpadDecimal: 'Num.',
  NumpadEnter: 'NumEnter',
};

/** Short human label for a physical key code. */
export function keyLabel(code: string): string {
  if (KEY_LABELS[code]) return KEY_LABELS[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `Num${code.slice(6)}`;
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  return code;
}

/** `["ShiftLeft","KeyW"]` → `"Shift+W"`. */
export function comboLabel(keys: readonly string[]): string {
  return keys.map(keyLabel).join('+');
}

/** True when the event target is a text-entry surface that must keep its keys. */
export function isTypingTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return el.isContentEditable === true;
}

/**
 * Build the combo for a non-modifier key pressed while modifiers are held:
 * held modifiers in canonical order followed by the key. Deduped, capped at 5.
 */
export function buildCombo(heldModifiers: Iterable<string>, key: string): string[] {
  const held = new Set(heldModifiers);
  const ordered = MODIFIER_CODES.filter((m) => held.has(m));
  const combo: string[] = [];
  for (const code of [...ordered, key]) {
    if (code && !combo.includes(code)) combo.push(code);
  }
  return combo.slice(0, 5);
}

/** Common keys offered by the editor's quick picker. */
export const QUICK_KEY_GROUPS: { title: string; keys: string[] }[] = [
  { title: 'Move', keys: ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft'] },
  { title: 'Actions', keys: ['KeyE', 'KeyQ', 'KeyR', 'KeyF', 'KeyG', 'KeyC', 'KeyV', 'KeyB'] },
  { title: 'Numbers', keys: ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5'] },
  { title: 'System', keys: ['Escape', 'Tab', 'Enter', 'ControlLeft', 'AltLeft', 'Backspace'] },
  { title: 'Mouse / Look', keys: ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyM'] },
];

/** Flat list of quick-pick keys (deduped). */
export const QUICK_KEYS: readonly string[] = Array.from(
  new Set(QUICK_KEY_GROUPS.flatMap((group) => group.keys)),
);
