/** `rekey licenses …`, through the compiled binary against the stub server. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OPERATOR_TOKEN, paged, runCli, startStubServer, valid, type StubServer } from './helpers.js';

const APP = '/api/v1/tenant/applications/app_1';
const AUTH = `Bearer ${OPERATOR_TOKEN}`;

function license(over: Record<string, unknown> = {}) {
  return valid('LicenseDtoSchema', {
    id: 'lic_1',
    applicationId: 'app_1',
    endUserId: 'eu_1',
    planId: null as string | null,
    kind: 'PERPETUAL',
    status: 'ACTIVE',
    keyPrefix: 'rl_lic_abcdef',
    expiresAt: null as string | null,
    seatsAllowed: null as number | null,
    metadata: null,
    batchId: null as string | null,
    batchLabel: null as string | null,
    createdAt: '2026-10-02T10:00:00.000Z',
    updatedAt: '2026-10-02T10:00:00.000Z',
    revokedAt: null as string | null,
    ...over,
  });
}

describe('rekey licenses', () => {
  let stub: StubServer;
  let env: Record<string, string>;

  beforeAll(async () => {
    stub = await startStubServer();
    env = { REKEY_URL: stub.url, REKEY_OPERATOR_TOKEN: OPERATOR_TOKEN };
  });

  afterAll(async () => {
    await stub.close();
  });

  it('issue needs an operator token that may write', async () => {
    stub.reset();
    const r = await runCli(['licenses', 'issue', '--app', 'app_1', '--customer', 'eu_1', '--json'], { REKEY_URL: stub.url });
    expect(r.code).toBe(1);
    const { error } = JSON.parse(r.stderr) as { error: { code: string; fix: string } };
    expect(error.code).toBe('CLI_OPERATOR_TOKEN_MISSING');
    expect(error.fix).toContain('applications:write');
    expect(stub.requests).toEqual([]);
  });

  it('issue prints the one key', async () => {
    stub.reset();
    stub.ok(`POST ${APP}/licenses`, { license: license({ kind: 'SEATS', seatsAllowed: 2 }), rawKey: 'rl_lic_the_whole_key' });
    const r = await runCli(['licenses', 'issue', '--app', 'app_1', '--customer', 'eu_1', '--kind', 'SEATS', '--seats', '2'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests).toEqual([
      { key: `POST ${APP}/licenses`, body: { endUserId: 'eu_1', kind: 'SEATS', seatsAllowed: 2 }, auth: AUTH },
    ]);
    expect(r.stdout).toContain('lic_1  rl_lic_the_whole_key\n');
  });

  it('issue --count makes one batch, and --csv prints only id,key lines', async () => {
    stub.reset();
    stub.ok(`POST ${APP}/licenses/batch`, {
      batchId: 'lb_1',
      licenses: [
        { license: license({ id: 'lic_a', batchId: 'lb_1' }), rawKey: 'rl_lic_key_a' },
        { license: license({ id: 'lic_b', batchId: 'lb_1' }), rawKey: 'rl_lic_key_b' },
      ],
    });
    const r = await runCli(
      ['licenses', 'issue', '--app', 'app_1', '--customer', 'eu_1', '--count', '2', '--label', 'Order 1001', '--csv'],
      env,
    );
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests).toEqual([
      { key: `POST ${APP}/licenses/batch`, body: { endUserId: 'eu_1', kind: 'PERPETUAL', count: 2, label: 'Order 1001' }, auth: AUTH },
    ]);
    expect(r.stdout).toBe('lic_a,rl_lic_key_a\nlic_b,rl_lic_key_b\n');
  });

  it('list filters by batch and never shows a whole key', async () => {
    stub.reset();
    stub.ok(`GET ${APP}/licenses?batchId=lb_1`, paged([license({ batchId: 'lb_1' })]));
    const r = await runCli(['licenses', 'list', '--app', 'app_1', '--batch', 'lb_1'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('lic_1  rl_lic_abcdef…  PERPETUAL  ACTIVE  batch lb_1\n');
  });

  it('revoke takes one licence or one batch, not both and not neither', async () => {
    stub.reset();
    stub.ok(`POST ${APP}/licenses/batch/lb_1/revoke`, { revoked: 2, total: 2 });
    const batch = await runCli(['licenses', 'revoke', '--app', 'app_1', '--batch', 'lb_1'], env);
    expect(batch.code, batch.stderr).toBe(0);
    expect(batch.stdout).toBe('Revoked 2 of 2 licences in the batch.\n');

    stub.reset();
    const neither = await runCli(['licenses', 'revoke', '--app', 'app_1', '--json'], env);
    expect(neither.code).toBe(1);
    expect((JSON.parse(neither.stderr) as { error: { code: string } }).error.code).toBe('CLI_INVALID_OPTION');
    expect(stub.requests).toEqual([]);
  });

  it('update sends the new end date and seats, and "never" removes the end date', async () => {
    stub.reset();
    stub.ok(`PATCH ${APP}/licenses/lic_1`, license({ seatsAllowed: 5, kind: 'SEATS' }));
    const r = await runCli(['licenses', 'update', 'lic_1', '--app', 'app_1', '--expires', 'never', '--seats', '5'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests[0]?.body).toEqual({ expiresAt: null, seatsAllowed: 5 });

    stub.reset();
    stub.ok(`PATCH ${APP}/licenses/lic_1`, license());
    const updates = await runCli(['licenses', 'update', 'lic_1', '--app', 'app_1', '--updates-until', '2027-06-30T23:59:59Z'], env);
    expect(updates.code, updates.stderr).toBe(0);
    expect(stub.requests[0]?.body).toEqual({ updatesUntil: '2027-06-30T23:59:59.000Z' });

    stub.reset();
    const nothing = await runCli(['licenses', 'update', 'lic_1', '--app', 'app_1', '--json'], env);
    expect(nothing.code).toBe(1);
    expect(stub.requests).toEqual([]);
  });
});
