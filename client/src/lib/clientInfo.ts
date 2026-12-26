/** Platform / runtime detection used for copy, capabilities and PWA hints. */

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

declare global {
  interface Window {
    Capacitor?: CapacitorGlobal;
  }
}

export function isNativePlatform(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = window.Capacitor;
  if (!cap) return false;
  try {
    if (typeof cap.isNativePlatform === 'function') return cap.isNativePlatform();
    return typeof cap.getPlatform === 'function' && cap.getPlatform() !== 'web';
  } catch {
    return false;
  }
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
    if (window.matchMedia?.('(display-mode: fullscreen)').matches) return true;
    const nav = window.navigator as Navigator & { standalone?: boolean };
    return nav.standalone === true;
  } catch {
    return false;
  }
}

export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ reports as MacIntel with touch.
  return navigator.platform === 'MacIntel' && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1;
}

export function isAndroid(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

export function isTouchCapable(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  );
}

/** Pointer lock is unavailable on iOS Safari and some embedded webviews. */
export function supportsPointerLock(): boolean {
  if (typeof document === 'undefined') return false;
  return typeof (document.documentElement as HTMLElement).requestPointerLock === 'function' && !isIOS();
}

/**
 * DOM fullscreen is for browsers only. Inside the Capacitor native shells the webview is already
 * edge-to-edge full screen, and a DOM fullscreen request from WKWebView asks UIKit to add fullscreen
 * child view controllers inside the Capacitor container — which is unnecessary and used to crash.
 * Native apps therefore hide the fullscreen button and enterFullscreen() is a no-op there.
 */
export function supportsFullscreen(): boolean {
  if (typeof document === 'undefined' || isNativePlatform()) return false;
  const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
  return typeof el.requestFullscreen === 'function' || typeof el.webkitRequestFullscreen === 'function';
}

export function isFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as Document & { webkitFullscreenElement?: Element | null };
  return !!(doc.fullscreenElement || doc.webkitFullscreenElement);
}

export async function enterFullscreen(): Promise<boolean> {
  if (typeof document === 'undefined' || isNativePlatform()) return false;
  const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
  try {
    if (typeof el.requestFullscreen === 'function') await el.requestFullscreen({ navigationUI: 'hide' });
    else if (typeof el.webkitRequestFullscreen === 'function') await el.webkitRequestFullscreen();
    else return false;
    return true;
  } catch {
    return false;
  }
}

export async function exitFullscreen(): Promise<void> {
  if (typeof document === 'undefined') return;
  const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> | void; webkitFullscreenElement?: Element | null };
  try {
    if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') await doc.exitFullscreen();
    else if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === 'function') await doc.webkitExitFullscreen();
  } catch {
    /* ignore */
  }
}

/** Name sent to the host in POST /api/pair. */
export function defaultClientName(): string {
  if (typeof navigator === 'undefined') return 'RiftDesk Web';
  if (isNativePlatform()) {
    const platform = (() => {
      try {
        return window.Capacitor?.getPlatform?.() ?? 'native';
      } catch {
        return 'native';
      }
    })();
    return `RiftDesk ${platform === 'ios' ? 'iOS' : platform === 'android' ? 'Android' : 'Mobile'}`;
  }
  const ua = navigator.userAgent || '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const os = isIOS() ? 'iOS' : isAndroid() ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return `RiftDesk Web · ${browser}${os ? ` on ${os}` : ''}`;
}

/** True when the app is served from a host origin (web) and can auto-detect. */
export function canAutoDetectHost(): boolean {
  if (typeof window === 'undefined') return false;
  if (isNativePlatform()) return false;
  const proto = window.location.protocol;
  return proto === 'http:' || proto === 'https:';
}

/** Short label for the current context, shown on the connect screen. */
export function runtimeLabel(): string {
  if (isNativePlatform()) return 'Native app';
  if (isStandalonePwa()) return 'Installed app';
  return 'Web app';
}
