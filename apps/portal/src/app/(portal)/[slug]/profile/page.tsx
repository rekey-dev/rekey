import * as React from 'react';
import { notFound, redirect } from 'next/navigation';
import { getPortalConfig } from '@/lib/config';
import { getPortalUser } from '@/lib/session';
import { redirectWhileTwoFactorOutstanding } from '@/lib/two-factor';
import { customerRecord, profileFields } from '@/lib/profile';
import { draftOf } from '@/lib/profile-form';
import {
  DELETE_CODE_SENT,
  DELETE_CODE_SENT_COPY,
  DELETE_CONFIRMATION,
  dataDownloadErrorCopy,
  dataDownloadPath,
  EMAIL_CHANGE_CODE_SENT,
  EMAIL_CHANGE_CODE_SENT_COPY,
  EMAIL_CHANGE_SENT,
  EMAIL_CHANGE_SENT_COPY,
  deleteAccountErrorCopy,
  deleteAccountMessage,
  emailChangeErrorCopy,
} from '@/lib/profile-copy';
import { requestEmailChangeAction, sendEmailChangeCodeAction } from '@/lib/email-change-actions';
import { parseRetryAfter, VERIFICATION_SENT_COPY, verificationResendErrorCopy } from '@/lib/auth-error-copy';
import { resendVerificationAction } from '@/lib/actions';
import { SubmitButton } from '@/components/submit-button';
import { deleteAccountAction, saveProfileAction, sendDeleteCodeAction } from '@/lib/profile-actions';
import { twoFactorStatus } from '@/lib/security';
import { Banner } from '@/components/banner';
import { buttonClasses } from '@/components/button';
import { Card } from '@/components/card';
import { ConfirmSubmit } from '@/components/confirm-submit';
import { ProfileForm } from '@/components/profile-form';

export const dynamic = 'force-dynamic';

const headingCls = 'mb-2 portal-section-title';
const mutedCls = 'text-sm text-[var(--color-muted-fg)]';
const inputCls =
  'portal-input';

