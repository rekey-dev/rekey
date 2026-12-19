/**
 * The Lemon Squeezy API key reaches the API in the request body and nowhere
 * else: not the redirect URL after a preview or an apply, whether the call
 * succeeds or is refused.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'ls_secret_key_value_123';
const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
let refuse = false;

vi.mock('@/lib/api', () => {
  class PanelApiError extends Error {
    code = 'LEMON_SQUEEZY_API_KEY_REJECTED';
  }
  return {
    PanelApiError,
    errorQuery: async (err: { code: string }) => `error=${err.code}`,
    api: async (call: { method: string; path: string; body?: Record<string, unknown> }) => {
      calls.push(call);
      if (refuse) throw new PanelApiError('refused');
      return { runId: 'run_1', imported: 1, failed: 0 };
    },
  };
});
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { previewLemonSqueezyImport, applyLemonSqueezyImport } = await import(
  '@/app/(authed)/applications/[id]/lemon-squeezy-import/actions'
);

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

async function redirectOf(run: Promise<void>): Promise<string> {
  const err = await run.then(
    () => new Error('no redirect'),
    (e: Error) => e,
  );
  expect(err.message).toMatch(/^REDIRECT /);
  return err.message;
}

describe('Lemon Squeezy import actions', () => {
  beforeEach(() => {
    calls.length = 0;
    refuse = false;
  });

  it.each([false, true])('previews with the key in the body only (refused: %s)', async (refused) => {
    refuse = refused;
    const to = await redirectOf(previewLemonSqueezyImport('app_1', form({ apiKey: KEY, storeId: '42' })));
    expect(calls[0]?.body).toEqual({ apiKey: KEY, storeId: 42 });
    expect(to).not.toContain(KEY);
    expect(to).toContain(refused ? 'error=LEMON_SQUEEZY_API_KEY_REJECTED' : 'run=run_1');
  });

  it('leaves out a store id that is not a positive whole number', async () => {
    await redirectOf(previewLemonSqueezyImport('app_1', form({ apiKey: KEY, storeId: '4.5' })));
    expect(calls[0]?.body).toEqual({ apiKey: KEY });
  });

  it.each([false, true])('applies with the key and the typed slug in the body only (refused: %s)', async (refused) => {
    refuse = refused;
    const to = await redirectOf(applyLemonSqueezyImport('app_1', 'run_1', form({ apiKey: KEY, confirm: 'my-app' })));
    expect(calls[0]?.path).toBe('/api/v1/tenant/applications/app_1/lemon-squeezy-imports/run_1/apply');
    expect(calls[0]?.body).toEqual({ apiKey: KEY, confirm: 'my-app' });
    expect(to).not.toContain(KEY);
  });
});
