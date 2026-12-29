/**
 * The request each account, session, two-factor, passkey and organization
 * method of `RekeyBrowserClient` sends: method, path, body, and which of the
 * two browser credentials go with it.
 */

import { describe, expect, it, vi } from 'vitest';
import { RekeyBrowserClient } from '../src/client.js';

const TOKEN = 'jwt.user.token';
const ORG = '/api/v1/users/me/organizations';

type Call = (client: RekeyBrowserClient) => Promise<unknown>;
type Case = [name: string, call: Call, method: string, path: string, body?: unknown];

async function send(call: Call): Promise<{ url: string; init: RequestInit; result: unknown }> {
  const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: { from: 'api' } })));
  const client = new RekeyBrowserClient({
    apiUrl: 'https://api.example.com',
    publishableKey: 'rp_pub_demo',
    fetch: fetchSpy,
  });
  const result = await call(client);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
  return { url, init, result };
}

const SIGNED_OUT: Case[] = [
  [
    'requestPasswordReset',
    (c) => c.requestPasswordReset({ email: 'a@b.co', resetUrl: 'https://x.co/r?t={token}' }),
    'POST',
    '/api/v1/auth/forgot-password',
    { email: 'a@b.co', resetUrl: 'https://x.co/r?t={token}' },
  ],
  [
    'resetPassword',
    (c) => c.resetPassword({ token: 't', newPassword: 'n' }),
    'POST',
    '/api/v1/auth/reset-password',
    { token: 't', newPassword: 'n' },
  ],
  [
    'startEmailCode',
    (c) => c.startEmailCode({ email: 'a@b.co' }),
    'POST',
    '/api/v1/auth/email-code/start',
    { email: 'a@b.co' },
  ],
  [
    'verifyEmailCode',
    (c) => c.verifyEmailCode({ email: 'a@b.co', code: '048213' }),
    'POST',
    '/api/v1/auth/email-code/verify',
    { email: 'a@b.co', code: '048213' },
  ],
  ['verifyEmail', (c) => c.verifyEmail({ token: 't' }), 'POST', '/api/v1/auth/verify-email', { token: 't' }],
  [
    'resendVerificationEmail',
    (c) => c.resendVerificationEmail({ email: 'a@b.co' }),
    'POST',
    '/api/v1/auth/resend-verification',
    { email: 'a@b.co' },
  ],
  [
    'confirmEmailChange with a password',
    (c) => c.confirmEmailChange({ token: 't', password: 'p' }, null),
    'POST',
    '/api/v1/auth/email-change/confirm',
    { token: 't', password: 'p' },
  ],
];

