import { describe, expect, it } from 'vitest';
import {
  canReadDeviceClipboard,
  clipboardErrorMessage,
  copyTextToDevice,
  readDeviceClipboardText,
} from './clipboard';

describe('clipboardErrorMessages', () => {
  it('maps host error codes to friendly text', () => {
    expect(clipboardErrorMessage('clipboard_disabled')).toMatch(/turned off on the host/i);
    expect(clipboardErrorMessage('too_large')).toMatch(/too long/i);
    expect(clipboardErrorMessage('clipboard_unavailable')).toMatch(/busy or unavailable/i);
    expect(clipboardErrorMessage('empty')).toMatch(/empty/i);
    expect(clipboardErrorMessage('weird')).toBe('Clipboard error: weird');
    expect(clipboardErrorMessage(undefined)).toBe('Clipboard exchange failed.');
  });
});

describe('device clipboard helpers without a browser clipboard', () => {
  it('report unavailable and fail gracefully in Node', async () => {
    expect(canReadDeviceClipboard()).toBe(false);
    expect(await readDeviceClipboardText()).toBeNull();
    expect(await copyTextToDevice('hello')).toBe(false);
  });
});
