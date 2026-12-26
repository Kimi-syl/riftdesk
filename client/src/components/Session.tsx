/**
 * Live session: stream canvas, toolbar, keyboard capture, mouse look (pointer
 * lock), overlay pads, absolute canvas input, reconnect handling and the
 * release-all safety net.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowLeft,
  CircleAlert,
  Crosshair,
  Gauge,
  Hand,
  Keyboard,
  LayoutGrid,
  Loader2,
  LogOut,
  Maximize,
  Minimize,
  MonitorPlay,
  MousePointerClick,
  PencilRuler,
  RefreshCw,
  Settings,
  Signal,
  Smartphone,
  TriangleAlert,
  Volume2,
  VolumeX,
  Wifi,
  Zap,
} from 'lucide-react';
import { Overlay, type OverlayInputApi } from './Overlay';
import { LayoutEditor } from './LayoutEditor';
import { SettingsModal } from './SettingsModal';
import { ToastStack, type ToastItem, type ToastTone } from './ToastStack';
import { Logo } from './Logo';
import type { SessionTarget } from './ConnectScreen';
import { ApiError, fetchStatus } from '../lib/api';
import {
  enterFullscreen,
  exitFullscreen,
  isFullscreen,
  isIOS,
  supportsFullscreen,
  supportsPointerLock,
} from '../lib/clientInfo';
import { useElementSize, useLatest, useLayouts, useMediaQuery, usePrefs } from '../lib/hooks';
import { useHostAudio } from '../lib/useAudio';
import { clipboardErrorMessage, copyTextToDevice } from '../lib/clipboard';
import { InputStateManager } from '../lib/inputState';
import { H264StreamDecoder, probeH264Support } from '../lib/h264Decoder';
import { KeyboardCapture } from '../lib/keyboard';
import { isTypingTarget } from '../lib/keys';
import { LookAccumulator } from '../lib/look';
import { resolutionBoundsFor } from '../lib/prefs';
import { TouchpadGesture } from '../lib/touch';
import {
  clamp,
  clampWheelDelta,
  clipboardGetMessage,
  clipboardSetMessage,
  looksLikeJpeg,
  mouseMoveMessage,
  mouseMoveRelMessage,
  mouseWheelMessage,
  type MouseButton,
  type ParsedFrame,
  type ParsedH264Frame,
  type StreamCodecMessage,
} from '../lib/protocol';
import {
  HostConnection,
  type ConnectionPhase,
  type DisconnectDetail,
} from '../lib/transport';

export interface SessionProps {
  target: SessionTarget;
  /** Called when the user leaves the session. `notice` is shown on the connect screen. */
  onDisconnect: (notice?: string) => void;
}

type EndKind = 'shutdown' | 'host-closed' | 'unauthorized' | 'pairing-closed';

interface EndState {
  kind: EndKind;
  message: string;
}

interface DecodedFrame {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

/** Reject when a promise does not settle in time (so one stalled decode can never freeze the frame pump). */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function decodeViaImageElement(blob: Blob): Promise<DecodedFrame> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await withTimeout(img.decode(), 4000, 'image decode timed out');
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('decoded image has no pixels');
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

/**
 * Decode a JPEG blob to something drawable. Non-iOS prefers createImageBitmap (fast, off-main-thread);
 * iOS uses <img> decoding because WKWebView's createImageBitmap(Blob) has had stalls/blank-bitmap bugs
 * with large frames. Every decode is time-bounded so a stall can never freeze the stream.
 */
async function decodeJpeg(blob: Blob): Promise<DecodedFrame> {
  if (!isIOS() && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await withTimeout(createImageBitmap(blob), 2000, 'createImageBitmap timed out');
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      /* fall through to <img> */
    }
  }
  return decodeViaImageElement(blob);
}

function closeDetailMessage(detail: DisconnectDetail): string {
  if (detail.code === 1012) return 'The host is restarting or shutting down.';
  if (detail.code === 4408) return 'The host stopped responding (heartbeat timeout).';
  if (detail.code === 1006) return 'The connection dropped — the host may be offline or unreachable.';
  if (detail.code === 1000) return 'The host closed the connection.';
  if (detail.reason) return `Connection closed (${detail.code}): ${detail.reason}`;
  return `Connection closed unexpectedly (code ${detail.code}).`;
}

