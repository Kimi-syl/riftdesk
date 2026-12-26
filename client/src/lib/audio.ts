/**
 * Host system-audio playback.
 *
 * The host streams raw stereo s16le PCM over a dedicated `/ws/audio` WebSocket.
 * We schedule each chunk through Web Audio with a small jitter-buffer lead, so
 * latency stays low (~60 ms) and no decoding is needed.
 *
 * The class takes injectable factories for the WebSocket and AudioContext so the
 * scheduling / reconnect logic is unit-testable in Node.
 */

import { audioWsUrlFor } from './url';

export interface AudioHello {
  type: 'audioHello';
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  chunkMs: number;
  format: string;
}

export type AudioState = 'off' | 'connecting' | 'playing' | 'blocked' | 'unavailable' | 'error';

/** Minimal WebSocket surface used here (injectable for tests). */
export interface AudioSocketLike {
  binaryType: BinaryType;
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface AudioGainLike {
  value: number;
  connect(destination: unknown): void;
}

export interface AudioBufferLike {
  getChannelData(channel: number): Float32Array;
}

export interface AudioBufferSourceLike {
  buffer: unknown;
  connect(destination: unknown): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly state: string;
  readonly currentTime: number;
  readonly destination: unknown;
  createGain(): AudioGainLike;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource(): AudioBufferSourceLike;
  resume(): Promise<void>;
  close(): Promise<void>;
}

export interface HostAudioOptions {
  base: string;
  token: string;
  volume?: number;
  createSocket?: (url: string) => AudioSocketLike;
  createContext?: () => AudioContextLike | null;
  /** Jitter-buffer lead in seconds (default 60 ms). */
  leadSeconds?: number;
  /** Maximum audio queued ahead of "now" before a chunk is dropped (default 250 ms). */
  maxLeadSeconds?: number;
  /** Reconnect backoff base in milliseconds (default 400 ms). */
  reconnectBaseMs?: number;
  onState?: (state: AudioState) => void;
  onError?: (message: string) => void;
}

/** Validates and normalizes an `audioHello` text frame from the host. */
export function parseAudioHello(raw: string): AudioHello | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.type !== 'audioHello') return null;
  const sampleRate = typeof obj.sampleRate === 'number' && Number.isFinite(obj.sampleRate) ? Math.round(obj.sampleRate) : 0;
  const channels = typeof obj.channels === 'number' && Number.isFinite(obj.channels) ? Math.round(obj.channels) : 0;
  const bitsPerSample = typeof obj.bitsPerSample === 'number' ? Math.round(obj.bitsPerSample) : 0;
  const chunkMs = typeof obj.chunkMs === 'number' && Number.isFinite(obj.chunkMs) ? Math.round(obj.chunkMs) : 20;
  if (sampleRate < 8000 || sampleRate > 192000) return null;
  if (channels < 1 || channels > 2) return null;
  if (bitsPerSample !== 16) return null;
  if (typeof obj.format === 'string' && obj.format !== 's16le') return null;
  return { type: 'audioHello', sampleRate, channels, bitsPerSample, chunkMs, format: 's16le' };
}

/** Parses an `audioError` text frame; returns the message or null when it is not one. */
export function parseAudioError(raw: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.type !== 'audioError') return null;
  return typeof obj.message === 'string' && obj.message.trim() ? obj.message : 'The host could not share system audio.';
}

/** Converts interleaved little-endian signed 16-bit PCM into per-channel float buffers in [-1, 1). */
export function pcm16ToFloat32Channels(pcm: ArrayBuffer | ArrayBufferView, channels: number): Float32Array[] {
  const bytes = pcm instanceof ArrayBuffer ? new Uint8Array(pcm) : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const ch = Math.max(1, Math.min(2, Math.floor(channels) || 1));
  const frameBytes = ch * 2;
  const frames = Math.floor(bytes.byteLength / frameBytes);
  const out: Float32Array[] = [];
  for (let c = 0; c < ch; c++) out.push(new Float32Array(frames));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let f = 0; f < frames; f++) {
    const base = f * frameBytes;
    for (let c = 0; c < ch; c++) {
      const sample = view.getInt16(base + c * 2, true);
      out[c][f] = sample < 0 ? sample / 32768 : sample / 32767;
    }
  }
  return out;
}

