import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HostConnection,
  type ConnectionCallbacks,
  type ConnectionPhase,
  type DisconnectDetail,
  type SocketLike,
} from './transport';

/** Scriptable WebSocket stand-in: the test decides when open/close/message happen. */
class FakeSocket implements SocketLike {
  binaryType: BinaryType = 'blob';
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  readonly sent: string[] = [];
  readonly closed: Array<{ code?: number; reason?: string }> = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = 3;
  }

  /** Server accepts the upgrade. */
  open(): void {
    this.readyState = 1;
    this.onopen?.({} as unknown as Event);
  }

  /** Server sends a text message to the page. */
  receive(data: string): void {
    this.onmessage?.({ data } as unknown as MessageEvent);
  }

  /** Browser finally dispatches close (may be long after close() was called). */
  fireClose(ev: { code?: number; reason?: string; wasClean?: boolean } = {}): void {
    this.readyState = 3;
    this.onclose?.({
      code: ev.code ?? 1006,
      reason: ev.reason ?? '',
      wasClean: ev.wasClean ?? false,
    } as unknown as CloseEvent);
  }
}

interface PhaseEvent {
  phase: ConnectionPhase;
  detail?: DisconnectDetail;
}

function setup() {
  vi.useFakeTimers();
  const sockets: FakeSocket[] = [];
  const phases: PhaseEvent[] = [];
  let clock = 0;
  const callbacks: ConnectionCallbacks = {
    onPhase: (phase, detail) => {
      phases.push({ phase, detail });
    },
  };
  const conn = new HostConnection({
    base: 'http://192.168.1.10:47800',
    token: 'test-token',
    callbacks,
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    // Default ping/watchdog intervals are kept; only the wall clock is driven
    // by the test so fake timers and heartbeat arithmetic stay in step.
    now: () => clock,
  });
  const advance = (ms: number) => {
    clock += ms;
    vi.advanceTimersByTime(ms);
  };
  return { conn, sockets, phases, advance };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HostConnection — disconnect', () => {
  it('closes a socket that is still CONNECTING and reports one intentional disconnect', () => {
    const { conn, sockets, phases } = setup();
    conn.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].readyState).toBe(0); // CONNECTING

    conn.disconnect();

    expect(sockets[0].closed).toEqual([{ code: 1000, reason: 'client disconnect' }]);
    expect(conn.currentPhase).toBe('disconnected');
    expect(phases.filter((p) => p.phase === 'disconnected')).toHaveLength(1);
    expect(phases.at(-1)?.detail).toEqual({
      code: 1000,
      reason: 'client disconnect',
      wasClean: true,
      intentional: true,
    });
    // No frame/message is owed while the handshake is still in flight.
    expect(sockets[0].sent).toEqual([]);
  });

  it('sends releaseAll before closing an open socket', () => {
    const { conn, sockets } = setup();
    conn.connect();
    const socket = sockets[0];
    socket.open();
    socket.sent.length = 0;

    conn.disconnect();

    expect(socket.sent.map((raw) => JSON.parse(raw) as unknown)).toEqual([{ type: 'releaseAll' }]);
    expect(socket.closed).toEqual([{ code: 1000, reason: 'client disconnect' }]);
  });
});

describe('HostConnection — watchdog and close', () => {
  it('settles a dead host once with 4408 and ignores the late close of the abandoned socket', () => {
    const { conn, sockets, phases, advance } = setup();
    conn.connect();
    const socket = sockets[0];
    socket.open();
    expect(conn.currentPhase).toBe('connected');

    // Traffic keeps the connection alive for a while.
    advance(5_000);
    socket.receive('{"type":"pong","t":1}');
    expect(conn.currentPhase).toBe('connected');

    // Host goes silent past the heartbeat timeout.
    advance(26_000);
    expect(conn.currentPhase).toBe('disconnected');
    expect(socket.closed).toHaveLength(1);

    const disconnects = () => phases.filter((p) => p.phase === 'disconnected');
    expect(disconnects()).toHaveLength(1);
    expect(disconnects()[0].detail).toEqual({
      code: 4408,
      reason: 'host stopped responding',
      wasClean: false,
      intentional: false,
    });

    // The browser dispatches onclose asynchronously after close(); it must not
    // produce a second disconnected event (or replace 4408 with 1006).
    socket.fireClose({ code: 1006, reason: '', wasClean: false });
    expect(disconnects()).toHaveLength(1);

    // Timers are cleared: no further pings and no automatic socket churn.
    const sentAfter = socket.sent.length;
    advance(60_000);
    expect(socket.sent).toHaveLength(sentAfter);
    expect(sockets).toHaveLength(1);
  });

  it('reports a host-side close with its code exactly once and stops heartbeats', () => {
    const { conn, sockets, phases, advance } = setup();
    conn.connect();
    const socket = sockets[0];
    socket.open();

    socket.fireClose({ code: 1001, reason: 'host shutting down', wasClean: true });

    const disconnects = phases.filter((p) => p.phase === 'disconnected');
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0].detail).toEqual({
      code: 1001,
      reason: 'host shutting down',
      wasClean: true,
      intentional: false,
    });
    expect(conn.currentPhase).toBe('disconnected');

    const sentAfter = socket.sent.length;
    advance(60_000);
    expect(socket.sent).toHaveLength(sentAfter);
  });
});
