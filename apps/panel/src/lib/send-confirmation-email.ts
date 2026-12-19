'use server';

import { redirect } from 'next/navigation';
import { api, PanelApiError } from '@/lib/api';
import { normalizeErrorCode } from '@/lib/error-code';
import { CONFIRM_SEND_ERRORS } from '@/lib/confirm-email-errors';

/**
 * "Send confirmation email". Lands on a page that says what was sent and
 * where, or why nothing was. Redirects and never revalidates.
 */
export async function sendConfirmationEmail(): Promise<void> {
  try {
    await api<{ emailSent: boolean }>({ method: 'POST', path: '/api/v1/tenant/auth/resend-verification', body: {} });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/account/confirm-email?error=${encodeURIComponent(normalizeErrorCode(err.code, CONFIRM_SEND_ERRORS))}`);
    }
    throw err;
  }
  redirect('/account/confirm-email');
}
