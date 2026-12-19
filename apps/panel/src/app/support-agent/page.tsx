/**
 * Where the panel sends an account that is a support agent in its active
 * workspace, and where accepting a support invitation lands.
 *
 * Such an account has one use for the operator panel, its own account pages
 * (two-factor, passkeys, password, sessions): the API refuses it everywhere
 * else outside the support portal's own routes. This page is one screen of
 * what is left to do before the portal opens (confirm the email address, add
 * a second factor where a portal requires one) and the portals to open, each
 * through the sign-in handoff so the agent arrives signed in. With nothing
 * left to do and exactly one portal, it forwards there at once. It sits
 * outside the authed layout. The layouts of the workspace sections redirect
 * here (`lib/workspace-member.ts`).
 */

import * as React from 'react';
import { Icon } from '@/components/Icon';
import Link from '@/components/Link';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ACCESS_COOKIE, getMe } from '@/lib/api';
import { sendConfirmationEmail } from '@/lib/send-confirmation-email';
import { ActionForm } from '@/components/ActionForm';
import { AuthCard } from '@/components/AuthCard';
import { SubmitButton } from '@/components/SubmitButton';
import {
  getMySupportPortals,
  supportPortalBase,
  supportPortalSignInUrl,
  type MySupportPortal,
} from '@/lib/support-portal';
import { switchWorkspace } from '../workspace-actions';

export const metadata: Metadata = { title: 'Support portal · Rekey' };

const PRIMARY =
  'block w-full rounded-md bg-[var(--color-primary)] px-4 py-2.5 text-center text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] transition-colors';
const PLAIN =
  'block w-full rounded-md border border-[var(--color-border)] px-4 py-2.5 text-center text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] disabled:opacity-60';