export default async function ProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { slug } = await params;
  const sp = await searchParams;
  const session = await getPortalUser(slug);
  if (!session) redirect(`/${slug}/login`);
  await redirectWhileTwoFactorOutstanding(slug, session.accessToken);
  const config = await getPortalConfig(slug);
  if (!config) notFound();

  const appName = config.branding.displayName || config.name;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const emailError = typeof sp.email_error === 'string' ? sp.email_error : undefined;
  const dataError = typeof sp.data_error === 'string' ? sp.data_error : undefined;
  const resendError = typeof sp.resend_error === 'string' ? sp.resend_error : undefined;
  const [record, fields, twoFactor] = await Promise.all([
    customerRecord(config, session.accessToken),
    profileFields(config, session.accessToken),
    twoFactorStatus(config, session.accessToken),
  ]);
  const email = record?.email ?? session.user.email;
  // Deleting, and asking to change the address, are confirmed with the password
  // when there is one to ask for, otherwise with an emailed code; an
  // authenticator code works either way.
  const asksPassword = config.auth.password && session.user.hasPassword === true;
  const emailCodeOffered = twoFactor !== null && !twoFactor.enabled && !asksPassword;

  return (
    <div className="space-y-6">
      <h1 className="portal-title">Profile</h1>
      {error && <Banner tone="error">{deleteAccountErrorCopy(error, appName)}</Banner>}

      <Card>
        <h2 className={headingCls}>Email address</h2>
        <p className="break-all text-sm text-[var(--color-fg)]">{email}</p>
        {record && !record.emailVerified && (
          <form action={resendVerificationAction.bind(null, slug, 'profile')} className="mt-3 space-y-3">
            <p className={mutedCls}>Not confirmed yet. Open the link we emailed you, or get a new one.</p>
            <input type="hidden" name="email" value={email} />
            <SubmitButton pendingLabel="Sending…" variant="secondary">
              Send a new confirmation link
            </SubmitButton>
          </form>
        )}
        {sp.resend === 'sent' && (
          <div className="mt-3">
            <Banner tone="success">{VERIFICATION_SENT_COPY}</Banner>
          </div>
        )}
        {resendError && (
          <div className="mt-3">
            <Banner tone="error">{verificationResendErrorCopy(resendError, parseRetryAfter(sp.retry))}</Banner>
          </div>
        )}
        {sp.done === EMAIL_CHANGE_SENT && (
          <div className="mt-3">
            <Banner tone="success">{EMAIL_CHANGE_SENT_COPY}</Banner>
          </div>
        )}
        {emailError && (
          <div className="mt-3">
            <Banner tone="error">{emailChangeErrorCopy(emailError, parseRetryAfter(sp.retry))}</Banner>
          </div>
        )}
        {sp.done === EMAIL_CHANGE_CODE_SENT && (
          <div className="mt-3">
            <Banner tone="success">{EMAIL_CHANGE_CODE_SENT_COPY}</Banner>
          </div>
        )}
        <details
          className="group mt-4 border-t border-[var(--color-border)] pt-4"
          open={emailError !== undefined || sp.done === EMAIL_CHANGE_CODE_SENT}
        >
          <summary className="cursor-pointer text-sm font-medium text-[var(--color-fg)]">Change email address</summary>
          {emailCodeOffered && (
            <form action={sendEmailChangeCodeAction.bind(null, slug)} className="mt-3 space-y-2">
              <p className={mutedCls}>First we email your current address a code, to confirm it is you.</p>
              <SubmitButton variant="secondary" pendingLabel="Sending…">
                Email me a code
              </SubmitButton>
            </form>
          )}
          <form action={requestEmailChangeAction.bind(null, slug)} className="mt-3 space-y-3">
            <label className="block space-y-1.5">
              <span className="portal-label">New email address</span>
              <input name="newEmail" type="email" required autoComplete="email" maxLength={254} className={inputCls} />
            </label>
            {asksPassword && (
              <label className="block space-y-1.5">
                <span className="portal-label">Your password</span>
                <input name="password" type="password" autoComplete="current-password" className={inputCls} />
              </label>
            )}
            {twoFactor?.enabled && (
              <label className="block space-y-1.5">
                <span className="portal-label">
                  {asksPassword ? 'Or a code from your authenticator app' : 'A code from your authenticator app'}
                </span>
                <input name="code" type="text" inputMode="numeric" autoComplete="one-time-code" className={inputCls} />
              </label>
            )}
            {emailCodeOffered && (
              <label className="block space-y-1.5">
                <span className="portal-label">The code from the email</span>
                <input name="emailCode" type="text" inputMode="numeric" autoComplete="one-time-code" className={inputCls} />
              </label>
            )}
            <p className={mutedCls}>We email the new address a link. Opening it changes your address and signs you out everywhere.</p>
            <SubmitButton variant="secondary" pendingLabel="Sending…">
              Send link
            </SubmitButton>
          </form>
        </details>
      </Card>

      {fields === null || record === null ? (
        <Card>
          <h2 className={headingCls}>About you</h2>
          <p className={mutedCls}>Your profile could not be loaded right now. Reload the page to try again.</p>
        </Card>
      ) : (
        fields.length > 0 && (
          <Card>
            <h2 className={headingCls}>About you</h2>
            <p className={`mb-4 ${mutedCls}`}>Leave one empty to clear your answer.</p>
            <ProfileForm fields={fields} stored={draftOf(fields, record.profile)} save={saveProfileAction.bind(null, slug)} />
          </Card>
        )
      )}

      <Card>
        <h2 className={headingCls}>Your data</h2>
        <p className={`mb-3 ${mutedCls}`}>
          A file with your profile, sign-ins, devices, licences, subscriptions, payments and teams.
        </p>
        {dataError && (
          <div className="mb-3">
            <Banner tone="error">{dataDownloadErrorCopy(dataError, parseRetryAfter(sp.retry))}</Banner>
          </div>
        )}
        <a href={dataDownloadPath(slug)} className={buttonClasses('secondary')}>
          Download my data
        </a>
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-[var(--color-danger)]">Delete account</h2>
        <p className={`mb-3 ${mutedCls}`}>Erases your account and personal details. This cannot be undone.</p>
        {sp.done === DELETE_CODE_SENT && (
          <div className="mb-3">
            <Banner tone="success">{DELETE_CODE_SENT_COPY}</Banner>
          </div>
        )}
        {emailCodeOffered && (
          <form action={sendDeleteCodeAction.bind(null, slug)} className="mb-3 space-y-2">
            <p className={mutedCls}>We email you a code to confirm the deletion with.</p>
            <SubmitButton variant="secondary" pendingLabel="Sending…">
              Email me a code
            </SubmitButton>
          </form>
        )}
        <form action={deleteAccountAction.bind(null, slug)}>
          <ConfirmSubmit
            variant="danger"
            label="Delete account"
            title="Delete your account?"
            message={`${deleteAccountMessage(appName)} A subscription that is still billing has to be cancelled first.`}
            confirmLabel="Delete my account"
            cancelLabel="Keep my account"
            pendingLabel="Deleting…"
          >
            <div className="space-y-3">
              {asksPassword && (
                <label className="block space-y-1.5">
                  <span className="portal-label">Your password</span>
                  <input name="password" type="password" autoComplete="current-password" className={inputCls} />
                </label>
              )}
              {twoFactor?.enabled && (
                <label className="block space-y-1.5">
                  <span className="portal-label">
                    {asksPassword ? 'Or a code from your authenticator app' : 'A code from your authenticator app'}
                  </span>
                  <input name="code" type="text" inputMode="numeric" autoComplete="one-time-code" className={inputCls} />
                </label>
              )}
              {emailCodeOffered && (
                <label className="block space-y-1.5">
                  <span className="portal-label">
                    The code from the email
                  </span>
                  <input name="emailCode" type="text" inputMode="numeric" autoComplete="one-time-code" className={inputCls} />
                </label>
              )}
              <label className="block space-y-1.5">
                <span className="portal-label">Type {DELETE_CONFIRMATION} to confirm</span>
                <input name="confirm" type="text" required autoComplete="off" className={inputCls} />
              </label>
            </div>
          </ConfirmSubmit>
        </form>
      </Card>
    </div>
  );
}
