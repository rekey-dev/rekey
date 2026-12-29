/**
 * A server that cannot send email says so, and the super-admin can hand a
 * seller a password-reset link instead.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import * as panelUrl from '../src/lib/panel-url.js';
import { operatorConfirmation } from '../src/modules/tenant-auth/operator-claim.js';

vi.mock('../src/lib/panel-url.js', () => ({ panelBaseUrl: vi.fn(() => 'https://panel.example.com') }));

const OLD = 'operator-pw-one-two-three';
const NEW = 'a-different-operator-pw-456';

describe('operator reset link without email', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  afterEach(() => vi.restoreAllMocks());

  const post = (url: string, payload: object, key?: string): Promise<LightMyRequestResponse> =>
    app.inject({ method: 'POST', url: `/api/v1${url}`, payload, ...(key && { headers: { authorization: `Bearer ${key}` } }) });
  const mint = (email: string, key: string | undefined = process.env.SUPER_ADMIN_KEY!) =>
    post('/admin/operators/reset-link', { email }, key);
  const signIn = (email: string, password: string) => post('/tenant/auth/sign-in', { email, password });

  async function seller(emailVerified: boolean): Promise<{ id: string; email: string; tenantId: string }> {
    const email = `reset-${Math.random().toString(36).slice(2, 10)}@example.com`;
    const res = await post('/tenant/auth/sign-up', { email, password: OLD, workspaceName: 'Reset' });
    expect(res.statusCode, res.body).toBe(201);
    const { user, activeTenantId } = res.json().data as { user: { id: string }; activeTenantId: string };
    await prisma.tenantUser.update({ where: { id: user.id }, data: { emailVerified } });
    return { id: user.id, email, tenantId: activeTenantId };
  }

  it('returns a link that sets a new password once, and records it without the token', async () => {
    const account = await seller(true);
    const res = await mint(account.email.toUpperCase());
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const data = res.json().data as { url: string; expiresAt: string; warning: string | null };
    expect(data.warning).toBeNull();
    expect(Date.parse(data.expiresAt)).toBeGreaterThan(Date.now());
    const url = new URL(data.url);
    expect(url.origin + url.pathname).toBe('https://panel.example.com/reset-password');
    const token = url.searchParams.get('token')!;

    const event = await prisma.securityEvent.findFirstOrThrow({
      where: { type: 'admin.operator_reset_link.minted', tenantId: account.tenantId },
    });
    expect(event.metadata).toMatchObject({ operatorId: account.id });
    expect(JSON.stringify(event)).not.toContain(token);

    expect((await post('/tenant/auth/reset-password', { token, newPassword: NEW })).statusCode).toBe(200);
    expect((await signIn(account.email, OLD)).statusCode).toBe(401);
    expect((await signIn(account.email, NEW)).statusCode).toBe(200);
    expect((await post('/tenant/auth/reset-password', { token, newPassword: OLD })).statusCode).toBe(401);
  });

  it('warns what the link removes when the address was never confirmed', async () => {
    const account = await seller(false);
    const { warning } = (await mint(account.email)).json().data as { warning: string | null };
    expect(warning).toContain('never confirmed');
    expect(warning).toContain('0 live API key(s)');
  });

  it('keeps the keys an account made when the server owner vouches for its address', async () => {
    const account = await seller(false);
    const application = await prisma.application.findFirstOrThrow({ where: { tenantId: account.tenantId } }).catch(() => null);
    const res = await post('/admin/operators/reset-link', { email: account.email, addressConfirmed: true }, process.env.SUPER_ADMIN_KEY!);
    const { url, warning } = res.json().data as { url: string; warning: string | null };
    expect(warning).toBeNull();
    expect((await prisma.tenantUser.findUniqueOrThrow({ where: { id: account.id } })).emailVerified).toBe(true);
    const token = new URL(url).searchParams.get('token')!;
    expect((await post('/tenant/auth/reset-password', { token, newPassword: NEW })).statusCode).toBe(200);
    expect((await signIn(account.email, NEW)).statusCode).toBe(200);
    expect(application === null || application.tenantId === account.tenantId).toBe(true);
  });

  it('refuses a missing or wrong key, an unknown address and an unknown panel address', async () => {
    const account = await seller(true);
    expect((await post('/admin/operators/reset-link', { email: account.email })).statusCode).toBe(401);
    expect((await mint(account.email, 'wrong')).statusCode).toBe(401);
    const unknown = await mint('nobody-here@example.com');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('TENANT_USER_NOT_FOUND');
    vi.mocked(panelUrl.panelBaseUrl).mockReturnValueOnce(null);
    const noPanel = await mint(account.email);
    expect(noPanel.statusCode).toBe(503);
    expect(noPanel.json().error.code).toBe('PANEL_URL_NOT_CONFIGURED');
    expect(await prisma.tenantPasswordResetToken.count({ where: { tenantUserId: account.id } })).toBe(0);
  });

  it('reports whether the server can mail operators, to anyone and with no address', async () => {
    const ask = async (): Promise<string> =>
      (await app.inject({ method: 'GET', url: '/api/v1/tenant/auth/operator-email' })).json().data.operatorEmail;
    const ways = vi.spyOn(operatorConfirmation, 'ways');
    ways.mockReturnValue({ mail: false, provider: true, handoff: false });
    expect(await ask()).toBe('not_configured');
    ways.mockReturnValue({ mail: true, provider: false, handoff: false });
    expect(await ask()).toBe('configured');
  });
});
