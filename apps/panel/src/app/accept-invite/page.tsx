/**
 * Where an invitation link lands.
 *
 *   1. GET /preview, unauthenticated: show the workspace, the role in plain
 *      words, and who it was sent to.
 *   2. Signed in: one button joins, and the new session hops into the workspace.
 *   3. Signed out: the page offers the ways in this deployment has. Every one
 *      of them carries the invitation, so a person with no account yet is
 *      created straight into the workspace, even where registration is
 *      invite-only:
 *        - a provider button (`/login/oauth`) passes it as the invite key;
 *        - "Create account and join" hands it to /sign-up;
 *        - "Sign in" brings an existing operator back here to accept.
 *      A deployment that signs operators in with its own accounts (the `rekey`
 *      provider, "Continue with Rekey.dev" on Rekey Cloud) leads with that
 *      button and offers no panel-only account, so nobody ends up with two.
 *
 * The token may also be a workspace-bound operator invite (`rp_opinv_…`, from
 * `rekey init --owner-email`). The API previews, accepts and redeems it at
 * sign-up exactly like an invitation.
 */

import * as React from 'react';
import type { Metadata } from 'next';
import Link from '@/components/Link';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import {
  publicGet,
  publicPost,
  setSessionCookies,
  clearSessionCookies,
  getMe,
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  PanelApiError,
  api,
} from '@/lib/api';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { AuthCard, OrDivider } from '@/components/AuthCard';
import { OAuthButton, PROVIDER_LABELS } from '@/components/OAuthButton';
import { formatDate } from '@/lib/date';
import { Banner } from '@/components/Banner';
import { roleLabel, type WorkspaceRole } from '@/lib/workspace-roles';
import { isSupportAgent, SUPPORT_AGENT_HOME } from '@/lib/workspace-member';
import { supportPortalBase } from '@/lib/support-portal';
import { startOAuth } from '../login/oauth-start';

export const metadata: Metadata = { title: 'Join your team · Rekey' };

interface PreviewDto {
  tenantId: string;
  tenantName: string;
  role: WorkspaceRole;
  /** SUPPORT: the invitation makes a support agent, whose account works in the support portal only. */
  kind: 'STANDARD' | 'SUPPORT';
  /** The apps the invitation gives access to, and at which level. */
  applications: { name: string; slug: string; level: string }[];
  invitedEmail: string;
  expiresAt: string;
}

/** What the role means, said to the person invited. */
const ROLE_FOR_INVITEE: Record<WorkspaceRole, string> = {
  OWNER: 'You will have full control, including other owners and deleting the workspace.',
  ADMIN: 'You will run every product and can invite members, but cannot change admins or owners.',
  MEMBER: 'You will work only in the products you are given access to.',
};

const LEVEL_LABEL: Record<string, string> = {
  APP_ADMIN: 'Full access',
  APP_BILLING: 'Billing',
  APP_VIEWER: 'View only',
  APP_SUPPORT: 'Support',
  APP_SUPPORT_SENIOR: 'Senior support',
};

