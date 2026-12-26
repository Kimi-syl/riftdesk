import { describe, expect, it } from 'vitest';
import {
  ACK_TIMEOUT_MS,
  FRAME_HEADER_SIZE,
  FRAME_KIND_JPEG,
  FrameError,
  MAX_REL_DELTA,
  MAX_WHEEL_DELTA,
  PING_INTERVAL_MS,
  ackMessage,
  clampRelDelta,
  clampWheelDelta,
  clipboardGetMessage,
  clipboardSetMessage,
  keyMessage,
  looksLikeJpeg,
  mouseButtonMessage,
  mouseMoveMessage,
  mouseMoveRelMessage,
  mouseWheelMessage,
  parseFrame,
  parseFrameHeader,
  parseServerMessage,
  pingMessage,
  releaseAllMessage,
  sanitizeSource,
} from './protocol';

function makeFrame(seq: number, width: number, height: number, jpeg: number[], kind = FRAME_KIND_JPEG): ArrayBuffer {
  const buffer = new ArrayBuffer(FRAME_HEADER_SIZE + jpeg.length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, seq, false);
  view.setUint16(5, width, false);
  view.setUint16(7, height, false);
  new Uint8Array(buffer).set(jpeg, FRAME_HEADER_SIZE);
  return buffer;
}

const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9];

describe('protocol constants', () => {
  it('matches docs/PROTOCOL.md', () => {
    expect(FRAME_HEADER_SIZE).toBe(9);
    expect(FRAME_KIND_JPEG).toBe(0x01);
    expect(PING_INTERVAL_MS).toBe(4000);
    expect(ACK_TIMEOUT_MS).toBe(1000);
    expect(MAX_REL_DELTA).toBe(2048);
    expect(MAX_WHEEL_DELTA).toBe(1200);
  });
});

describe('parseFrameHeader / parseFrame', () => {
  it('reads the big-endian header and exposes the JPEG payload', () => {
    const buffer = makeFrame(0x01020304, 1920, 1080, JPEG);
    const header = parseFrameHeader(buffer);
    expect(header).toEqual({
      kind: 1,
      seq: 0x01020304,
      width: 1920,
      height: 1080,
      jpegOffset: 9,
      jpegLength: JPEG.length,
    });

    const frame = parseFrame(buffer);
    expect(frame.seq).toBe(0x01020304);
    expect(Array.from(frame.jpeg)).toEqual(JPEG);
    expect(looksLikeJpeg(frame.jpeg)).toBe(true);
  });

  it('accepts ArrayBufferView inputs (offset views)', () => {
    const inner = makeFrame(7, 640, 480, JPEG);
    const padded = new Uint8Array(inner.byteLength + 5);
    padded.set(new Uint8Array(inner), 5);
    const view = padded.subarray(5);
    const header = parseFrameHeader(view);
    expect(header.seq).toBe(7);
    expect(header.width).toBe(640);
    expect(header.height).toBe(480);
    expect(Array.from(parseFrame(view).jpeg)).toEqual(JPEG);
  });

  it('rejects short buffers', () => {
    expect(() => parseFrameHeader(new ArrayBuffer(8))).toThrowError(FrameError);
    try {
      parseFrameHeader(new ArrayBuffer(3));
    } catch (err) {
      expect((err as FrameError).code).toBe('too_short');
    }
  });

  it('rejects unknown kinds', () => {
    try {
      parseFrameHeader(makeFrame(1, 10, 10, JPEG, 0x02));
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(FrameError);
      expect((err as FrameError).code).toBe('bad_kind');
    }
  });

  it('rejects a header with no payload', () => {
    try {
      parseFrameHeader(makeFrame(1, 10, 10, []));
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as FrameError).code).toBe('empty_payload');
    }
  });

  it('looksLikeJpeg is false for truncated / garbage data', () => {
    expect(looksLikeJpeg(new Uint8Array([0xff, 0xd8]))).toBe(false);
    expect(looksLikeJpeg(new Uint8Array([1, 2, 3, 4]))).toBe(false);
  });
});

