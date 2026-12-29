import * as React from 'react';
import Link from '@/components/Link';
import { redirect } from 'next/navigation';
import { errorQuery, readErrorFlash, api, getMe, PanelApiError } from '@/lib/api';
import { ConfirmButton } from '@/components/ConfirmButton';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { ApiErrorText } from '@/components/api-error';
import { SavedBanner } from '@/components/SavedBanner';
import { EmailCredentialsForm } from './EmailCredentialsForm';
import { sendTestEmail } from './test-email';
import { Banner } from '@/components/Banner';
import { dangerButtonClass } from '@/components/Button';
import { StickyFormFooter } from '@/components/StickyFormFooter';
import { savedStateKey } from '@/lib/saved-state-key';

type Transport = 'byo_resend' | 'byo_smtp' | 'default_resend' | 'none';

interface EmailConfigRow {
  emailConfig: { fromAddress?: string; fromName?: string; replyTo?: string; supportEmail?: string };
  hasCustomCredentials: boolean;
  transport: Transport;
  provider: 'resend' | 'smtp' | 'default' | 'none';
  effectiveFromAddress: string | null;
}

interface SendControl {
  emailsEnabled: boolean;
  events: Array<{ key: string; label: string; enabled: boolean; customised: boolean }>;
}

interface SendStats {
  sent: number;
  error: number;
  noTransport: number;
  suppressed: number;
}

