import { describe, expect, it } from 'vitest';
import {
  HostUrlError,
  apiUrl,
  audioWsUrlFor,
  displayHostBase,
  isSameOriginBase,
  normalizeHostInput,
  tokenStorageKey,
  tryNormalizeHostInput,
  wsUrlFor,
} from './url';

describe('normalizeHostInput', () => {
  it('adds http and the default port', () => {
    expect(normalizeHostInput('192.168.1.20')).toBe('http://192.168.1.20:47800');
    expect(normalizeHostInput('gaming-pc.local')).toBe('http://gaming-pc.local:47800');
  });

  it('preserves explicit scheme and port', () => {
    expect(normalizeHostInput('192.168.1.20:47800')).toBe('http://192.168.1.20:47800');
    expect(normalizeHostInput('http://192.168.1.20:9000')).toBe('http://192.168.1.20:9000');
    expect(normalizeHostInput('https://pc.example.com')).toBe('https://pc.example.com:47800');
    expect(normalizeHostInput('HTTPS://PC.Example.com:8443/')).toBe('https://pc.example.com:8443');
  });

  it('drops paths, queries and trailing slashes', () => {
    expect(normalizeHostInput('http://10.0.0.5:47800/some/path?x=1')).toBe('http://10.0.0.5:47800');
    expect(normalizeHostInput('  10.0.0.5:47800/  ')).toBe('http://10.0.0.5:47800');
  });

  it('handles IPv6 literals', () => {
    expect(normalizeHostInput('[::1]')).toBe('http://[::1]:47800');
    expect(normalizeHostInput('http://[fe80::1]:47800')).toBe('http://[fe80::1]:47800');
  });

  it('rejects empty, spaced, non-http schemes and bad ports with friendly errors', () => {
    expect(() => normalizeHostInput('')).toThrowError(HostUrlError);
    expect(() => normalizeHostInput('   ')).toThrowError(/host address/i);
    expect(() => normalizeHostInput('my pc')).toThrowError(/spaces/i);
    expect(() => normalizeHostInput('ftp://pc.local')).toThrowError(/http/i);
    expect(() => normalizeHostInput('javascript:alert(1)')).toThrowError(HostUrlError);
    expect(() => normalizeHostInput('192.168.1.20:99999')).toThrowError(/port/i);
    expect(() => normalizeHostInput('http://')).toThrowError(HostUrlError);
  });

  it('tryNormalizeHostInput never throws', () => {
    expect(tryNormalizeHostInput('pc:47800')).toBe('http://pc:47800');
    expect(tryNormalizeHostInput('nope nope')).toBeNull();
  });
});

describe('derived URLs', () => {
  it('wsUrlFor switches to ws/wss and url-encodes the token', () => {
    expect(wsUrlFor('http://192.168.1.20:47800', 'abc+/=')).toBe('ws://192.168.1.20:47800/ws?token=abc%2B%2F%3D');
    expect(wsUrlFor('https://pc.example.com:47800', 'tok')).toBe('wss://pc.example.com:47800/ws?token=tok');
  });

  it('audioWsUrlFor targets /ws/audio on ws/wss', () => {
    expect(audioWsUrlFor('http://192.168.1.20:47800', 'abc+/=')).toBe('ws://192.168.1.20:47800/ws/audio?token=abc%2B%2F%3D');
    expect(audioWsUrlFor('https://pc.example.com:47800', 'tok')).toBe('wss://pc.example.com:47800/ws/audio?token=tok');
  });

  it('apiUrl handles absolute and same-origin bases', () => {
    expect(apiUrl('', '/api/hello')).toBe('/api/hello');
    expect(apiUrl('http://pc:47800/', 'api/hello')).toBe('http://pc:47800/api/hello');
  });

  it('tokenStorageKey is keyed by normalized origin', () => {
    expect(tokenStorageKey('http://192.168.1.20:47800/')).toBe('riftdesk.token.http://192.168.1.20:47800');
    expect(tokenStorageKey('http://192.168.1.20:47800')).toBe(tokenStorageKey('http://192.168.1.20:47800/'));
  });

  it('isSameOriginBase compares origins', () => {
    expect(isSameOriginBase('http://localhost:5173', 'http://localhost:5173')).toBe(true);
    expect(isSameOriginBase('http://localhost:47800', 'http://localhost:5173')).toBe(false);
    expect(isSameOriginBase('not a url', 'http://localhost:5173')).toBe(false);
  });

  it('displayHostBase hides the default port', () => {
    expect(displayHostBase('http://192.168.1.20:47800')).toBe('http://192.168.1.20');
    expect(displayHostBase('https://pc.example.com:8443')).toBe('https://pc.example.com:8443');
  });
});
