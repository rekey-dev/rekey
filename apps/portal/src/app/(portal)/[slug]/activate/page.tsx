/**
 * GET /<slug>/activate?user_code=<code>
 *
 * Where a CLI, a TV or an app without a browser sends its user (RFC 8628):
 * sign in, type the code it shows, see what is asking, then allow or deny.
 */

import * as React from 'react';
import { notFound, redirect } from 'next/navigation';
import { getPortalConfig } from '@/lib/config';
import { getPortalUser } from '@/lib/session';
import { isSessionRefusal } from '@/lib/devices';
import { NEEDS_DEVICE_SESSION, oauthCall, shownClientName, type ConsentRequest } from '@/lib/authorize-request';
import { activateSignInPath, userCodeOf } from '@/lib/activate-paths';
import { activateErrorCopy } from '@/lib/activate-copy';
import { allowDeviceAction, denyDeviceAction, switchAccountForDeviceAction } from '@/lib/activate-actions';
import { ActForChoice, ConsentScope } from '@/components/consent-details';
import { Banner } from '@/components/banner';
import { SubmitButton } from '@/components/submit-button';

export const dynamic = 'force-dynamic';

const SWITCHED_OFF = new Set(['DEVICE_AUTHORIZATION_DISABLED', 'MCP_NOT_FOUND']);

function Notice({ heading, children }: { heading: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="portal-auth">
      <h1 className="portal-title">{heading}</h1>
      <p role="status" className="text-sm text-[var(--color-muted-fg)]">
        {children}
      </p>
    </div>
  );
}

function CodeForm({ error, typed }: { error?: string | undefined; typed?: string | undefined }): React.JSX.Element {
  return (
    <div className="portal-auth">
      <h1 className="portal-title">Enter the code on your device</h1>
      {error && <Banner tone="error">{error}</Banner>}
      <form method="get" className="space-y-4">
        <label className="block space-y-1.5">
          <span className="portal-label">Code</span>
          <input
            name="user_code"
            required
            maxLength={16}
            placeholder="XXXX-XXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            defaultValue={typed}
            className="portal-input font-mono"
          />
        </label>
        <SubmitButton pendingLabel="Checking…" className="w-full">
          Continue
        </SubmitButton>
      </form>
      <p className="text-sm text-[var(--color-muted-fg)]">
        You will see what is asking before anything is allowed.
      </p>
    </div>
  );
}

export default async function ActivatePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { slug } = await params;
  const sp = await searchParams;
  const config = await getPortalConfig(slug);
  if (!config) notFound();
  const appName = config.branding.displayName || config.name;

  if (sp.done === 'allowed') {
    return (
      <Notice heading="You can go back to your device">
        If you pressed Allow, it is signed in within a few seconds. You can close this tab.
      </Notice>
    );
  }
  if (sp.done === 'denied') return <Notice heading="Nothing was shared">The device was refused. You can close this tab.</Notice>;

  const typed = typeof sp.user_code === 'string' ? sp.user_code : undefined;
  const code = userCodeOf(typed);
  const session = await getPortalUser(slug);
  if (!session) redirect(activateSignInPath(slug, code));
  if (!code) {
    return <CodeForm error={typed ? activateErrorCopy('DEVICE_USER_CODE_INVALID') : undefined} typed={typed?.slice(0, 16)} />;
  }

  const preview = await oauthCall<ConsentRequest & { user_code: string }>(
    config,
    'device/preview',
    { user_code: code },
    session.accessToken,
  );
  if (!preview.ok) {
    if (isSessionRefusal(preview.code)) {
      return (
        <div className="portal-auth">
          <h1 className="portal-title">Sign in again to continue</h1>
          <p className="text-sm text-[var(--color-muted-fg)]">Your session has ended. Sign in again to come back to this code.</p>
          <form action={switchAccountForDeviceAction.bind(null, slug, code)}>
            <SubmitButton pendingLabel="Signing out…" className="w-full">
              Sign in again
            </SubmitButton>
          </form>
        </div>
      );
    }
    if (preview.code === NEEDS_DEVICE_SESSION) {
      return (
        <Notice heading="This device cannot be approved here">
          {appName} signs in from the app itself, so another device cannot be approved on this page.
        </Notice>
      );
    }
    if (SWITCHED_OFF.has(preview.code)) {
      return <Notice heading="Signing in with a code is not available">{appName} does not offer it. Sign in another way.</Notice>;
    }
    return <CodeForm error={activateErrorCopy(preview.code)} />;
  }

  const request = preview.data;
  const client = shownClientName(request.client_name);
  const error = typeof sp.error === 'string' ? sp.error : undefined;

  return (
    <div className="mx-auto max-w-md space-y-5 pt-10">
      <h1 className="portal-title">
        {request.resource
          ? `Let an app on another device use ${request.resource.name} as you?`
          : `Allow another device access to your ${appName} account?`}
      </h1>

      {error && <Banner tone="error">{activateErrorCopy(error)}</Banner>}

      <dl className="space-y-4 text-sm">
        <div className="space-y-1">
          <dt className="font-medium text-[var(--color-fg)]">App requesting access</dt>
          <dd className="break-words text-[var(--color-fg)]">{client ?? 'An app that gave no name'}</dd>
          <dd className="text-[var(--color-muted-fg)]">Apps choose their own names and nobody checks them, so go by the code.</dd>
        </div>
        <div className="space-y-1">
          <dt className="font-medium text-[var(--color-fg)]">Your device must be showing this code</dt>
          <dd className="font-mono text-lg text-[var(--color-fg)]">{request.user_code}</dd>
        </div>
        <ConsentScope request={request} appName={appName} />
      </dl>

      <form action={switchAccountForDeviceAction.bind(null, slug, code)}>
        <SubmitButton variant="secondary" pendingLabel="Signing out…" className="w-full">
          Not you? Use a different account
        </SubmitButton>
      </form>

      <p className="text-sm text-[var(--color-fg)]">
        <strong>Continue only if you started this yourself, on your own device.</strong> If someone sent you this code or
        this link, choose Deny: allowing it would sign them in as you.
      </p>

      <div className="flex gap-3">
        <form action={allowDeviceAction.bind(null, slug, code)} className="flex-1 space-y-3">
          <ActForChoice organizations={request.organizations} />
          <SubmitButton pendingLabel="Allowing…" className="w-full">
            Allow
          </SubmitButton>
        </form>
        <form action={denyDeviceAction.bind(null, slug, code)} className="flex-1 self-end">
          <SubmitButton variant="secondary" pendingLabel="Denying…" className="w-full">
            Deny
          </SubmitButton>
        </form>
      </div>
    </div>
  );
}
