/**
 * RiftDesk native transport: one authenticated WebSocket, JSON control messages
 * and binary JPEG frames (docs/PROTOCOL.md 0.1.0).
 *
 * Uses NSH's `websocket` module (`connect`/`read`/`write`), not the DOM
 * WebSocket, so the read loop is explicit and frames are Uint8Arrays.
 */
import { connect } from "websocket";
import type { WebSocketConnection } from "websocket";
import {
  ackMessage,
  keyMessage,
  mouseButtonMessage,
  mouseMoveMessage,
  mouseMoveRelMessage,
  normalizeHostBase,
  parseFrame,
  parseServerText,
  pingMessage,
  wheelMessage,
  wsUrl,
} from "./protocol";
import type { KeyAction, MouseButtonName, ParsedFrame, WelcomeMessage } from "./protocol";

export const PING_INTERVAL_MS = 4000;

export interface ClosedInfo {
  /** Close code from the peer, or null when the client closed it first / no frame arrived. */
  code: number | null;
  reason: string;
  /** True when the socket ended with a close handshake and every message was read. */
  clean: boolean;
  message: string;
}

export interface RiftClientHandlers {
  onOpen?: () => void;
  onWelcome?: (welcome: WelcomeMessage) => void;
  onFrame?: (frame: ParsedFrame, receivedAt: number) => void;
  onPong?: (rttMs: number) => void;
  onInputEnabled?: (enabled: boolean) => void;
  onHostError?: (code: string, message: string) => void;
  onClosed?: (info: ClosedInfo) => void;
  onLog?: (line: string) => void;
}

export interface ClientStats {
  frames: number;
  bytes: number;
  acks: number;
  texts: number;
  protocolErrors: number;
  sent: number;
  sendFailures: number;
}

function describeError(error: unknown): string {
  if (error && typeof error === "object") {
    const anyError = error as { message?: unknown; code?: unknown };
    const message = typeof anyError.message === "string" ? anyError.message : "";
    const code = typeof anyError.code === "string" ? anyError.code : "";
    if (message && code) return `${message} (${code})`;
    if (message) return message;
    if (code) return code;
  }
  return String(error);
}

export class RiftClient {
  readonly base: string;
  readonly token: string;
  readonly stats: ClientStats = { frames: 0, bytes: 0, acks: 0, texts: 0, protocolErrors: 0, sent: 0, sendFailures: 0 };

  private readonly handlers: RiftClientHandlers;
  private conn: WebSocketConnection | null = null;
  private pingTimer: number | null = null;
  private closeTimer: number | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private ended = false;
  private closing = false;
  private openedAt = 0;
  private lastFrameAt = 0;
  private lastTextAt = 0;

  constructor(base: string, token: string, handlers: RiftClientHandlers = {}) {
    this.base = normalizeHostBase(base);
    this.token = token;
    this.handlers = handlers;
  }

  get isOpen(): boolean {
    return this.conn !== null && !this.ended;
  }

  get isClosing(): boolean {
    return this.closing;
  }

  /** Opens the socket. Rejects when the handshake fails; a later close arrives via `onClosed`. */
  async connect(): Promise<void> {
    if (this.conn || this.ended) throw new Error("RiftClient.connect() called twice");
    const url = wsUrl(this.base, this.token);
    this.handlers.onLog?.(`ws → ${url.replace(/token=[^&]+/, "token=…")}`);
    // Token is in the query (protocol 0.1.0); the header is the same credential, accepted natively.
    const conn = await connect(url, { headers: { Authorization: `Bearer ${this.token}` } });
    if (this.ended || this.closing) {
      // close() raced the handshake: end the socket we just opened.
      try {
        await conn.close(1000, "client closed");
      } catch {
        // already gone
      }
      conn.dispose();
      return;
    }
    this.conn = conn;
    this.openedAt = Date.now();
    this.handlers.onOpen?.();
    this.pingTimer = setInterval(() => {
      void this.send(pingMessage(Date.now()));
    }, PING_INTERVAL_MS);
    void this.readLoop(conn);
  }

  private async readLoop(conn: WebSocketConnection): Promise<void> {
    try {
      for (;;) {
        const message = await conn.read();
        if (message === null) {
          this.finish(conn.closeCode, conn.closeReason ?? "", true, this.closing ? "Disconnected." : "The host closed the connection.");
          return;
        }
        if (typeof message === "string") this.handleText(message);
        else this.handleBinary(message);
      }
    } catch (error) {
      this.finish(conn.closeCode, conn.closeReason ?? "", false, describeError(error));
    }
  }

