import { describe, expect, it } from 'vitest';
import { ApiError, fetchHello, pairHost } from './api';

function jsonFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
}

describe('host API parsing', () => {
  it('defaults invalid or absurd pinLength values to six digits', async () => {
    for (const pinLength of [1_000_000_000, 0, -2, 6.5, '6']) {
      const hello = await fetchHello('http://host:47800', {
        fetchImpl: jsonFetch({ service: 'riftdesk', pinLength }),
      });
      expect(hello.pinLength).toBe(6);
    }

    const hello = await fetchHello('http://host:47800', {
      fetchImpl: jsonFetch({ service: 'riftdesk', pinLength: 8 }),
    });
    expect(hello.pinLength).toBe(8);
  });

  it('explains pairing-disabled errors without referencing a nonexistent host setting', async () => {
    const error = await pairHost('http://host:47800', '123456', 'Test device', {
      fetchImpl: jsonFetch({ error: 'pairing_disabled', message: 'Pairing is disabled on this host.' }, 503),
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('pairing_disabled');
    expect((error as ApiError).message).not.toContain('Allow new pairings');
  });
});
