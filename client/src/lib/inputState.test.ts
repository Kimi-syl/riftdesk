import { describe, expect, it } from 'vitest';
import { InputStateManager, type InputOutbound } from './inputState';
import { KeyboardCapture, KEYBOARD_SOURCE } from './keyboard';

function setup() {
  const sent: InputOutbound[] = [];
  const manager = new InputStateManager((msg) => sent.push(msg));
  return { sent, manager };
}

describe('InputStateManager — key refcounts', () => {
  it('announces every source hold and release so the host can refcount by source', () => {
    const { sent, manager } = setup();
    expect(manager.pressKey('KeyW', 'kbd')).toBe(true);
    expect(manager.pressKey('KeyW', 'pad:w:1')).toBe(true);
    expect(sent).toEqual([
      { type: 'key', action: 'down', code: 'KeyW', source: 'kbd' },
      { type: 'key', action: 'down', code: 'KeyW', source: 'pad:w:1' },
    ]);

    expect(manager.releaseKey('KeyW', 'kbd')).toBe(true);
    expect(manager.isKeyHeld('KeyW')).toBe(true);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ type: 'key', action: 'up', code: 'KeyW', source: 'kbd' });
    expect(manager.releaseKey('KeyW', 'pad:w:1')).toBe(true);
    expect(manager.isKeyHeld('KeyW')).toBe(false);
    expect(sent).toHaveLength(4);
    expect(sent[3]).toEqual({ type: 'key', action: 'up', code: 'KeyW', source: 'pad:w:1' });
  });

  it('releasing a source while another still holds emits only that source up', () => {
    const { sent, manager } = setup();
    manager.holdKeys(['KeyW'], 'pad:fps-w:1');
    manager.holdKeys(['KeyW'], 'pad:fps-w:2');
    sent.length = 0;
    // First finger lifts: the key stays held, but the host must hear that
    // source 1 let go (otherwise the second finger's later up leaves source 1
    // stuck down on the host).
    manager.releaseSource('pad:fps-w:1');
    expect(manager.isKeyHeld('KeyW')).toBe(true);
    expect(sent).toEqual([{ type: 'key', action: 'up', code: 'KeyW', source: 'pad:fps-w:1' }]);
    sent.length = 0;
    manager.releaseSource('pad:fps-w:2');
    expect(manager.isKeyHeld('KeyW')).toBe(false);
    expect(sent).toEqual([{ type: 'key', action: 'up', code: 'KeyW', source: 'pad:fps-w:2' }]);
  });

  it('multi-touch pointers on one pad send down/up per pointer source', () => {
    const { sent, manager } = setup();
    manager.holdKeys(['KeyW'], 'pad:fps-w:1');
    manager.holdKeys(['KeyW'], 'pad:fps-w:2');
    manager.releaseKeys(['KeyW'], 'pad:fps-w:1');
    manager.releaseKeys(['KeyW'], 'pad:fps-w:2');
    expect(sent.map((m) => (m.type === 'key' ? `${m.action}:${m.source}` : m.type))).toEqual([
      'down:pad:fps-w:1',
      'down:pad:fps-w:2',
      'up:pad:fps-w:1',
      'up:pad:fps-w:2',
    ]);
  });

  it('ignores duplicate downs from the same source and unknown releases', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyA', 'kbd');
    manager.pressKey('KeyA', 'kbd');
    expect(sent).toHaveLength(1);
    expect(manager.releaseKey('KeyA', 'nobody')).toBe(false);
    expect(manager.releaseKey('KeyZ', 'kbd')).toBe(false);
    expect(manager.isKeyHeld('KeyA')).toBe(true);
  });

  it('tracks held codes and sources', () => {
    const { manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.pressKey('KeyD', 'kbd');
    manager.pressKey('Space', 'pad:space:1');
    expect(manager.heldKeyCodes().sort()).toEqual(['KeyD', 'KeyW', 'Space'].sort());
    expect(manager.heldSources().sort()).toEqual(['kbd', 'pad:space:1']);
    expect(manager.isKeyHeldBy('KeyW', 'kbd')).toBe(true);
    expect(manager.isKeyHeldBy('KeyW', 'pad:space:1')).toBe(false);
    expect(manager.hasHeldInput()).toBe(true);
  });

  it('keeps keyboard and overlay holds independent for the same key', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.pressKey('KeyW', 'pad:w:1');
    manager.releaseSource('kbd');
    expect(manager.isKeyHeld('KeyW')).toBe(true);
    // The key stays held, but the host is told the keyboard source let go.
    const ups = sent.filter((m) => m.type === 'key' && m.action === 'up');
    expect(ups).toEqual([{ type: 'key', action: 'up', code: 'KeyW', source: 'kbd' }]);
    manager.releaseSource('pad:w:1');
    expect(manager.isKeyHeld('KeyW')).toBe(false);
    expect(sent.at(-1)).toEqual({ type: 'key', action: 'up', code: 'KeyW', source: 'pad:w:1' });
  });
});

