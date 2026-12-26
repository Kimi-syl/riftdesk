import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HostAudioSession,
  parseAudioError,
  parseAudioHello,
  pcm16ToFloat32Channels,
  type AudioContextLike,
  type AudioSocketLike,
  type AudioState,
} from './audio';

class FakeGain {
  value = 1;
  connected: unknown[] = [];
  connect(destination: unknown): void {
    this.connected.push(destination);
  }
}

class FakeBuffer {
  channels: Float32Array[];
  constructor(
    public numberOfChannels: number,
    public length: number,
    public sampleRate: number,
  ) {
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(channel: number): Float32Array {
    return this.channels[channel];
  }
}

class FakeSource {
  buffer: unknown = null;
  connected: unknown[] = [];
  starts: number[] = [];
  connect(destination: unknown): void {
    this.connected.push(destination);
  }
  start(when = 0): void {
    this.starts.push(when);
  }
  stop(): void {
    /* no-op */
  }
}

class FakeContext implements AudioContextLike {
  state = 'suspended';
  currentTime = 0;
  destination = { name: 'speakers' };
  gains: FakeGain[] = [];
  buffers: FakeBuffer[] = [];
  sources: FakeSource[] = [];
  closeCount = 0;

  createGain(): FakeGain {
    const g = new FakeGain();
    this.gains.push(g);
    return g;
  }
  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    const b = new FakeBuffer(channels, length, sampleRate);
    this.buffers.push(b);
    return b;
  }
  createBufferSource(): FakeSource {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }
  async resume(): Promise<void> {
    this.state = 'running';
  }
  async close(): Promise<void> {
    this.closeCount += 1;
    this.state = 'closed';
  }
}

class FakeAudioSocket implements AudioSocketLike {
  binaryType: BinaryType = 'blob';
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closed: Array<{ code?: number; reason?: string }> = [];

