/**
 * RiftDesk wire protocol v1 — shared constants, binary frame parsing and
 * client→server message builders. Mirrors docs/PROTOCOL.md.
 */

export const PROTOCOL_VERSION = '0.3.0';
export const DEFAULT_HOST_PORT = 47800;

export const FRAME_HEADER_SIZE = 9;
export const H264_HEADER_SIZE = 14;
export const FRAME_KIND_JPEG = 0x01;
export const FRAME_KIND_H264 = 0x02;
export const H264_FLAG_KEYFRAME = 0x01;
export const H264_FLAG_RESET = 0x02;

export const PING_INTERVAL_MS = 4000;
export const ACK_TIMEOUT_MS = 1000;
export const HEARTBEAT_TIMEOUT_MS = 25000;

export const CLOSE_NORMAL = 1000;
export const CLOSE_HOST_RESTART = 1012;
export const CLOSE_HEARTBEAT_TIMEOUT = 4408;

export const MAX_REL_DELTA = 2048;
export const MAX_WHEEL_DELTA = 1200;
export const MAX_SOURCE_LENGTH = 80;
export const MAX_TEXT_MESSAGE_BYTES = 16 * 1024;
export const MAX_CLIPBOARD_CHARS = 8192;

export type MouseButton = 'left' | 'right' | 'middle';
export type KeyAction = 'down' | 'up';
export type MouseButtonAction = 'down' | 'up';

export interface FrameHeader {
  kind: number;
  seq: number;
  width: number;
  height: number;
  /** Byte offset of the JPEG payload inside the binary message. */
  jpegOffset: number;
  /** Byte length of the JPEG payload. */
  jpegLength: number;
}

export interface ParsedFrame extends FrameHeader {
  /** View over the JPEG payload (no copy). */
  jpeg: Uint8Array;
}

export type FrameErrorCode = 'too_short' | 'bad_kind' | 'empty_payload';

export class FrameError extends Error {
  readonly code: FrameErrorCode;
  constructor(code: FrameErrorCode, message: string) {
    super(message);
    this.name = 'FrameError';
    this.code = code;
  }
}

/**
 * Parse the 9-byte big-endian frame header:
 *   [0] kind=0x01 | [1..4] seq uint32 | [5..6] width uint16 | [7..8] height uint16 | [9..] JPEG
 */
