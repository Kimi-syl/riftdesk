import { useEffect, useRef, useState } from 'react';
import { desktop, gateway, type Profile } from './gateway';
import { Recovery, type Phase } from './recovery';
import './kde.css';

const key = 'rift.kde.profile';
function previous(): Profile {
  try {
    const p = JSON.parse(localStorage.getItem(key) || '{}');
    if ([p.host, p.user, p.id].every((x) => typeof x === 'string')) return p;
  } catch {
    /* Storage is optional. */
  }
  return { host: '', user: '', id: 'KDE' };
}

export function Kde({ back }: { back: () => void }) {
  const [profile, setProfile] = useState(previous);
  const [phase, setPhase] = useState<Phase>('stopped');
  const [remember, setRemember] = useState(false);
  const [notice, setNotice] = useState('');
  const viewport = useRef<HTMLDivElement>(null);
  const type = (detail: string) =>
    viewport.current?.dispatchEvent(new CustomEvent('rift-type', { detail }));
  const session = useRef<Recovery | null>(null);
  const idle = phase === 'stopped' || phase === 'auth';

  useEffect(() => {
    const active = () => session.current?.foreground(!document.hidden);
    const pause = () => session.current?.foreground(false);
    const online = () => session.current?.online();
    window.addEventListener('online', online);
    window.addEventListener('rift-active', active);
    window.addEventListener('rift-background', pause);
    document.addEventListener('visibilitychange', active);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('rift-active', active);
      window.removeEventListener('rift-background', pause);
      document.removeEventListener('visibilitychange', active);
      session.current?.stop();
    };
  }, []);

  function stop() {
    session.current?.stop();
    session.current = null;
    viewport.current?.replaceChildren();
  }

  return (
    <main className="kde">
      <div
        className="kde-display"
        hidden={idle || phase === 'paused'}
        ref={viewport}
        inert={phase !== 'live'}
      />
      {idle ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const input = event.currentTarget.elements.namedItem('password') as HTMLInputElement;
            try {
              localStorage.setItem(key, JSON.stringify(profile));
            } catch {
              /* optional */
            }
            setNotice('');
            session.current = new Recovery(
              desktop(profile, input.value, remember, viewport.current!, (ok) =>
                setNotice(ok ? '' : 'Could not save to Keychain.'),
              ),
              (next) => {
                if (next === 'auth') {
                  session.current = null;
                  viewport.current?.replaceChildren();
                  setNotice('Check your gateway login, connection ID and KDE credentials.');
                }
                setPhase(next);
              },
            );
            input.value = '';
            session.current.start();
          }}
        >
          <button type="button" onClick={back}>
            ‹ All hosts
          </button>
          <h1>Fedora KDE</h1>
          <p>Connect through your private Guacamole gateway over HTTPS.</p>
          {(['host', 'user', 'id'] as const).map((field, i) => (
            <label key={field}>
              {['Gateway host', 'Gateway username', 'Connection ID'][i]}
              <input
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder={i === 0 ? 'desktop.example.ts.net' : undefined}
                pattern={i === 0 ? '[A-Za-z0-9.\\-]+(:[0-9]+)?' : undefined}
                value={profile[field]}
                onChange={(e) => setProfile({ ...profile, [field]: e.target.value })}
              />
            </label>
          ))}
          <label>
            Password
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              placeholder="Leave blank to use Keychain"
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />{' '}
            Save password in Keychain
          </label>
          <p role="status">{notice}</p>
          <button className="kde-connect">Connect</button>
          <button
            type="button"
            onClick={async () => {
              const ok = await gateway()
                ?.postMessage({ ...profile, forget: 'yes' })
                .catch(() => false);
              setNotice(ok ? 'Saved login removed.' : 'Check the host and username.');
            }}
          >
            Forget login
          </button>
        </form>
      ) : (
        <div className="kde-bar">
          <span role="status">
            {phase === 'live'
              ? notice || 'Connected'
              : phase === 'paused'
                ? 'Paused'
                : phase === 'waiting'
                  ? 'Retrying…'
                  : 'Connecting…'}
          </span>
          {phase === 'live' && (
            <input
              aria-label="Type on Fedora"
              placeholder="Keyboard"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onInput={(e) => {
                if ((e.nativeEvent as InputEvent).isComposing) return;
                type(e.currentTarget.value);
                e.currentTarget.value = '';
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Backspace') {
                  e.preventDefault();
                  type(e.key === 'Enter' ? '\n' : '\b');
                }
              }}
            />
          )}
          <button onClick={stop}>Disconnect</button>
        </div>
      )}
    </main>
  );
}