describe('parseServerMessage', () => {
  it('parses welcome with display and stream', () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: 'welcome',
        hostName: 'Gaming Rig',
        version: '0.1.0',
        display: { width: 2560, height: 1440 },
        stream: { fps: 30, quality: 70 },
        inputEnabled: true,
        clientId: 'c1',
      }),
    );
    expect(msg).toEqual({
      type: 'welcome',
      hostName: 'Gaming Rig',
      version: '0.1.0',
      display: { width: 2560, height: 1440 },
      stream: { fps: 30, quality: 70 },
      inputEnabled: true,
      clientId: 'c1',
    });
  });

  it('fills defaults for a sparse welcome', () => {
    const msg = parseServerMessage(JSON.stringify({ type: 'welcome' }));
    expect(msg).toMatchObject({ type: 'welcome', hostName: 'RiftDesk host', inputEnabled: true, display: { width: 0, height: 0 } });
  });

  it('parses pong, input, audio, error, serverShutdown', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'pong', t: 123 }))).toEqual({ type: 'pong', t: 123 });
    expect(parseServerMessage(JSON.stringify({ type: 'input', enabled: false }))).toEqual({ type: 'input', enabled: false });
    expect(parseServerMessage(JSON.stringify({ type: 'input', enabled: true }))).toEqual({ type: 'input', enabled: true });
    expect(parseServerMessage(JSON.stringify({ type: 'audio', enabled: false }))).toEqual({ type: 'audio', enabled: false });
    expect(parseServerMessage(JSON.stringify({ type: 'audio', enabled: true }))).toEqual({ type: 'audio', enabled: true });
    expect(parseServerMessage(JSON.stringify({ type: 'error', code: 'x', message: 'y' }))).toEqual({
      type: 'error',
      code: 'x',
      message: 'y',
    });
    expect(parseServerMessage(JSON.stringify({ type: 'serverShutdown' }))).toEqual({ type: 'serverShutdown' });
  });

  it('reads the audio flag from welcome when present', () => {
    const on = parseServerMessage(JSON.stringify({ type: 'welcome', audio: true }));
    expect(on).toMatchObject({ type: 'welcome', audio: true });
    const off = parseServerMessage(JSON.stringify({ type: 'welcome', audio: false }));
    expect(off).toMatchObject({ type: 'welcome', audio: false });
    const legacy = parseServerMessage(JSON.stringify({ type: 'welcome' }));
    expect(legacy).not.toHaveProperty('audio');
  });

  it('parses clipboard and clipboardSet replies', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'clipboard', text: 'hi', requestId: 'r1' }))).toEqual({
      type: 'clipboard',
      text: 'hi',
      requestId: 'r1',
    });
    expect(
      parseServerMessage(JSON.stringify({ type: 'clipboard', text: null, error: 'empty', truncated: false, requestId: 'r2' })),
    ).toEqual({ type: 'clipboard', text: null, error: 'empty', requestId: 'r2' });
    expect(
      parseServerMessage(JSON.stringify({ type: 'clipboard', text: 'abc', truncated: true, requestId: 'r3' })),
    ).toEqual({ type: 'clipboard', text: 'abc', truncated: true, requestId: 'r3' });
    expect(parseServerMessage(JSON.stringify({ type: 'clipboardSet', ok: true, requestId: 's1' }))).toEqual({
      type: 'clipboardSet',
      ok: true,
      requestId: 's1',
    });
    expect(parseServerMessage(JSON.stringify({ type: 'clipboardSet', ok: false, error: 'too_large' }))).toEqual({
      type: 'clipboardSet',
      ok: false,
      error: 'too_large',
    });
  });

  it('parses stream status messages', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'stream', ok: true }))).toEqual({ type: 'stream', ok: true });
    expect(parseServerMessage(JSON.stringify({ type: 'stream', ok: false, message: 'BitBlt failed' }))).toEqual({
      type: 'stream',
      ok: false,
      message: 'BitBlt failed',
    });
    expect(parseServerMessage(JSON.stringify({ type: 'stream', ok: false, message: '' }))).toEqual({
      type: 'stream',
      ok: false,
    });
  });

  it('marks unknown types and ignores malformed input', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'frames' }))).toEqual({ type: 'unknown', rawType: 'frames' });
    expect(parseServerMessage('not json')).toBeNull();
    expect(parseServerMessage('[1,2]')).toBeNull();
    expect(parseServerMessage('"hi"')).toBeNull();
    expect(parseServerMessage(JSON.stringify({ nope: 1 }))).toBeNull();
  });
});