export function parseFrameHeader(buffer: ArrayBuffer | ArrayBufferView): FrameHeader {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (bytes.byteLength < FRAME_HEADER_SIZE) {
    throw new FrameError('too_short', `Frame is ${bytes.byteLength} bytes; header needs ${FRAME_HEADER_SIZE}.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = view.getUint8(0);
  if (kind !== FRAME_KIND_JPEG) {
    throw new FrameError('bad_kind', `Unsupported frame kind 0x${kind.toString(16).padStart(2, '0')}.`);
  }
  const seq = view.getUint32(1, false);
  const width = view.getUint16(5, false);
  const height = view.getUint16(7, false);
  const jpegLength = bytes.byteLength - FRAME_HEADER_SIZE;
  if (jpegLength <= 0) {
    throw new FrameError('empty_payload', 'Frame carries no JPEG payload.');
  }
  return {
    kind,
    seq,
    width,
    height,
    jpegOffset: FRAME_HEADER_SIZE,
    jpegLength,
  };
}

/** Parse a complete binary WebSocket message into header + JPEG view. */
export function parseFrame(buffer: ArrayBuffer | ArrayBufferView): ParsedFrame {
  const header = parseFrameHeader(buffer);
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const jpeg = bytes.subarray(header.jpegOffset, header.jpegOffset + header.jpegLength);
  return { ...header, jpeg };
}

export interface ParsedH264Frame {
  kind: typeof FRAME_KIND_H264;
  seq: number;
  width: number;
  height: number;
  flags: number;
  isKeyframe: boolean;
  isReset: boolean;
  timestampMs: number;
  data: Uint8Array;
}

export type AnyParsedFrame = (ParsedFrame & { isH264?: false }) | (ParsedH264Frame & { isH264: true });

/** Parse an H.264 Annex-B binary frame (14-byte header + NAL units). */
export function parseH264Frame(buffer: ArrayBuffer | ArrayBufferView): ParsedH264Frame {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (bytes.byteLength < H264_HEADER_SIZE) {
    throw new FrameError('too_short', `H.264 frame is ${bytes.byteLength} bytes; header needs ${H264_HEADER_SIZE}.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = view.getUint8(0);
  if (kind !== FRAME_KIND_H264) {
    throw new FrameError('bad_kind', `Expected H.264 frame kind 0x02, got 0x${kind.toString(16).padStart(2, '0')}.`);
  }
  const seq = view.getUint32(1, false);
  const width = view.getUint16(5, false);
  const height = view.getUint16(7, false);
  const flags = view.getUint8(9);
  const timestampMs = view.getUint32(10, false);
  const data = bytes.subarray(H264_HEADER_SIZE);
  if (data.byteLength <= 0) {
    throw new FrameError('empty_payload', 'H.264 frame carries no payload.');
  }
  return {
    kind: FRAME_KIND_H264,
    seq,
    width,
    height,
    flags,
    isKeyframe: (flags & H264_FLAG_KEYFRAME) !== 0,
    isReset: (flags & H264_FLAG_RESET) !== 0,
    timestampMs,
    data,
  };
}

/** Parse either a JPEG (0x01) or H.264 Annex-B (0x02) binary frame. */
export function parseAnyFrame(buffer: ArrayBuffer | ArrayBufferView): AnyParsedFrame {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (bytes.byteLength < 1) {
    throw new FrameError('too_short', 'Empty frame buffer.');
  }
  if (bytes[0] === FRAME_KIND_H264) {
    return { ...parseH264Frame(bytes), isH264: true };
  }
  return { ...parseFrame(bytes), isH264: false };
}

/** Cheap sanity check that a payload looks like a JPEG (SOI ... EOI). */
export function looksLikeJpeg(jpeg: Uint8Array): boolean {
  return (
    jpeg.byteLength >= 4 &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8 &&
    jpeg[jpeg.byteLength - 2] === 0xff &&
    jpeg[jpeg.byteLength - 1] === 0xd9
  );
}

/* ------------------------------------------------------------------ */
/* Server → client text messages                                       */
/* ------------------------------------------------------------------ */

export interface WelcomeMessage {
  type: 'welcome';
  hostName: string;
  version: string;
  display: { width: number; height: number };
  stream?: {
    fps?: number;
    quality?: number;
    codecs?: string[];
    activeCodec?: string;
    encoder?: string;
    captureBackend?: string;
  };
  inputEnabled: boolean;
  /** Whether the host currently shares system audio (defaults to true for older hosts). */
  audio?: boolean;
  /** Whether the host allows on-demand clipboard text exchange (defaults to true for older hosts). */
  clipboard?: boolean;
  clientId?: string;
}

export interface AudioStateMessage {
  type: 'audio';
  enabled: boolean;
}

/** Reply to `clipboardGet`: the host's clipboard text (or an error code). */
export interface ClipboardMessage {
  type: 'clipboard';
  text: string | null;
  error?: string;
  truncated?: boolean;
  requestId?: string;
}

/** Reply to `clipboardSet`: whether the host wrote the text to its clipboard. */
export interface ClipboardSetResultMessage {
  type: 'clipboardSet';
  ok: boolean;
  error?: string;
  requestId?: string;
}

/** Host notification when active video codec, encoder, or encoded resolution changes. */
export interface StreamCodecMessage {
  type: 'streamCodec';
  codec: 'h264' | 'jpeg' | string;
  encoder: string;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  quality: number;
  hardware: boolean;
}

/** Screen-capture health pushed by the host (on connect and whenever it changes). */
export interface StreamStatusMessage {
  type: 'stream';
  ok: boolean;
  message?: string;
}

export interface PongMessage {
  type: 'pong';
  t: number;
}

export interface InputEnabledMessage {
  type: 'input';
  enabled: boolean;
}

export interface ServerErrorMessage {
  type: 'error';
  code?: string;
  message?: string;
}

export interface ServerShutdownMessage {
  type: 'serverShutdown';
}

export interface UnknownServerMessage {
  type: 'unknown';
  rawType: string;
}

export type ServerMessage =
  | WelcomeMessage
  | PongMessage
  | InputEnabledMessage
  | AudioStateMessage
  | ClipboardMessage
  | ClipboardSetResultMessage
  | StreamStatusMessage
  | StreamCodecMessage
  | ServerErrorMessage
  | ServerShutdownMessage
  | UnknownServerMessage;

/**
 * Parse a text message from the host. Returns `null` for non-JSON / non-object
 * payloads (which are ignored per protocol); unknown `type` values come back
 * as `{type:'unknown'}` so callers can ignore them uniformly.
 */
export function parseServerMessage(text: string): ServerMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.type !== 'string') return null;
  switch (obj.type) {
    case 'welcome': {
      const displayRaw = (obj.display ?? {}) as Record<string, unknown>;
      const streamRaw = (obj.stream ?? {}) as Record<string, unknown>;
      const display = {
        width: toFiniteNumber(displayRaw.width, 0),
        height: toFiniteNumber(displayRaw.height, 0),
      };
      const msg: WelcomeMessage = {
        type: 'welcome',
        hostName: typeof obj.hostName === 'string' ? obj.hostName : 'RiftDesk host',
        version: typeof obj.version === 'string' ? obj.version : '',
        display,
        inputEnabled: obj.inputEnabled !== false,
        clientId: typeof obj.clientId === 'string' ? obj.clientId : undefined,
      };
      if (typeof obj.audio === 'boolean') msg.audio = obj.audio;
      if (typeof obj.clipboard === 'boolean') msg.clipboard = obj.clipboard;
      if (obj.stream && typeof obj.stream === 'object') {
        msg.stream = {
          fps: typeof streamRaw.fps === 'number' ? streamRaw.fps : undefined,
          quality: typeof streamRaw.quality === 'number' ? streamRaw.quality : undefined,
        };
        if (Array.isArray(streamRaw.codecs)) {
          msg.stream.codecs = streamRaw.codecs.filter((c): c is string => typeof c === 'string');
        }
        if (typeof streamRaw.activeCodec === 'string') msg.stream.activeCodec = streamRaw.activeCodec;
        if (typeof streamRaw.encoder === 'string') msg.stream.encoder = streamRaw.encoder;
        if (typeof streamRaw.captureBackend === 'string') msg.stream.captureBackend = streamRaw.captureBackend;
      }
      return msg;
    }
    case 'pong':
      return { type: 'pong', t: toFiniteNumber(obj.t, 0) };
    case 'input':
      return { type: 'input', enabled: obj.enabled === true };
    case 'audio':
      return { type: 'audio', enabled: obj.enabled === true };
    case 'clipboard': {
      const msg: ClipboardMessage = {
        type: 'clipboard',
        text: typeof obj.text === 'string' ? obj.text : null,
      };
      if (typeof obj.error === 'string') msg.error = obj.error;
      if (obj.truncated === true) msg.truncated = true;
      if (typeof obj.requestId === 'string') msg.requestId = obj.requestId;
      return msg;
    }
    case 'clipboardSet': {
      const msg: ClipboardSetResultMessage = { type: 'clipboardSet', ok: obj.ok === true };
      if (typeof obj.error === 'string') msg.error = obj.error;
      if (typeof obj.requestId === 'string') msg.requestId = obj.requestId;
      return msg;
    }
    case 'stream': {
      const msg: StreamStatusMessage = { type: 'stream', ok: obj.ok !== false };
      if (typeof obj.message === 'string' && obj.message) msg.message = obj.message;
      return msg;
    }
    case 'streamCodec': {
      return {
        type: 'streamCodec',
        codec: typeof obj.codec === 'string' ? obj.codec : 'jpeg',
        encoder: typeof obj.encoder === 'string' ? obj.encoder : '',
        width: toFiniteNumber(obj.width, 0),
        height: toFiniteNumber(obj.height, 0),
        fps: toFiniteNumber(obj.fps, 60),
        bitrateKbps: toFiniteNumber(obj.bitrateKbps, 8000),
        quality: toFiniteNumber(obj.quality, 70),
        hardware: obj.hardware === true,
      };
    }
    case 'error':
      return {
        type: 'error',
        code: typeof obj.code === 'string' ? obj.code : undefined,
        message: typeof obj.message === 'string' ? obj.message : undefined,
      };
    case 'serverShutdown':
      return { type: 'serverShutdown' };
    default:
      return { type: 'unknown', rawType: obj.type };
  }
}

