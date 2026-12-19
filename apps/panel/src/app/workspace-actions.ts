'use server';

import { redirect } from 'next/navigation';
import { api, setSessionCookies, type AuthResponse } from '@/lib/api';

/**
 * Make another of the account's workspaces the active one. Used by the
 * sidebar's workspace switcher and by the page a support agent lands on, which
 * sits outside the authed layout. It always lands on `/applications`: that
 * section's layout sends a support agent on to `/support-agent` from there
 * (`lib/workspace-member.ts`), so neither caller needs to know what the
 * account is in the workspace it picked.
 */
export async function switchWorkspace(formData: FormData): Promise<void> {
  const tenantId = String(formData.get('tenantId') ?? '');
  if (!tenantId) return;
  const result = await api<AuthResponse>({
    method: 'POST',
    path: '/api/v1/tenant/auth/switch-workspace',
    body: { tenantId },
  });
  await setSessionCookies(result);
  redirect('/applications?e=ws_switched');
}
