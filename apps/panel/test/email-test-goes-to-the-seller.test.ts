/**
 * "Save and send me a test" and "Send me a test" on Email sending: the
 * recipient is always the signed-in seller, and a provider's refusal reaches
 * the page instead of a success banner.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ method: string; path: string; body?: unknown }> = [];
let answer: unknown;

vi.mock('@/lib/api', () => {
  class PanelApiError extends Error {
    code: string;
    constructor(e: { code: string; message: string }) {
      super(e.message);
      this.code = e.code;
    }
  }
  return {
    PanelApiError,
    errorQuery: async (err: { code: string; message: string }, extra?: Record<string, string>) =>
      new URLSearchParams({ error: err.code, detail: err.message, ...extra }).toString(),
    getMe: async () => ({ user: { email: 'seller@example.com' } }),
    api: async (call: { method: string; path: string }) => {
      calls.push(call);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
});
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { sendTestEmail } = await import('@/app/(authed)/applications/[id]/email/test-email');
const { PanelApiError } = await import('@/lib/api');

async function landing(justSaved: boolean): Promise<URL> {
  const err = await sendTestEmail('app_1', justSaved).then(
    () => new Error('no redirect'),
    (e: Error) => e,
  );
  return new URL(err.message.replace('REDIRECT ', ''), 'https://panel.test');
}

describe('sendTestEmail', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('mails the signed-in seller and reports it sent', async () => {
    answer = { kind: 'sent' };
    const to = await landing(true);
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/v1/tenant/applications/app_1/email-templates/welcome/test-send',
        body: { to: 'seller@example.com' },
      },
    ]);
    expect(Object.fromEntries(to.searchParams)).toEqual({ test: 'sent', saved: '1' });
  });

  it("shows the provider's words when it refuses, still saying the settings were saved", async () => {
    answer = { kind: 'error', message: 'The acme.test domain is not verified' };
    const { searchParams } = await landing(true);
    expect(searchParams.get('error')).toBe('EMAIL_TEST_FAILED');
    expect(searchParams.get('detail')).toContain('The acme.test domain is not verified');
    expect(searchParams.get('saved')).toBe('1');
    expect(searchParams.has('test')).toBe(false);
  });

  it('reports a product that cannot send at all, and a refusal from the API', async () => {
    answer = { kind: 'no_transport' };
    expect((await landing(false)).searchParams.get('error')).toBe('EMAIL_TEST_NO_TRANSPORT');
    answer = new PanelApiError({ code: 'EMAIL_NOT_VERIFIED', message: 'x' } as never);
    const refused = (await landing(false)).searchParams;
    expect(refused.get('error')).toBe('EMAIL_NOT_VERIFIED');
    expect(refused.has('saved')).toBe(false);
  });
});