describe('client message builders', () => {
  it('key messages carry action, code and source', () => {
    expect(keyMessage('down', 'KeyW', 'kbd')).toEqual({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
    expect(keyMessage('up', 'Space', 'pad:abc:3')).toEqual({ type: 'key', action: 'up', code: 'Space', source: 'pad:abc:3' });
  });

  it('sanitizes sources', () => {
    expect(sanitizeSource('')).toBe('client');
    expect(sanitizeSource('   ')).toBe('client');
    expect(sanitizeSource('x'.repeat(200))).toHaveLength(80);
  });

  it('absolute mouse coordinates are clamped and rounded', () => {
    expect(mouseMoveMessage(0.5, 0.25)).toEqual({ type: 'mouse', action: 'move', x: 0.5, y: 0.25 });
    expect(mouseMoveMessage(2, -1)).toEqual({ type: 'mouse', action: 'move', x: 1, y: 0 });
    expect(mouseMoveMessage(NaN, 0.123456)).toEqual({ type: 'mouse', action: 'move', x: 0, y: 0.1235 });
  });

  it('relative deltas are integers clamped to ±2048', () => {
    expect(mouseMoveRelMessage(10.4, -3.6)).toEqual({ type: 'mouse', action: 'moveRel', dx: 10, dy: -4 });
    expect(clampRelDelta(99999)).toBe(2048);
    expect(clampRelDelta(-99999)).toBe(-2048);
    expect(clampRelDelta(Infinity)).toBe(0);
    expect(mouseMoveRelMessage(5000, -5000)).toEqual({ type: 'mouse', action: 'moveRel', dx: 2048, dy: -2048 });
  });

  it('wheel deltas are clamped to ±1200', () => {
    expect(mouseWheelMessage(120)).toEqual({ type: 'mouse', action: 'wheel', deltaY: 120 });
    expect(mouseWheelMessage(9999).deltaY).toBe(1200);
    expect(clampWheelDelta(-9999)).toBe(-1200);
  });

  it('mouse buttons include button + source', () => {
    expect(mouseButtonMessage('down', 'left', 'canvas')).toEqual({
      type: 'mouse',
      action: 'down',
      button: 'left',
      source: 'canvas',
    });
    expect(mouseButtonMessage('up', 'right', '')).toEqual({
      type: 'mouse',
      action: 'up',
      button: 'right',
      source: 'client',
    });
  });

  it('control messages', () => {
    expect(ackMessage(42)).toEqual({ type: 'ack', seq: 42 });
    expect(pingMessage(1000)).toEqual({ type: 'ping', t: 1000 });
    expect(releaseAllMessage()).toEqual({ type: 'releaseAll' });
  });

  it('clipboard messages carry a requestId and clamp long text', () => {
    expect(clipboardGetMessage('r1')).toEqual({ type: 'clipboardGet', requestId: 'r1' });
    expect(clipboardSetMessage('hello', 'r2')).toEqual({ type: 'clipboardSet', text: 'hello', requestId: 'r2' });
    const long = clipboardSetMessage('x'.repeat(20000), 'r3');
    expect(long.text.length).toBe(8192);
  });
});
