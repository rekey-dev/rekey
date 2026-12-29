/** "Forgot password" does not claim a link was sent by a server that cannot send one. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const publicGet = vi.fn();
vi.mock('@/lib/api', () => ({
  publicGet: async (path: string) => publicGet(path) as unknown,
  publicPost: vi.fn(),
  errorQuery: vi.fn(),
  PanelApiError: class extends Error {},
}));
vi.mock('@/components/AuthCard', () => ({
  AuthCard: ({ children }: { children: unknown }) => createElement('main', null, children as never),
}));
vi.mock('@/components/SubmitButton', () => ({
  SubmitButton: ({ children }: { children: unknown }) => createElement('button', null, children as never),
}));
vi.mock('@/components/Link', () => ({
  default: ({ href, children }: { href: string; children: unknown }) => createElement('a', { href }, children as never),
}));

const { default: ForgotPasswordPage } = await import('@/app/forgot-password/page');
const render = async (query: Record<string, string> = {}): Promise<string> =>
  renderToStaticMarkup(await ForgotPasswordPage({ searchParams: Promise.resolve(query) }));

describe('forgot password', () => {
  beforeEach(() => {
    publicGet.mockReset();
  });

  it('says the server cannot send email, and what to do, in place of the form', async () => {
    publicGet.mockResolvedValue({ operatorEmail: 'not_configured' });
    const html = await render({ sent: '1' });
    expect(html).toContain('This server cannot send email');
    expect(html).toContain('operators reset-link --email');
    expect(html).toContain('SMTP_DEFAULT_HOST');
    expect(html).not.toContain('on its way');
    expect(html).not.toContain('<input');
  });

  it('shows the form when email works', async () => {
    publicGet.mockResolvedValue({ operatorEmail: 'configured' });
    const html = await render();
    expect(html).toContain('Send reset link');
    expect(html).not.toContain('cannot send email');
  });

  it('shows the form when the API cannot say', async () => {
    publicGet.mockRejectedValue(new Error('404'));
    expect(await render()).toContain('Send reset link');
  });
});
