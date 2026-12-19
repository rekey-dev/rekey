/**
 * An API that is not listening (every restart) is a busy error, the kind the
 * sign-in page and the error boundaries have a "try again shortly" answer
 * for. A request that may have been processed is not.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, delete: () => undefined, set: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock('@/lib/cookie-secure', () => ({ cookieSecure: async () => true }));

const { api, isApiBusy, publicGet, publicPost } = await import('@/lib/api');

function refused(): TypeError {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3030'), { code: 'ECONNREFUSED' }),
  });
}

describe('a request to an API that is not listening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('is a busy error with a wait, with or without a session', async () => {
    vi.stubEnv('REKEY_URL', 'http://api.internal:3030');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(refused()));
    for (const call of [
      () => publicGet('/api/v1/tenant/support-portal/resolve?slug=acme'),
      () => publicPost('/api/v1/tenant/auth/sign-in', {}),
      () => api({ method: 'POST', path: '/api/v1/tenant/applications/app_1/support/notes', body: {} }),
    ]) {
      const err: unknown = await call().catch((e: unknown) => e);
      expect(isApiBusy(err)).toBe(true);
      expect((err as { digest?: string }).digest).toMatch(/^SUPPORT_API_BUSY;503;\d+$/);
    }
  });

  it('is not one when the connection was made and then lost', async () => {
    vi.stubEnv('REKEY_URL', 'http://api.internal:3030');
    const reset = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(reset));
    const err: unknown = await publicPost('/api/v1/tenant/auth/sign-in', {}).catch((e: unknown) => e);
    expect(isApiBusy(err)).toBe(false);
    expect(err).toBe(reset);
  });
});
