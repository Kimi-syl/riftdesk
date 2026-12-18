/**
 * RiftDesk wire protocol helpers (protocol 0.1.0, docs/PROTOCOL.md).
 *
 * Pure functions only: no NSH APIs, no I/O. The native client (client.ts), the
 * app (App.tsx) and the unit tests all share these.
 */

export const DEFAULT_PORT = 47800;
export const DEFAULT_HOST = `http://127.0.0.1:${DEFAULT_PORT}`;

/** The 9-byte binary frame header: 0x01, seq (BE u32), width (BE u16), height (BE u16). */
export const FRAME_HEADER_BYTES = 9;
export const FRAME_MAGIC = 0x01;

export interface FrameHeader {
  seq: number;
  width: number;
  height: number;
}

export interface ParsedFrame extends FrameHeader {
  /** A standalone copy of the JPEG payload (SOI..EOI), ready for a Blob. */
  jpeg: Uint8Array;
}

/** `ws://` → `http://`, `wss://` → `https://`, bare hosts get `http://`, trailing slashes go. */
export function normalizeHostBase(raw: string): string {
  let value = (raw ?? "").trim();
  if (value === "") return "";
  if (/^wss:\/\//i.test(value)) value = "https://" + value.slice(6);
  else if (/^ws:\/\//i.test(value)) value = "http://" + value.slice(5);
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = "http://" + value;
  value = value.replace(/\/+$/, "");
  return value;
}

/** `http://host:port` + `/api/hello` → `http://host:port/api/hello`. */
export function apiUrl(base: string, path: string): string {
  const root = normalizeHostBase(base);
  const suffix = path.startsWith("/") ? path : "/" + path;
  return root + suffix;
}

/** `http://host:port` + token → `ws://host:port/ws?token=<urlencoded>`. */
export function wsUrl(base: string, token: string): string {
  const root = normalizeHostBase(base);
  const ws = root.replace(/^http/i, "ws");
  return `${ws}/ws?token=${encodeURIComponent(token)}`;
}

/**
 * Parses one binary frame. Returns `null` for anything that is not a complete,
 * plausible protocol frame (bad magic, short header, seq 0, zero dimensions,
 * payload that does not start with a JPEG SOI) so the caller can count it as a
 * protocol error instead of handing garbage to the image decoder.
 */
export function parseFrame(data: Uint8Array | ArrayBuffer | null | undefined): ParsedFrame | null {
  if (data == null) return null;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < FRAME_HEADER_BYTES + 2) return null;
  if (bytes[0] !== FRAME_MAGIC) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seq = view.getUint32(1, false);
  const width = view.getUint16(5, false);
  const height = view.getUint16(7, false);
  if (seq === 0 || width === 0 || height === 0) return null;
  // JPEG SOI: FF D8. Anything else means we are not looking at a frame payload.
  if (bytes[9] !== 0xff || bytes[10] !== 0xd8) return null;
  return { seq, width, height, jpeg: bytes.slice(FRAME_HEADER_BYTES) };
}

/** The text of a `welcome` message, if `raw` is one. */
export interface WelcomeMessage {
  type: "welcome";
  hostName?: string;
  version?: string;
  display?: { width?: number; height?: number };
  stream?: { fps?: number; quality?: number };
  inputEnabled?: boolean;
  clientId?: string;
}

export interface ErrorMessage {
  type: "error";
  code?: string;
  message?: string;
}

/** Parses a text message; `null` when it is not JSON. */
export function parseServerText(raw: string): any | null {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Input messages
// ---------------------------------------------------------------------------

export type KeyAction = "down" | "up";
export type MouseButtonName = "left" | "right" | "middle";

export interface KeyMessage {
  type: "key";
  action: KeyAction;
  code: string;
  source: string;
}

export interface MouseMoveMessage {
  type: "mouse";
  action: "move";
  x: number;
  y: number;
}

export interface MouseMoveRelMessage {
  type: "mouse";
  action: "moveRel";
  dx: number;
  dy: number;
}

export interface MouseButtonMessage {
  type: "mouse";
  action: "down" | "up";
  button: MouseButtonName;
  source: string;
}

export interface MouseWheelMessage {
  type: "mouse";
  action: "wheel";
  deltaY: number;
}

export interface AckMessage {
  type: "ack";
  seq: number;
}

export interface PingMessage {
  type: "ping";
  t: number;
}

export interface ReleaseAllMessage {
  type: "releaseAll";
}

export function keyMessage(action: KeyAction, code: string, source: string): KeyMessage {
  return { type: "key", action, code, source };
}

export function mouseMoveMessage(x: number, y: number): MouseMoveMessage {
  return { type: "mouse", action: "move", x: clamp01(x), y: clamp01(y) };
}

export function mouseMoveRelMessage(dx: number, dy: number): MouseMoveRelMessage {
  return { type: "mouse", action: "moveRel", dx: clampRelative(dx), dy: clampRelative(dy) };
}

export function mouseButtonMessage(action: "down" | "up", button: MouseButtonName, source: string): MouseButtonMessage {
  return { type: "mouse", action, button, source };
}

export function wheelMessage(deltaY: number): MouseWheelMessage {
  return { type: "mouse", action: "wheel", deltaY: clampWheel(deltaY) };
}

export function ackMessage(seq: number): AckMessage {
  return { type: "ack", seq };
}

export function pingMessage(t: number): PingMessage {
  return { type: "ping", t };
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Host clamps relative deltas to ±2048; integers only. */
export function clampRelative(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-2048, Math.min(2048, Math.round(value)));
}

/** Host clamps a wheel delta to ±1200; integers only. */
export function clampWheel(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1200, Math.min(1200, Math.round(value)));
}

/**
 * Pointer position inside the video view → normalized 0..1 coordinates the host
 * maps onto its display. Anything outside the view clamps to its edge.
 */
export function normalizePointer(x: number, y: number, width: number, height: number): { x: number; y: number } {
  if (!(width > 0) || !(height > 0)) return { x: 0, y: 0 };
  return { x: clamp01(x / width), y: clamp01(y / height) };
}

/** Wheel: lines → 120 per notch, points as-is; the host takes 120 per notch. */
export function wheelDelta(deltaY: number, deltaMode: "points" | "lines" | string): number {
  const scaled = deltaMode === "lines" ? deltaY * 120 : deltaY;
  return clampWheel(scaled);
}

/**
 * The DOM `KeyboardEvent.code` for a key event, using `code` when the platform
 * reports one. GPUI and synthetic input report `code: ""`; there we derive the
 * physical code from `key` (letters, digits, punctuation, named keys). Returns
 * `""` when no physical code can be derived (the key is then not forwarded).
 */
export function keyCodeFromEvent(key: string, code: string): string {
  if (code) return code;
  if (!key || key === "Unidentified" || key === "Dead") return "";
  if (key === " ") return "Space";
  if (key.length === 1) {
    const ch = key;
    if (/[a-z]/i.test(ch)) return "Key" + ch.toUpperCase();
    if (/[0-9]/.test(ch)) return "Digit" + ch;
    const punctuation: Record<string, string> = {
      "-": "Minus",
      "=": "Equal",
      "[": "BracketLeft",
      "]": "BracketRight",
      "\\": "Backslash",
      ";": "Semicolon",
      "'": "Quote",
      "`": "Backquote",
      ",": "Comma",
      ".": "Period",
      "/": "Slash",
      "!": "Digit1",
      "@": "Digit2",
      "#": "Digit3",
      "$": "Digit4",
      "%": "Digit5",
      "^": "Digit6",
      "&": "Digit7",
      "*": "Digit8",
      "(": "Digit9",
      ")": "Digit0",
      _: "Minus",
      "+": "Equal",
      "{": "BracketLeft",
      "}": "BracketRight",
      "|": "Backslash",
      ":": "Semicolon",
      '"': "Quote",
      "~": "Backquote",
      "<": "Comma",
      ">": "Period",
      "?": "Slash",
    };
    return punctuation[ch] ?? "";
  }
  const named: Record<string, string> = {
    Enter: "Enter",
    Tab: "Tab",
    Backspace: "Backspace",
    Escape: "Escape",
    Delete: "Delete",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    ArrowUp: "ArrowUp",
    ArrowDown: "ArrowDown",
    ArrowLeft: "ArrowLeft",
    ArrowRight: "ArrowRight",
    Shift: "ShiftLeft",
    Control: "ControlLeft",
    Alt: "AltLeft",
    AltGraph: "AltRight",
    Meta: "MetaLeft",
    OS: "MetaLeft",
    CapsLock: "CapsLock",
    NumLock: "NumLock",
    ScrollLock: "ScrollLock",
    Pause: "Pause",
    PrintScreen: "PrintScreen",
    ContextMenu: "ContextMenu",
    Clear: "Numpad5",
  };
  if (named[key]) return named[key];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  return "";
}

// ---------------------------------------------------------------------------
// Pairing errors (docs/PROTOCOL.md error codes)
// ---------------------------------------------------------------------------

export interface PairError {
  code: string;
  message: string;
  retryAfterSeconds?: number;
}

/**
 * Turns a failed `POST /api/pair` into a message for the connect screen.
 * `status` 0 means the request never reached a host (DNS, refused, timeout).
 */
export function describePairFailure(status: number, body: any | null): PairError {
  const code = typeof body?.error === "string" ? body.error : status === 0 ? "network" : "http_" + status;
  if (status === 0) {
    return { code, message: "Can't reach the host. Check the address, the port, and that RiftDesk is running on the host PC." };
  }
  if (status === 401 && code === "invalid_pin") {
    return { code, message: "That PIN isn't right. Check the 6-digit PIN on the host PC." };
  }
  if (status === 429) {
    const retry = typeof body?.retryAfterSeconds === "number" ? body.retryAfterSeconds : 60;
    return { code: "rate_limited", message: `Too many attempts. Try again in ${retry} seconds.`, retryAfterSeconds: retry };
  }
  if (status === 503) {
    return { code: "pairing_disabled", message: "Pairing is turned off on the host PC. Turn it on and try again." };
  }
  if (status === 400) {
    return { code, message: "The host rejected the request. Check the PIN is 6 digits and try again." };
  }
  const detail = typeof body?.message === "string" ? ` (${body.message})` : "";
  return { code, message: `Pairing failed with HTTP ${status}${detail}.` };
}

/** A host base the app accepts: http(s) URL, bare host[:port], or empty. */
export function hostBaseLooksValid(raw: string): boolean {
  const base = normalizeHostBase(raw);
  if (!base) return false;
  try {
    const url = new URL(base);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}
