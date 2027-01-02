import Guacamole from 'guacamole-common-js';
import type { Dial } from './recovery';

interface Login {
  token?: string;
  source?: string;
  saved?: boolean;
  auth?: boolean;
}
interface Gateway {
  postMessage(data: Record<string, string>): Promise<Login | boolean>;
}
export function gateway() {
  return (window as unknown as { webkit?: { messageHandlers?: { riftLogin?: Gateway } } }).webkit
    ?.messageHandlers?.riftLogin;
}
export interface Profile {
  host: string;
  user: string;
  id: string;
}

export function desktop(
  profile: Profile,
  password: string,
  remember: boolean,
  viewport: HTMLElement,
  saved: (ok: boolean) => void,
): Dial {
  let cached: Login | undefined;
  return (events) => {
    let disposed = false;
    let close = () => {};
    let pause = () => {};
    let resume = () => {};
    async function connect() {
      const { host, user, id } = profile;
      const reused = !!cached;
      const login =
        cached ??
        (await gateway()!.postMessage({ host, user, password, remember: remember ? 'yes' : 'no' }));
      if (disposed) return;
      if (typeof login === 'boolean' || !login.token || !login.source) {
        events.failed(true);
        return;
      }
      cached = login;
      if (!reused && password && remember) {
        saved(!!login.saved);
        if (login.saved) password = '';
      }
      const tunnel = new Guacamole.WebSocketTunnel('wss://' + host + '/guacamole/websocket-tunnel');
      tunnel.receiveTimeout = 7000;
      const client = new Guacamole.Client(tunnel);
      const display = client.getDisplay();
      const element = display.getElement();
      element.tabIndex = 0;
      element.style.outline = 'none';
      const type = (event: Event) => {
        for (const ch of (event as CustomEvent<string>).detail) {
          const cp = ch.codePointAt(0)!;
          const key = cp === 10 ? 0xff0d : cp === 8 ? 0xff08 : cp <= 255 ? cp : 0x1000000 | cp;
          client.sendKeyEvent(1, key);
          client.sendKeyEvent(0, key);
        }
      };
      const keyboard = new Guacamole.Keyboard(element);
      keyboard.onkeydown = (key) => {
        client.sendKeyEvent(1, key);
        return false;
      };
      keyboard.onkeyup = (key) => client.sendKeyEvent(0, key);
      const mouse = new Guacamole.Mouse(element);
      const touch = new Guacamole.Mouse.Touchscreen(element);
      for (const input of [mouse, touch]) {
        input.onEach(['mousemove', 'mousedown', 'mouseup'], (e) => {
          element.focus({ preventScroll: true });
          client.sendMouseState((e as Guacamole.Mouse.Event).state, true);
        });
      }
      const fit = () => {
        if (display.getWidth() && display.getHeight())
          display.scale(
            Math.min(
              viewport.clientWidth / display.getWidth(),
              viewport.clientHeight / display.getHeight(),
            ),
          );
      };
      const observer = new ResizeObserver(fit);
      display.onresize = fit;
      let watchdog: ReturnType<typeof setTimeout>;
      pause = () => {
        clearTimeout(watchdog);
        keyboard.reset();
        client.sendMouseState(new Guacamole.Mouse.State(0, 0, false, false, false, false, false));
      };
      resume = () => {
        if (!tunnel.isConnected()) return events.failed();
        element.focus({ preventScroll: true });
        fit();
        // Guacamole 1.6 resets UNSTABLE to OPEN on any received packet,
        // including an internal ping echo on a completely static desktop.
        const channel = tunnel as typeof tunnel & { setState(state: number): void };
        channel.setState(Guacamole.Tunnel.State.UNSTABLE);
        watchdog = setTimeout(() => {
          if (tunnel.state !== Guacamole.Tunnel.State.OPEN) events.failed();
        }, 1800);
        tunnel.sendMessage('', 'ping', Date.now());
      };
      close = () => {
        clearTimeout(watchdog);
        viewport.removeEventListener('rift-type', type);
        observer.disconnect();
        keyboard.reset();
        client.disconnect();
      };
      const error = (status: Guacamole.Status) => {
        const code = Guacamole.Status.Code;
        if (
          reused &&
          (status.code === code.CLIENT_UNAUTHORIZED || status.code === code.SESSION_TIMEOUT)
        ) {
          cached = undefined;
          events.failed();
          return;
        }
        events.failed(
          [
            code.CLIENT_UNAUTHORIZED,
            code.CLIENT_FORBIDDEN,
            code.CLIENT_BAD_REQUEST,
            code.SESSION_CLOSED,
          ].some((c) => c === status.code),
        );
      };
      client.onerror = tunnel.onerror = error;
      client.onrequired = () => events.failed(true);
      tunnel.onstatechange = (state) => {
        if (state === Guacamole.Tunnel.State.CLOSED) events.failed();
      };
      client.onstatechange = (state) => {
        if (disposed) return;
        if (state === Guacamole.Client.State.DISCONNECTED) events.failed();
        if (state === Guacamole.Client.State.CONNECTED) {
          viewport.addEventListener('rift-type', type);
          viewport.replaceChildren(element);
          observer.observe(viewport);
          fit();
          element.focus({ preventScroll: true });
          events.live();
        }
      };
      client.connect(
        new URLSearchParams({
          token: login.token,
          GUAC_DATA_SOURCE: login.source,
          GUAC_ID: id,
          GUAC_TYPE: 'c',
          GUAC_WIDTH: String(Math.round(screen.width * devicePixelRatio)),
          GUAC_HEIGHT: String(Math.round(screen.height * devicePixelRatio)),
          GUAC_DPI: '96',
          GUAC_TIMEZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
          GUAC_IMAGE: 'image/png',
        }).toString(),
      );
    }
    void connect().catch(() => {
      if (!disposed) events.failed();
    });
    return {
      close() {
        disposed = true;
        close();
      },
      pause() {
        pause();
      },
      resume() {
        resume();
      },
    };
  };
}
