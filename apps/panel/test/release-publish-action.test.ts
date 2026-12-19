/**
 * The publish form's action: the share it reads, and whether it asks the API
 * to bring withdrawn files back.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: Array<{ method: string; path: string; body?: unknown }> = [];

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock('@/lib/api', async (orig) => ({
  ...(await orig<object>()),
  api: async (call: { method: string; path: string; body?: unknown }) => {
    sent.push(call);
    return {};
  },
}));

const { publishVersion } = await import('../src/app/(authed)/applications/[id]/releases/actions');
const target = { version: '1.4.0', channel: 'latest' };

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

beforeEach(() => {
  sent.length = 0;
});

describe('publishing a version from its dialog', () => {
  it('leaves withdrawn files alone unless the box is ticked', async () => {
    await expect(publishVersion('app_1', target, false, form({ rolloutPercentage: '10' }))).rejects.toThrow('published=10');
    expect(sent[0]!.body).toEqual({ status: 'PUBLISHED', rolloutPercentage: 10 });

    await expect(publishVersion('app_1', target, false, form({ rolloutPercentage: '10', includeWithdrawn: 'on' }))).rejects.toThrow('NEXT_REDIRECT');
    expect(sent[1]!.body).toEqual({ status: 'PUBLISHED', rolloutPercentage: 10, includeWithdrawn: true });
  });

  it('always brings withdrawn files back for Publish again', async () => {
    await expect(publishVersion('app_1', target, true, form({ rolloutPercentage: '50' }))).rejects.toThrow('NEXT_REDIRECT');
    expect(sent[0]!.body).toEqual({ status: 'PUBLISHED', rolloutPercentage: 50, includeWithdrawn: true });
  });

  it('refuses a missing share rather than publishing to everyone', async () => {
    await expect(publishVersion('app_1', target, false, form({}))).rejects.toThrow('error=rolloutPercentage');
    expect(sent).toEqual([]);
  });
});