function defaultCreateContext(): AudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: new (options?: { latencyHint?: string }) => AudioContextLike;
    webkitAudioContext?: new (options?: { latencyHint?: string }) => AudioContextLike;
  };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor({ latencyHint: 'interactive' });
  } catch {
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }
}

function defaultCreateSocket(url: string): AudioSocketLike {
  return new WebSocket(url) as unknown as AudioSocketLike;
}

/**
 * One audio stream to a host: owns the `/ws/audio` socket, the AudioContext and the
 * jitter-buffered scheduler. `start()` begins; `stop()` tears everything down.
 */
export class HostAudioSession {
  private readonly opts: HostAudioOptions;
  private readonly leadSeconds: number;
  private readonly maxLeadSeconds: number;
  private readonly reconnectBaseMs: number;

  private ctx: AudioContextLike | null = null;
  private gain: AudioGainLike | null = null;
  private socket: AudioSocketLike | null = null;
  private hello: AudioHello | null = null;

  private state: AudioState = 'off';
  private started = false;
  private failed = false;
  private generation = 0;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private nextStartTime = 0;
  private volume: number;

  constructor(opts: HostAudioOptions) {
    this.opts = opts;
    this.volume = Math.min(1, Math.max(0, opts.volume ?? 1));
    this.leadSeconds = opts.leadSeconds ?? 0.06;
    this.maxLeadSeconds = opts.maxLeadSeconds ?? 0.25;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 400;
  }

  get currentState(): AudioState {
    return this.state;
  }

  /** True once `hello` arrived and playback is running. */
  get isPlaying(): boolean {
    return this.state === 'playing';
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.failed = false;
    this.attempts = 0;

    const factory = this.opts.createContext ?? defaultCreateContext;
    let ctx: AudioContextLike | null = null;
    try {
      ctx = factory();
    } catch {
      ctx = null;
    }
    if (!ctx) {
      this.setState('unavailable');
      this.opts.onError?.('Audio playback is not supported in this browser.');
      return;
    }
    this.ctx = ctx;
    try {
      this.gain = ctx.createGain();
      this.gain.value = this.volume;
      this.gain.connect(ctx.destination);
    } catch {
      this.cleanupAudio();
      this.setState('unavailable');
      this.opts.onError?.('Could not initialise audio playback.');
      return;
    }

    // Autoplay policy: without a user gesture the context is suspended. Stay ready and
    // wait for unlock() (called from a tap / key press) rather than opening the socket yet.
    if (ctx.state === 'running') {
      this.connect();
    } else {
      this.setState('blocked');
    }
  }

  /** Call from a user gesture (pointerdown / keydown / click) to satisfy autoplay policy. */
  async unlock(): Promise<boolean> {
    if (!this.started || !this.ctx) return false;
    if (this.ctx.state === 'running') {
      if (this.state === 'blocked') this.connect();
      return true;
    }
    try {
      await Promise.race([this.ctx.resume(), new Promise<void>((resolve) => setTimeout(resolve, 600))]);
    } catch {
      /* stay blocked */
    }
    if (!this.started || !this.ctx) return false;
    if (this.ctx.state === 'running') {
      if (!this.socket && !this.retryTimer && !this.failed) this.connect();
      return true;
    }
    return false;
  }

  setVolume(value: number): void {
    const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
    this.volume = v;
    if (this.gain) {
      try {
        this.gain.value = v;
      } catch {
        /* ignore */
      }
    }
  }