/** One line of the checklist: done, or what to do and where. */
function Step({
  done,
  title,
  children,
}: {
  done: boolean;
  title: string;
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-xs ${
          done
            ? 'border-[var(--color-primary)] bg-[var(--color-primary)] text-[var(--color-primary-fg)]'
            : 'border-[var(--color-border)]'
        }`}
      >
        {done ? <Icon name="check" size={14} /> : null}
      </span>
      <div className="min-w-0 space-y-1 text-sm">
        <p className={done ? 'text-[var(--color-muted-fg)]' : 'font-medium'}>
          {title}
          <span className="sr-only">{done ? ' (done)' : ' (to do)'}</span>
        </p>
        {!done && children}
      </div>
    </li>
  );
}

export default async function SupportAgentPage(): Promise<React.JSX.Element> {
  const jar = await cookies();
  if (!jar.get(ACCESS_COOKIE)?.value) redirect('/login?next=%2Fsupport-agent');

  const [me, mine] = await Promise.all([getMe(), getMySupportPortals()]);
  // Not a support agent in this workspace after all (they were made a
  // workspace member, or switched to a workspace where they are one).
  if (me.memberships.find((m) => m.tenantId === me.activeTenantId)?.kind !== 'SUPPORT') redirect('/applications');

  const base = supportPortalBase();
  const workspaceName = me.memberships.find((m) => m.tenantId === me.activeTenantId)?.tenantName ?? 'this workspace';
  // Workspaces where this account is a member and uses this panel.
  const memberOf = me.memberships.filter((m) => m.tenantId !== me.activeTenantId && m.kind !== 'SUPPORT');

  const here = mine.portals.filter((p) => p.enabled);
  const elsewhere = mine.elsewhere.filter((p) => p.enabled);
  const usable: MySupportPortal[] = [...here, ...elsewhere];

  // What is left before the portal opens. Confirming the address only where
  // this deployment locks something until it is confirmed (adding a second
  // factor among them); a second factor only where a portal this agent can
  // use asks for one.
  const confirmEmail = !me.user.emailVerified && me.emailConfirmation.required;
  const secondFactor = !mine.hasSecondFactor && usable.some((p) => p.requireMfa);
  const outstanding = confirmEmail || secondFactor;

  // Nothing left to do, one place to go and nothing else to choose: go there,
  // signed in. The account pages stay reachable at `/account/security`, which
  // the portal links to where its deployment sets `PANEL_URL`.
  if (base && !outstanding && usable.length === 1 && memberOf.length === 0) {
    redirect(supportPortalSignInUrl(base, usable[0]!.slug));
  }

  // Three different reasons there is nothing to open, and three different
  // things to ask for.
  const nothingToOpen =
    mine.portals.length + mine.elsewhere.length === 0
      ? 'You have no support level on any product right now, so there is no support portal for you to open. Ask a workspace owner or admin to give you one.'
      : usable.length === 0
        ? 'The support portal is switched off for now. Ask a workspace owner or admin.'
        : 'This panel does not know the support portal’s address. Ask a workspace owner or admin for it.';

  const openLabel = (p: MySupportPortal): string => (p.name.endsWith('Support') ? `Open ${p.name}` : `Open ${p.name} support`);

  return (
    <AuthCard
      title={memberOf.length > 0 ? `Support for ${workspaceName}` : 'Your account is for the support portal'}
      subtitle={
        memberOf.length > 0
          ? `In ${workspaceName} you are a support agent: you help its customers in the support portal. Your other workspaces are below.`
          : `In ${workspaceName} you are a support agent: you help its customers in the support portal. This panel is only for your account settings.`
      }
      spacing="sm"
    >
      {outstanding && (
        <section aria-labelledby="before-you-start" className="space-y-3">
          <h2 id="before-you-start" className="text-sm font-semibold">
            Before you start
          </h2>
          <ol className="space-y-3">
            {me.emailConfirmation.required && (
              <Step done={!confirmEmail} title="Confirm your email address">
                <p className="text-[var(--color-muted-fg)]">
                  {me.emailConfirmation.byEmail
                    ? `We send a link to ${me.user.email}.`
                    : 'Ask a workspace owner or admin how to confirm it on this deployment.'}
                </p>
                {me.emailConfirmation.byEmail && (
                  <ActionForm action={sendConfirmationEmail}>
                    <SubmitButton
                      pendingLabel="Sending…"
                      className="font-medium text-[var(--color-primary)] underline disabled:opacity-60"
                    >
                      Send confirmation email
                    </SubmitButton>
                  </ActionForm>
                )}
              </Step>
            )}
            {usable.some((p) => p.requireMfa) && (
              <Step done={!secondFactor} title="Set up two-factor sign-in">
                <p className="text-[var(--color-muted-fg)]">
                  {usable.length === 1 ? 'This support portal requires' : 'A support portal you use requires'} an
                  authenticator app or a passkey on your account.
                  {confirmEmail ? ' Confirm your email first.' : ''}
                </p>
                {/* The account pages have a "Back to the support portal" link
                    that returns here. */}
                <Link href="/account/security" className="font-medium text-[var(--color-primary)] underline">
                  Set up two-factor sign-in
                </Link>
              </Step>
            )}
          </ol>
        </section>
      )}

      {base && usable.length > 0 ? (
        <div className="space-y-2">
          {here.map((p) => (
            <a key={p.slug} href={supportPortalSignInUrl(base, p.slug)} className={outstanding ? PLAIN : PRIMARY}>
              {openLabel(p)}
            </a>
          ))}
          {elsewhere.length > 0 && (
            <>
              {here.length > 0 && <p className="pt-2 text-sm text-[var(--color-muted-fg)]">In your other workspaces</p>}
              {elsewhere.map((p) => (
                <a key={p.slug} href={supportPortalSignInUrl(base, p.slug)} className={PLAIN}>
                  {openLabel(p)} <span className="text-[var(--color-muted-fg)]">· {p.tenantName}</span>
                </a>
              ))}
            </>
          )}
          {outstanding && (
            <p className="text-xs text-[var(--color-muted-fg)]">
              The portal may turn you away until the steps above are done.
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm text-[var(--color-muted-fg)]">{nothingToOpen}</p>
      )}

      {/* Two-factor, passkeys, password and sessions. The portal can require a
          second factor and has no page to add one, so this is where an agent
          does it. */}
      <Link href="/account/security" className={PLAIN}>
        Account and security
      </Link>

      {memberOf.length > 0 && (
        <div className="space-y-2 border-t border-[var(--color-border)] pt-4">
          <p className="text-sm text-[var(--color-muted-fg)]">Your other workspaces</p>
          {memberOf.map((m) => (
            <ActionForm key={m.tenantId} action={switchWorkspace}>
              <input type="hidden" name="tenantId" value={m.tenantId} />
              <SubmitButton pendingLabel="Switching…" className={PLAIN}>
                Switch to {m.tenantName}
              </SubmitButton>
            </ActionForm>
          ))}
        </div>
      )}

      <form action="/sign-out" method="post">
        <button type="submit" className={PLAIN}>
          Sign out
        </button>
      </form>
    </AuthCard>
  );
}