describe('InputStateManager — combos', () => {
  it('holds and releases every key under one source', () => {
    const { sent, manager } = setup();
    const pressed = manager.holdKeys(['ShiftLeft', 'KeyW'], 'pad:combo:1');
    expect(pressed).toEqual(['ShiftLeft', 'KeyW']);
    expect(sent).toEqual([
      { type: 'key', action: 'down', code: 'ShiftLeft', source: 'pad:combo:1' },
      { type: 'key', action: 'down', code: 'KeyW', source: 'pad:combo:1' },
    ]);
    const released = manager.releaseKeys(['ShiftLeft', 'KeyW'], 'pad:combo:1');
    expect(released).toEqual(['KeyW', 'ShiftLeft']);
    expect(manager.hasHeldInput()).toBe(false);
    expect(sent.slice(2)).toEqual([
      { type: 'key', action: 'up', code: 'KeyW', source: 'pad:combo:1' },
      { type: 'key', action: 'up', code: 'ShiftLeft', source: 'pad:combo:1' },
    ]);
  });

  it('overlapping combos from different sources keep shared keys held', () => {
    const { manager } = setup();
    manager.holdKeys(['ShiftLeft', 'KeyW'], 'pad:1');
    manager.holdKeys(['KeyW', 'KeyE'], 'pad:2');
    manager.releaseKeys(['ShiftLeft', 'KeyW'], 'pad:1');
    expect(manager.isKeyHeld('ShiftLeft')).toBe(false);
    expect(manager.isKeyHeld('KeyW')).toBe(true);
    expect(manager.isKeyHeld('KeyE')).toBe(true);
  });
});

describe('InputStateManager — mouse buttons', () => {
  it('refcounts buttons per source and emits button + source', () => {
    const { sent, manager } = setup();
    expect(manager.pressButton('left', 'canvas')).toBe(true);
    expect(manager.pressButton('left', 'pad:lmb:2')).toBe(true);
    expect(sent).toEqual([
      { type: 'mouse', action: 'down', button: 'left', source: 'canvas' },
      { type: 'mouse', action: 'down', button: 'left', source: 'pad:lmb:2' },
    ]);
    manager.releaseButton('left', 'canvas');
    expect(manager.isButtonHeld('left')).toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'mouse', action: 'up', button: 'left', source: 'canvas' });
    manager.releaseButton('left', 'pad:lmb:2');
    expect(manager.isButtonHeld('left')).toBe(false);
    expect(sent.at(-1)).toEqual({ type: 'mouse', action: 'up', button: 'left', source: 'pad:lmb:2' });
  });

  it('releaseSource releases keys and buttons held by that source only', () => {
    const { manager } = setup();
    manager.pressKey('KeyW', 'pad:1');
    manager.pressButton('right', 'pad:1');
    manager.pressKey('KeyA', 'pad:2');
    const released = manager.releaseSource('pad:1');
    expect(released.keys).toEqual(['KeyW']);
    expect(released.buttons).toEqual(['right']);
    expect(manager.isKeyHeld('KeyA')).toBe(true);
    expect(manager.isButtonHeld('right')).toBe(false);
  });
});

describe('InputStateManager — release all', () => {
  it('emits ups for everything held, then a releaseAll message', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.pressKey('Space', 'pad:space:1');
    manager.pressButton('left', 'canvas');
    sent.length = 0;
    const result = manager.releaseAll({ sendReleaseAll: true });
    expect(result.keys.sort()).toEqual(['KeyW', 'Space'].sort());
    expect(result.buttons).toEqual(['left']);
    expect(manager.hasHeldInput()).toBe(false);
    expect(sent.filter((m) => m.type === 'releaseAll')).toHaveLength(1);
    expect(sent.at(-1)).toEqual({ type: 'releaseAll' });
    expect(sent.filter((m) => m.type === 'key' && m.action === 'up')).toHaveLength(2);
    expect(sent.filter((m) => m.type === 'mouse' && m.action === 'up')).toHaveLength(1);
  });

  it('does not emit releaseAll when not requested, and is idempotent', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.releaseAll();
    manager.releaseAll({ sendReleaseAll: true });
    expect(sent.filter((m) => m.type === 'releaseAll')).toHaveLength(1);
    expect(sent.filter((m) => m.type === 'key' && m.action === 'up')).toHaveLength(1);
  });

  it('clear() forgets local state silently', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    sent.length = 0;
    manager.clear();
    expect(manager.hasHeldInput()).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('forceReleaseKey/Button free a key regardless of holder', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.pressButton('left', 'canvas');
    manager.forceReleaseKey('KeyW');
    manager.forceReleaseButton('left');
    expect(manager.hasHeldInput()).toBe(false);
    expect(sent.at(-2)).toMatchObject({ type: 'key', action: 'up', code: 'KeyW' });
    expect(sent.at(-1)).toMatchObject({ type: 'mouse', action: 'up', button: 'left' });
  });

  it('forceReleaseKey/Button emit an up for every source holding the input', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.pressKey('KeyW', 'pad:w:1');
    manager.pressButton('left', 'canvas');
    manager.pressButton('left', 'pad:lmb:2');
    sent.length = 0;
    manager.forceReleaseKey('KeyW');
    manager.forceReleaseButton('left');
    expect(manager.hasHeldInput()).toBe(false);
    expect(sent.filter((m) => m.type === 'key' && m.action === 'up').map((m) => (m.type === 'key' ? m.source : ''))).toEqual(['kbd', 'pad:w:1']);
    expect(sent.filter((m) => m.type === 'mouse' && m.action === 'up').map((m) => (m.type === 'mouse' ? m.source : ''))).toEqual(['canvas', 'pad:lmb:2']);
  });

  it('releaseAll emits an up for every source of a shared key before releaseAll', () => {
    const { sent, manager } = setup();
    manager.pressKey('KeyW', 'kbd');
    manager.pressKey('KeyW', 'pad:w:1');
    manager.pressKey('KeyA', 'pad:a:2');
    sent.length = 0;
    manager.releaseAll({ sendReleaseAll: true });
    expect(manager.hasHeldInput()).toBe(false);
    expect(sent.filter((m) => m.type === 'key' && m.action === 'up')).toHaveLength(3);
    expect(sent.at(-1)).toEqual({ type: 'releaseAll' });
  });
});