function mapMouseButton(button: number): MouseButton {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

function rttTone(rtt: number): 'good' | 'ok' | 'bad' {
  if (rtt < 60) return 'good';
  if (rtt < 140) return 'ok';
  return 'bad';
}

export function Session({ target, onDisconnect }: SessionProps) {
  const { layout } = useLayouts();
  const { store: prefsStore, prefs } = usePrefs();

  /* --------------------------------- state -------------------------------- */

  const [phase, setPhase] = useState<ConnectionPhase>('connecting');
  const [welcomed, setWelcomed] = useState(false);
  const [hostName, setHostName] = useState(target.hostName || 'Host');
  const [hostVersion, setHostVersion] = useState('');
  const [inputEnabled, setInputEnabled] = useState(true);
  const [rtt, setRtt] = useState<number | null>(null);
  const [fps, setFps] = useState(0);
  const [captureOn, setCaptureOn] = useState(true);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [editing, setEditing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [endState, setEndState] = useState<EndState | null>(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [lastDetail, setLastDetail] = useState<DisconnectDetail | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  const [streaming, setStreaming] = useState(false);
  const [frameAspect, setFrameAspect] = useState(16 / 9);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [hostAudioEnabled, setHostAudioEnabled] = useState(true);
  const [hostClipboardEnabled, setHostClipboardEnabled] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [waitingLong, setWaitingLong] = useState(false);
  const [hostCodecs, setHostCodecs] = useState<string[]>(['jpeg']);
  const [activeCodecInfo, setActiveCodecInfo] = useState<StreamCodecMessage | null>(null);
  const [bitrateMbps, setBitrateMbps] = useState<number>(0);
  const [decodeMs, setDecodeMs] = useState<number>(0);
  const [droppedFrames, setDroppedFrames] = useState<number>(0);
  const [h264Supported, setH264Supported] = useState<boolean>(false);

  /* --------------------------------- refs --------------------------------- */

  const connRef = useRef<HostConnection | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSizeRef, stageSize] = useElementSize<HTMLDivElement>();
  const setStageNode = useCallback(
    (node: HTMLDivElement | null) => {
      stageRef.current = node;
      stageSizeRef(node);
    },
    [stageSizeRef],
  );

  const managerRef = useRef<InputStateManager | null>(null);
  const keyboardRef = useRef<KeyboardCapture | null>(null);
  if (managerRef.current === null) {
    managerRef.current = new InputStateManager((msg) => {
      connRef.current?.send(msg);
    });
  }
  if (keyboardRef.current === null) {
    keyboardRef.current = new KeyboardCapture(managerRef.current);
  }
  const lookAccRef = useRef(new LookAccumulator());
  const touchpadAccRef = useRef(new LookAccumulator());
  const touchpadRef = useRef<TouchpadGesture | null>(null);

  const pendingFrameRef = useRef<{ frame: ParsedFrame; buffer: ArrayBuffer } | null>(null);
  const decodingRef = useRef(false);
  const decodeGenRef = useRef(0);
  const streamingRef = useRef(false);
  const frameAspectRef = useRef(16 / 9);
  const frameErrorNotifiedRef = useRef(false);
  const fpsRef = useRef({ frames: 0, bytes: 0, decodeSum: 0, decodeCount: 0, last: 0 });
  const h264DecoderRef = useRef<H264StreamDecoder | null>(null);
  const h264SupportedRef = useRef(false);
  const h264FailedRef = useRef(false);
  const hostCodecsRef = useRef<string[]>(['jpeg']);
  const lastKeyframeReqRef = useRef(0);

  const pointerLockedRef = useRef(false);
  const canvasDriverRef = useRef<{ pointerId: number; pointerType: string; button: MouseButton } | null>(null);
  const welcomedRef = useRef(false);
  const hadSessionRef = useRef(false);
  const shutdownRef = useRef(false);
  const cancelledRef = useRef(false);
  const endStateRef = useRef<EndState | null>(null);
  const phaseRef = useRef<ConnectionPhase>('connecting');
  const attemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const retryNowRef = useRef<(() => void) | null>(null);
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef<number[]>([]);

  endStateRef.current = endState;
  phaseRef.current = phase;

  /* ------------------------------- derived -------------------------------- */

  const captureEffective = captureOn && phase === 'connected' && welcomed && inputEnabled && !editing && !settingsOpen && !endState;
  const canInput = phase === 'connected' && welcomed && inputEnabled && !editing && !settingsOpen && !endState;

  const prefsRef = useLatest(prefs);
  const canInputRef = useLatest(canInput);
  const sensitivityRef = useLatest(prefs.sensitivity);

  const pushToast = useCallback((message: string, tone: ToastTone = 'info') => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    const timer = window.setTimeout(
      () => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      },
      tone === 'error' ? 6000 : 4000,
    );
    toastTimersRef.current.push(timer);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Clipboard request tracking: replies are matched by requestId; unanswered requests time out.
  const clipboardReqRef = useRef(0);
  const clipboardPendingRef = useRef<Map<string, number>>(new Map());
  const clearClipboardPending = useCallback((id: string) => {
    const timer = clipboardPendingRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      clipboardPendingRef.current.delete(id);
    }
  }, []);
  const clearAllClipboardPending = useCallback(() => {
    for (const timer of clipboardPendingRef.current.values()) window.clearTimeout(timer);
    clipboardPendingRef.current.clear();
  }, []);
  const trackClipboardPending = useCallback(
    (id: string) => {
      const timer = window.setTimeout(() => {
        clipboardPendingRef.current.delete(id);
        pushToast('The host did not answer the clipboard request. Is the PC host up to date?', 'warn');
      }, 3500);
      clipboardPendingRef.current.set(id, timer);
    },
    [pushToast],
  );
  const requestPcClipboard = useCallback(() => {
    const conn = connRef.current;
    if (!conn || !conn.isOpen) {
      pushToast('Not connected to the host.', 'warn');
      return;
    }
    const id = `cb-${++clipboardReqRef.current}`;
    trackClipboardPending(id);
    conn.send(clipboardGetMessage(id));
  }, [pushToast, trackClipboardPending]);
  const sendClipboardToPc = useCallback(
    (text: string) => {
      const conn = connRef.current;
      if (!conn || !conn.isOpen) {
        pushToast('Not connected to the host.', 'warn');
        return;
      }
      if (!text) {
        pushToast('Type or paste some text to send first.', 'info');
        return;
      }
      const id = `cb-${++clipboardReqRef.current}`;
      trackClipboardPending(id);
      conn.send(clipboardSetMessage(text, id));
    },
    [pushToast, trackClipboardPending],
  );

  const audioConnected = phase === 'connected' && welcomed && !endState;
  const { state: audioState, unlock: unlockAudio } = useHostAudio({
    base: target.base,
    token: target.token,
    connected: audioConnected,
    hostAudioEnabled,
    soundOn: prefs.soundOn,
    volume: prefs.volume,
    onError: (message) => pushToast(message, 'warn'),
  });
  const soundBlocked = audioConnected && hostAudioEnabled && prefs.soundOn && audioState === 'blocked';

  const bumpReset = useCallback(() => setResetSignal((n) => n + 1), []);

  const exitPointerLock = useCallback(() => {
    try {
      if (document.pointerLockElement && document.pointerLockElement === stageRef.current) document.exitPointerLock();
    } catch {
      /* ignore */
    }
  }, []);

  /** Abort any in-progress trackpad gesture (pointer release, reconnect, safety release, mode switch). */
  const cancelTouchGesture = useCallback(() => {
    touchpadRef.current?.cancel();
    touchpadAccRef.current.reset();
  }, []);

  /** Release every locally held input and tell the host the same. */
  const releaseAllSafety = useCallback(() => {
    keyboardRef.current?.releaseAll();
    managerRef.current?.releaseAll({ sendReleaseAll: true });
    lookAccRef.current.reset();
    cancelTouchGesture();
    canvasDriverRef.current = null;
    bumpReset();
    exitPointerLock();
  }, [bumpReset, cancelTouchGesture, exitPointerLock]);

  /* ------------------------------ frame pump ------------------------------ */

  const recordDrawnFrame = useCallback((w: number, h: number, byteLen: number, decMs: number) => {
    const aspect = w / h;
    if (Number.isFinite(aspect) && aspect > 0 && Math.abs(frameAspectRef.current - aspect) > 0.0005) {
      frameAspectRef.current = aspect;
      setFrameAspect(aspect);
    }
    if (!streamingRef.current) {
      streamingRef.current = true;
      setStreaming(true);
    }
    const now = performance.now();
    const counter = fpsRef.current;
    if (counter.last === 0) counter.last = now;
    counter.frames += 1;
    counter.bytes += byteLen;
    counter.decodeSum += decMs;
    counter.decodeCount += 1;
    const elapsed = now - counter.last;
    if (elapsed >= 1000) {
      const value = Math.round((counter.frames * 1000) / elapsed);
      const mbps = (counter.bytes * 8) / (elapsed * 1000);
      const avgDec = counter.decodeCount > 0 ? counter.decodeSum / counter.decodeCount : 0;
      counter.frames = 0;
      counter.bytes = 0;
      counter.decodeSum = 0;
      counter.decodeCount = 0;
      counter.last = now;
      setFps(value);
      setBitrateMbps(Math.round(mbps * 10) / 10);
      setDecodeMs(Math.round(avgDec * 10) / 10);
      if (h264DecoderRef.current) {
        setDroppedFrames(h264DecoderRef.current.currentStats.droppedFrames);
      }
    }
  }, []);

  const sendEffectiveStreamConfig = useCallback((conn: HostConnection | null, codecsOverride?: string[]) => {
    if (!conn || !conn.isOpen) return;
    const p = prefsRef.current;
    const codecs = codecsOverride ?? hostCodecsRef.current;
    const hostHasH264 = codecs.includes('h264');
    const wantH264 =
      hostHasH264 &&
      !h264FailedRef.current &&
      h264SupportedRef.current &&
      (p.videoCodec === 'auto' || p.videoCodec === 'h264');
    const bounds = resolutionBoundsFor(p.maxResolution);
    conn.sendStreamConfig({
      codec: wantH264 ? 'h264' : 'jpeg',
      preset: p.streamPreset,
      fps: p.targetFps,
      bitrateKbps: p.bitrateMbps * 1000,
      quality: p.jpegQuality,
      maxWidth: bounds.maxWidth,
      maxHeight: bounds.maxHeight,
    });
  }, [prefsRef]);

  const ensureH264Decoder = useCallback(() => {
    if (h264DecoderRef.current) return h264DecoderRef.current;
    const decoder = new H264StreamDecoder({
      onFrame: (frame, w, h, decMs) => {
        const canvas = canvasRef.current;
        const ctx = ctxRef.current;
        if (!canvas || !ctx || w <= 0 || h <= 0) return;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(frame, 0, 0, w, h);
        recordDrawnFrame(w, h, 0, decMs);
      },
      onNeedKeyframe: () => {
        const now = performance.now();
        if (now - lastKeyframeReqRef.current < 250) return;
        lastKeyframeReqRef.current = now;
        connRef.current?.requestKeyframe();
      },
      onFatalError: (reason) => {
        h264FailedRef.current = true;
        h264DecoderRef.current = null;
        pushToast(`H.264 decode failed (${reason}) — switched to JPEG.`, 'warn');
        sendEffectiveStreamConfig(connRef.current);
      },
    });
    h264DecoderRef.current = decoder;
    return decoder;
  }, [pushToast, recordDrawnFrame, sendEffectiveStreamConfig]);

  const pumpRef = useRef<() => void>(() => undefined);
  const pump = useCallback(() => {
    if (decodingRef.current) return;
    const item = pendingFrameRef.current;
    if (!item) return;
    pendingFrameRef.current = null;
    decodingRef.current = true;
    const gen = decodeGenRef.current;
    const { frame } = item;
    const decodeStart = performance.now();
    void (async () => {
      try {
        if (!looksLikeJpeg(frame.jpeg)) throw new Error('not a JPEG payload');
        const blob = new Blob([frame.jpeg as unknown as BlobPart], { type: 'image/jpeg' });
        const decoded = await decodeJpeg(blob);
        try {
          if (gen === decodeGenRef.current) {
            const canvas = canvasRef.current;
            const ctx = ctxRef.current;
            if (canvas && ctx) {
              const w = decoded.width || frame.width || canvas.width;
              const h = decoded.height || frame.height || canvas.height;
              if (w > 0 && h > 0) {
                if (canvas.width !== w || canvas.height !== h) {
                  canvas.width = w;
                  canvas.height = h;
                }
                ctx.drawImage(decoded.source, 0, 0, w, h);
                recordDrawnFrame(w, h, frame.jpeg.byteLength, Math.max(0, performance.now() - decodeStart));
              }
            }
          }
        } finally {
          decoded.close();
        }
      } catch {
        if (!frameErrorNotifiedRef.current) {
          frameErrorNotifiedRef.current = true;
          pushToast('The host sent a video frame RiftDesk could not decode. Skipping it.', 'warn');
        }
      } finally {
        if (gen === decodeGenRef.current) {
          decodingRef.current = false;
          connRef.current?.ack(frame.seq);
          pumpRef.current();
        }
      }
    })();
  }, [pushToast, recordDrawnFrame]);
  pumpRef.current = pump;

  /* ------------------------------ connection ------------------------------ */

  useEffect(() => {
    let cancelled = false;
    cancelledRef.current = false;
    welcomedRef.current = false;
    hadSessionRef.current = false;
    shutdownRef.current = false;
    attemptRef.current = 0;
    endStateRef.current = null;
    pointerLockedRef.current = false;
    streamingRef.current = false;
    frameAspectRef.current = 16 / 9;
    frameErrorNotifiedRef.current = false;
    fpsRef.current = { frames: 0, bytes: 0, decodeSum: 0, decodeCount: 0, last: 0 };
    pendingFrameRef.current = null;
    h264DecoderRef.current?.close();
    h264DecoderRef.current = null;
    h264FailedRef.current = false;
    decodeGenRef.current += 1;
    lookAccRef.current.reset();
    cancelTouchGesture();
    managerRef.current?.clear();
    keyboardRef.current?.releaseAll();

    setWelcomed(false);
    setEndState(null);
    setReconnectAttempt(0);
    setLastDetail(null);
    setPhase('connecting');
    setStreaming(false);
    setFrameAspect(16 / 9);
    setFps(0);
    setRtt(null);
    setPointerLocked(false);
    setHostName(target.hostName || 'Host');
    setHostVersion('');
    setInputEnabled(true);
    setHostAudioEnabled(true);
    setHostClipboardEnabled(true);
    setStreamError(null);
    setWaitingLong(false);
    setActiveCodecInfo(null);
    setBitrateMbps(0);
    setDecodeMs(0);
    setDroppedFrames(0);
    void probeH264Support().then((info) => {
      if (cancelled) return;
      h264SupportedRef.current = info.supported;
      setH264Supported(info.supported);
      if (welcomedRef.current && connRef.current?.isOpen) {
        sendEffectiveStreamConfig(connRef.current);
      }
    });

    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const scheduleReconnect = () => {
      if (cancelled || shutdownRef.current || endStateRef.current) return;
      if (reconnectTimerRef.current !== null) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return; // 'online' listener retries
      attemptRef.current += 1;
      setReconnectAttempt(attemptRef.current);
      const delay = Math.min(5000, 400 * 2 ** Math.min(attemptRef.current - 1, 4)) + Math.floor(Math.random() * 200);
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (cancelled || endStateRef.current) return;
        connRef.current?.connect();
      }, delay);
    };

    const retryNow = () => {
      clearReconnectTimer();
      attemptRef.current = 0;
      setReconnectAttempt(0);
      if (cancelled || endStateRef.current) return;
      connRef.current?.connect();
    };
    retryNowRef.current = retryNow;

    const conn = new HostConnection({
      base: target.base,
      token: target.token,
      callbacks: {
        onPhase: (next, detail) => {
          if (cancelled) return;
          setPhase(next);
          if (next !== 'disconnected') return;
          if (!detail || detail.intentional) return;
          clearAllClipboardPending();
          setLastDetail(detail);
          // Safety: never leave anything held after the socket is gone.
          keyboardRef.current?.releaseAll();
          managerRef.current?.releaseAll();
          lookAccRef.current.reset();
          cancelTouchGesture();
          canvasDriverRef.current = null;
          bumpReset();
          exitPointerLock();
          // Drop any half-decoded frame from the dead socket so its late ack
          // can never land on a future connection.
          pendingFrameRef.current = null;
          decodingRef.current = false;
          decodeGenRef.current += 1;
          h264DecoderRef.current?.close();
          h264DecoderRef.current = null;
          if (shutdownRef.current || detail.code === 1012) {
            setEndState({ kind: 'shutdown', message: closeDetailMessage(detail) });
            return;
          }
          if (detail.code === 1000) {
            setEndState({ kind: 'host-closed', message: 'The host closed the session.' });
            return;
          }
          if (!welcomedRef.current && detail.code === 1006) {
            // The upgrade may have been rejected with 401 (revoked token) or the
            // host may simply be offline — probe /api/status to tell them apart.
            void fetchStatus(target.base, target.token)
              .then(() => {
                if (!cancelled) scheduleReconnect();
              })
              .catch((err: unknown) => {
                if (cancelled) return;
                if (err instanceof ApiError && (err.code === 'unauthorized' || err.code === 'not_found')) {
                  setEndState({
                    kind: 'unauthorized',
                    message: 'This device is no longer paired with the host. Pair again with the PIN shown on the PC.',
                  });
                } else if (err instanceof ApiError && err.code === 'pairing_disabled') {
                  setEndState({ kind: 'pairing-closed', message: 'The host has pairing turned off right now.' });
                } else {
                  scheduleReconnect();
                }
              });
            return;
          }
          scheduleReconnect();
        },
        onWelcome: (msg) => {
          if (cancelled) return;
          const isReconnect = hadSessionRef.current;
          hadSessionRef.current = true;
          welcomedRef.current = true;
          attemptRef.current = 0;
          setReconnectAttempt(0);
          setEndState(null);
          setLastDetail(null);
          setHostName(msg.hostName || target.hostName || 'Host');
          setHostVersion(msg.version || '');
          setInputEnabled(msg.inputEnabled !== false);
          setHostAudioEnabled(msg.audio !== false);
          setHostClipboardEnabled(msg.clipboard !== false);
          setStreamError(null);
          setWelcomed(true);
          setPhase('connected');
          setRtt(null);
          frameErrorNotifiedRef.current = false;
          const offered = msg.stream?.codecs ?? ['jpeg'];
          hostCodecsRef.current = offered;
          setHostCodecs(offered);
          sendEffectiveStreamConfig(conn, offered);
          if (isReconnect) pushToast('Reconnected to the host.', 'ok');
        },
        onFrame: (frame, buffer) => {
          if (cancelled) return;
          const dropped = pendingFrameRef.current;
          if (dropped && dropped.frame.seq !== frame.seq) connRef.current?.ack(dropped.frame.seq);
          pendingFrameRef.current = { frame, buffer };
          pumpRef.current();
        },
        onH264Frame: (frame: ParsedH264Frame) => {
          if (cancelled) return;
          fpsRef.current.bytes += frame.data.byteLength;
          const decoder = ensureH264Decoder();
          decoder.decode(frame.data, frame.width, frame.height, frame.isKeyframe, frame.isReset, frame.timestampMs);
          connRef.current?.ack(frame.seq);
        },
        onStreamCodec: (msg: StreamCodecMessage) => {
          if (cancelled) return;
          setActiveCodecInfo(msg);
          if (msg.codec !== 'h264' && h264DecoderRef.current) {
            h264DecoderRef.current.close();
            h264DecoderRef.current = null;
          }
        },
        onInputEnabled: (enabled) => {
          if (cancelled) return;
          setInputEnabled(enabled);
          if (!enabled) {
            // The host has already released everything it owned.
            keyboardRef.current?.releaseAll();
            managerRef.current?.releaseAll();
            canvasDriverRef.current = null;
            bumpReset();
          }
        },
        onAudioEnabled: (enabled) => {
          if (!cancelled) setHostAudioEnabled(enabled);
        },
        onClipboard: (msg) => {
          if (cancelled) return;
          if (msg.requestId) clearClipboardPending(msg.requestId);
          if (msg.error) {
            pushToast(clipboardErrorMessage(msg.error), msg.error === 'empty' ? 'info' : 'warn');
            return;
          }
          const text = msg.text ?? '';
          if (!text) {
            pushToast('The PC clipboard is empty.', 'info');
            return;
          }
          void copyTextToDevice(text).then((ok) => {
            if (cancelled) return;
            if (ok) {
              pushToast(
                msg.truncated
                  ? 'Copied the PC clipboard to this device (truncated to 8,192 characters).'
                  : 'PC clipboard copied to this device.',
                'ok',
              );
            } else {
              pushToast('Could not write to this device\u2019s clipboard (permission denied or insecure page).', 'warn');
            }
          });
        },
        onClipboardSet: (msg) => {
          if (cancelled) return;
          if (msg.requestId) clearClipboardPending(msg.requestId);
          if (msg.ok) pushToast('Sent to the PC clipboard.', 'ok');
          else pushToast(clipboardErrorMessage(msg.error), 'warn');
        },
        onStreamStatus: (ok, message) => {
          if (cancelled) return;
          setStreamError(ok ? null : message || 'The host could not capture its screen.');
        },
        onHostError: (code, message) => {
          if (cancelled) return;
          pushToast(message || `The host reported an error${code ? ` (${code})` : ''}.`, 'warn');
        },
        onServerShutdown: () => {
          if (cancelled) return;
          shutdownRef.current = true;
          setEndState({ kind: 'shutdown', message: 'The host stopped sharing or is shutting down.' });
        },
        onLatency: (rttMs) => {
          if (!cancelled) setRtt(rttMs);
        },
        onFrameError: (message) => {
          if (cancelled) return;
          if (!frameErrorNotifiedRef.current) {
            frameErrorNotifiedRef.current = true;
            pushToast(`Ignoring an unreadable frame from the host${message ? ` (${message})` : ''}.`, 'warn');
          }
        },
      },
    });

    connRef.current = conn;
    conn.connect();

    return () => {
      cancelled = true;
      cancelledRef.current = true;
      clearReconnectTimer();
      clearAllClipboardPending();
      retryNowRef.current = null;
      const current = connRef.current;
      // Release everything we hold while the socket is still open, then close.
      keyboardRef.current?.releaseAll();
      managerRef.current?.releaseAll({ sendReleaseAll: true });
      connRef.current = null;
      try {
        current?.disconnect();
      } catch {
        /* ignore */
      }
      lookAccRef.current.reset();
      cancelTouchGesture();
      pendingFrameRef.current = null;
      decodingRef.current = false;
      decodeGenRef.current += 1;
      h264DecoderRef.current?.close();
      h264DecoderRef.current = null;
      try {
        if (document.pointerLockElement) document.exitPointerLock();
      } catch {
        /* ignore */
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.base, target.token]);

  // End of session: stop any pending reconnect.
  useEffect(() => {
    if (!endState) return;
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, [endState]);

  // Network came back: try immediately instead of waiting for the backoff timer.
  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      if (phaseRef.current === 'disconnected' && !endStateRef.current) retryNowRef.current?.();
    };
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Toast timers cleanup on unmount.
  useEffect(
    () => () => {
      for (const timer of toastTimersRef.current) window.clearTimeout(timer);
      toastTimersRef.current = [];
    },
    [],
  );

  // Live-apply video/encoder settings whenever the user tweaks them in Settings (no reconnect needed).
  useEffect(() => {
    if (!welcomed || phase !== 'connected') return;
    if (prefs.videoCodec === 'h264') h264FailedRef.current = false;
    sendEffectiveStreamConfig(connRef.current);
  }, [
    welcomed,
    phase,
    prefs.videoCodec,
    prefs.streamPreset,
    prefs.maxResolution,
    prefs.bitrateMbps,
    prefs.jpegQuality,
    prefs.targetFps,
    sendEffectiveStreamConfig,
  ]);

  // Switch touch modes cleanly: never leave a button held or an old gesture half-finished.
  useEffect(() => {
    touchpadRef.current?.cancel();
    touchpadAccRef.current.reset();
  }, [prefs.touchMode]);

  // Autoplay policy: the first tap or key press anywhere unlocks PC audio playback.
  useEffect(() => {
    if (!soundBlocked) return;
    const onGesture = () => unlockAudio();
    window.addEventListener('pointerdown', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
    return () => {
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
    };
  }, [soundBlocked, unlockAudio]);

  // Keep the phone/tablet screen awake while a session is live (Screen Wake Lock API).
  useEffect(() => {
    if (!prefs.keepAwake || !audioConnected) return;
    type WakeSentinel = { release?: () => Promise<void>; addEventListener?: (type: string, cb: () => void) => void };
    const wakeLock = typeof navigator === 'undefined'
      ? undefined
      : (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<WakeSentinel> } }).wakeLock;
    if (!wakeLock || typeof document === 'undefined') return;

    let disposed = false;
    let sentinel: WakeSentinel | null = null;
    const request = () => {
      if (disposed || sentinel || document.visibilityState !== 'visible') return;
      void wakeLock
        .request('screen')
        .then((s) => {
          if (disposed) {
            const p = s?.release?.();
            if (p) void p.catch(() => {});
            return;
          }
          sentinel = s;
          s?.addEventListener?.('release', () => {
            sentinel = null;
          });
        })
        .catch(() => {
          /* not permitted or page hidden */
        });
    };
    request();
    const onVisible = () => {
      if (document.visibilityState === 'visible') request();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisible);
      const s = sentinel;
      sentinel = null;
      try {
        const p = s?.release?.();
        if (p) void p.catch(() => {});
      } catch {
        /* ignore */
      }
    };
  }, [prefs.keepAwake, audioConnected]);

  // After a few seconds with no screen frames, tell the user what to check instead of an endless spinner.
  useEffect(() => {
    if (!welcomed || phase !== 'connected' || streaming) {
      setWaitingLong(false);
      return;
    }
    const timer = window.setTimeout(() => setWaitingLong(true), 4000);
    return () => window.clearTimeout(timer);
  }, [welcomed, phase, streaming]);

  /* ----------------------------- canvas setup ----------------------------- */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    ctxRef.current =
      canvas.getContext('2d', { alpha: false, desynchronized: true }) ?? canvas.getContext('2d');
    return () => {
      ctxRef.current = null;
    };
  }, []);

  /* ---------------------------- keyboard capture --------------------------- */

  useEffect(() => {
    const kbd = keyboardRef.current;
    if (!kbd) return;
    if (captureEffective) kbd.enable();
    else kbd.disable();
  }, [captureEffective]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const kbd = keyboardRef.current;
      if (!kbd) return;
      const editable = isTypingTarget(ev.target);
      if (kbd.handleKeyDown({ code: ev.code, repeat: ev.repeat, editable })) ev.preventDefault();
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      const kbd = keyboardRef.current;
      if (!kbd) return;
      const editable = isTypingTarget(ev.target);
      if (kbd.handleKeyUp({ code: ev.code, editable })) ev.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, []);

  /* --------------------------- release-all safety -------------------------- */

  useEffect(() => {
    const onBlur = () => {
      // Only release when something could actually be held / capture is live.
      const manager = managerRef.current;
      const kbd = keyboardRef.current;
      const held = (manager?.hasHeldInput() ?? false) || (kbd?.isEnabled ?? false) || pointerLockedRef.current;
      if (!held) return;
      releaseAllSafety();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') releaseAllSafety();
      else if (document.visibilityState === 'visible' && h264DecoderRef.current) {
        h264DecoderRef.current.reset();
      }
    };
    const onPageHide = () => {
      releaseAllSafety();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [releaseAllSafety]);

  /* ------------------------- pause while editing / settings ---------------- */

  useEffect(() => {
    if (editing || settingsOpen) {
      releaseAllSafety();
    }
  }, [editing, settingsOpen, releaseAllSafety]);

  /* ------------------------------ pointer lock ----------------------------- */

  useEffect(() => {
    const onChange = () => {
      const locked = document.pointerLockElement === stageRef.current;
      if (pointerLockedRef.current === locked) return;
      pointerLockedRef.current = locked;
      setPointerLocked(locked);
      if (!locked) {
        managerRef.current?.releaseSource('lock');
        lookAccRef.current.reset();
      }
    };
    const onError = () => {
      pushToast('Mouse look was blocked. Click the stream and try again.', 'warn');
    };
    document.addEventListener('pointerlockchange', onChange);
    document.addEventListener('pointerlockerror', onError);
    return () => {
      document.removeEventListener('pointerlockchange', onChange);
      document.removeEventListener('pointerlockerror', onError);
    };
  }, [pushToast]);

  useEffect(() => {
    const onMove = (ev: MouseEvent) => {
      if (!pointerLockedRef.current || !canInputRef.current) return;
      const dx = ev.movementX || 0;
      const dy = ev.movementY || 0;
      if (dx === 0 && dy === 0) return;
      const delta = lookAccRef.current.add(dx, dy, sensitivityRef.current);
      if (delta.dx !== 0 || delta.dy !== 0) connRef.current?.send(mouseMoveRelMessage(delta.dx, delta.dy));
    };
    document.addEventListener('mousemove', onMove);
    return () => document.removeEventListener('mousemove', onMove);
  }, [canInputRef, sensitivityRef]);

  // Mouse buttons while pointer-locked: the cursor is hidden and the events are
  // targeted at the locked stage element rather than the canvas, so catch them
  // on the window. Buttons pressed this way are attributed to the 'lock' source
  // and released on pointer-lock exit (see pointerlockchange above).
  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      if (!pointerLockedRef.current || !canInputRef.current) return;
      ev.preventDefault();
      managerRef.current?.pressButton(mapMouseButton(ev.button), 'lock');
    };
    const onUp = (ev: MouseEvent) => {
      if (!pointerLockedRef.current) return;
      managerRef.current?.releaseButton(mapMouseButton(ev.button), 'lock');
    };
    const onContext = (ev: MouseEvent) => {
      if (pointerLockedRef.current) ev.preventDefault();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('contextmenu', onContext, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('mouseup', onUp, true);
      window.removeEventListener('contextmenu', onContext, true);
    };
  }, [canInputRef]);

  const toggleLook = () => {
    if (!supportsPointerLock()) {
      pushToast('Mouse look (pointer lock) is not available in this browser.', 'warn');
      return;
    }
    if (document.pointerLockElement === stageRef.current) {
      exitPointerLock();
      return;
    }
    if (!canInput) {
      pushToast('Connect to the host before enabling mouse look.', 'info');
      return;
    }
    const el = stageRef.current;
    if (!el) return;
    try {
      const result = (el as HTMLElement & { requestPointerLock: () => Promise<void> | void }).requestPointerLock();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(() => {
          pushToast('Mouse look was blocked by the browser. Click the stream and try again.', 'warn');
        });
      }
    } catch {
      pushToast('Mouse look was blocked by the browser.', 'warn');
    }
  };

  /* --------------------------------- wheel --------------------------------- */

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      if (!canInputRef.current) return;
      ev.preventDefault();
      const dy = clampWheelDelta(ev.deltaY);
      if (dy !== 0) connRef.current?.send(mouseWheelMessage(dy));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [canInputRef]);

  /* ----------------------------- fullscreen -------------------------------- */

  useEffect(() => {
    setFullscreen(isFullscreen());
    const onChange = () => setFullscreen(isFullscreen());
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);

  const toggleFullscreen = async () => {
    if (fullscreen) {
      await exitFullscreen();
      return;
    }
    const ok = await enterFullscreen();
    if (!ok) pushToast('Fullscreen is not available here.', 'warn');
  };

  /* ------------------------ screen touch & pointer input ------------------ */

  // Trackpad mode gestures: drag = relative cursor move, tap = click, hold = drag, two fingers = scroll.
  if (touchpadRef.current === null) {
    touchpadRef.current = new TouchpadGesture({
      onMoveRelative: (dxCss, dyCss) => {
        if (!canInputRef.current) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        // CSS pixels -> remote screen pixels, so dragging across the canvas moves across the same
        // fraction of the PC screen regardless of its resolution.
        const rx = canvas.width > 0 ? canvas.width / rect.width : 1;
        const ry = canvas.height > 0 ? canvas.height / rect.height : 1;
        const delta = touchpadAccRef.current.add(dxCss * rx, dyCss * ry, 1);
        if (delta.dx !== 0 || delta.dy !== 0) connRef.current?.send(mouseMoveRelMessage(delta.dx, delta.dy));
      },
      onWheel: (deltaY) => {
        if (canInputRef.current) connRef.current?.send(mouseWheelMessage(deltaY));
      },
      onButton: (button, down, source) => {
        if (!canInputRef.current) return;
        if (down) managerRef.current?.pressButton(button, source);
        else managerRef.current?.releaseButton(button, source);
      },
    });
  }

  const toggleTouchMode = () => {
    const next = prefs.touchMode === 'touchpad' ? 'direct' : 'touchpad';
    prefsStore.setTouchMode(next);
    pushToast(
      next === 'touchpad'
        ? 'Touchpad mode: drag to move the cursor, tap to click, hold to drag, two fingers to scroll.'
        : 'Direct touch mode: touch the screen exactly where the cursor should go.',
      'info',
    );
  };

  const absPoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp((clientX - rect.left) / rect.width, 0, 1),
      y: clamp((clientY - rect.top) / rect.height, 0, 1),
    };
  };

  const handleCanvasPointerDown = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!canInputRef.current || pointerLockedRef.current) return;

    if (ev.pointerType === 'touch') {
      if (!prefsRef.current.canvasTapClick) return;
      try {
        ev.currentTarget.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      if (prefsRef.current.touchMode === 'touchpad') {
        touchpadRef.current?.down(ev.pointerId, ev.clientX, ev.clientY);
        ev.preventDefault();
        return;
      }
      // Direct touch: move the cursor to the touched point BEFORE pressing, so taps click where you touch
      // (never at the previous cursor position).
      if (canvasDriverRef.current) return;
      canvasDriverRef.current = { pointerId: ev.pointerId, pointerType: ev.pointerType, button: 'left' };
      const pt = absPoint(ev.clientX, ev.clientY);
      if (pt) connRef.current?.send(mouseMoveMessage(pt.x, pt.y));
      managerRef.current?.pressButton('left', `ptr:${ev.pointerId}`);
      ev.preventDefault();
      return;
    }

    // Mouse (hover + buttons) and pen: absolute pointer. Move before pressing for the same reason.
    if (canvasDriverRef.current) return;
    const button: MouseButton = ev.pointerType === 'mouse' ? mapMouseButton(ev.button) : 'left';
    canvasDriverRef.current = { pointerId: ev.pointerId, pointerType: ev.pointerType, button };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
    const pt = absPoint(ev.clientX, ev.clientY);
    if (pt) connRef.current?.send(mouseMoveMessage(pt.x, pt.y));
    managerRef.current?.pressButton(button, `ptr:${ev.pointerId}`);
    ev.preventDefault();
  };

  const handleCanvasPointerMove = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!canInputRef.current || pointerLockedRef.current) return;

    if (ev.pointerType === 'touch') {
      if (prefsRef.current.touchMode === 'touchpad') {
        touchpadRef.current?.move(ev.pointerId, ev.clientX, ev.clientY);
        ev.preventDefault();
        return;
      }
      if (!prefsRef.current.canvasTapClick) return;
      const driver = canvasDriverRef.current;
      if (!driver || driver.pointerId !== ev.pointerId) return;
      const pt = absPoint(ev.clientX, ev.clientY);
      if (pt) connRef.current?.send(mouseMoveMessage(pt.x, pt.y));
      ev.preventDefault();
      return;
    }

    // Mouse hover / drag and pen: absolute pointer.
    const driver = canvasDriverRef.current;
    const isDriver = driver !== null && driver.pointerId === ev.pointerId;
    const pt = absPoint(ev.clientX, ev.clientY);
    if (pt) connRef.current?.send(mouseMoveMessage(pt.x, pt.y));
    if (isDriver) ev.preventDefault();
  };

  const endCanvasPointer = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    const driver = canvasDriverRef.current;
    if (!driver || driver.pointerId !== ev.pointerId) return;
    canvasDriverRef.current = null;
    managerRef.current?.releaseButton(driver.button, `ptr:${ev.pointerId}`);
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
  };

  const handleCanvasPointerUp = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (pointerLockedRef.current) return;
    if (ev.pointerType === 'touch' && prefsRef.current.touchMode === 'touchpad') {
      touchpadRef.current?.up(ev.pointerId, false);
      return;
    }
    endCanvasPointer(ev);
  };

  const handleCanvasPointerCancel = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (pointerLockedRef.current) return;
    if (ev.pointerType === 'touch' && prefsRef.current.touchMode === 'touchpad') {
      touchpadAccRef.current.reset();
      touchpadRef.current?.cancel();
      return;
    }
    endCanvasPointer(ev);
  };

  const handleCanvasLostCapture = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (pointerLockedRef.current) return;
    if (ev.pointerType === 'touch' && prefsRef.current.touchMode === 'touchpad') {
      // Also fires after pointerup; `up(cancelled)` is a no-op for a finger that already lifted.
      touchpadRef.current?.up(ev.pointerId, true);
      return;
    }
    endCanvasPointer(ev);
  };

  /* ------------------------------ overlay api ------------------------------ */

  const overlayApi = useMemo<OverlayInputApi>(
    () => ({
      pressKeys: (keys, source) => {
        managerRef.current?.holdKeys(keys, source);
      },
      releaseKeys: (keys, source) => {
        managerRef.current?.releaseKeys(keys, source);
      },
      pressButton: (button, source) => {
        managerRef.current?.pressButton(button, source);
      },
      releaseButton: (button, source) => {
        managerRef.current?.releaseButton(button, source);
      },
      look: (dx, dy) => {
        if (!canInputRef.current) return;
        if (dx === 0 && dy === 0) return;
        connRef.current?.send(mouseMoveRelMessage(dx, dy));
      },
    }),
    [canInputRef],
  );

  /* ------------------------------ toolbar acts ----------------------------- */

  const toggleCapture = () => {
    if (!canInput) {
      pushToast('Connect to the host to capture the keyboard.', 'info');
      return;
    }
    setCaptureOn((prev) => {
      const next = !prev;
      if (!next) {
        keyboardRef.current?.releaseAll();
      }
      return next;
    });
  };

  const handleSoundClick = () => {
    if (soundBlocked) {
      unlockAudio();
      return;
    }
    prefsStore.setSoundOn(!prefs.soundOn);
  };

  const handleDisconnect = () => {
    releaseAllSafety();
    const conn = connRef.current;
    connRef.current = null;
    try {
      conn?.disconnect();
    } catch {
      /* ignore */
    }
    onDisconnect();
  };

  const handleLeave = (notice?: string) => {
    releaseAllSafety();
    const conn = connRef.current;
    connRef.current = null;
    try {
      conn?.disconnect();
    } catch {
      /* ignore */
    }
    onDisconnect(notice);
  };

  const handleRetryNow = () => {
    retryNowRef.current?.();
  };

  const handleReleaseAll = () => {
    releaseAllSafety();
    pushToast('Released all inputs on the host.', 'ok');
  };

  /* --------------------------------- render -------------------------------- */

  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const portraitPhone = useMediaQuery('(orientation: portrait) and (max-width: 820px)');
  const fsSupported = useMemo(() => supportsFullscreen(), []);
  const lookSupported = useMemo(() => supportsPointerLock(), []);

  const fontScale = useMemo(() => {
    const min = Math.min(stageSize.width || 1280, stageSize.height || 720);
    return Math.round(clamp(min / 560, 0.8, 1.9) * 100) / 100;
  }, [stageSize.width, stageSize.height]);

  const canvasStyle = useMemo<CSSProperties | undefined>(() => {
    const { width, height } = stageSize;
    if (width <= 0 || height <= 0) return undefined;
    const aspect = frameAspect > 0 ? frameAspect : 16 / 9;
    let w = width;
    let h = width / aspect;
    if (h > height) {
      h = height;
      w = height * aspect;
    }
    return { width: `${Math.max(1, Math.round(w))}px`, height: `${Math.max(1, Math.round(h))}px` };
  }, [stageSize, frameAspect]);

  const statusTone: 'online' | 'paused' | 'offline' = phase === 'connected' && welcomed ? (inputEnabled ? 'online' : 'paused') : 'offline';

  const veil = useMemo(() => {
    if (endState) {
      if (endState.kind === 'unauthorized') {
        return {
          tone: 'error' as const,
          title: 'Pairing expired',
          message: endState.message,
          primary: { label: 'Pair again', action: 'pair' as const, icon: <Keyboard size={16} /> },
          secondary: { label: 'Back to connect', action: 'back' as const },
        };
      }
      if (endState.kind === 'pairing-closed') {
        return {
          tone: 'error' as const,
          title: 'Pairing is off',
          message: endState.message,
          primary: { label: 'Back to connect', action: 'back' as const, icon: <ArrowLeft size={16} /> },
          secondary: null,
        };
      }
      return {
        tone: 'warn' as const,
        title: endState.kind === 'shutdown' ? 'Host stopped sharing' : 'Session ended',
        message: endState.message,
        primary: { label: 'Reconnect', action: 'retry' as const, icon: <RefreshCw size={16} /> },
        secondary: { label: 'Back to connect', action: 'back' as const },
      };
    }
    const reconnecting = welcomed || reconnectAttempt > 0 || lastDetail !== null || phase === 'disconnected';
    if (!reconnecting) {
      return {
        tone: 'busy' as const,
        title: `Connecting to ${hostName}…`,
        message: 'Establishing a secure session with the host.',
        primary: null,
        secondary: { label: 'Cancel', action: 'back' as const },
      };
    }
    const message = !online
      ? "You're offline. RiftDesk will reconnect as soon as the network is back."
      : lastDetail
        ? closeDetailMessage(lastDetail)
        : 'The connection dropped. Reconnecting…';
    return {
      tone: 'warn' as const,
      title: 'Connection lost',
      message,
      primary: { label: 'Retry now', action: 'retry' as const, icon: <RefreshCw size={16} /> },
      secondary: { label: 'Back to connect', action: 'back' as const },
    };
  }, [endState, welcomed, reconnectAttempt, lastDetail, phase, hostName, online]);

  const showVeil = endState !== null || !welcomed || phase !== 'connected';
  const veilAction = (action: 'retry' | 'back' | 'pair') => {
    if (action === 'retry') {
      if (endState) {
        // Reconnect from a terminal state: clear it and try again.
        setEndState(null);
        endStateRef.current = null;
        shutdownRef.current = false;
        attemptRef.current = 0;
        setReconnectAttempt(0);
        window.setTimeout(() => retryNowRef.current?.(), 0);
      } else {
        handleRetryNow();
      }
      return;
    }
    if (action === 'pair') {
      handleLeave(endState?.message);
      return;
    }
    handleLeave(endState && endState.kind === 'unauthorized' ? endState.message : undefined);
  };

  return (
    <div className={`session ${editing ? 'is-editing' : ''} ${pointerLocked ? 'is-locked' : ''}`} data-testid="session">
      <div className="session-bg" aria-hidden="true">
        <div className="bg-grid" />
        <div className="bg-aurora" />
        <div className="bg-vignette" />
      </div>

      {/* ------------------------------- toolbar ------------------------------ */}
      <header className="session-toolbar glass-strong" data-testid="session-toolbar">
        <div className="tb-left">
          <span className="tb-brand" aria-hidden="true">
            <Logo size={28} />
          </span>
          <div className={`tb-status tb-status-${statusTone}`} data-testid="host-status" data-phase={phase} data-welcomed={welcomed ? 'true' : 'false'} data-input={inputEnabled ? 'enabled' : 'paused'}>
            <span className={`status-dot status-${statusTone}`} aria-hidden="true" />
            <span className="tb-host-name" title={hostName}>
              {hostName}
            </span>
            {statusTone === 'paused' && <span className="tb-state">Paused</span>}
            {statusTone === 'offline' && <span className="tb-state">{welcomed ? 'Reconnecting' : 'Connecting'}</span>}
            {hostVersion && <span className="tb-chip tb-version">v{hostVersion}</span>}
          </div>
        </div>

        <div className="tb-right">
          {rtt !== null && phase === 'connected' && (
            <span className={`tb-chip tb-rtt rtt-${rttTone(rtt)}`} title="Round-trip latency" data-testid="rtt">
              <Signal size={13} />
              {rtt} ms
            </span>
          )}
          {fps > 0 && phase === 'connected' && (
            <span
              className="tb-chip tb-fps"
              title={`Decoded frames per second${decodeMs > 0 ? ` · decode ${decodeMs} ms` : ''}${droppedFrames > 0 ? ` · dropped ${droppedFrames}` : ''}`}
            >
              <Gauge size={13} />
              {fps} fps
            </span>
          )}
          {streaming && phase === 'connected' && activeCodecInfo && (
            <span
              className="tb-chip tb-codec"
              title={`${activeCodecInfo.encoder || activeCodecInfo.codec}${activeCodecInfo.width > 0 ? ` · ${activeCodecInfo.width}×${activeCodecInfo.height}` : ''}${decodeMs > 0 ? ` · decode ${decodeMs} ms` : ''}${droppedFrames > 0 ? ` · dropped ${droppedFrames}` : ''}`}
              data-testid="codec-badge"
            >
              <MonitorPlay size={13} />
              {activeCodecInfo.codec === 'h264' ? 'H.264' : 'JPEG'}
              {bitrateMbps > 0 ? ` · ${bitrateMbps.toFixed(1)} Mbps` : ''}
            </span>
          )}

          {coarsePointer && (
            <button
              type="button"
              className={`tb-btn ${prefs.touchMode === 'touchpad' ? 'is-on' : ''}`}
              aria-label={`Touch mode: ${prefs.touchMode === 'touchpad' ? 'Touchpad' : 'Direct touch'} — switch`}
              title={
                prefs.touchMode === 'touchpad'
                  ? 'Touchpad mode: drag to move the PC cursor, tap to click, hold to drag, two fingers to scroll. Tap to switch to Direct touch.'
                  : 'Direct touch mode: touch exactly where the cursor should go. Tap to switch to Touchpad.'
              }
              onClick={toggleTouchMode}
              data-testid="toggle-touch-mode"
            >
              {prefs.touchMode === 'touchpad' ? <MousePointerClick size={17} /> : <Hand size={17} />}
              <span className="tb-label">{prefs.touchMode === 'touchpad' ? 'Touchpad' : 'Direct'}</span>
            </button>
          )}

          <button
            type="button"
            className={`tb-btn ${prefs.soundOn && hostAudioEnabled && audioState === 'playing' ? 'is-on' : ''} ${soundBlocked ? 'tb-btn-attention' : ''}`}
            aria-pressed={prefs.soundOn && hostAudioEnabled}
            aria-label="Toggle PC sound"
            title={
              !hostAudioEnabled
                ? 'The host is not sharing system audio'
                : !prefs.soundOn
                  ? 'PC sound is off — click to hear audio from the host'
                  : audioState === 'blocked'
                    ? 'Click to enable PC sound (browser autoplay)'
                    : audioState === 'unavailable'
                      ? 'System audio is unavailable'
                      : 'PC sound is on — click to mute'
            }
            onClick={handleSoundClick}
            disabled={!welcomed || phase !== 'connected' || !hostAudioEnabled}
            data-testid="toggle-sound"
          >
            {prefs.soundOn && hostAudioEnabled ? <Volume2 size={17} /> : <VolumeX size={17} />}
            <span className="tb-label">Sound</span>
          </button>

          <button
            type="button"
            className={`tb-btn ${captureEffective ? 'is-on' : ''}`}
            aria-pressed={captureOn}
            aria-label="Toggle keyboard capture"
            title={captureOn ? 'Keyboard capture is on — keys go to the host' : 'Keyboard capture is off — keys stay on this device'}
            onClick={toggleCapture}
            disabled={!canInput}
            data-testid="toggle-capture"
          >
            <Keyboard size={17} />
            <span className="tb-label">Keys</span>
          </button>

          {lookSupported && !coarsePointer && (
            <button
              type="button"
              className={`tb-btn ${pointerLocked ? 'is-on' : ''}`}
              aria-pressed={pointerLocked}
              aria-label="Toggle mouse look"
              title="Mouse look — lock the cursor and aim with relative mouse movement (Esc releases)"
              onClick={toggleLook}
              disabled={!canInput}
              data-testid="toggle-look"
            >
              <Crosshair size={17} />
              <span className="tb-label">Look</span>
            </button>
          )}

          <button
            type="button"
            className={`tb-btn ${prefs.overlayEnabled ? 'is-on' : ''}`}
            aria-pressed={prefs.overlayEnabled}
            aria-label="Toggle on-screen controls"
            title="Show or hide the on-screen controls"
            onClick={() => prefsStore.setOverlayEnabled(!prefs.overlayEnabled)}
            data-testid="toggle-overlay"
          >
            <LayoutGrid size={17} />
            <span className="tb-label">Overlay</span>
          </button>

          <button
            type="button"
            className={`tb-btn ${editing ? 'is-on' : ''}`}
            aria-pressed={editing}
            aria-label="Edit layout"
            title="Edit the on-screen control layout"
            onClick={() => {
              if (editing) {
                setEditing(false);
              } else {
                setSettingsOpen(false);
                setEditing(true);
              }
            }}
            data-testid="open-editor"
          >
            <PencilRuler size={17} />
            <span className="tb-label">Edit</span>
          </button>

          {fsSupported && (
            <button
              type="button"
              className="tb-btn tb-btn-icon-only"
              aria-label={fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              title={fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              onClick={() => void toggleFullscreen()}
              data-testid="toggle-fullscreen"
            >
              {fullscreen ? <Minimize size={17} /> : <Maximize size={17} />}
            </button>
          )}

          <button
            type="button"
            className={`tb-btn ${settingsOpen ? 'is-on' : ''}`}
            aria-label="Open settings"
            title="Settings"
            onClick={() => {
              setEditing(false);
              setSettingsOpen((prev) => !prev);
            }}
            data-testid="open-settings"
          >
            <Settings size={17} />
            <span className="tb-label">Settings</span>
          </button>

          <button
            type="button"
            className="tb-btn tb-btn-danger"
            aria-label="Disconnect from host"
            title="Disconnect from the host"
            onClick={handleDisconnect}
            data-testid="disconnect"
          >
            <LogOut size={17} />
            <span className="tb-label">Disconnect</span>
          </button>
        </div>
      </header>

      {welcomed && !inputEnabled && (
        <div className="session-banner banner banner-warn" role="status" data-testid="input-paused-banner">
          <TriangleAlert size={16} />
          <span>Host paused remote input. Keys and mouse are ignored until the host resumes.</span>
        </div>
      )}

      {captureEffective && !editing && !settingsOpen && (
        <div className="session-chip session-chip-keys glass" role="status" data-testid="capture-chip">
          <Keyboard size={13} />
          Keys → host
        </div>
      )}

      {soundBlocked && !editing && !settingsOpen && !showVeil && (
        <button type="button" className="session-chip session-chip-sound glass" onClick={unlockAudio} data-testid="sound-unlock">
          <Volume2 size={13} />
          Tap to hear PC sound
        </button>
      )}

      {/* -------------------------------- stage ------------------------------- */}
      <div ref={setStageNode} className={`stage ${pointerLocked ? 'is-locked' : ''}`} data-testid="stage" data-streaming={streaming ? 'true' : 'false'}>
        <canvas
          ref={canvasRef}
          className="stage-canvas"
          style={canvasStyle}
          data-testid="stream-canvas"
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerCancel}
          onLostPointerCapture={handleCanvasLostCapture}
          onContextMenu={(ev) => ev.preventDefault()}
          onDragStart={(ev) => ev.preventDefault()}
        />
        {welcomed && streamError && streaming && (
          <div className="stage-error-banner glass" role="alert" data-testid="stream-error">
            <TriangleAlert size={15} />
            <span>Screen capture error on the host: {streamError}</span>
          </div>
        )}
        {welcomed && !streaming && !showVeil && (
          <div className={`stage-waiting ${streamError ? 'stage-waiting-error' : ''}`} role="status" data-testid="stage-waiting">
            {streamError ? <TriangleAlert size={18} /> : <Loader2 size={18} className="spin" />}
            <span>
              {streamError
                ? `Screen capture error on the host: ${streamError}`
                : waitingLong
                  ? "Still waiting for the host's screen — make sure the PC is unlocked and the host window shows LIVE."
                  : "Waiting for the host's screen…"}
            </span>
          </div>
        )}

        <Overlay
          layout={layout}
          visible={prefs.overlayEnabled && !editing}
          interactive={canInput && !pointerLocked}
          sensitivity={prefs.sensitivity}
          fontScale={fontScale}
          api={overlayApi}
          resetSignal={resetSignal}
        />

        {pointerLocked && (
          <div className="look-hint glass" role="status">
            <Crosshair size={14} />
            <span>Mouse look active — move the mouse to aim. Press Esc to release the cursor.</span>
          </div>
        )}

        {editing && <LayoutEditor onClose={() => setEditing(false)} onToast={pushToast} fontScale={fontScale} />}

        {settingsOpen && !editing && (
          <SettingsModal
            onClose={() => setSettingsOpen(false)}
            onReleaseAll={handleReleaseAll}
            captureOn={captureOn}
            onToggleCapture={(next) => {
              setCaptureOn(next);
              if (!next) keyboardRef.current?.releaseAll();
            }}
            clipboardEnabled={hostClipboardEnabled}
            onGetPcClipboard={requestPcClipboard}
            onSendClipboard={sendClipboardToPc}
            hostCodecs={hostCodecs}
            h264Supported={h264Supported}
            activeCodecInfo={activeCodecInfo}
            liveBitrateMbps={bitrateMbps}
            liveDecodeMs={decodeMs}
          />
        )}

        {/* ---------------------------- reconnect veil ----------------------- */}
        {showVeil && veil && (
          <div
            className={`session-veil ${veil.tone === 'busy' ? '' : `veil-${veil.tone}`}`}
            data-testid="session-veil"
            data-tone={veil.tone}
            role="status"
            aria-live="polite"
          >
            <div className="veil-card glass-strong">
              <div className={`veil-icon veil-icon-${veil.tone}`} aria-hidden="true">
                {veil.tone === 'busy' ? (
                  <Loader2 size={26} className="spin" />
                ) : veil.tone === 'error' ? (
                  <CircleAlert size={26} />
                ) : (
                  <Wifi size={26} />
                )}
              </div>
              <h2 className="veil-title">{veil.title}</h2>
              <p className="veil-msg">{veil.message}</p>
              {!endState && (reconnectAttempt > 0 || lastDetail) && (
                <p className="veil-attempt" data-testid="reconnect-attempt">
                  {online ? `Reconnecting automatically${reconnectAttempt > 0 ? ` — attempt ${reconnectAttempt}` : ''}…` : 'Waiting for the network…'}
                </p>
              )}
              <div className="veil-actions">
                {veil.primary && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => veilAction(veil.primary!.action)}
                    data-testid={veil.primary.action === 'retry' ? 'retry-now' : veil.primary.action === 'pair' ? 'pair-again' : 'veil-primary'}
                  >
                    {veil.primary.icon}
                    {veil.primary.label}
                  </button>
                )}
                {veil.secondary && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => veilAction(veil.secondary!.action)}
                    data-testid="back-to-connect"
                  >
                    <ArrowLeft size={16} />
                    {veil.secondary.label}
                  </button>
                )}
              </div>
              {endState && (
                <p className="veil-note">
                  <Zap size={12} /> Your layouts and settings stay on this device.
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {portraitPhone && (
        <div className="rotate-hint glass" role="status" data-testid="rotate-hint">
          <Smartphone size={16} />
          <span>Rotate your phone to landscape for the best experience</span>
        </div>
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