  private handleText(raw: string): void {
    this.stats.texts++;
    this.lastTextAt = Date.now();
    const message = parseServerText(raw);
    if (!message) {
      this.stats.protocolErrors++;
      this.handlers.onLog?.(`unparseable text message (${raw.length} chars)`);
      return;
    }
    switch (message.type) {
      case "welcome":
        this.handlers.onWelcome?.(message as WelcomeMessage);
        break;
      case "pong": {
        const t = typeof message.t === "number" ? message.t : 0;
        this.handlers.onPong?.(Math.max(0, Date.now() - t));
        break;
      }
      case "input":
        this.handlers.onInputEnabled?.(message.enabled !== false);
        break;
      case "error":
        this.handlers.onHostError?.(String(message.code ?? "error"), String(message.message ?? "Host reported an error."));
        break;
      case "serverShutdown":
        this.handlers.onLog?.("host is shutting down");
        break;
      default:
        this.handlers.onLog?.(`unknown server message type ${JSON.stringify(message.type)}`);
        break;
    }
  }

  private handleBinary(message: Uint8Array): void {
    this.lastFrameAt = Date.now();
    const frame = parseFrame(message);
    if (!frame) {
      this.stats.protocolErrors++;
      this.handlers.onLog?.(`dropped malformed frame (${message.byteLength} bytes)`);
      return;
    }
    this.stats.frames++;
    this.stats.bytes += message.byteLength;
    this.handlers.onFrame?.(frame, this.lastFrameAt);
  }

  /** Queues a JSON message; writes are chained so key down/up never overtake each other. */
  send(message: unknown): Promise<boolean> {
    const conn = this.conn;
    if (!conn || this.ended) return Promise.resolve(false);
    const text = JSON.stringify(message);
    const result = this.writeChain.then(async () => {
      if (!this.conn || this.ended) return false;
      try {
        await conn.write(text);
        this.stats.sent++;
        return true;
      } catch (error) {
        this.stats.sendFailures++;
        this.handlers.onLog?.(`send failed: ${describeError(error)}`);
        return false;
      }
    });
    this.writeChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  sendKey(action: KeyAction, code: string, source: string): Promise<boolean> {
    return this.send(keyMessage(action, code, source));
  }

  sendMouseMove(x: number, y: number): Promise<boolean> {
    return this.send(mouseMoveMessage(x, y));
  }

  sendMouseRel(dx: number, dy: number): Promise<boolean> {
    return this.send(mouseMoveRelMessage(dx, dy));
  }

  sendMouseButton(action: "down" | "up", button: MouseButtonName, source: string): Promise<boolean> {
    return this.send(mouseButtonMessage(action, button, source));
  }

  sendWheel(deltaY: number): Promise<boolean> {
    return this.send(wheelMessage(deltaY));
  }

  sendAck(seq: number): Promise<boolean> {
    this.stats.acks++;
    return this.send(ackMessage(seq));
  }

  releaseAll(): Promise<boolean> {
    return this.send({ type: "releaseAll" });
  }

  /**
   * Graceful close: releases every remote hold, then a 1000 close frame. The
   * read loop reports the end through `onClosed`; a 1 s guard ends the socket
   * anyway when the peer never answers the close handshake.
   */
  async close(reason = "client closed"): Promise<void> {
    if (this.ended) return;
    if (this.closing) return;
    this.closing = true;
    await this.releaseAll();
    this.stopPing();
    const conn = this.conn;
    if (!conn) {
      this.finish(null, "", true, "Disconnected.");
      return;
    }
    this.closeTimer = setTimeout(() => {
      if (!this.ended) this.finish(null, "", false, "The host did not answer the close handshake.");
    }, 1000);
    try {
      await conn.close(1000, reason);
    } catch (error) {
      this.handlers.onLog?.(`close: ${describeError(error)}`);
      this.finish(conn.closeCode, conn.closeReason ?? "", false, "Connection closed.");
    }
  }

  /** Drops the connection without a close handshake (app teardown / test cleanup). */
  dispose(): void {
    this.stopPing();
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    const conn = this.conn;
    this.conn = null;
    this.ended = true;
    if (conn) {
      try {
        conn.dispose();
      } catch {
        // already freed
      }
    }
  }

  private stopPing(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private finish(code: number | null, reason: string, clean: boolean, message: string): void {
    if (this.ended) return;
    this.ended = true;
    this.stopPing();
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    const conn = this.conn;
    this.conn = null;
    const info: ClosedInfo = {
      code: this.closing ? null : code,
      reason: this.closing ? "" : reason,
      clean: clean && !this.closing,
      message: this.closing ? "Disconnected." : message,
    };
    if (conn) {
      try {
        conn.dispose();
      } catch {
        // already freed
      }
    }
    this.handlers.onClosed?.(info);
  }

  /** Seconds since the socket opened, or 0. */
  get uptimeSeconds(): number {
    return this.openedAt > 0 ? (Date.now() - this.openedAt) / 1000 : 0;
  }

  /** Milliseconds since the last frame arrived, or -1 before the first frame. */
  get sinceLastFrameMs(): number {
    return this.lastFrameAt > 0 ? Date.now() - this.lastFrameAt : -1;
  }

  /** Milliseconds since the last text message, or -1. */
  get sinceLastTextMs(): number {
    return this.lastTextAt > 0 ? Date.now() - this.lastTextAt : -1;
  }
}