/** The master switch. Templates and per-event switches live on their own tab. */
async function setEmailsEnabled(applicationId: string, enabled: boolean): Promise<void> {
  'use server';
  const base = `/applications/${applicationId}/email`;
  try {
    await api({
      method: 'PATCH',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/email-send-control`,
      body: { emailsEnabled: enabled },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`${base}?saved=1`);
}

async function saveCreds(applicationId: string, formData: FormData): Promise<void> {
  'use server';
  const provider = String(formData.get('provider') ?? 'resend');
  const fromAddress = String(formData.get('fromAddress') ?? '').trim();
  if (!fromAddress) redirect(`/applications/${applicationId}/email?error=missing`);

  let body: Record<string, unknown>;
  if (provider === 'smtp') {
    const host = String(formData.get('host') ?? '').trim();
    const user = String(formData.get('user') ?? '').trim();
    const pass = String(formData.get('pass') ?? '');
    const port = Number(String(formData.get('port') ?? '').trim());
    const secure = formData.get('secure') === 'on';
    if (!host || !user || !pass || !Number.isInteger(port) || port < 1 || port > 65535) {
      redirect(`/applications/${applicationId}/email?error=smtp_missing`);
    }
    body = {
      provider: 'smtp',
      host,
      port,
      secure,
      user,
      pass,
      fromAddress,
    };
  } else {
    const apiKey = String(formData.get('apiKey') ?? '').trim();
    if (!apiKey) redirect(`/applications/${applicationId}/email?error=missing`);
    body = {
      provider: 'resend',
      apiKey,
      fromAddress,
    };
  }

  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/email-credentials`,
      body,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/email?${await errorQuery(err)}`);
    }
    throw err;
  }
  if (formData.get('intent') === 'test') await sendTestEmail(applicationId, true);
  redirect(`/applications/${applicationId}/email?saved=1`);
}

async function saveSender(applicationId: string, formData: FormData): Promise<void> {
  'use server';
  // An empty field clears that value; the API treats '' and null alike.
  const field = (name: string): string => String(formData.get(name) ?? '').trim();
  try {
    await api({
      method: 'PATCH',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/email-sender`,
      body: {
        fromName: field('fromName'),
        replyTo: field('replyTo'),
        supportEmail: field('supportEmail'),
      },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/email?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/email?saved=1`);
}

async function removeCreds(applicationId: string): Promise<void> {
  'use server';
  await api({
    method: 'DELETE',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/email-credentials`,
  });
  redirect(`/applications/${applicationId}/email?removed=1`);
}

const TRANSPORT_BLURB: Record<Transport, string> = {
  byo_resend: 'Email goes out through your own Resend account, from the address below.',
  byo_smtp: 'Email goes out through your own SMTP server, from the address below.',
  default_resend:
    'Email goes out through the shared sending pool, from its address. Connect your own Resend or SMTP account below to send from your own domain.',
  none:
    'No sending account is set up, so Rekey sends no email. Instead, /forgot-password and /send-verification return the raw token to a secret-key caller, and your server has to deliver it.',
};

const TRANSPORT_LABEL: Record<Transport, string> = {
  byo_resend: 'Your own Resend',
  byo_smtp: 'Your own SMTP',
  default_resend: 'Default Resend',
  none: 'No transport',
};

const ERR: Record<string, string> = {
  missing: 'Required fields are empty.',
  EMAIL_FROM_NAME_INVALID: 'The sender name must be a single line of at most 120 characters.',
  EMAIL_REPLY_TO_INVALID: 'Reply-To must be a single email address.',
  EMAIL_SUPPORT_EMAIL_INVALID: 'The support address must be a single email address.',
  smtp_missing: 'SMTP needs host, a valid port (1–65535), username, and password.',
  EMAIL_TEST_NO_TRANSPORT:
    'The test email was not sent: this product has no way to send email yet. Add your own sending account below.',
  EMAIL_NOT_VERIFIED: 'Confirm your own email address first, then send yourself a test.',
  EMAIL_ADDRESS_SUPPRESSED:
    'The test email was not sent: your own address is on this product’s Suppressions list. Remove it there if you know it works.',
  AUTH_EMAIL_RECIPIENT_CAPPED:
    'The test email was not sent: your address has had its limit of email from this product for now. Try again later.',
  BILLING_CREDENTIALS_INVALID: 'Credentials were rejected. Check the values and try again.',
};

export default async function EmailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  // The API's own message and fix for this failure, left by `errorQuery`
  // in a short-lived httpOnly cookie. Not in the URL: a query parameter is
  // written by whoever composes the link, and this text renders inside the
  // panel's own error banner.
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  const saved = typeof sp.saved === 'string';
  const removed = typeof sp.removed === 'string';
  const testSent = sp.test === 'sent';

  const [config, control, stats, me] = await Promise.all([
    api<EmailConfigRow>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/email-config`,
    }),
    api<SendControl>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/email-send-control`,
    }),
    api<SendStats>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/email-stats?hours=24`,
    }).catch(() => null),
    getMe(),
  ]);

  const saveCredsBound = saveCreds.bind(null, id);
  const removeCredsBound = removeCreds.bind(null, id);
  const onSharedPool = config.transport === 'default_resend';

  return (
    <div className="space-y-6">
      {(saved || removed || testSent) && (
        <SavedBanner
          params={['saved', 'removed', 'test']}
          message={[
            saved ? 'Email settings saved.' : '',
            removed ? 'Your own sending account was removed. Email now goes through the default sender.' : '',
            testSent ? `Test email sent to ${me.user.email}. If it does not arrive, check your spam folder.` : '',
          ]
            .filter(Boolean)
            .join(' ')}
        />
      )}
      {error && (
        <Banner tone="error">
          <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
        </Banner>
      )}

      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold">How email is sent</h2>
          <div className="flex items-center gap-3">
            <Link
              href={`/applications/${id}/email/logs`}
              className="text-xs font-medium text-[var(--color-primary)] underline underline-offset-2"
            >
              View send logs →
            </Link>
            <span
              className={
                'text-xs px-2 py-0.5 rounded-full border ' +
                (config.transport === 'byo_resend' || config.transport === 'byo_smtp'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950 dark:border-emerald-800 dark:text-emerald-300'
                  : config.transport === 'default_resend'
                    ? 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950 dark:border-amber-800 dark:text-amber-300'
                    : 'bg-neutral-50 border-neutral-200 text-neutral-700 dark:bg-neutral-900 dark:border-neutral-800 dark:text-neutral-300')
              }
            >
              {TRANSPORT_LABEL[config.transport]}
            </span>
          </div>
        </div>
        <p className="text-sm text-[var(--color-muted-fg)]">
          {TRANSPORT_BLURB[config.transport]}
        </p>
        {config.effectiveFromAddress && (
          <p className="text-xs font-mono text-[var(--color-muted-fg)]">
            From: {config.effectiveFromAddress}
          </p>
        )}
        {config.transport !== 'none' && (
          <ActionForm action={sendTestEmail.bind(null, id, false)} className="flex flex-wrap items-center gap-3">
            <SubmitButton
              className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] disabled:opacity-60"
              pendingLabel="Sending test…"
            >
              Send me a test
            </SubmitButton>
            <span className="text-xs text-[var(--color-muted-fg)]">
              Sends the welcome email with sample details to {me.user.email}, through the saved settings.
            </span>
          </ActionForm>
        )}
      </section>

      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
        <div>
          <h2 className="text-base font-semibold">Sender</h2>
          <p className="text-xs text-[var(--color-muted-fg)]">
            How your email presents itself to customers, whichever way it is sent. Leave a field
            empty to clear it. Saving a sending account below does not change these.
          </p>
        </div>
        <ActionForm
          key={savedStateKey({
            fromName: config.emailConfig.fromName,
            replyTo: config.emailConfig.replyTo,
            supportEmail: config.emailConfig.supportEmail,
          })}
          action={saveSender.bind(null, id)}
          className="space-y-4"
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">From name</span>
              <input
                type="text"
                name="fromName"
                maxLength={120}
                defaultValue={config.emailConfig.fromName ?? ''}
                placeholder="Acme Support"
                className={senderInputCls}
              />
              <span className="block text-xs text-[var(--color-muted-fg)]">
                {onSharedPool
                  ? 'On the shared pool it shows as “Acme Support (via …)”: the address is the pool’s, so the name says so.'
                  : 'Shown as the sender. With no name, customers see only the address.'}
              </span>
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Reply-To</span>
              <input
                type="email"
                name="replyTo"
                defaultValue={config.emailConfig.replyTo ?? ''}
                placeholder="help@yourdomain.com"
                className={senderInputCls}
              />
              <span className="block text-xs text-[var(--color-muted-fg)]">
                Where customer replies go, also on the shared pool.
              </span>
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Support email</span>
              <input
                type="email"
                name="supportEmail"
                defaultValue={config.emailConfig.supportEmail ?? ''}
                placeholder="support@yourdomain.com"
                className={senderInputCls}
              />
              <span className="block text-xs text-[var(--color-muted-fg)]">
                Where customers can ask for help. Templates can show it; it is never used as a mail header.
              </span>
            </label>
          </div>
          <StickyFormFooter label="Save sender" pendingLabel="Saving sender…" />
        </ActionForm>
      </section>

      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
        <header className="flex items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Your own email sender</h2>
            <p className="text-xs text-[var(--color-muted-fg)]">
              Send from your own provider: Resend (with an API key) or any SMTP server (Amazon
              SES, Postmark, SendGrid, Mailgun, Gmail/Workspace, or your own relay). Rekey stores
              the credentials encrypted.
            </p>
          </div>
          {config.hasCustomCredentials && (
            <ActionForm action={removeCredsBound}>
              <ConfirmButton title="Remove email credentials?"
                confirm="Remove your own sending account? This product will send through the default sender again."
                triggerClassName={dangerButtonClass('sm')}
              >
                Remove
              </ConfirmButton>
            </ActionForm>
          )}
        </header>
        <EmailCredentialsForm
          action={saveCredsBound}
          defaults={{ fromAddress: config.emailConfig.fromAddress ?? '' }}
          hasCustomCredentials={config.hasCustomCredentials}
          currentProvider={
            config.provider === 'smtp' ? 'smtp' : config.provider === 'resend' ? 'resend' : null
          }
        />
      </section>

      {stats && (
        <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-2">
          <h2 className="text-base font-semibold">Last 24 hours</h2>
          <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
            <Stat label="Sent" value={stats.sent} />
            <Stat label="Failed" value={stats.error} tone={stats.error > 0 ? 'warn' : undefined} />
            <Stat
              label="Suppressed"
              value={stats.suppressed}
              tone={stats.suppressed > 0 ? 'warn' : undefined}
            />
            <Stat label="No transport" value={stats.noTransport} />
          </div>
          <p className="text-xs text-[var(--color-muted-fg)]">
            <strong>Suppressed</strong> means Rekey chose not to send, because of the switch below,
            that email&rsquo;s own switch, or the address. It is not a failure. Each case is listed
            on{' '}
            <Link
              href={`/applications/${id}/email/logs`}
              className="font-medium text-[var(--color-primary)] underline underline-offset-2"
            >
              Delivery
            </Link>
            .
          </p>
        </section>
      )}

      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">
              {control.emailsEnabled ? 'Email is on' : 'Email is off'}
            </h2>
            <p className="max-w-2xl text-xs text-[var(--color-muted-fg)]">
              One switch for every email this product sends to its customers: verification,
              password reset, magic link, welcome and failed-payment reminders. When it is off,
              nothing is sent, but every attempt is still listed on Delivery, so you can see why a
              customer got nothing.
            </p>
            <p className="mt-1 max-w-2xl text-xs text-[var(--color-muted-fg)]">
              Workspace mail, such as invitations to your team, is not affected. Turning email off
              does <strong>not</strong> return reset or magic-link tokens to your server instead;
              they are withheld. If your own server should deliver them, leave email on and remove
              your sending account above.
            </p>
          </div>
          <ActionForm action={setEmailsEnabled.bind(null, id, !control.emailsEnabled)}>
            {control.emailsEnabled ? (
              <ConfirmButton
                confirm="Stop every email this product sends to its customers? Password resets, verification and magic links stop arriving. Rekey refuses this while password sign-in, magic-link sign-in or required email verification is on, because customers would be locked out."
                title="Turn all email off?"
                confirmLabel="Turn email off"
                triggerClassName={dangerButtonClass('sm')}
              >
                Turn email off
              </ConfirmButton>
            ) : (
              <SubmitButton pendingLabel="Turning on…">Turn email on</SubmitButton>
            )}
          </ActionForm>
        </div>
      </section>
    </div>
  );
}

const senderInputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: 'warn' | undefined;
}): React.JSX.Element {
  return (
    <div>
      <div
        className={`text-2xl font-semibold tabular-nums ${
          tone === 'warn' ? 'text-amber-600 dark:text-amber-500' : ''
        }`}
      >
        {value}
      </div>
      <div className="text-xs text-[var(--color-muted-fg)]">{label}</div>
    </div>
  );
}
