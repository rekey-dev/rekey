'use server';

import { redirect } from 'next/navigation';
import { api, errorQuery, getMe, PanelApiError } from '@/lib/api';

type TestOutcome =
  | { kind: 'sent' }
  | { kind: 'no_transport' }
  | { kind: 'error'; message?: string };

/** The one built-in email whose sample asks the reader to do nothing. */
const TEST_EVENT = 'welcome';

/**
 * Sends a test through the product's saved email settings to the signed-in
 * seller, whose address is read from their session and never from the form.
 */
export async function sendTestEmail(applicationId: string, justSaved: boolean): Promise<void> {
  const base = `/applications/${applicationId}/email`;
  const saved = justSaved ? { saved: '1' } : undefined;
  let outcome: TestOutcome;
  try {
    const { user } = await getMe();
    outcome = await api<TestOutcome>({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/email-templates/${TEST_EVENT}/test-send`,
      body: { to: user.email },
    });
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${base}?${await errorQuery(err, saved)}`);
    throw err;
  }
  if (outcome.kind === 'sent') {
    redirect(`${base}?${new URLSearchParams({ test: 'sent', ...saved }).toString()}`);
  }
  const failure = new PanelApiError({
    code: outcome.kind === 'no_transport' ? 'EMAIL_TEST_NO_TRANSPORT' : 'EMAIL_TEST_FAILED',
    message: `The test email was not sent. The email provider answered: ${
      (outcome.kind === 'error' && outcome.message) || 'no reason given'
    }`,
    fix: 'Check the settings below, save them, and send another test.',
    statusCode: 502,
  });
  redirect(`${base}?${await errorQuery(failure, saved)}`);
}
