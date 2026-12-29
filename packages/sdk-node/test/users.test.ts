/** `rekey.users`: the secret-key list and the writes on one user. */

import { describe, expect, it, vi } from 'vitest';
import { Rekey } from '../src/index.js';

const USER = 'https://api.test/api/v1/users/eu%201';

async function sent(run: (rekey: Rekey) => Promise<unknown>): Promise<{ url: string; method: string; body: unknown; result: unknown }> {
  const fetchImpl = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ success: true, data: { answered: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  const result = await run(new Rekey({ apiUrl: 'https://api.test', secretKey: 'rp_test_x', fetch: fetchImpl }));
  const [url, init] = fetchImpl.mock.calls[0]! as [string, RequestInit];
  return { url, method: init.method!, body: init.body === undefined ? undefined : JSON.parse(init.body as string), result };
}

describe('users', () => {
  it.each([
    ['list with no filter', (r: Rekey) => r.users.list(), 'GET', 'https://api.test/api/v1/users', undefined],
    [
      'list with every filter',
      (r: Rekey) => r.users.list({ emailContains: 'a+b@', banned: false, limit: 10, offset: 0 }),
      'GET',
      'https://api.test/api/v1/users?emailContains=a%2Bb%40&banned=false&limit=10&offset=0',
      undefined,
    ],
    ['update', (r: Rekey) => r.users.update('eu 1', { role: 'x', metadata: null }), 'PATCH', USER, { role: 'x', metadata: null }],
    ['ban', (r: Rekey) => r.users.ban('eu 1', { reason: 'fraud' }), 'POST', `${USER}/ban`, { reason: 'fraud' }],
    ['unban', (r: Rekey) => r.users.unban('eu 1'), 'POST', `${USER}/unban`, undefined],
    ['revokeSessions', (r: Rekey) => r.users.revokeSessions('eu 1'), 'POST', `${USER}/sessions/revoke`, undefined],
    ['delete', (r: Rekey) => r.users.delete('eu 1'), 'DELETE', USER, undefined],
    ['delete as an erasure', (r: Rekey) => r.users.delete('eu 1', { erasure: true }), 'DELETE', `${USER}?erasure=true`, undefined],
  ] as const)('%s', async (_name, run, method, url, body) => {
    expect(await sent(run)).toEqual({ url, method, body, result: { answered: true } });
  });
});
