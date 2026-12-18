import { useCallback, useState } from 'react';
import { ConnectScreen, type SessionTarget } from './components/ConnectScreen';
import { Session } from './components/Session';

export function App() {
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

  if (target) {
    return <Session target={target} onDisconnect={handleDisconnect} />;
  }

  return <ConnectScreen onConnected={handleConnected} initialBase={initialBase} notice={notice} />;
}