const SIGNED_IN: Case[] = [
  [
    'confirmEmailChange with a session',
    (c) => c.confirmEmailChange({ token: 't' }, TOKEN),
    'POST',
    '/api/v1/auth/email-change/confirm',
    { token: 't' },
  ],
  [
    'changePassword',
    (c) => c.changePassword(TOKEN, { currentPassword: 'o', newPassword: 'n' }),
    'POST',
    '/api/v1/auth/change-password',
    { currentPassword: 'o', newPassword: 'n' },
  ],
  ['sendVerificationEmail', (c) => c.sendVerificationEmail(TOKEN), 'POST', '/api/v1/auth/send-verification', {}],
  ['listSessions', (c) => c.listSessions(TOKEN, { limit: 5, offset: 10 }), 'GET', '/api/v1/auth/sessions?limit=5&offset=10'],
  ['revokeSession', (c) => c.revokeSession(TOKEN, 's/1'), 'DELETE', '/api/v1/auth/sessions/s%2F1'],
  ['signOutEverywhere', (c) => c.signOutEverywhere(TOKEN), 'POST', '/api/v1/auth/sign-out-everywhere'],
  ['mfaStatus', (c) => c.mfaStatus(TOKEN), 'GET', '/api/v1/auth/mfa/status'],
  ['mfaSetup', (c) => c.mfaSetup(TOKEN), 'POST', '/api/v1/auth/mfa/setup', {}],
  ['mfaSetup again', (c) => c.mfaSetup(TOKEN, { code: '123456' }), 'POST', '/api/v1/auth/mfa/setup', { code: '123456' }],
  ['confirmMfaSetup', (c) => c.confirmMfaSetup(TOKEN, '123456'), 'POST', '/api/v1/auth/mfa/setup-confirm', { code: '123456' }],
  ['mfaChallenge', (c) => c.mfaChallenge(TOKEN, '123456'), 'POST', '/api/v1/auth/mfa/challenge', { code: '123456' }],
  ['disableMfa', (c) => c.disableMfa(TOKEN, '123456'), 'POST', '/api/v1/auth/mfa/disable', { code: '123456' }],
  [
    'startPasskeyRegistration',
    (c) => c.startPasskeyRegistration(TOKEN, { password: 'p' }),
    'POST',
    '/api/v1/auth/passkey/register/start',
    { password: 'p' },
  ],
  [
    'verifyPasskeyRegistration',
    (c) => c.verifyPasskeyRegistration(TOKEN, { response: { id: 'x' }, expectedChallenge: 'c', deviceName: 'd' }),
    'POST',
    '/api/v1/auth/passkey/register/complete',
    { response: { id: 'x' }, expectedChallenge: 'c', deviceName: 'd' },
  ],
  ['listPasskeys', (c) => c.listPasskeys(TOKEN), 'GET', '/api/v1/auth/passkeys'],
  ['deletePasskey', (c) => c.deletePasskey(TOKEN, 'pk_1'), 'DELETE', '/api/v1/auth/passkeys/pk_1'],
  [
    'createOrganization',
    (c) => c.createOrganization(TOKEN, { name: 'Acme', slug: 'acme' }),
    'POST',
    `${ORG}/`,
    { name: 'Acme', slug: 'acme' },
  ],
  ['getOrganization', (c) => c.getOrganization(TOKEN, 'o/1'), 'GET', `${ORG}/o%2F1`],
  ['updateOrganization', (c) => c.updateOrganization(TOKEN, 'o1', { name: 'B' }), 'PATCH', `${ORG}/o1`, { name: 'B' }],
  ['listOrganizationRoles', (c) => c.listOrganizationRoles(TOKEN), 'GET', `${ORG}/roles`],
  ['listOrganizationMembers', (c) => c.listOrganizationMembers(TOKEN, 'o1', { limit: 2 }), 'GET', `${ORG}/o1/members?limit=2`],
  [
    'inviteOrganizationMember',
    (c) => c.inviteOrganizationMember(TOKEN, 'o1', { email: 'a@b.co', role: 'ADMIN' }),
    'POST',
    `${ORG}/o1/invitations`,
    { email: 'a@b.co', role: 'ADMIN' },
  ],
  ['revokeOrganizationInvitation', (c) => c.revokeOrganizationInvitation(TOKEN, 'o1', 'i1'), 'POST', `${ORG}/o1/invitations/i1/revoke`],
  [
    'acceptOrganizationInvitation',
    (c) => c.acceptOrganizationInvitation(TOKEN, { token: 't' }),
    'POST',
    '/api/v1/auth/organizations/accept-invitation',
    { token: 't' },
  ],
  [
    'setOrganizationMemberRole',
    (c) => c.setOrganizationMemberRole(TOKEN, 'o1', 'eu_2', { role: 'ADMIN' }),
    'PATCH',
    `${ORG}/o1/members/eu_2`,
    { role: 'ADMIN' },
  ],
  ['removeOrganizationMember', (c) => c.removeOrganizationMember(TOKEN, 'o1', 'eu_2'), 'DELETE', `${ORG}/o1/members/eu_2`],
  ['leaveOrganization', (c) => c.leaveOrganization(TOKEN, 'o1'), 'POST', `${ORG}/o1/leave`],
];

describe.each([
  ['signed-out call', undefined, SIGNED_OUT],
  ['signed-in call', TOKEN, SIGNED_IN],
] as const)('%s', (_kind, userToken, cases) => {
  it.each(cases)('%s sends its request with the right credentials', async (_name, call, method, path, body) => {
    const { url, init, result } = await send(call);
    expect(url).toBe(`https://api.example.com${path}`);
    expect(init.method).toBe(method);
    expect(init.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer rp_pub_demo');
    expect(headers['X-Rekey-User-Token']).toBe(userToken);
    expect(result).toEqual({ from: 'api' });
  });
});
