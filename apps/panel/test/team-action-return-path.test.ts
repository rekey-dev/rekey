/**
 * Where the Team actions send the operator back to. The page arrives from the
 * browser, so only the panel's own Team and Application pages are accepted,
 * for a resend as for a withdrawal.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

let fail = false;
vi.mock('@/lib/api', () => ({
  PanelApiError: class extends Error {},
  errorQuery: async () => 'error=X',
  api: async () => {
    if (fail) {
      const { PanelApiError } = await import('@/lib/api');
      throw new PanelApiError('refused');
    }
    return { token: 't', emailSent: true };
  },
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { resendInvite, revokeInvite } = await import('@/app/(authed)/team/actions');

describe('resendInvite', () => {
  beforeEach(() => {
    fail = true;
  });

  it('returns a refusal to the page it came from', async () => {
    await expect(resendInvite('inv_1', 'a@example.com', '/applications/app_1/support-team')).rejects.toThrow(
      'REDIRECT /applications/app_1/support-team?error=X',
    );
  });

  it.each(['//evil.example', 'https://evil.example/team', '/team?x=1', '/settings', ''])(
    'falls back to the Team page for %j',
    async (returnTo) => {
      await expect(resendInvite('inv_1', 'a@example.com', returnTo)).rejects.toThrow('REDIRECT /team?error=X');
    },
  );

  it('hands back the new link on success', async () => {
    fail = false;
    const result = await resendInvite('inv_1', 'a@example.com', '/team/support');
    expect(result?.secret.value).toContain('/accept-invite?token=t');
  });
});

describe('revokeInvite', () => {
  it('says it is done on the page it came from', async () => {
    fail = false;
    await expect(revokeInvite('inv_1', '/team/support')).rejects.toThrow('REDIRECT /team/support?saved=withdrawn');
  });
});
