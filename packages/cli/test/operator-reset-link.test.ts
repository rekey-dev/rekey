/** `rekey operators reset-link` prints a link for a server that cannot send email. */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_KEY, runCli, startStubServer, type StubServer } from './helpers.js';

const ROUTE = 'POST /api/v1/admin/operators/reset-link';
const LINK = {
  url: 'https://panel.example.com/reset-password?token=abc',
  expiresAt: '2026-10-01T10:00:00.000Z',
  warning: null as string | null,
};

describe('rekey operators reset-link', () => {
  let stub: StubServer;
  beforeAll(async () => {
    stub = await startStubServer();
  });
  afterAll(() => stub.close());
  afterEach(() => stub.reset());

  const run = (...args: string[]) =>
    runCli(['operators', 'reset-link', ...args], { REKEY_URL: stub.url, SUPER_ADMIN_KEY: ADMIN_KEY });

  it('sends the email with the super-admin key and prints the link', async () => {
    stub.ok(ROUTE, LINK, 201);
    const result = await run('--email', 'ops@example.com');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(LINK.url);
    expect(result.stdout).toContain(LINK.expiresAt);
    expect(stub.requests).toEqual([
      { key: ROUTE, body: { email: 'ops@example.com' }, auth: `Bearer ${ADMIN_KEY}` },
    ]);
  });

  it('prints the warning, and the whole document with --json', async () => {
    stub.ok(ROUTE, { ...LINK, warning: 'Keys are revoked.' }, 201);
    expect((await run('--email', 'ops@example.com')).stdout).toContain('Keys are revoked.');
    const json = JSON.parse((await run('--email', 'ops@example.com', '--json')).stdout) as unknown;
    expect(JSON.stringify(json)).toContain(LINK.url);
  });

  it('exits non-zero with the reason for an unknown address', async () => {
    stub.error(ROUTE, 404, { code: 'TENANT_USER_NOT_FOUND', message: 'No operator account has that email address.' });
    const result = await run('--email', 'nobody@example.com');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('TENANT_USER_NOT_FOUND');
    expect(result.stdout).toBe('');
  });
});
