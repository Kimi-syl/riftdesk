/**
 * WebSocket transport for a host session. Owns the socket, binary frame
 * parsing, text message dispatch, ping/pong latency measurement and the
 * heartbeat watchdog. Reconnection policy lives in the Session component
 * (manual reconnect only).
 */

import {
  HEARTBEAT_TIMEOUT_MS,
  PING_INTERVAL_MS,
  ackMessage,
  parseAnyFrame,
  parseServerMessage,
  pingMessage,
  releaseAllMessage,
  requestKeyframeMessage,
  streamConfigMessage,
  type AnyParsedFrame,
  type ClientMessage,
  type ClipboardMessage,
  type ClipboardSetResultMessage,
  type ParsedFrame,
  type ParsedH264Frame,
  type StreamCodecMessage,
  type StreamConfigMessage,
  type WelcomeMessage,
} from './protocol';
import { wsUrlFor } from './url';

export type ConnectionPhase = 'connecting' | 'connected' | 'disconnected';

export interface DisconnectDetail {
  code: number;
  reason: string;
  wasClean: boolean;
  /** True when the client closed the socket itself (disconnect button). */
  intentional: boolean;
}

/** Minimal subset of WebSocket used by the transport (injectable for tests). */
export interface SocketLike {
  binaryType: BinaryType;
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ConnectionCallbacks {
  onPhase?: (phase: ConnectionPhase, detail?: DisconnectDetail) => void;
  onWelcome?: (msg: WelcomeMessage) => void;
  onFrame?: (frame: ParsedFrame, buffer: ArrayBuffer) => void;
  onH264Frame?: (frame: ParsedH264Frame, buffer: ArrayBuffer) => void;
  onStreamCodec?: (msg: StreamCodecMessage) => void;
  onInputEnabled?: (enabled: boolean) => void;
  onAudioEnabled?: (enabled: boolean) => void;
  onClipboard?: (msg: ClipboardMessage) => void;
  onClipboardSet?: (msg: ClipboardSetResultMessage) => void;
  onStreamStatus?: (ok: boolean, message: string | undefined) => void;
  onHostError?: (code: string | undefined, message: string | undefined) => void;
  onServerShutdown?: () => void;
  onLatency?: (rttMs: number) => void;
  onFrameError?: (message: string) => void;
}

export interface ConnectionOptions {
  base: string;
  token: string;
  callbacks: ConnectionCallbacks;
  createSocket?: (url: string) => SocketLike;
  now?: () => number;
  pingIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /** How often the heartbeat watchdog runs (default 2000 ms). */
  watchdogIntervalMs?: number;
}

const WS_OPEN = 1;

export class HostConnection {
  private socket: SocketLike | null = null;
  private phase: ConnectionPhase = 'disconnected';
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private pendingPingAt: number | null = null;
  private forcedDetail: DisconnectDetail | null = null;
  private intentionalClose = false;
  private generation = 0;

  private readonly now: () => number;
  private readonly pingIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly createSocket: (url: string) => SocketLike;

  constructor(private readonly opts: ConnectionOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.pingIntervalMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.watchdogIntervalMs = opts.watchdogIntervalMs ?? 2000;
    this.createSocket =
      opts.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
  }

  get currentPhase(): ConnectionPhase {
    return this.phase;
  }

  get url(): string {
    return wsUrlFor(this.opts.base, this.opts.token);
  }

  get isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  /* ------------------------------ lifecycle ------------------------------ */

  connect(): void {
    this.teardownSocket();
    this.clearTimers();
    this.intentionalClose = false;
    this.forcedDetail = null;
    this.pendingPingAt = null;
    const generation = ++this.generation;
    this.setPhase('connecting');

    let socket: SocketLike;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.setPhase('disconnected', { code: 1006, reason: 'could not open socket', wasClean: false, intentional: false });
      return;
    }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';

    socket.onopen = () => {
      if (generation !== this.generation) return;
      this.lastMessageAt = this.now();
      this.setPhase('connected');
      this.pingNow();
      this.pingTimer = setInterval(() => this.pingNow(), this.pingIntervalMs);
      this.watchdogTimer = setInterval(() => this.watchdog(), this.watchdogIntervalMs);
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (generation !== this.generation) return;
      this.lastMessageAt = this.now();
      this.handleMessage(ev.data, generation);
    };

    socket.onerror = () => {
      // A close event always follows; nothing to do here.
    };

    socket.onclose = (ev: CloseEvent) => {
      if (generation !== this.generation) return;
      this.socket = null;
      this.clearTimers();
      this.pendingPingAt = null;
      const detail: DisconnectDetail = this.forcedDetail ?? {
        code: typeof ev.code === 'number' ? ev.code : 1006,
        reason: ev.reason || '',
        wasClean: !!ev.wasClean,
        intentional: this.intentionalClose,
      };
      this.forcedDetail = null;
      this.setPhase('disconnected', detail);
    };
  }

