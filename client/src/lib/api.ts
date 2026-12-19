/**
 * Host HTTP API client: GET /api/hello, POST /api/pair, GET /api/status.
 * Every failure is normalized to an ApiError with a friendly message so the
 * connect screen can render precise, actionable feedback.
 */

import { apiUrl } from './url';

export interface HelloResponse {
  service: string;
  version: string;
  hostName: string;
  pairing: boolean;
  pinLength: number;
}

export interface PairResponse {
  token: string;
  hostName: string;
  version: string;
}

export interface StatusResponse {
  hostName: string;
  version: string;
  display: { width: number; height: number };
  inputEnabled: boolean;
}

export type ApiErrorCode =
  | 'network'
  | 'timeout'
  | 'invalid_request'
  | 'invalid_pin'
  | 'rate_limited'
  | 'pairing_disabled'
  | 'unauthorized'
  | 'not_found'
  | 'bad_response'
  | 'unknown';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: ApiErrorCode,
    message: string,
    extra: { status?: number; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = extra.status;
    this.retryAfterSeconds = extra.retryAfterSeconds;
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 8000;

function friendlyNetworkError(base: string): ApiError {
  let shown = base;
  try {
    shown = new URL(base).host || base;
  } catch {
    /* keep base */
  }
  return new ApiError(
    'network',
    `Can't reach the RiftDesk host at ${shown}. Check the address, make sure the PC is awake, and that RiftDesk is running on the same network.`,
  );
}

function timeoutError(base: string): ApiError {
  let shown = base;
  try {
    shown = new URL(base).host || base;
  } catch {
    /* keep base */
  }
  return new ApiError(
    'timeout',
    `The host at ${shown} didn't answer in time. It may be busy or the connection may be blocked.`,
  );
}

async function requestJson<T>(
  base: string,
  path: string,
  init: RequestInit,
  opts: RequestOptions = {},
): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let response: Response;
  try {
    response = await fetchImpl(apiUrl(base, path), {
      ...init,
      signal: controller.signal,
      headers: { Accept: 'application/json', ...(init.headers ?? {}) },
    });
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new ApiError('timeout', 'Request cancelled.');
    }
    if (timedOut) throw timeoutError(base);
    // Some environments throw on abort; re-check.
    if (err instanceof DOMException && err.name === 'AbortError') throw timeoutError(base);
    throw friendlyNetworkError(base);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }

  let body: unknown = null;
  let parseFailed = false;
  try {
    const text = await response.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    parseFailed = true;
  }

  if (!response.ok) {
    const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const hostCode = typeof record.code === 'string' ? record.code : '';
    const hostMessage = typeof record.message === 'string' ? record.message : '';
    throw errorFromResponse(response.status, hostCode, hostMessage, record, response);
  }
  if (parseFailed || body === null || typeof body !== 'object') {
    throw new ApiError('bad_response', 'The host sent an unexpected response. Is this really a RiftDesk host?', {
      status: response.status,
    });
  }
  return body as T;
}

function errorFromResponse(
  status: number,
  hostCode: string,
  hostMessage: string,
  record: Record<string, unknown>,
  response: Response,
): ApiError {
  if (status === 429 || hostCode === 'rate_limited') {
    const headerRetry = Number(response.headers.get('retry-after'));
    const bodyRetry = Number(record.retryAfterSeconds);
    const retry = Number.isFinite(bodyRetry) && bodyRetry > 0 ? bodyRetry : Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : 60;
    return new ApiError(
      'rate_limited',
      `Too many wrong PINs. Try again in ${Math.ceil(retry)} seconds.`,
      { status, retryAfterSeconds: Math.ceil(retry) },
    );
  }
  if (status === 503 || hostCode === 'pairing_disabled') {
    return new ApiError(
      'pairing_disabled',
      'New pairings are turned off on this host. Use an already paired device or turn pairing back on on the PC.',
      { status },
    );
  }
  if (hostCode === 'invalid_pin') {
    return new ApiError('invalid_pin', 'That PIN is not correct. Check the 6-digit code on the PC and try again.', {
      status,
    });
  }
  if (status === 401 || hostCode === 'unauthorized') {
    return new ApiError('unauthorized', 'This device is no longer paired. Enter the host PIN to pair again.', {
      status,
    });
  }
  if (status === 400 || hostCode === 'invalid_request') {
    return new ApiError('invalid_request', hostMessage || 'The host rejected the request. Check the address and PIN.', {
      status,
    });
  }
  if (status === 404) {
    return new ApiError('not_found', 'No RiftDesk host was found at that address. Double-check the host and port.', {
      status,
    });
  }
  return new ApiError('unknown', hostMessage || `The host returned an error (HTTP ${status}).`, { status });
}

/* ------------------------------------------------------------------ */
/* Endpoints                                                           */
/* ------------------------------------------------------------------ */

export async function fetchHello(base: string, opts: RequestOptions = {}): Promise<HelloResponse> {
  const body = await requestJson<Record<string, unknown>>(base, '/api/hello', { method: 'GET' }, opts);
  if (body.service !== 'riftdesk') {
    throw new ApiError('bad_response', 'That address answered, but it is not a RiftDesk host.');
  }
  const reportedPinLength = typeof body.pinLength === 'number' ? body.pinLength : NaN;
  const pinLength =
    Number.isInteger(reportedPinLength) && reportedPinLength >= 1 && reportedPinLength <= 12
      ? reportedPinLength
      : 6;
  return {
    service: 'riftdesk',
    version: typeof body.version === 'string' ? body.version : '',
    hostName: typeof body.hostName === 'string' && body.hostName ? body.hostName : 'RiftDesk host',
    pairing: body.pairing !== false,
    pinLength,
  };
}

export async function pairHost(
  base: string,
  pin: string,
  clientName: string,
  opts: RequestOptions = {},
): Promise<PairResponse> {
  const cleanedPin = String(pin ?? '').replace(/\s+/g, '');
  const body = await requestJson<Record<string, unknown>>(
    base,
    '/api/pair',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: cleanedPin, clientName }),
    },
    opts,
  );
  const token = typeof body.token === 'string' ? body.token : '';
  if (!token) {
    throw new ApiError('bad_response', 'The host did not return a pairing token. Try pairing again.');
  }
  return {
    token,
    hostName: typeof body.hostName === 'string' && body.hostName ? body.hostName : 'RiftDesk host',
    version: typeof body.version === 'string' ? body.version : '',
  };
}

export async function fetchStatus(base: string, token: string, opts: RequestOptions = {}): Promise<StatusResponse> {
  const body = await requestJson<Record<string, unknown>>(
    base,
    `/api/status?token=${encodeURIComponent(token)}`,
    { method: 'GET' },
    opts,
  );
  const display = (body.display ?? {}) as Record<string, unknown>;
  return {
    hostName: typeof body.hostName === 'string' ? body.hostName : 'RiftDesk host',
    version: typeof body.version === 'string' ? body.version : '',
    display: {
      width: typeof display.width === 'number' ? display.width : 0,
      height: typeof display.height === 'number' ? display.height : 0,
    },
    inputEnabled: body.inputEnabled !== false,
  };
}

/** Validate a 6-digit PIN string (any length is accepted; the host decides). */
export function sanitizePinInput(raw: string, maxLength = 6): string {
  return String(raw ?? '')
    .replace(/\D+/g, '')
    .slice(0, maxLength);
}
