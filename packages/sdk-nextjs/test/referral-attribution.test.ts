/**
 * `attributeReferral`: sends the `rekey_ref` token for the new user with the
 * secret key, and deletes the cookie once the API has answered about it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const jar = new Map<string, string>();
const attribute = vi.fn();

class FakeRekeyError extends Error {
  constructor(readonly args: { code: string; statusCode: number }) {
    super(args.code);
  }
  get statusCode(): number {
    return this.args.statusCode;
  }
}

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    delete: (name: string) => jar.delete(name),
  }),
  headers: async () => new Headers(),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@rekey.dev/node', () => ({
  Rekey: class {
    referrals = { attribute };
  },
  RekeyError: FakeRekeyError,
}));

const { attributeReferral } = await import('../src/server.js');

beforeEach(() => {
  jar.clear();
  attribute.mockReset();
  process.env.REKEY_SECRET = 'rp_test_x';
  process.env.REKEY_URL = 'https://api.test.invalid';
});

describe('attributeReferral', () => {
  it('sends the kept token for the user and deletes the cookie', async () => {
    jar.set('rekey_ref', 'tok.1');
    attribute.mockResolvedValue({ attributed: true });
    expect(await attributeReferral('eu_1')).toEqual({ attributed: true });
    expect(attribute).toHaveBeenCalledWith({ endUserId: 'eu_1', token: 'tok.1' });
    expect(jar.has('rekey_ref')).toBe(false);
  });

  it('sends nothing without the cookie', async () => {
    expect(await attributeReferral('eu_1')).toBeNull();
    expect(attribute).not.toHaveBeenCalled();
  });

  it('deletes a token the API refuses, and keeps it when the API could not answer', async () => {
    jar.set('rekey_ref', 'tok.2');
    attribute.mockRejectedValueOnce(new FakeRekeyError({ code: 'SERVICE_UNAVAILABLE', statusCode: 503 }));
    await expect(attributeReferral('eu_1')).rejects.toThrow('SERVICE_UNAVAILABLE');
    expect(jar.get('rekey_ref')).toBe('tok.2');

    attribute.mockRejectedValueOnce(new FakeRekeyError({ code: 'REFERRAL_TOKEN_INVALID', statusCode: 400 }));
    expect(await attributeReferral('eu_1')).toEqual({ attributed: false });
    expect(jar.has('rekey_ref')).toBe(false);
  });
});
