/**
 * `rekey.auth` emailed sign-in codes against a fake API: the requests it makes
 * and what it hands back.
 */

import { expect, it, vi } from 'vitest';
import { Rekey, RekeyError } from '../src/index.js';

function answering(status: number, body: unknown): { rekey: Rekey; spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  return {
    rekey: new Rekey({ apiUrl: 'https://api.example.com', secretKey: 'rp_live_token', fetch: spy as unknown as typeof fetch }),
    spy,
  };
}

const requestOf = (spy: ReturnType<typeof vi.fn>): { url: string; body: unknown } => {
  const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
  return { url, body: JSON.parse(init.body as string) };
};

it('asks for a code to be emailed', async () => {
  const { rekey, spy } = answering(200, { success: true, data: { emailSent: true, expiresInSeconds: 600 } });
  expect(await rekey.auth.startEmailCode({ email: 'a@example.com' })).toEqual({ emailSent: true, expiresInSeconds: 600 });
  expect(requestOf(spy)).toEqual({
    url: 'https://api.example.com/api/v1/auth/email-code/start',
    body: { email: 'a@example.com' },
  });
});

it('exchanges the code, with the device, for a sign-in outcome', async () => {
  const { rekey, spy } = answering(200, { success: true, data: { mfaRequired: true, mfaChallengeToken: 't' } });
  const input = { email: 'a@example.com', code: '012345', device: { fingerprint: 'machine-1' } };
  expect(await rekey.auth.verifyEmailCode(input)).toEqual({ mfaRequired: true, mfaChallengeToken: 't' });
  expect(requestOf(spy)).toEqual({ url: 'https://api.example.com/api/v1/auth/email-code/verify', body: input });
});

it('throws the refusal of a wrong code', async () => {
  const { rekey } = answering(401, { success: false, error: { code: 'SIGN_IN_CODE_INVALID', message: 'no' } });
  const refused = rekey.auth.verifyEmailCode({ email: 'a@example.com', code: '000000' });
  await expect(refused).rejects.toBeInstanceOf(RekeyError);
  await expect(refused).rejects.toMatchObject({ code: 'SIGN_IN_CODE_INVALID', statusCode: 401 });
});
