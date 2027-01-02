import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  Gamepad2,
  History,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  Monitor,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  Zap,
} from 'lucide-react';
import { ApiError, fetchHello, fetchStatus, pairHost, sanitizePinInput, type HelloResponse } from '../lib/api';
import { canAutoDetectHost, defaultClientName, isNativePlatform, runtimeLabel } from '../lib/clientInfo';
import { addRecentHost, loadRecentHosts, relativeTime, removeRecentHost, type RecentHost } from '../lib/recentHosts';
import { appStorage } from '../lib/storage';
import { HostUrlError, displayHostBase, normalizeHostInput, tokenStorageKey } from '../lib/url';
import { Logo, Wordmark } from './Logo';

export interface SessionTarget {
  /** Normalized host base URL, or '' for the same-origin host. */
  base: string;
  token: string;
  hostName: string;
}

export interface ConnectScreenProps {
  onKde?: () => void;
  onConnected: (target: SessionTarget) => void;
  /** Host base to prefill when returning from a session. */
  initialBase?: string;
  /** Informational message carried over from a previous session. */
  notice?: string | null;
}

type Step = 'detecting' | 'host' | 'pair';
type PairMode = 'token' | 'pin';

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof HostUrlError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Please try again.';
}

export function ConnectScreen({ onKde, onConnected, initialBase, notice }: ConnectScreenProps) {
  const storage = useMemo(() => appStorage(), []);
  const [step, setStep] = useState<Step>('detecting');
  const [base, setBase] = useState<string>('');
  const [sameOrigin, setSameOrigin] = useState(false);
  const [hello, setHello] = useState<HelloResponse | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [mode, setMode] = useState<PairMode>('pin');
  const [hostInput, setHostInput] = useState('');
  const [pin, setPin] = useState('');
  const [clientName, setClientName] = useState(() => defaultClientName());
  const [busy, setBusy] = useState<'hello' | 'pair' | 'connect' | 'verify' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(notice ?? null);
  const [rateLimitUntil, setRateLimitUntil] = useState<number | null>(null);
  const [wrongPinTimes, setWrongPinTimes] = useState<number[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [recent, setRecent] = useState<RecentHost[]>(() => loadRecentHosts(storage));
  const [detectFailed, setDetectFailed] = useState(false);
  const pinInputRef = useRef<HTMLInputElement>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /* ------------------------- token verification ------------------------- */

  const verifyToken = useCallback(
    async (targetBase: string, candidate: string) => {
      setBusy((b) => b ?? 'verify');
      try {
        await fetchStatus(targetBase, candidate);
      } catch (err) {
        if (!aliveRef.current) return;
        if (err instanceof ApiError && (err.code === 'unauthorized' || err.code === 'not_found')) {
          try {
            storage.removeItem(tokenStorageKey(targetBase || window.location.origin));
          } catch {
            /* ignore */
          }
          setToken(null);
          setMode('pin');
          setPin('');
          setError('This device is no longer paired with the host. Enter the PIN shown on the PC to pair again.');
        }
        // Network hiccups: keep the token and let the WebSocket decide.
      } finally {
        if (aliveRef.current) setBusy((b) => (b === 'verify' ? null : b));
      }
    },
    [storage],
  );

  /* --------------------------- initial detect --------------------------- */

  const detect = useCallback(async () => {
    setStep('detecting');
    setError(null);
    setDetectFailed(false);
    const recents = loadRecentHosts(storage);
    setRecent(recents);

    if (canAutoDetectHost()) {
      try {
        const detected = await fetchHello('');
        if (!aliveRef.current) return;
        setBase('');
        setSameOrigin(true);
        setHello(detected);
        const stored = storage.getItem(tokenStorageKey(window.location.origin));
        setToken(stored);
        setMode(stored ? 'token' : 'pin');
        setStep('pair');
        if (stored) void verifyToken('', stored);
        return;
      } catch {
        if (!aliveRef.current) return;
        setDetectFailed(true);
        // Fall through to the remote-host form.
      }
    }
    if (!aliveRef.current) return;
    const prefill = initialBase ?? recents[0]?.base ?? '';
    setHostInput(prefill);
    setStep('host');
  }, [initialBase, storage, verifyToken]);

  useEffect(() => {
    void detect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------- rate-limit countdown ------------------------ */

  useEffect(() => {
    if (rateLimitUntil === null) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [rateLimitUntil]);

  const rateLimitRemaining =
    rateLimitUntil !== null ? Math.max(0, Math.ceil((rateLimitUntil - nowTick) / 1000)) : 0;

  useEffect(() => {
    if (rateLimitUntil !== null && nowTick >= rateLimitUntil) {
      setRateLimitUntil(null);
      setError(null);
      setInfo('You can try pairing again now.');
      pinInputRef.current?.focus();
    }
  }, [nowTick, rateLimitUntil]);

  const rateLimited = rateLimitRemaining > 0;

  /* ------------------------------ actions ------------------------------- */

  const goHostStep = useCallback(() => {
    setError(null);
    setInfo(null);
    setWrongPinTimes([]);
    setStep('host');
    setHostInput((prev) => prev || initialBase || loadRecentHosts(storage)[0]?.base || '');
  }, [initialBase, storage]);

  const lookupHost = useCallback(
    async (rawInput: string) => {
      let normalized: string;
      try {
        normalized = normalizeHostInput(rawInput);
      } catch (err) {
        setError(errorMessage(err));
        return;
      }
      if (typeof window !== 'undefined' && window.location.protocol === 'https:' && normalized.startsWith('http://')) {
        setError(
          'This page was loaded over HTTPS, so the browser blocks plain-HTTP hosts. Open RiftDesk from the host’s own address (http://…) or serve the client over HTTPS.',
        );
        return;
      }
      setBusy('hello');
      setError(null);
      setInfo(null);
      try {
        const detected = await fetchHello(normalized);
        if (!aliveRef.current) return;
        setBase(normalized);
        setSameOrigin(false);
        setHello(detected);
        setHostInput(normalized);
        const stored = storage.getItem(tokenStorageKey(normalized));
        setToken(stored);
        setMode(stored ? 'token' : 'pin');
        setPin('');
        setRateLimitUntil(null);
        setWrongPinTimes([]);
        setStep('pair');
        if (stored) void verifyToken(normalized, stored);
      } catch (err) {
        if (!aliveRef.current) return;
        setError(errorMessage(err));
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    },
    [storage, verifyToken],
  );

  const rememberHost = useCallback(
    (targetBase: string, hostName: string) => {
      const storedBase = targetBase || window.location.origin;
      const next = addRecentHost(storage, { base: storedBase, name: hostName });
      setRecent(next);
    },
    [storage],
  );

  const connectWithToken = useCallback(() => {
    if (!hello || !token) return;
    setBusy('connect');
    setError(null);
    rememberHost(base, hello.hostName);
    onConnected({ base, token, hostName: hello.hostName });
  }, [base, hello, onConnected, rememberHost, token]);

  const forgetSavedToken = useCallback(() => {
    try {
      storage.removeItem(tokenStorageKey(base || window.location.origin));
    } catch {
      /* ignore storage failures; clear the in-memory token below regardless */
    }
    setToken(null);
    setMode('pin');
    setPin('');
    setError(null);
    setInfo('This device was forgotten on this browser. Enter the PIN shown on the PC to pair again.');
    window.setTimeout(() => pinInputRef.current?.focus(), 30);
  }, [base, storage]);

  const submitPin = useCallback(async () => {
    if (!hello || busy || rateLimited) return;
    const wanted = hello.pinLength || 6;
    if (pin.length !== wanted) {
      setError(`Enter the ${wanted}-digit PIN shown in RiftDesk on the PC.`);
      pinInputRef.current?.focus();
      return;
    }
    setBusy('pair');
    setError(null);
    setInfo(null);
    try {
      const requestedName = clientName.trim().slice(0, 64) || defaultClientName();
      const result = await pairHost(base, pin, requestedName);
      if (!aliveRef.current) return;
      try {
        storage.setItem(tokenStorageKey(base || window.location.origin), result.token);
      } catch {
        setInfo('Paired, but this browser blocked local storage — you may need to pair again next time.');
      }
      const hostName = result.hostName || hello.hostName;
      rememberHost(base, hostName);
      onConnected({ base, token: result.token, hostName });
    } catch (err) {
      if (!aliveRef.current) return;
      if (err instanceof ApiError && err.code === 'rate_limited') {
        const wait = err.retryAfterSeconds ?? 60;
        setRateLimitUntil(Date.now() + wait * 1000);
        setNowTick(Date.now());
        setPin('');
        setWrongPinTimes([]);
        setError(err.message);
      } else if (err instanceof ApiError && err.code === 'invalid_pin') {
        setPin('');
        setWrongPinTimes((prev) => [...prev.filter((t) => Date.now() - t < 60_000), Date.now()]);
        setError(err.message);
        pinInputRef.current?.focus();
      } else {
        setError(errorMessage(err));
      }
      setBusy(null);
    }
  }, [base, busy, clientName, hello, onConnected, pin, rateLimited, rememberHost, storage]);

  const retryHello = useCallback(async () => {
    setBusy('hello');
    setError(null);
    try {
      const detected = await fetchHello(base);
      if (!aliveRef.current) return;
      setHello(detected);
    } catch (err) {
      if (aliveRef.current) setError(errorMessage(err));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }, [base]);

  const removeRecent = useCallback(
    (target: string) => {
      const next = removeRecentHost(storage, target);
      setRecent(next);
    },
    [storage],
  );

  const pinLength = hello?.pinLength || 6;
  const hostLabel = sameOrigin ? 'This device' : displayHostBase(base);
  const pairingOff = hello?.pairing === false;
  const recentWrongPins = wrongPinTimes.filter((t) => Date.now() - t < 60_000).length;

  /* ------------------------------- render ------------------------------- */

  return (
    <div className="connect-screen" data-testid="connect-screen">
      <div className="bg-grid" aria-hidden="true" />
      <div className="bg-aurora" aria-hidden="true" />
      <div className="bg-vignette" aria-hidden="true" />

      <header className="connect-top">
        <div className="brand-lockup">
          <Logo size={38} />
          <Wordmark />
        </div>
        {onKde && <button className="chip chip-ghost" onClick={onKde}>Fedora KDE</button>}
        <span className="chip chip-ghost runtime-chip">
          {isNativePlatform() ? <Smartphone size={14} /> : <Monitor size={14} />}
          {runtimeLabel()}
        </span>
      </header>

      <main className="connect-main">
        <section className="connect-hero" aria-label="About RiftDesk">
          <div className="hero-eyebrow">
            <span className="pulse-dot" aria-hidden="true" />
            Low-latency remote play
          </div>
          <h1 className="hero-title">
            Your PC’s games,
            <br />
            <span className="grad-text">in your hands.</span>
          </h1>
          <p className="hero-copy">
            RiftDesk streams your desktop to any screen on your network — with a touch overlay built for games, not
            spreadsheets.
          </p>
          <ul className="hero-points">
            <li>
              <span className="hero-point-icon">
                <Zap size={16} />
              </span>
              <div>
                <strong>Every frame, acked.</strong>
                <span>Binary JPEG frames over a single WebSocket, tuned for LAN latency.</span>
              </div>
            </li>
            <li>
              <span className="hero-point-icon">
                <Gamepad2 size={16} />
              </span>
              <div>
                <strong>Touch controls that feel native.</strong>
                <span>WASD, mouse buttons and a look pad — multi-touch, combo keys, your layout.</span>
              </div>
            </li>
            <li>
              <span className="hero-point-icon">
                <ShieldCheck size={16} />
              </span>
              <div>
                <strong>Private by design.</strong>
                <span>PIN pairing once; the token never leaves this device.</span>
              </div>
            </li>
          </ul>
        </section>

        <section className="connect-card glass-strong" aria-label="Connect to a host">
          {step === 'detecting' && (
            <div className="card-step card-detecting" aria-live="polite">
              <div className="radar" aria-hidden="true">
                <span className="radar-ring radar-ring-1" />
                <span className="radar-ring radar-ring-2" />
                <span className="radar-core">
                  <Loader2 size={22} className="spin" />
                </span>
              </div>
              <h2 className="card-title">Looking for a RiftDesk host…</h2>
              <p className="card-copy">Checking whether this device is the host.</p>
            </div>
          )}

          {step === 'host' && (
            <div className="card-step">
              <div className="card-heading">
                <span className="card-icon">
                  <Link2 size={18} />
                </span>
                <div>
                  <h2 className="card-title">Connect to a PC</h2>
                  <p className="card-copy">
                    {detectFailed
                      ? 'No host was found on this address. Enter your PC’s address on the local network.'
                      : isNativePlatform()
                        ? 'Enter your PC’s address on the local network.'
                        : 'Enter the address of the RiftDesk host on your network.'}
                  </p>
                </div>
              </div>

              {detectFailed && (
                <div className="banner banner-info" role="status">
                  <Radio size={16} />
                  <span>
                    This page isn’t being served by a host. That’s fine — enter a host address below.
                  </span>
                </div>
              )}

              <form
                className="form-stack"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  if (busy === 'hello') return;
                  void lookupHost(hostInput);
                }}
              >
                <label className="field" htmlFor="host-address">
                  <span className="field-label">Host address</span>
                  <div className={`input-wrap ${error ? 'has-error' : ''}`}>
                    <Wifi size={16} className="input-icon" />
                    <input
                      id="host-address"
                      className="text-input"
                      data-testid="host-input"
                      type="text"
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="go"
                      placeholder="192.168.1.20:47800"
                      value={hostInput}
                      onChange={(ev) => {
                        setHostInput(ev.target.value);
                        if (error) setError(null);
                      }}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? 'host-error' : undefined}
                      disabled={busy === 'hello'}
                    />
                  </div>
                </label>
                {error && (
                  <div className="banner banner-error" role="alert" id="host-error" data-testid="host-error">
                    <CircleAlert size={16} />
                    <span>{error}</span>
                  </div>
                )}
                <button type="submit" className="btn btn-primary btn-lg" disabled={busy === 'hello'} data-testid="host-continue">
                  {busy === 'hello' ? <Loader2 size={18} className="spin" /> : <Play size={18} />}
                  {busy === 'hello' ? 'Looking for host…' : 'Continue'}
                </button>
              </form>

              {recent.length > 0 && (
                <div className="recent-block">
                  <div className="section-label">
                    <History size={14} />
                    Recent hosts
                  </div>
                  <ul className="recent-list">
                    {recent.map((host) => (
                      <li key={host.base} className="recent-row">
                        <button
                          type="button"
                          className="recent-main"
                          data-testid="recent-host"
                          onClick={() => {
                            setHostInput(host.base);
                            void lookupHost(host.base);
                          }}
                          disabled={busy === 'hello'}
                        >
                          <span className="recent-icon">
                            <Monitor size={16} />
                          </span>
                          <span className="recent-text">
                            <span className="recent-name">{host.name}</span>
                            <span className="recent-base">
                              {displayHostBase(host.base)}
                              {host.lastUsedAt > 0 && <span className="recent-time"> · {relativeTime(host.lastUsedAt)}</span>}
                            </span>
                          </span>
                          <ChevronRight size={16} className="recent-chevron" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          aria-label={`Remove ${host.name} from recent hosts`}
                          title="Remove from recent hosts"
                          onClick={() => removeRecent(host.base)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <ul className="tips-list">
                <li>
                  <span className="tip-dot" aria-hidden="true" /> Same Wi-Fi as your PC
                </li>
                <li>
                  <span className="tip-dot" aria-hidden="true" /> RiftDesk running on the host
                </li>
                <li>
                  <span className="tip-dot" aria-hidden="true" /> The 6-digit PIN from the PC screen
                </li>
              </ul>
            </div>
          )}

          {step === 'pair' && hello && (
            <div className="card-step">
              <div className="host-card" data-testid="host-card">
                <div className="host-avatar" aria-hidden="true">
                  {sameOrigin ? <Monitor size={22} /> : <Wifi size={22} />}
                </div>
                <div className="host-card-text">
                  <div className="host-card-name">{hello.hostName}</div>
                  <div className="host-card-meta">
                    <span className="chip chip-ghost chip-sm">
                      {sameOrigin ? 'This device' : hostLabel}
                    </span>
                    {hello.version && <span className="chip chip-ghost chip-sm">v{hello.version}</span>}
                  </div>
                </div>
                <span className={`status-pill ${pairingOff ? 'status-off' : 'status-on'}`}>
                  <span className="status-dot" aria-hidden="true" />
                  {pairingOff ? 'Pairing off' : 'Pairing open'}
                </span>
              </div>

              {info && (
                <div className="banner banner-info" role="status">
                  <CircleAlert size={16} />
                  <span>{info}</span>
                </div>
              )}

              {mode === 'token' && token ? (
                <div className="token-block">
                  <div className="token-illustration" aria-hidden="true">
                    <span className="token-badge">
                      <Lock size={18} />
                    </span>
                  </div>
                  <h3 className="token-title">This device is paired</h3>
                  <p className="card-copy center">
                    {sameOrigin
                      ? 'You’re on the host itself — connect straight to the session.'
                      : `Connect to ${hello.hostName} without re-entering a PIN.`}
                  </p>
                  {pairingOff && (
                    <div className="banner banner-warn" role="status">
                      <AlertTriangle size={16} />
                      <span>New pairings are turned off on this host, but this saved pairing still works.</span>
                    </div>
                  )}
                  {error && (
                    <div className="banner banner-error" role="alert">
                      <CircleAlert size={16} />
                      <span>{error}</span>
                    </div>
                  )}
                  <button type="button" className="btn btn-primary btn-lg btn-block" onClick={connectWithToken} disabled={busy !== null && busy !== 'verify'} data-testid="token-connect">
                    {busy === 'connect' ? <Loader2 size={18} className="spin" /> : <Play size={18} />}
                    {busy === 'connect' ? 'Connecting…' : 'Connect'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-block"
                    data-testid="pair-again-pin"
                    onClick={() => {
                      setMode('pin');
                      setError(null);
                      setInfo(null);
                      setPin('');
                      window.setTimeout(() => pinInputRef.current?.focus(), 30);
                    }}
                  >
                    <KeyRound size={16} />
                    Pair again with a PIN
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-block"
                    data-testid="forget-device"
                    onClick={forgetSavedToken}
                  >
                    <Trash2 size={16} />
                    Forget this device
                  </button>
                </div>
              ) : pairingOff ? (
                <>
                  <div className="banner banner-warn" role="alert">
                    <AlertTriangle size={16} />
                    <span>
                      New pairings are turned off on this host. Saved pairings can still connect when available.
                    </span>
                  </div>
                  {token && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-block"
                      data-testid="use-saved-pairing"
                      onClick={() => {
                        setMode('token');
                        setError(null);
                        setPin('');
                      }}
                    >
                      <Lock size={16} />
                      Use the saved pairing instead
                    </button>
                  )}
                </>
              ) : (
                <form
                  className="form-stack"
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    void submitPin();
                  }}
                >
                  <label className="field" htmlFor="client-name">
                    <span className="field-label">Device name (optional)</span>
                    <input
                      id="client-name"
                      className="text-input text-input-sm"
                      type="text"
                      autoComplete="off"
                      maxLength={64}
                      placeholder={defaultClientName()}
                      value={clientName}
                      onChange={(ev) => setClientName(ev.target.value)}
                      disabled={busy === 'pair'}
                      data-testid="client-name-input"
                    />
                  </label>
                  <div className="pin-heading">
                    <h3 className="pin-title">Enter pairing PIN</h3>
                    <p className="card-copy">
                      Type the {pinLength}-digit code shown on {hello.hostName}.
                    </p>
                  </div>
                  <div
                    className={`pin-field ${error ? 'has-error' : ''} ${rateLimited ? 'is-locked' : ''}`}
                    onClick={() => pinInputRef.current?.focus()}
                    role="presentation"
                  >
                    <input
                      ref={pinInputRef}
                      className="pin-input"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="one-time-code"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="go"
                      maxLength={pinLength}
                      aria-label="Pairing PIN"
                      data-testid="pin-input"
                      aria-describedby={error ? 'pin-error' : undefined}
                      aria-invalid={error ? true : undefined}
                      value={pin}
                      disabled={rateLimited || busy === 'pair'}
                      autoFocus
                      onChange={(ev) => {
                        setPin(sanitizePinInput(ev.target.value, pinLength));
                        if (error) setError(null);
                      }}
                    />
                    {Array.from({ length: pinLength }).map((_, i) => (
                      <span
                        key={i}
                        className={`pin-cell ${i === pin.length ? 'is-active' : ''} ${i < pin.length ? 'is-filled' : ''}`}
                        aria-hidden="true"
                      >
                        {pin[i] ?? ''}
                      </span>
                    ))}
                  </div>
                  {rateLimited ? (
                    <div className="banner banner-warn" role="alert" data-testid="rate-limit-banner">
                      <Clock size={16} />
                      <span>
                        Too many wrong PINs. You can try again in <strong>{rateLimitRemaining}s</strong>.
                      </span>
                    </div>
                  ) : (
                    error && (
                      <div className="banner banner-error" role="alert" id="pin-error" data-testid="pin-error">
                        <CircleAlert size={16} />
                        <span>{error}</span>
                      </div>
                    )
                  )}
                  {!rateLimited && error && recentWrongPins >= 3 && (
                    <p className="pin-warn" role="status" data-testid="pin-lockout-hint">
                      <AlertTriangle size={13} />
                      {recentWrongPins >= 5
                        ? 'Too many wrong PINs — the next try will be locked for 60 seconds.'
                        : `${5 - recentWrongPins} more wrong ${5 - recentWrongPins === 1 ? 'attempt' : 'attempts'} in a minute will lock pairing for 60 seconds.`}
                    </p>
                  )}
                  <button
                    type="submit"
                    className="btn btn-primary btn-lg btn-block"
                    disabled={busy === 'pair' || rateLimited || pin.length === 0}
                    data-testid="pin-submit"
                  >
                    {busy === 'pair' ? <Loader2 size={18} className="spin" /> : <KeyRound size={18} />}
                    {busy === 'pair' ? 'Pairing…' : rateLimited ? `Wait ${rateLimitRemaining}s` : 'Pair & connect'}
                  </button>
                  {token && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-block"
                      data-testid="use-saved-pairing"
                      onClick={() => {
                        setMode('token');
                        setError(null);
                        setPin('');
                      }}
                    >
                      <Lock size={16} />
                      Use the saved pairing instead
                    </button>
                  )}
                </form>
              )}

              {pairingOff && (
                <button type="button" className="btn btn-ghost btn-block" onClick={() => void retryHello()} disabled={busy === 'hello'} data-testid="pairing-check-again">
                  {busy === 'hello' ? <Loader2 size={16} className="spin" /> : <RefreshCw size={16} />}
                  Check again
                </button>
              )}

              <div className="card-links">
                {!sameOrigin && (
                  <button type="button" className="link-btn" onClick={goHostStep}>
                    <ArrowLeft size={14} />
                    Use a different host
                  </button>
                )}
                {sameOrigin && (
                  <button type="button" className="link-btn" onClick={goHostStep}>
                    <ArrowLeft size={14} />
                    Connect to another PC instead
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      </main>

      <footer className="connect-foot">
        <span>RiftDesk · LAN remote play</span>
        <span className="foot-dot" aria-hidden="true" />
        <span>Frames are never cached or relayed through a cloud</span>
      </footer>
    </div>
  );
}