  constructor(public readonly url: string) {}

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  receive(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  fireClose(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
  }
}

const HELLO = JSON.stringify({
  type: 'audioHello',
  sampleRate: 48000,
  channels: 2,
  bitsPerSample: 16,
  chunkMs: 20,
  format: 's16le',
});

function makePcm(frames: number, channels = 2, sample = 16384): ArrayBuffer {
  const buffer = new ArrayBuffer(frames * channels * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < frames * channels; i++) view.setInt16(i * 2, sample, true);
  return buffer;
}

function setup(ctxState: 'suspended' | 'running' = 'suspended') {
  const ctx = new FakeContext();
  ctx.state = ctxState;
  const sockets: FakeAudioSocket[] = [];
  const states: AudioState[] = [];
  const errors: string[] = [];
  const session = new HostAudioSession({
    base: 'http://192.168.1.20:47800',
    token: 'tok+/=',
    volume: 0.5,
    createContext: () => ctx,
    createSocket: (url) => {
      const socket = new FakeAudioSocket(url);
      sockets.push(socket);
      return socket;
    },
    onState: (state) => states.push(state),
    onError: (message) => errors.push(message),
  });
  return { ctx, sockets, states, errors, session };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('audio message parsing', () => {
  it('accepts a valid audioHello and rejects malformed ones', () => {
    expect(parseAudioHello(HELLO)).toEqual({
      type: 'audioHello',
      sampleRate: 48000,
      channels: 2,
      bitsPerSample: 16,
      chunkMs: 20,
      format: 's16le',
    });
    expect(parseAudioHello('not json')).toBeNull();
    expect(parseAudioHello(JSON.stringify({ type: 'audioHello', sampleRate: 0, channels: 2, bitsPerSample: 16 }))).toBeNull();
    expect(parseAudioHello(JSON.stringify({ type: 'audioHello', sampleRate: 48000, channels: 6, bitsPerSample: 16 }))).toBeNull();
    expect(parseAudioHello(JSON.stringify({ type: 'audioHello', sampleRate: 48000, channels: 2, bitsPerSample: 24 }))).toBeNull();
    expect(parseAudioHello(JSON.stringify({ type: 'audioHello', sampleRate: 48000, channels: 2, bitsPerSample: 16, format: 'opus' }))).toBeNull();
    expect(parseAudioHello(JSON.stringify({ type: 'other' }))).toBeNull();
  });

  it('extracts audioError messages', () => {
    expect(parseAudioError(JSON.stringify({ type: 'audioError', message: 'No playback device.' }))).toBe('No playback device.');
    expect(parseAudioError(JSON.stringify({ type: 'audioError' }))).toBe('The host could not share system audio.');
    expect(parseAudioError(JSON.stringify({ type: 'audioHello' }))).toBeNull();
    expect(parseAudioError('garbage')).toBeNull();
  });
});

describe('pcm16ToFloat32Channels', () => {
  it('de-interleaves stereo samples into floats', () => {
    const buffer = new ArrayBuffer(8);
    const view = new DataView(buffer);
    view.setInt16(0, 32767, true); // L
    view.setInt16(2, -32768, true); // R
    view.setInt16(4, 0, true); // L
    view.setInt16(6, 16384, true); // R

    const [left, right] = pcm16ToFloat32Channels(buffer, 2);
    expect(left.length).toBe(2);
    expect(right.length).toBe(2);
    expect(left[0]).toBeCloseTo(1, 4);
    expect(right[0]).toBe(-1);
    expect(left[1]).toBe(0);
    expect(right[1]).toBeCloseTo(16384 / 32767, 4);
  });

  it('handles mono and trailing partial frames safely', () => {
    const buffer = new ArrayBuffer(5);
    new DataView(buffer).setInt16(0, 16384, true);
    const [mono] = pcm16ToFloat32Channels(buffer, 1);
    expect(mono.length).toBe(2); // 5 bytes → 2 whole 16-bit samples
    expect(mono[0]).toBeCloseTo(16384 / 32767, 4);
  });
});

describe('HostAudioSession', () => {
  it('waits for a user gesture when autoplay is blocked, then connects and schedules PCM', async () => {
    const { ctx, sockets, session, states } = setup('suspended');
    session.start();
    expect(session.currentState).toBe('blocked');
    expect(sockets).toHaveLength(0);
    expect(ctx.gains[0].value).toBe(0.5);

    await session.unlock();
    expect(ctx.state).toBe('running');
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe('ws://192.168.1.20:47800/ws/audio?token=tok%2B%2F%3D');
    expect(session.currentState).toBe('connecting');

    sockets[0].open();
    sockets[0].receive(HELLO);
    expect(session.currentState).toBe('playing');

    sockets[0].receive(makePcm(960));
    expect(ctx.buffers).toHaveLength(1);
    expect(ctx.buffers[0].sampleRate).toBe(48000);
    expect(ctx.buffers[0].numberOfChannels).toBe(2);
    expect(ctx.buffers[0].length).toBe(960);
    expect(ctx.sources[0].starts[0]).toBeCloseTo(0.06, 5);
    expect(ctx.sources[0].connected[0]).toBe(ctx.gains[0]);
    expect(ctx.buffers[0].getChannelData(0)[0]).toBeCloseTo(16384 / 32767, 4);

    sockets[0].receive(makePcm(960));
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1].starts[0]).toBeCloseTo(0.08, 5);

    session.setVolume(0.25);
    expect(ctx.gains[0].value).toBe(0.25);

    session.stop();
    expect(session.currentState).toBe('off');
    expect(ctx.closeCount).toBe(1);
    expect(sockets[0].closed[0]).toEqual({ code: 1000, reason: 'audio off' });
    expect(states[0]).toBe('blocked');
  });

  it('drops chunks instead of building a large latency backlog', () => {
    const { ctx, sockets, session } = setup('running');
    session.start();
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    sockets[0].receive(HELLO);

    const results: boolean[] = [];
    for (let i = 0; i < 12; i++) results.push(session.enqueue(makePcm(960)));

    // lead 0.06s + 10 * 0.02s = 0.26 > maxLead 0.25 → the first 10 fit, the rest are dropped.
    expect(results.slice(0, 10).every(Boolean)).toBe(true);
    expect(results.slice(10)).toEqual([false, false]);
    expect(ctx.sources).toHaveLength(10);
  });

  it('ignores PCM until hello arrives and while the context is not running', () => {
    const { ctx, sockets, session } = setup('running');
    session.start();
    sockets[0].open();
    sockets[0].receive(makePcm(960));
    expect(ctx.sources).toHaveLength(0);
    sockets[0].receive(HELLO);
    ctx.state = 'suspended';
    sockets[0].receive(makePcm(960));
    expect(ctx.sources).toHaveLength(0);
    ctx.state = 'running';
    sockets[0].receive(makePcm(960));
    expect(ctx.sources).toHaveLength(1);
  });

  it('reports audioError as unavailable and stops retrying', () => {
    const { sockets, session, errors } = setup('running');
    session.start();
    sockets[0].open();
    sockets[0].receive(JSON.stringify({ type: 'audioError', message: 'No playback device.' }));

    expect(session.currentState).toBe('unavailable');
    expect(errors).toEqual(['No playback device.']);
    expect(sockets[0].closed[0].code).toBe(1000);

    sockets[0].fireClose();
    expect(session.currentState).toBe('unavailable');
  });

  it('reconnects with backoff after an unexpected close, and stops after stop()', async () => {
    vi.useFakeTimers();
    const { sockets, session } = setup('running');
    session.start();
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    sockets[0].receive(HELLO);
    expect(session.currentState).toBe('playing');

    sockets[0].fireClose();
    expect(session.currentState).toBe('connecting');

    await vi.advanceTimersByTimeAsync(600);
    expect(sockets).toHaveLength(2);

    sockets[1].open();
    sockets[1].receive(HELLO);
    expect(session.currentState).toBe('playing');

    session.stop();
    sockets[1].fireClose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(2);
    expect(session.currentState).toBe('off');
  });
});