/** "A", "A and B", "A, B and C". */
function listOf(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The mailbox proof the emailed link carries (`mbx`), passed on to sign-up as it came. */
const MAILBOX_PROOF = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * "Sign out and continue": the browser is signed in to another account than
 * the one invited. Ends that session and comes back to this invitation.
 */
async function signOutAndContinue(formData: FormData): Promise<void> {
  'use server';
  const token = String(formData.get('token') ?? '');
  const mbx = String(formData.get('mbx') ?? '');
  const refresh = (await cookies()).get(REFRESH_COOKIE)?.value;
  if (refresh) await publicPost('/api/v1/tenant/auth/sign-out', { refreshToken: refresh }).catch(() => undefined);
  await clearSessionCookies();
  if (!token) redirect('/login');
  redirect(`/accept-invite?token=${encodeURIComponent(token)}${MAILBOX_PROOF.test(mbx) ? `&mbx=${encodeURIComponent(mbx)}` : ''}`);
}

interface AcceptResponse {
  membership: { id: string };
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
  refreshTokenExpiresAt: string;
}

async function acceptAuthed(formData: FormData): Promise<void> {
  'use server';
  const token = String(formData.get('token') ?? '');
  // From the preview this page showed. Only where to land: the API decided
  // what the membership is, and `/support-agent` sends anyone who is not an
  // agent on to the workspace.
  const support = formData.get('kind') === 'SUPPORT';
  if (!token) redirect('/accept-invite?error=missing');
  try {
    const result = await api<AcceptResponse>({
      method: 'POST',
      path: '/api/v1/tenant/invitations/accept',
      body: { token },
    });
    await setSessionCookies(result);
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/accept-invite?token=${encodeURIComponent(token)}&error=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(support ? SUPPORT_AGENT_HOME : '/applications');
}

const ERR: Record<string, string> = {
  missing: 'This invite link is incomplete. Open it again from the email, or ask for a new one.',
  INVITATION_NOT_FOUND:
    'This invite link is not valid. It may be cut short, or a newer invite replaced it. Ask whoever invited you to send a new one.',
  INVITATION_REVOKED: 'This invite was withdrawn. Ask whoever invited you to send a new one.',
  INVITATION_EXPIRED: 'This invite has expired. Ask whoever invited you to send it again.',
  INVITATION_ALREADY_ACCEPTED: 'This invite has already been used. Sign in to get to your workspace.',
  INVITATION_NOT_USABLE: 'This invite is no longer usable. Ask for a new one.',
  INVITATION_EMAIL_MISMATCH:
    'You are signed in with a different email address from the one invited. Sign out, then open this link again and use the invited address.',
  PREVIEW_FAILED: 'This invite could not be checked just now. Try again in a moment.',
  // Unmapped codes render nothing, so every code the accept action can
  // redirect with must have an entry here or the failure is silent.
  INTERNAL_ERROR: 'Something went wrong on the server. Try again.',
  RATE_LIMITED: 'Too many attempts. Please wait a minute and try again.',
};

const PRIMARY_LINK =
  'block w-full rounded-md bg-[var(--color-primary)] px-4 py-2.5 text-center text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] transition-colors';

async function signupOpenForInvitees(): Promise<boolean> {
  try {
    const { mode } = await publicGet<{ mode: string }>('/api/v1/tenant/auth/signup-mode');
    return mode !== 'closed';
  } catch {
    // The API still enforces the real mode; a wrong guess only shows a button.
    return true;
  }
}

export default async function AcceptInvitePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const params = await searchParams;
  const token = typeof params.token === 'string' ? params.token : '';
  // Only codes with copy render a banner; an unrecognized `?error=` value
  // shows nothing rather than an unexplained "something went wrong".
  const error = typeof params.error === 'string' ? ERR[params.error] : undefined;

  if (!token) {
    return (
      <AuthCard title="Invite link incomplete" spacing="sm">
        <p className="text-sm text-[var(--color-muted-fg)]">
          This invite link is incomplete. Open it again from the invitation email, or ask whoever
          invited you to send a new one. If you already have an account, you can sign in instead.
        </p>
        <Link href="/login" className={PRIMARY_LINK}>
          Go to sign in
        </Link>
      </AuthCard>
    );
  }

  let preview: PreviewDto | null = null;
  let previewError: string | null = null;
  try {
    preview = await publicGet<PreviewDto>(`/api/v1/tenant/invitations/preview?token=${encodeURIComponent(token)}`);
  } catch (err) {
    previewError = err instanceof PanelApiError ? err.code : 'PREVIEW_FAILED';
  }

  const jar = await cookies();
  const signedIn = Boolean(jar.get(ACCESS_COOKIE)?.value);

  // A first sign-in through a provider creates the account and uses the
  // invitation on the way, then lands back here. That is success, not an error.
  // A used operator key previews as NOT_USABLE rather than ALREADY_ACCEPTED.
  if (signedIn && (previewError === 'INVITATION_ALREADY_ACCEPTED' || previewError === 'INVITATION_NOT_USABLE')) {
    // A support agent has no workspace in this panel to open: they go on to
    // their support portal, from the page that knows which one.
    if (isSupportAgent(await getMe())) redirect(SUPPORT_AGENT_HOME);
    return (
      <AuthCard title="You’re in" spacing="sm">
        <p className="text-sm text-[var(--color-muted-fg)]">
          This invitation has been accepted, and the workspace is ready for you.
        </p>
        <Link href="/applications" className={PRIMARY_LINK}>
          Open the workspace
        </Link>
      </AuthCard>
    );
  }

  if (!preview) {
    return (
      <AuthCard title="Join your team" spacing="sm">
        <Banner tone="error">
          {ERR[previewError ?? ''] ?? 'This invite link isn’t usable. Ask whoever invited you to send a new one.'}
        </Banner>
        <Link href="/login" className={PRIMARY_LINK}>
          Go to sign in
        </Link>
      </AuthCard>
    );
  }

  const next = `/accept-invite?token=${token}`;
  const [providers, canCreate] = signedIn
    ? [[] as string[], false]
    : await Promise.all([
        publicGet<{ providers: string[] }>('/api/v1/tenant/auth/oauth/providers')
          .then((d) => d.providers.filter((p) => p in PROVIDER_LABELS))
          .catch(() => [] as string[]),
        signupOpenForInvitees(),
      ]);
  // Operators on this deployment have an account somewhere else (Rekey Cloud's
  // rekey.dev account); a panel-only password account would be a second one.
  const ownAccounts = providers.includes('rekey');
  const orderedProviders = ownAccounts ? ['rekey', ...providers.filter((p) => p !== 'rekey')] : providers;
  // The mailbox proof only the emailed link carries. Passed on to sign-up,
  // where it confirms the new account's address (the API checks it).
  const mbx = typeof params.mbx === 'string' && MAILBOX_PROOF.test(params.mbx) ? params.mbx : null;
  const signUpHref = `/sign-up?invite=${encodeURIComponent(token)}&email=${encodeURIComponent(preview.invitedEmail)}${mbx ? `&mbx=${encodeURIComponent(mbx)}` : ''}`;
  const signInHref = `/login?next=${encodeURIComponent(next)}&email=${encodeURIComponent(preview.invitedEmail)}`;

  // Signed in to a different account from the one invited: the API would
  // refuse the join, so say so before the button, with a way to switch.
  const me = signedIn ? await getMe() : null;
  const wrongAccount = me !== null && me.user.email.toLowerCase() !== preview.invitedEmail.toLowerCase();

  const support = preview.kind === 'SUPPORT';
  const appNames = listOf(preview.applications.map((a) => a.name));
  const portalBase = support ? supportPortalBase() : null;
  const portalAddress =
    portalBase && preview.applications.length === 1 ? `${portalBase}/${preview.applications[0]!.slug}` : null;
  const joinLabel = support ? `Join the ${appNames || preview.tenantName} support team` : `Join ${preview.tenantName}`;

  return (
    <AuthCard
      title={joinLabel}
      subtitle={support ? 'You’ve been invited to help customers on Rekey.' : 'You’ve been invited to work together on Rekey.'}
    >
      <div className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-4">
        {support ? (
          <>
            <p className="text-sm">
              You’ll help {appNames || 'a product’s'} customers in the support portal, in the{' '}
              <span className="font-semibold">{preview.tenantName}</span> workspace.
            </p>
            {portalAddress && (
              <p className="text-sm">
                The support portal is at <span className="break-all font-mono text-xs">{portalAddress}</span>.
              </p>
            )}
            <p className="text-sm text-[var(--color-muted-fg)]">
              Your account will be for the support portal only. It does not open the admin panel.
            </p>
          </>
        ) : (
          <>
            <p className="text-sm">
              You’ll join as <span className="font-semibold">{roleLabel(preview.role)}</span>.
            </p>
            <p className="text-sm text-[var(--color-muted-fg)]">{ROLE_FOR_INVITEE[preview.role]}</p>
          </>
        )}
        {preview.applications.length > 0 && (
          <ul className="text-sm text-[var(--color-muted-fg)]">
            {preview.applications.map((a) => (
              <li key={a.slug}>
                {a.name}: {LEVEL_LABEL[a.level] ?? a.level}
              </li>
            ))}
          </ul>
        )}
        <p className="pt-1 text-xs text-[var(--color-muted-fg)]">
          For {preview.invitedEmail} · valid until {formatDate(preview.expiresAt)}
        </p>
      </div>

      {error && <Banner tone="error">{error}</Banner>}

      {signedIn && wrongAccount ? (
        <div className="space-y-3">
          <Banner tone="info">
            You’re signed in as {me!.user.email}. This invitation is for {preview.invitedEmail}.
          </Banner>
          <ActionForm action={signOutAndContinue}>
            <input type="hidden" name="token" value={token} />
            {mbx && <input type="hidden" name="mbx" value={mbx} />}
            <SubmitButton
              pendingLabel="Signing out…"
              className="w-full rounded-md bg-[var(--color-primary)] px-4 py-2.5 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60 disabled:cursor-not-allowed"
            >
              Sign out and continue
            </SubmitButton>
          </ActionForm>
        </div>
      ) : signedIn ? (
        <ActionForm action={acceptAuthed} className="space-y-2">
          <input type="hidden" name="token" value={token} />
          <input type="hidden" name="kind" value={preview.kind} />
          <SubmitButton
            pendingLabel="Joining…"
            className="w-full rounded-md bg-[var(--color-primary)] px-4 py-2.5 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {joinLabel}
          </SubmitButton>
          <p className="text-center text-xs text-[var(--color-muted-fg)]">
            Use the account for {preview.invitedEmail}.
          </p>
        </ActionForm>
      ) : (
        <div className="space-y-3">
          {orderedProviders.length > 0 && (
            <div className="space-y-2">
              {orderedProviders.map((p) => (
                <ActionForm key={p} action={startOAuth.bind(null, p, next)}>
                  <OAuthButton provider={p} label={PROVIDER_LABELS[p]!} />
                </ActionForm>
              ))}
              {ownAccounts && canCreate && (
                <p className="text-center text-xs text-[var(--color-muted-fg)]">
                  No account yet? You can create one on the next screen. Use {preview.invitedEmail}.
                </p>
              )}
            </div>
          )}

          {!ownAccounts && canCreate && (
            <>
              {orderedProviders.length > 0 && <OrDivider />}
              <Link href={signUpHref} className={PRIMARY_LINK}>
                Create account and join
              </Link>
            </>
          )}

          {!canCreate && (
            <Banner tone="info">
              This installation is not creating new accounts, so this invitation works only with an
              account you already have. If you have none, ask whoever invited you: their administrator
              has to allow invited people to sign up.
            </Banner>
          )}

          <p className="pt-1 text-center text-sm text-[var(--color-muted-fg)]">
            Already have an account?{' '}
            <Link href={signInHref} className="font-medium text-[var(--color-fg)] underline">
              Sign in
            </Link>
          </p>
        </div>
      )}
    </AuthCard>
  );
}
