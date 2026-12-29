/**
 * A development server accepts a webhook endpoint on the developer's own
 * machine. Production, and every other private address, stay refused.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { isWebhookUrlSafe } from '../src/lib/webhook-signing.js';
import { assertSafeUrlResolved } from '../src/lib/ssrf-guard.js';

const original = process.env.NODE_ENV;
const run = (mode: string): void => {
  process.env.NODE_ENV = mode;
};

describe('a webhook endpoint on localhost', () => {
  afterEach(() => {
    process.env.NODE_ENV = original;
  });

  it.each(['http://localhost:4100/hooks', 'http://127.0.0.1:4100/hooks', 'http://[::1]:4100/hooks', 'http://app.localhost/hooks'])(
    'is accepted and delivered to on a development server: %s',
    async (url) => {
      run('development');
      expect(isWebhookUrlSafe(url)).toEqual({ ok: true });
      await expect(assertSafeUrlResolved(url, { allowPrivate: false })).resolves.toEqual([]);
    },
  );

  it.each(['production', 'test'])('is refused when the server runs as %s', async (mode) => {
    run(mode);
    expect(isWebhookUrlSafe('http://localhost:4100/hooks').ok).toBe(false);
    await expect(assertSafeUrlResolved('https://localhost:4100/hooks', { allowPrivate: false })).rejects.toThrow();
  });

  it.each(['http://10.0.0.5/hooks', 'http://192.168.1.20/hooks', 'http://169.254.169.254/latest/meta-data'])(
    'does not open the private network on a development server: %s',
    async (url) => {
      run('development');
      expect(isWebhookUrlSafe(url).ok).toBe(false);
      await expect(assertSafeUrlResolved(url, { allowPrivate: false })).rejects.toThrow();
    },
  );
});