/* ------------------------------------------------------------------ */
/* Client → server text messages                                       */
/* ------------------------------------------------------------------ */

export interface AckMessage {
  type: 'ack';
  seq: number;
}
export interface ReleaseAllMessage {
  type: 'releaseAll';
}
export interface PingMessage {
  type: 'ping';
  t: number;
}
export interface KeyMessage {
  type: 'key';
  action: KeyAction;
  code: string;
  source: string;
}
export interface MouseMoveMessage {
  type: 'mouse';
  action: 'move';
  x: number;
  y: number;
}
export interface MouseMoveRelMessage {
  type: 'mouse';
  action: 'moveRel';
  dx: number;
  dy: number;
}
export interface MouseButtonMessage {
  type: 'mouse';
  action: 'down' | 'up';
  button: MouseButton;
  source: string;
}
export interface MouseWheelMessage {
  type: 'mouse';
  action: 'wheel';
  deltaY: number;
}
export interface ClipboardGetMessage {
  type: 'clipboardGet';
  requestId: string;
}
export interface ClipboardSetMessage {
  type: 'clipboardSet';
  text: string;
  requestId: string;
}
export interface StreamConfigMessage {
  type: 'streamConfig';
  codec?: 'auto' | 'h264' | 'jpeg';
  preset?: 'gaming' | 'balanced' | 'text';
  fps?: number;
  bitrateKbps?: number;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}