  stop(): void {
    this.started = false;
    this.failed = false;
    this.generation += 1;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.socket;
    this.socket = null;
    this.hello = null;
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close(1000, 'audio off');
      } catch {
        /* ignore */
      }
    }
    this.cleanupAudio();
    this.setState('off');
  }

  /* ------------------------------ internals ------------------------------ */

  private cleanupAudio(): void {
    const ctx = this.ctx;
    this.ctx = null;
    this.gain = null;
    if (ctx) {
      try {
        void ctx.close().catch(() => {});
      } catch {
        /* ignore */
      }
    }
  }

  private setState(next: AudioState): void {
    if (this.state === next) return;
    this.state = next;
    this.opts.onState?.(next);
  }

  private connect(): void {
    if (!this.started || this.failed || this.socket || !this.ctx) return;
    if (this.ctx.state !== 'running') {
      this.setState('blocked');
      return;
    }
    const gen = ++this.generation;
    const createSocket = this.opts.createSocket ?? defaultCreateSocket;
    let ws: AudioSocketLike;
    try {
      ws = createSocket(audioWsUrlFor(this.opts.base, this.opts.token));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;
    ws.binaryType = 'arraybuffer';
    this.setState('connecting');

    ws.onopen = () => {
      if (gen !== this.generation) return;
      this.attempts = 0;
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (gen !== this.generation) return;
      this.handleMessage(ev.data);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = () => {
      if (gen !== this.generation) return;
      this.socket = null;
      this.hello = null;
      this.nextStartTime = 0;
      if (!this.started || this.failed) return;
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (!this.started || this.failed || this.retryTimer !== null) return;
    if (this.ctx?.state !== 'running') {
      this.setState('blocked');
      return;
    }
    this.attempts += 1;
    const delay = Math.min(5000, this.reconnectBaseMs * 2 ** Math.min(this.attempts - 1, 4)) + Math.floor(Math.random() * 150);
    this.setState('connecting');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private handleMessage(data: unknown): void {
    if (typeof data === 'string') {
      const hello = parseAudioHello(data);
      if (hello) {
        this.hello = hello;
        this.nextStartTime = 0;
        if (this.ctx?.state === 'running') this.setState('playing');
        else this.setState('blocked');
        return;
      }
      const error = parseAudioError(data);
      if (error) this.fail(error);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.enqueue(data);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const view = data as ArrayBufferView;
      this.enqueue((view.buffer as ArrayBuffer).slice(view.byteOffset, view.byteOffset + view.byteLength));
    }
  }

  private fail(message: string): void {
    this.failed = true;
    this.generation += 1;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.socket;
    this.socket = null;
    this.hello = null;
    if (ws) {
      try {
        ws.close(1000, 'unavailable');
      } catch {
        /* ignore */
      }
    }
    this.setState('unavailable');
    this.opts.onError?.(message);
  }

  /** Schedules one PCM chunk; drops it when the queue is already too far ahead. Public for tests. */
  enqueue(pcm: ArrayBuffer): boolean {
    const ctx = this.ctx;
    const gain = this.gain;
    const hello = this.hello;
    if (!ctx || !gain || !hello || ctx.state !== 'running') return false;

    const channels = pcm16ToFloat32Channels(pcm, hello.channels);
    const frames = channels[0]?.length ?? 0;
    if (frames <= 0) return false;

    const now = ctx.currentTime;
    if (this.nextStartTime < now + 0.005) {
      // First chunk, or the stream fell silent long enough that the queue is empty: restart with the jitter lead.
      this.nextStartTime = now + this.leadSeconds;
    }
    if (this.nextStartTime - now > this.maxLeadSeconds) {
      // Far too much audio queued (stalled tab / network burst): drop to keep latency low.
      return false;
    }

    const buffer = ctx.createBuffer(hello.channels, frames, hello.sampleRate);
    for (let c = 0; c < hello.channels; c++) {
      const data = channels[c] ?? channels[0];
      buffer.getChannelData(c).set(data);
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    source.start(this.nextStartTime);
    this.nextStartTime += frames / hello.sampleRate;
    if (this.state !== 'playing' && ctx.state === 'running') this.setState('playing');
    return true;
  }
}
