import { afterEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { firstPublicOrigin, isPublicHttpUrl, linkOrigin } from '../src/lib/public-api-origin.js';

describe('firstPublicOrigin (#578)', () => {
  it('skips an in-cluster service name', () => {
    expect(firstPublicOrigin([undefined, 'http://api:3030'])).toBeNull();
    expect(isPublicHttpUrl('http://api:3030')).toBe(false);
  });

  it('prefers the public webhook base over API_URL, without a trailing slash', () => {
    expect(firstPublicOrigin(['https://api.example.com/', 'http://api:3030'])).toBe(
      'https://api.example.com',
    );
  });

  it('falls back to a public API_URL, and accepts loopback for local development', () => {
    expect(firstPublicOrigin([undefined, 'https://api.example.com'])).toBe('https://api.example.com');
    expect(firstPublicOrigin([undefined, 'http://localhost:3030'])).toBe('http://localhost:3030');
  });

  it('rejects non-http schemes', () => {
    expect(isPublicHttpUrl('ftp://files.example.com')).toBe(false);
  });
});


describe('linkOrigin', () => {
  const settings = env as { API_URL: string; PUBLIC_WEBHOOK_BASE_URL?: string | undefined };
  const saved = { ...settings };
  afterEach(() => Object.assign(settings, { API_URL: saved.API_URL, PUBLIC_WEBHOOK_BASE_URL: saved.PUBLIC_WEBHOOK_BASE_URL }));

  it('uses the public https address, and the address called when only an internal one is configured', () => {
    const request = { protocol: 'http', host: '192.168.1.5:3030' };
    settings.PUBLIC_WEBHOOK_BASE_URL = undefined;
    for (const internal of ['http://localhost:3030', 'http://api:3030', 'http://10.0.0.5:3030', 'http://rekey-api.internal:3030']) {
      settings.API_URL = internal;
      expect(linkOrigin(request), internal).toBe('http://192.168.1.5:3030');
    }
    settings.API_URL = 'https://api.example.com/';
    expect(linkOrigin(request)).toBe('https://api.example.com');
  });
});