  /** Close the socket on purpose (disconnect button / leaving the session). */
  disconnect(): void {
    this.intentionalClose = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    this.generation += 1; // ignore any late events from the old socket
    if (socket) {
      try {
        // Best effort: tell the host to drop everything this client was holding
        // before the socket goes away (the host also releases on close).
        if (socket.readyState === WS_OPEN) socket.send(JSON.stringify(releaseAllMessage()));
      } catch {
        /* ignore */
      }
      try {
        // A socket still CONNECTING was never handed to a page: close it too so
        // the handshake doesn't stay open after leaving the session.
        if (socket.readyState === WS_OPEN || socket.readyState === 0) socket.close(1000, 'client disconnect');
      } catch {
        /* ignore */
      }
    }
    if (this.phase !== 'disconnected') {
      this.setPhase('disconnected', { code: 1000, reason: 'client disconnect', wasClean: true, intentional: true });
    }
  }

  private teardownSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.generation += 1;
    if (socket) {
      try {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        if (socket.readyState === WS_OPEN || socket.readyState === 0) socket.close(1000, 'reconnect');
      } catch {
        /* ignore */
      }
    }
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private setPhase(phase: ConnectionPhase, detail?: DisconnectDetail): void {
    this.phase = phase;
    this.opts.callbacks.onPhase?.(phase, detail);
  }

  /* ------------------------------- sending ------------------------------- */

  send(msg: ClientMessage): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  ack(seq: number): void {
    this.send(ackMessage(seq));
  }

  sendReleaseAll(): boolean {
    return this.send(releaseAllMessage());
  }

  sendStreamConfig(config: Omit<StreamConfigMessage, 'type'>): boolean {
    return this.send(streamConfigMessage(config));
  }

  requestKeyframe(): boolean {
    return this.send(requestKeyframeMessage());
  }

  pingNow(): void {
    if (!this.isOpen) return;
    const t = this.now();
    this.pendingPingAt = t;
    this.send(pingMessage(t));
  }

  /* ------------------------------- inbound ------------------------------- */

  private handleMessage(data: unknown, generation: number): void {
    if (typeof data === 'string') {
      this.handleText(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.handleBinary(data);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const view = data as ArrayBufferView;
      const copy = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
      this.handleBinary(copy);
      return;
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      // Defensive: binaryType is 'arraybuffer', but some polyfills hand back Blobs.
      data
        .arrayBuffer()
        .then((buffer) => {
          if (generation === this.generation && this.phase === 'connected') this.handleBinary(buffer);
        })
        .catch(() => {
          /* ignore malformed blob */
        });
    }
  }

  private handleBinary(buffer: ArrayBuffer): void {
    let frame: AnyParsedFrame;
    try {
      frame = parseAnyFrame(buffer);
    } catch (err) {
      this.opts.callbacks.onFrameError?.(err instanceof Error ? err.message : 'Invalid frame');
      return;
    }
    if (frame.isH264) {
      this.opts.callbacks.onH264Frame?.(frame, buffer);
    } else {
      this.opts.callbacks.onFrame?.(frame, buffer);
    }
  }

  private handleText(text: string): void {
    const msg = parseServerMessage(text);
    if (!msg) return;
    switch (msg.type) {
      case 'welcome':
        this.opts.callbacks.onWelcome?.(msg);
        break;
      case 'pong': {
        if (this.pendingPingAt !== null) {
          const rtt = Math.max(0, Math.round(this.now() - this.pendingPingAt));
          this.pendingPingAt = null;
          // A pong older than one ping interval is stale; still report, clamped.
          this.opts.callbacks.onLatency?.(Math.min(rtt, 60000));
        }
        break;
      }
      case 'input':
        this.opts.callbacks.onInputEnabled?.(msg.enabled);
        break;
      case 'audio':
        this.opts.callbacks.onAudioEnabled?.(msg.enabled);
        break;
      case 'clipboard':
        this.opts.callbacks.onClipboard?.(msg);
        break;
      case 'clipboardSet':
        this.opts.callbacks.onClipboardSet?.(msg);
        break;
      case 'stream':
        this.opts.callbacks.onStreamStatus?.(msg.ok, msg.message);
        break;
      case 'streamCodec':
        this.opts.callbacks.onStreamCodec?.(msg);
        break;
      case 'error':
        this.opts.callbacks.onHostError?.(msg.code, msg.message);
        break;
      case 'serverShutdown':
        this.opts.callbacks.onServerShutdown?.();
        break;
      default:
        break;
    }
  }

  private watchdog(): void {
    if (this.phase !== 'connected') return;
    const silentFor = this.now() - this.lastMessageAt;
    if (silentFor > this.heartbeatTimeoutMs) {
      this.forcedDetail = {
        code: 4408,
        reason: 'host stopped responding',
        wasClean: false,
        intentional: false,
      };
      const socket = this.socket;
      try {
        socket?.close();
      } catch {
        /* ignore */
      }
      // Settle now rather than waiting on onclose (which may never arrive, and
      // in browsers is dispatched asynchronously). Bump the generation so a
      // late onclose from this abandoned socket is ignored instead of emitting
      // a second "disconnected" event.
      if (this.socket === socket && this.phase === 'connected') {
        this.socket = null;
        this.generation += 1;
        this.clearTimers();
        this.setPhase('disconnected', this.forcedDetail);
        this.forcedDetail = null;
      }
    }
  }
}
