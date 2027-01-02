export type Phase = 'connecting' | 'live' | 'waiting' | 'paused' | 'auth' | 'stopped';
export interface Link {
  close(): void;
  pause(): void;
  resume(): void;
}
export interface Events {
  live(): void;
  failed(auth?: boolean): void;
}
export type Dial = (events: Events) => Link;

// One owner for all attempts. Invalidating callbacks before closing also covers
// synchronous disconnect events and login responses arriving after teardown.
export class Recovery {
  private epoch = 0;
  private link?: Link;
  private timer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private active = true;
  private wanted = false;
  private connected = false;
  constructor(
    private dial: Dial,
    private report: (phase: Phase) => void,
  ) {}

  private clear() {
    ++this.epoch;
    clearTimeout(this.timer);
    this.connected = false;
    this.link?.close();
    this.link = undefined;
  }

  start() {
    this.wanted = true;
    this.failures = 0;
    this.attempt();
  }

  private attempt() {
    this.clear();
    if (!this.wanted || !this.active) return;
    const id = this.epoch;
    this.report('connecting');
    const failed = (auth = false) => {
      if (id !== this.epoch) return;
      this.clear();
      if (auth) {
        this.wanted = false;
        this.report('auth');
        return;
      }
      if (!this.active) return;
      this.report('waiting');
      const delay = [0, 1000, 2000, 4000, 8000, 10000][Math.min(5, this.failures++)];
      this.timer = setTimeout(() => this.attempt(), delay);
    };
    this.timer = setTimeout(failed, 15000);
    const live = () => {
      if (id !== this.epoch) return;
      clearTimeout(this.timer);
      this.connected = true;
      this.report(this.active ? 'live' : 'paused');
      // Rapid disconnect loops should still back off.
      this.timer = setTimeout(() => {
        this.failures = 0;
      }, 5000);
    };
    try {
      const link = this.dial({ live, failed });
      if (id === this.epoch) this.link = link;
      else link.close();
    } catch {
      failed();
    }
  }

  foreground(active: boolean) {
    if (active === this.active) return;
    this.active = active;
    if (!this.wanted) return;
    if (!active) {
      if (this.connected) this.link?.pause();
      else this.clear();
      this.report('paused');
    } else if (this.connected && this.link) {
      this.report('live');
      this.link.resume();
    } else this.attempt();
  }

  online() {
    if (this.active && this.wanted && !this.link) this.attempt();
  }

  stop() {
    this.wanted = false;
    this.clear();
    this.report('stopped');
  }
}
