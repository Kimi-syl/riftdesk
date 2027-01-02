import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Recovery, type Events } from './recovery';
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
function setup() {
  const calls: Events[] = [];
  const pause = vi.fn(),
    resume = vi.fn(),
    report = vi.fn();
  const r = new Recovery((e) => {
    calls.push(e);
    return { pause, resume, close: () => e.failed() };
  }, report);
  r.start();
  return { calls, r, pause, resume, report };
}
it('keeps a healthy connection across duplicate scene and visibility notifications', () => {
  const { calls, r, pause, resume } = setup();
  calls[0].live();
  r.foreground(false);
  r.foreground(false);
  vi.advanceTimersByTime(300000);
  r.foreground(true);
  r.foreground(true);
  expect(calls).toHaveLength(1);
  expect(pause).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledOnce();
});
it('waits for foreground and ignores late responses from suspended attempts', () => {
  const { calls, r, report } = setup();
  calls[0].live();
  r.foreground(false);
  calls[0].failed();
  vi.advanceTimersByTime(300000);
  expect(calls).toHaveLength(1);
  r.foreground(true);
  calls[0].failed(true);
  calls[0].live();
  expect(report).toHaveBeenLastCalledWith('connecting');
  expect(calls).toHaveLength(2);
});
it('backs off, caps delays, and cancels retry on manual stop', () => {
  const { calls, r } = setup();
  for (const delay of [0, 1000, 2000, 4000, 8000, 10000, 10000]) {
    const count = calls.length;
    calls[count - 1].failed();
    if (delay) vi.advanceTimersByTime(delay - 1);
    expect(calls).toHaveLength(count);
    vi.advanceTimersByTime(delay ? 1 : 0);
    expect(calls).toHaveLength(count + 1);
  }
  calls[7].failed();
  r.stop();
  r.foreground(false);
  r.foreground(true);
  r.online();
  vi.advanceTimersByTime(60000);
  expect(calls).toHaveLength(8);
});
it('stops on rejected credentials and ignores network changes', () => {
  const { calls, r, report } = setup();
  calls[0].failed(true);
  r.online();
  vi.advanceTimersByTime(60000);
  expect(calls).toHaveLength(1);
  expect(report).toHaveBeenLastCalledWith('auth');
});
it('times out hung handshakes and retries immediately on network recovery', () => {
  const { calls, r } = setup();
  vi.advanceTimersByTime(15001);
  expect(calls).toHaveLength(2);
  calls[1].failed();
  r.online();
  vi.advanceTimersByTime(1000);
  expect(calls).toHaveLength(3);
});
