/** Device clipboard helpers and host clipboard error copy. */

export function clipboardErrorMessage(error: string | undefined): string {
  switch (error) {
    case 'clipboard_disabled':
      return 'Clipboard exchange is turned off on the host.';
    case 'too_large':
      return 'That text is too long for the PC clipboard (limit 8,192 characters).';
    case 'clipboard_unavailable':
      return 'The PC clipboard is busy or unavailable right now.';
    case 'empty':
      return 'The PC clipboard is empty.';
    case 'invalid_request':
      return 'The clipboard request was invalid.';
    default:
      return error ? `Clipboard error: ${error}` : 'Clipboard exchange failed.';
  }
}

/**
 * Copy text on this device. Prefers the async Clipboard API (HTTPS / localhost / Tailscale),
 * and falls back to a hidden textarea + execCommand for plain-HTTP LAN origins where
 * `navigator.clipboard` does not exist.
 */
export async function copyTextToDevice(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* permission denied or insecure context: try the legacy path */
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/** True when the browser exposes the async clipboard read API (secure context + supported browser). */
export function canReadDeviceClipboard(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.clipboard && typeof navigator.clipboard.readText === 'function';
}

/** Read text from this device's clipboard. Returns null when unavailable or denied. */
export async function readDeviceClipboardText(): Promise<string | null> {
  if (!canReadDeviceClipboard()) return null;
  try {
    const text = await navigator.clipboard.readText();
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}