export interface RequestKeyframeMessage {
  type: 'requestKeyframe';
}

export type ClientMessage =
  | AckMessage
  | ReleaseAllMessage
  | PingMessage
  | KeyMessage
  | MouseMoveMessage
  | MouseMoveRelMessage
  | MouseButtonMessage
  | MouseWheelMessage
  | ClipboardGetMessage
  | ClipboardSetMessage
  | StreamConfigMessage
  | RequestKeyframeMessage;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Clamp a relative mouse delta to the protocol limit (±2048) and make it an integer. */
export function clampRelDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clamp(Math.round(value), -MAX_REL_DELTA, MAX_REL_DELTA);
}

/** Clamp a wheel delta to the protocol limit (±1200 Windows wheel units). */
export function clampWheelDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clamp(Math.round(value), -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA);
}

export function sanitizeSource(source: string): string {
  const s = String(source ?? '').trim();
  if (!s) return 'client';
  return s.length > MAX_SOURCE_LENGTH ? s.slice(0, MAX_SOURCE_LENGTH) : s;
}

export function keyMessage(action: KeyAction, code: string, source: string): KeyMessage {
  return { type: 'key', action, code, source: sanitizeSource(source) };
}

export function mouseMoveMessage(x: number, y: number): MouseMoveMessage {
  const nx = Number.isFinite(x) ? clamp(x, 0, 1) : 0;
  const ny = Number.isFinite(y) ? clamp(y, 0, 1) : 0;
  // Keep 4 decimal places (~0.2 px on a 1920-wide display) — compact on the wire.
  return { type: 'mouse', action: 'move', x: Math.round(nx * 10000) / 10000, y: Math.round(ny * 10000) / 10000 };
}

export function mouseMoveRelMessage(dx: number, dy: number): MouseMoveRelMessage {
  return { type: 'mouse', action: 'moveRel', dx: clampRelDelta(dx), dy: clampRelDelta(dy) };
}

export function mouseButtonMessage(
  action: MouseButtonAction,
  button: MouseButton,
  source: string,
): MouseButtonMessage {
  return { type: 'mouse', action, button, source: sanitizeSource(source) };
}

export function mouseWheelMessage(deltaY: number): MouseWheelMessage {
  return { type: 'mouse', action: 'wheel', deltaY: clampWheelDelta(deltaY) };
}

export function ackMessage(seq: number): AckMessage {
  return { type: 'ack', seq };
}

export function releaseAllMessage(): ReleaseAllMessage {
  return { type: 'releaseAll' };
}

export function pingMessage(t: number): PingMessage {
  return { type: 'ping', t };
}

export function clipboardGetMessage(requestId: string): ClipboardGetMessage {
  return { type: 'clipboardGet', requestId };
}

export function clipboardSetMessage(text: string, requestId: string): ClipboardSetMessage {
  const trimmed = String(text ?? '').slice(0, MAX_CLIPBOARD_CHARS);
  return { type: 'clipboardSet', text: trimmed, requestId };
}

export function streamConfigMessage(cfg: Omit<StreamConfigMessage, 'type'>): StreamConfigMessage {
  return { type: 'streamConfig', ...cfg };
}

export function requestKeyframeMessage(): RequestKeyframeMessage {
  return { type: 'requestKeyframe' };
}

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
