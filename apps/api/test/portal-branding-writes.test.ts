/**
 * The portal logo and accent colour an operator saves must be safe to render
 * and readable, or the write is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

describe('portal branding writes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  /** A fresh workspace each time: the suite setup empties the tables before every test. */
  async function save(branding: Record<string, unknown>) {
    const operator = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: 'op-branding@example.com', password: 'pw-one-two-three', workspaceName: 'WS branding' },
      })
      .then((r) => r.json().data.accessToken as string);
    const applicationId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${operator}` },
        payload: { name: 'Branded', slug: 'branded', enableBilling: true },
      })
      .then((r) => r.json().data.id as string);
    const patch = (body: Record<string, unknown>) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenant/applications/${applicationId}/portal`,
        headers: { authorization: `Bearer ${operator}` },
        payload: { branding: body },
      });
    const res = await patch(branding);
    return Object.assign(res, { again: patch, applicationId });
  }

  it('stores an https raster logo and a readable six-digit accent, and clears them with empty strings', async () => {
    const res = await save({ logoUrl: 'https://cdn.example.com/logo.png', primaryColor: '#0f766e', tagline: 'Hi' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.portalBranding).toMatchObject({ logoUrl: 'https://cdn.example.com/logo.png', primaryColor: '#0f766e' });
    expect((await res.again({ logoUrl: '', primaryColor: '' })).statusCode).toBe(200);
  });

  it.each([
    ['http://cdn.example.com/logo.png', 'https'],
    ['javascript:alert(1)', 'https'],
    ['https://cdn.example.com/logo.svg', 'svg'],
  ])('refuses the logo %s', async (logoUrl, reason) => {
    const res = await save({ logoUrl });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 'PORTAL_LOGO_URL_INVALID', details: { reason } });
  });

  it('saves another field while a logo and accent stored before these rules are sent back unchanged', async () => {
    const res = await save({ tagline: 'Old' });
    const { applicationId } = res;
    const legacy = { logoUrl: 'http://cdn.example.com/logo.svg', primaryColor: 'teal' };
    await prisma.application.update({ where: { id: applicationId }, data: { portalBranding: { ...legacy, tagline: 'Old' } } });

    const unrelated = await res.again({ ...legacy, tagline: 'New' });
    expect(unrelated.statusCode, unrelated.body).toBe(200);
    expect(unrelated.json().data.portalBranding).toMatchObject({ ...legacy, tagline: 'New' });

    const changedLogo = await res.again({ ...legacy, logoUrl: 'http://cdn.example.com/other.png' });
    expect(changedLogo.json().error).toMatchObject({ code: 'PORTAL_LOGO_URL_INVALID' });
    const changedAccent = await res.again({ ...legacy, primaryColor: 'navy' });
    expect(changedAccent.json().error).toMatchObject({ code: 'PORTAL_ACCENT_COLOR_INVALID' });
    expect((await res.again({ logoUrl: '', primaryColor: '' })).statusCode).toBe(200);
  });

  it.each([
    ['#fde047', 'contrast'],
    ['#0f7', 'format'],
    ['red;display:none', 'format'],
  ])('refuses the accent %s', async (primaryColor, reason) => {
    const res = await save({ primaryColor });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 'PORTAL_ACCENT_COLOR_INVALID', details: { reason } });
  });
});
