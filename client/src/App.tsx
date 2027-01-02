import { lazy, Suspense, useCallback, useState } from 'react';
import { ConnectScreen, type SessionTarget } from './components/ConnectScreen';
import { Session } from './components/Session';

const Kde = lazy(() => import('./kde/Kde').then((m) => ({ default: m.Kde })));

export function App() {
  const [kde, setKde] = useState(false);
  const [target, setTarget] = useState<SessionTarget | null>(null);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [initialBase, setInitialBase] = useState<string | undefined>(undefined);

  const handleConnected = useCallback((next: SessionTarget) => {
    setNotice(undefined);
    setInitialBase(next.base);
    setTarget(next);
  }, []);

  const handleDisconnect = useCallback(
    (reason?: string) => {
      setInitialBase(target?.base);
      setNotice(reason);
      setTarget(null);
    },
    [target],
  );

  if (kde)
    return (
      <Suspense fallback="Opening KDE…">
        <Kde back={() => setKde(false)} />
      </Suspense>
    );
  if (target) {
    return <Session target={target} onDisconnect={handleDisconnect} />;
  }

  return (
    <ConnectScreen
      onKde={
        'webkit' in window &&
        (window as Window & { webkit?: { messageHandlers?: { riftLogin?: unknown } } }).webkit
          ?.messageHandlers?.riftLogin
          ? () => setKde(true)
          : undefined
      }
      onConnected={handleConnected}
      initialBase={initialBase}
      notice={notice}
    />
  );
}