describe('KeyboardCapture', () => {
  it('forwards supported codes with source kbd while enabled', () => {
    const { sent, manager } = setup();
    const capture = new KeyboardCapture(manager);
    capture.enable();
    expect(capture.handleKeyDown({ code: 'KeyW' })).toBe(true);
    expect(capture.handleKeyUp({ code: 'KeyW' })).toBe(true);
    expect(sent).toEqual([
      { type: 'key', action: 'down', code: 'KeyW', source: KEYBOARD_SOURCE },
      { type: 'key', action: 'up', code: 'KeyW', source: KEYBOARD_SOURCE },
    ]);
  });

  it('ignores auto-repeat, editable targets, unsupported codes and disabled state', () => {
    const { sent, manager } = setup();
    const capture = new KeyboardCapture(manager);
    // disabled
    expect(capture.handleKeyDown({ code: 'KeyW' })).toBe(false);
    expect(sent).toHaveLength(0);
    capture.enable();
    // editable target
    expect(capture.handleKeyDown({ code: 'KeyW', editable: true })).toBe(false);
    expect(sent).toHaveLength(0);
    // unsupported code
    expect(capture.handleKeyDown({ code: 'LaunchMail' })).toBe(false);
    expect(sent).toHaveLength(0);
    // repeat is swallowed but not forwarded
    capture.handleKeyDown({ code: 'KeyW' });
    expect(capture.handleKeyDown({ code: 'KeyW', repeat: true })).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('forwards modifier keys and combos as separate downs/ups', () => {
    const { sent, manager } = setup();
    const capture = new KeyboardCapture(manager);
    capture.enable();
    capture.handleKeyDown({ code: 'ShiftLeft' });
    capture.handleKeyDown({ code: 'KeyW' });
    capture.handleKeyUp({ code: 'KeyW' });
    capture.handleKeyUp({ code: 'ShiftLeft' });
    expect(sent.map((m) => (m.type === 'key' ? `${m.action}:${m.code}` : m.type))).toEqual([
      'down:ShiftLeft',
      'down:KeyW',
      'up:KeyW',
      'up:ShiftLeft',
    ]);
  });

  it('disable() releases everything held and stops forwarding', () => {
    const { sent, manager } = setup();
    const capture = new KeyboardCapture(manager);
    capture.enable();
    capture.handleKeyDown({ code: 'KeyW' });
    capture.handleKeyDown({ code: 'Space' });
    const released = capture.disable();
    expect(released.sort()).toEqual(['KeyW', 'Space'].sort());
    expect(manager.hasHeldInput()).toBe(false);
    expect(capture.handleKeyDown({ code: 'KeyA' })).toBe(false);
    expect(sent.filter((m) => m.type === 'key' && m.action === 'up')).toHaveLength(2);
  });

  it('releaseAll() keeps capture enabled but lets go of every key', () => {
    const { manager } = setup();
    const capture = new KeyboardCapture(manager);
    capture.enable();
    capture.handleKeyDown({ code: 'KeyW' });
    capture.releaseAll();
    expect(capture.isEnabled).toBe(true);
    expect(capture.heldCodes).toEqual([]);
    expect(manager.hasHeldInput()).toBe(false);
  });

  it('keyup still releases a held key when capture is off or target becomes editable', () => {
    const { manager } = setup();
    const capture = new KeyboardCapture(manager);
    capture.enable();
    capture.handleKeyDown({ code: 'KeyW' });
    capture.disable();
    // re-press, then simulate focus moving into an input before keyup arrives
    capture.enable();
    capture.handleKeyDown({ code: 'KeyD' });
    capture.handleKeyUp({ code: 'KeyD', editable: true });
    expect(manager.isKeyHeld('KeyD')).toBe(false);
    expect(capture.heldCodes).toEqual([]);
  });
});
