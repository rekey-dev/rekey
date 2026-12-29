import * as React from 'react';
import { redirect } from 'next/navigation';
import { errorQuery, readErrorFlash, api, PanelApiError, getApplication } from '@/lib/api';
import { Modal } from '@/components/Modal';
import { ApiErrorText } from '@/components/api-error';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { AddressListField } from '@/components/AddressListField';
import { ClientSecretField } from '@/components/ClientSecretField';
import { addressLines } from '@/lib/address-lines';
import { savedStateKey } from '@/lib/saved-state-key';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { SavedBanner } from '@/components/SavedBanner';
import { PageHeader } from '@/components/PageHeader';
import { Card } from '@/components/Card';
import { Badge } from '@/components/Badge';
import { CopyButton } from '@/components/CopyButton';
import { OAuthPortalOption } from '@/components/OAuthPortalOption';
import { MoreOptions } from '@/components/MoreOptions';
import { Icon } from '@/components/Icon';
import { SINGLE_CALLBACK_HOST_PROVIDERS, portalSignInUrls } from '@/lib/oauth-portal';

type ProviderName =
  | 'google'
  | 'github'
  | 'microsoft'
  | 'discord'
  | 'gitlab'
  | 'slack'
  | 'apple'
  | 'oidc';

interface ProviderInfo {
  name: ProviderName;
  label: string;
  hint: string;
  /** Where to send operators to fetch credentials. */
  consoleUrl: string;
  needsIssuerUrl?: boolean;
}

const PROVIDERS: ProviderInfo[] = [
  {
    name: 'google',
    label: 'Google',
    hint: 'Sign in with Google. Uses OpenID Connect, with no userinfo round-trip.',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
  },
  {
    name: 'github',
    label: 'GitHub',
    hint: 'Sign in with GitHub. Email is fetched via the /user/emails endpoint.',
    consoleUrl: 'https://github.com/settings/developers',
  },
  {
    name: 'microsoft',
    label: 'Microsoft',
    hint: 'Multi-tenant Azure AD (common endpoint). For single-tenant Azure, use OIDC with your tenant URL.',
    consoleUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  },
  {
    name: 'discord',
    label: 'Discord',
    hint: 'Sign in with Discord. Uses /users/@me with the verified-email guard.',
    consoleUrl: 'https://discord.com/developers/applications',
  },
  {
    name: 'gitlab',
    label: 'GitLab',
    hint: 'Sign in with gitlab.com. For self-hosted GitLab, use OIDC with your instance URL.',
    consoleUrl: 'https://gitlab.com/-/profile/applications',
  },
  {
    name: 'slack',
    label: 'Slack',
    hint: '"Sign in with Slack", via Slack\'s OIDC endpoints. Email + name only, no workspace permissions.',
    consoleUrl: 'https://api.slack.com/apps',
  },
  {
    name: 'apple',
    label: 'Apple',
    hint: 'Sign in with Apple. Needs a Services ID and a private key from a paid Apple Developer account. Apple posts the code to your redirect URI as a form, so that route must accept POST.',
    consoleUrl: 'https://developer.apple.com/account/resources/identifiers/list/serviceId',
  },
  {
    name: 'oidc',
    label: 'Generic OIDC',
    hint: 'Any OpenID Connect issuer (Okta, Auth0, Keycloak, Authentik, Cognito, …). Rekey finds its endpoints from /.well-known/openid-configuration.',
    consoleUrl: '',
    needsIssuerUrl: true,
  },
];

async function setOauth(applicationId: string, formData: FormData): Promise<void> {
  'use server';
  const provider = String(formData.get('provider') ?? '');
  const clientId = String(formData.get('clientId') ?? '').trim();
  const clientSecret = String(formData.get('clientSecret') ?? '').trim();
  const redirectUri = String(formData.get('redirectUri') ?? '').trim();
  const issuerUrl = String(formData.get('issuerUrl') ?? '').trim();

  if (!provider || !clientId || !redirectUri) {
    redirect(`/applications/${applicationId}/oauth?error=missing&newOauth_${provider}=1`);
  }
  const body: Record<string, unknown> = {
    clientId,
    // Left out when blank, which keeps the stored secret.
    ...(clientSecret && { clientSecret }),
    redirectUri,
    additionalRedirectUris: addressLines(formData, 'additionalRedirectUris'),
    hostedPortal: formData.get('hostedPortal') === 'on',
  };
  if (provider === 'apple') {
    body.teamId = String(formData.get('teamId') ?? '').trim();
    body.keyId = String(formData.get('keyId') ?? '').trim();
  }
  if (provider === 'oidc') {
    if (!issuerUrl) {
      redirect(`/applications/${applicationId}/oauth?error=missing_issuer&newOauth_oidc=1`);
    }
    body.issuerUrl = issuerUrl;
    // Always sent for OIDC, so emptying the box turns the exchange off.
    body.tokenExchangeAudiences = String(formData.get('tokenExchangeAudiences') ?? '')
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    // Always sent for OIDC, so unticking turns it off.
    body.trustIssuerEmails = formData.get('trustIssuerEmails') === 'on';
  }
  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/oauth-config/${encodeURIComponent(provider)}`,
      body,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/oauth?${await errorQuery(err, { [`newOauth_${provider}`]: '1' })}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/oauth?saved=${provider}`);
}

async function removeOauth(applicationId: string, provider: string): Promise<void> {
  'use server';
  await api({
    method: 'DELETE',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/oauth-config/${encodeURIComponent(provider)}`,
  });
  redirect(`/applications/${applicationId}/oauth`);
}

const ERR: Record<string, string> = {
  missing: 'The client ID and the redirect URI are required.',
  OAUTH_CLIENT_SECRET_REQUIRED: 'Enter the client secret. It is needed when you add a provider, and when you change its client ID or issuer URL. For Apple, that is the private key, with the Services ID, Team ID or Key ID.',
  missing_issuer: 'The OIDC provider requires an issuer URL.',
  TENANT_ROLE_INSUFFICIENT: 'Only workspace owners and admins, or members with Full access to this product, can change sign-in providers.',
  APPLICATION_NOT_FOUND: 'Product not found.',
  FST_ERR_VALIDATION: 'One or more fields are invalid. Check the values and try again.',
};

export default async function OAuthPage({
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
  const saved = typeof sp.saved === 'string' ? sp.saved : undefined;

  const app = await getApplication(id);
  const configured = (app.oauthConfig ?? {}) as Record<string, ProviderConfig>;
  const portalUrls = portalSignInUrls(app);

  /**
   * A concrete redirect URI to suggest, derived from the Application's own
   * configured origin.
   *
   * The panel cannot KNOW this value: the route belongs to the operator's app
   * and the path is theirs to choose. But "type a URL you have not been told
   * the shape of" is how the commonest failure happens: registering
   * `https://yourapp.com/oauth/callback` when the app actually serves
   * `/api/auth/oauth/<provider>/callback` returns a 404 with the provider's
   * `code` sitting in the query string and nothing to explain it.
   *
   * So: offer the shape rekey.dev itself uses, on the origin this Application
   * already declares, and label it a suggestion rather than the answer.
   *
   * The precedence is NOT invented here. It mirrors `apps/api/src/lib/
   * app-url.ts`, which answers the same question for transactional email
   * links: the operator-set `appUrl` wins, and the ORIGIN of
   * `redirectUrls[0]` is the sanctioned inference behind it ("already the
   * customer's own app, vetted by the operator as the post-sign-in redirect
   * allowlist"). Deriving from `redirectUrls` alone, as this first did, skips
   * the field an operator explicitly set and can suggest a different host
   * than the one they nominated.
   *
   * Null when neither resolves. A suggestion built from nothing would be a
   * placeholder domain, and the rule next door in the auth config is explicit
   * that a link pointing somewhere wrong is worse than no link.
   */
  const appOrigin = (() => {
    const candidates = [app.authConfig?.appUrl, app.authConfig?.redirectUrls?.[0]];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const url = new URL(candidate);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
        return url.origin;
      } catch {
        // Unparseable jsonb value: fall through to the next rung rather than
        // trusting it, same as normalise() does API-side.
      }
    }
    return null;
  })();

  return (
    <div className="space-y-6">
      <PageHeader
        level={2}
        title="Sign-in providers"
        description="Optional: let customers sign in with an account they already have, such as Google or GitHub. Each provider needs a client ID and secret from its developer console, and a matching redirect URI. Secrets are stored encrypted and never shown again, in the panel or by the API. An edit keeps the stored secret unless you enter a new one."
      />

      {saved && <SavedBanner message={`${saved} configuration saved.`} />}

      {/* The redirect URI is the single commonest thing to get wrong here, and
          it fails in a way that explains nothing: the provider bounces the
          browser to a URL the app does not serve, so the operator sees a 404
          carrying a `code` query parameter. Stating the rule once, at the top,
          costs a paragraph and saves that. */}
      <div
        role="note"
        className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-4 py-3 text-sm text-[var(--color-muted-fg)]"
      >
        <span className="font-medium text-[var(--color-fg)]">
          The redirect URI must be identical in three places.
        </span>{' '}
        The provider&apos;s console, the field below, and a route your own app
        actually serves. It is <strong>your</strong> app&apos;s URL, never a Rekey one:
        the provider sends the browser back to your server, which then hands Rekey
        the <code className="font-mono text-xs">code</code>. Providers compare the
        string byte for byte, so a trailing slash or a <code className="font-mono text-xs">www.</code>
        {' '}is a hard failure.
        {appOrigin && (
          <>
            {' '}Following the pattern rekey.dev itself uses, that would be{' '}
            <code className="font-mono text-xs text-[var(--color-fg)]">
              {appOrigin}/api/auth/oauth/&lt;provider&gt;/callback
            </code>
            .
          </>
        )}
      </div>

      <p className="text-sm text-[var(--color-muted-fg)]">
        Your sign-in page does not need its own list of these. It can read the
        providers saved here, names only, from{' '}
        <code className="font-mono text-xs text-[var(--color-fg)]">GET /api/v1/auth/oauth/providers</code>
        {' '}with the publishable key, and{' '}
        <code className="font-mono text-xs">&lt;SignIn&gt;</code> from{' '}
        <code className="font-mono text-xs">@rekey.dev/react</code> does it for you. A provider appears
        there once both its client ID and secret are saved.{' '}
        <a
          className="underline"
          href="https://rekey.dev/docs/api"
          target="_blank"
          rel="noreferrer"
        >
          API reference
        </a>
      </p>

      {Object.keys(configured).length === 0 && (
        <p className="text-sm text-[var(--color-muted-fg)]">
          No providers yet. Add one below to let customers sign in with Google, GitHub or another
          account. Password sign-in works without any.
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        {PROVIDERS.map((p) => {
          const cfg = configured[p.name];
          const isConfigured = !!cfg;
          const reopenError = sp[`newOauth_${p.name}`] === '1' ? error : undefined;
          return (
            <Card key={p.name} className="flex flex-col gap-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="font-medium text-[var(--color-fg)]">{p.label}</p>
                    {isConfigured ? (
                      <Badge tone="success" dot>configured</Badge>
                    ) : (
                      <Badge tone="neutral">not configured</Badge>
                    )}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--color-muted-fg)]">{p.hint}</p>
                  {isConfigured && (
                    <div className="mt-2 space-y-0.5 break-all font-mono text-xs text-[var(--color-muted-fg)]">
                      <p>clientId: {cfg.clientId}</p>
                      <p>redirect: {cfg.redirectUri}</p>
                      {cfg.additionalRedirectUris?.map((uri) => <p key={uri}>also redirects to: {uri}</p>)}
                      {cfg.issuerUrl && <p>issuer: {cfg.issuerUrl}</p>}
                      {cfg.teamId && <p>team: {cfg.teamId}</p>}
                      {cfg.keyId && <p>key: {cfg.keyId}</p>}
                      {(cfg.tokenExchangeAudiences?.length ?? 0) > 0 && (
                        <p>token exchange for: {cfg.tokenExchangeAudiences!.join(', ')}</p>
                      )}
                      {cfg.hostedPortal === true && <p>offered in the hosted portal</p>}
                      {cfg.trustIssuerEmails === true && (
                        <p className="text-amber-700 dark:text-amber-400">trusts every email from this issuer</p>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div className="mt-auto flex items-center gap-3">
                <Modal
                  trigger={isConfigured ? 'Edit' : 'Configure'}
                  triggerClassName="inline-block rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]"
                  modalKey={`newOauth_${p.name}`}
                  title={`${isConfigured ? 'Edit' : 'Configure'} ${p.label}`}
                  description={p.hint}
                >
                  <ConfigForm
                    key={savedStateKey(cfg ?? null)}
                    applicationId={id}
                    provider={p}
                    existing={cfg ?? null}
                    suggestedRedirectUri={
                      appOrigin ? `${appOrigin}/api/auth/oauth/${p.name}/callback` : null
                    }
                    error={reopenError}
                    errorDetail={errorDetail}
                    errorFix={errorFix}
                    portalUrls={portalUrls}
                  />
                </Modal>
                {p.consoleUrl && (
                  <a
                    href={p.consoleUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]"
                  >
                    Provider console <Icon name="external-link" size={14} className="inline align-[-2px]" />
                  </a>
                )}
                {isConfigured && (
                  <ActionForm action={removeOauth.bind(null, id, p.name)} className="ml-auto">
                    <TypedConfirmButton
                      expected={p.name}
                      title={`Remove ${p.label}?`}
                      description={`Customers can no longer sign in with ${p.label}. Anyone already signed in stays signed in, and their accounts are kept. To restore it, paste the client ID and secret again.`}
                      triggerLabel="Remove"
                      confirmLabel={`Remove ${p.label}`}
                    />
                  </ActionForm>
                )}
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

function ConfigForm({
  applicationId,
  provider,
  existing,
  suggestedRedirectUri,
  error, errorDetail, errorFix,
  portalUrls,
}: {
  applicationId: string;
  provider: ProviderInfo;
  existing: ProviderConfig | null;
  portalUrls: string[];
  /** Concrete value to offer, or null when no origin is configured yet. */
  suggestedRedirectUri: string | null;
  error?: string;
  errorDetail?: string;
  errorFix?: string;
}): React.JSX.Element {
  const isOidc = provider.name === 'oidc';
  const isApple = provider.name === 'apple';
  const hasPortal = portalUrls.length > 0;
  const hasMoreOptions = isOidc || hasPortal;
  const moreSummary = isOidc
    ? `Token exchange, trusted emails${hasPortal ? ', hosted portal' : ''}`
    : 'Hosted portal';
  const portalOption = (
    <OAuthPortalOption
      providerLabel={provider.label}
      portalUrls={portalUrls}
      offered={existing?.hostedPortal === true}
      singleCallbackHost={SINGLE_CALLBACK_HOST_PROVIDERS.has(provider.name)}
    />
  );
  return (
    <ActionForm action={setOauth.bind(null, applicationId)} className="space-y-3">
      <input type="hidden" name="provider" value={provider.name} />

      {error && (
        <p role="alert" className="rounded-md border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
        </p>
      )}

      <Field
        label={isApple ? 'Services ID' : 'Client ID'}
        hint={
          isApple
            ? 'The identifier of the Services ID you made for this product, such as com.example.signin. Not the App ID.'
            : "From the provider's developer console."
        }
      >
        <input
          type="text"
          name="clientId"
          required
          autoFocus
          defaultValue={existing?.clientId ?? ''}
          className={inputCls}
        />
      </Field>

      {isApple && (
        <>
          <Field label="Team ID" hint="10 characters, shown under Membership details in your Apple Developer account.">
            <input
              type="text"
              name="teamId"
              required
              pattern="[A-Z0-9]{10}"
              defaultValue={existing?.teamId ?? ''}
              className={inputCls}
            />
          </Field>
          <Field label="Key ID" hint="10 characters, shown next to the Sign in with Apple key you made.">
            <input
              type="text"
              name="keyId"
              required
              pattern="[A-Z0-9]{10}"
              defaultValue={existing?.keyId ?? ''}
              className={inputCls}
            />
          </Field>
        </>
      )}

      <ClientSecretField saved={existing} className={inputCls} privateKey={isApple} />

      {/* The single most misread field on this page, and the reason is that
          the answer is counter-intuitive on Rekey Cloud: it is YOUR app's URL,
          never a rekey.dev one. The provider redirects the browser back to
          your server, which then posts the `code` to Rekey's
          /auth/oauth/:provider/callback. Rekey never receives the redirect, so
          pointing this at rekey.dev or at the API host silently breaks the
          flow with an upstream mismatch that names neither side. */}
      <Field
        label="Redirect URI"
        hint="Your own app's callback URL, not a Rekey one. The provider sends the browser back here; your server then hands Rekey the code. Register this exact string in the provider console too: they compare byte for byte, so a trailing slash or a www. is a hard failure."
      >
        <input
          type="url"
          name="redirectUri"
          required
          defaultValue={existing?.redirectUri ?? suggestedRedirectUri ?? ''}
          placeholder={suggestedRedirectUri ?? `https://yourapp.com/api/auth/oauth/${provider.name}/callback`}
          className={inputCls}
        />
        {/* Prefilled, not just hinted. An operator who has to compose this
            string from a description is the one who registers
            `/oauth/callback` and gets a 404 carrying the provider's `code`.
            Copyable because the SAME string has to be pasted into the
            provider's console, and retyping is where the trailing slash and
            the stray `www.` come from. */}
        {/* Explicitly conditional wording. The origin is INFERRED from the
            Application's own settings, and the callback can legitimately live
            on a different host than the one an operator nominated for
            sign-in redirects. A suggestion presented as the answer would be
            confidently wrong for those deployments, which is worse than the
            silent 404 this whole change exists to prevent. */}
        {suggestedRedirectUri && !existing && (
          <p className="mt-1 flex items-center gap-2 text-xs text-[var(--color-muted-fg)]">
            <span>
              If your app serves this route, register it at {provider.label} too:
            </span>
            <code className="truncate font-mono text-[0.7rem] text-[var(--color-fg)]">
              {suggestedRedirectUri}
            </code>
            <CopyButton value={suggestedRedirectUri} label="Copy" />
          </p>
        )}
      </Field>

      <AddressListField
        kind="redirect"
        name="additionalRedirectUris"
        label="Additional redirect URIs"
        initial={existing?.additionalRedirectUris ?? []}
        placeholder="http://127.0.0.1:47613/oauth/callback"
        addLabel="Add redirect URI"
        empty="Only the redirect URI above is accepted."
        hint={
          <>
            For another app that uses {provider.label} on this product, such as a desktop app next to your website. The
            app names one of these as <code className="font-mono text-[0.7rem]">redirectUri</code>; every other sign-in
            keeps using the one above. Use https, or http on 127.0.0.1, [::1] or localhost for a desktop app, which must
            also use PKCE. Each is compared exactly.{' '}
            {provider.name === 'github'
              ? 'A GitHub OAuth App holds one callback URL, so register a GitHub App, which holds several, and list each one there.'
              : `Register each one at ${provider.label} too.`}
          </>
        }
      />

      {provider.needsIssuerUrl && (
        <Field
          label="Issuer URL"
          hint="The base URL of your OpenID Connect issuer. Rekey reads /.well-known/openid-configuration from here to find its sign-in and token endpoints."
        >
          <input
            type="url"
            name="issuerUrl"
            required
            defaultValue={existing?.issuerUrl ?? ''}
            placeholder="https://login.example.com"
            className={inputCls}
          />
        </Field>
      )}

      {hasMoreOptions ? (
        <MoreOptions
          form="oauth-provider"
          summary={moreSummary}
          mustOpen={
            (existing?.tokenExchangeAudiences?.length ?? 0) > 0 ||
            existing?.trustIssuerEmails === true ||
            (hasPortal && existing?.hostedPortal === true)
          }
        >
          {isOidc && (
            <Field
              label="Token exchange audiences"
              hint="Optional. Lets an app that signs its own users in against this issuer directly trade the issuer's access token for a Rekey session. List the client IDs the issuer issues those tokens to, one per line: its UserInfo answer must name one of them. Empty keeps the exchange off."
            >
              <textarea
                name="tokenExchangeAudiences"
                rows={2}
                defaultValue={(existing?.tokenExchangeAudiences ?? []).join('\n')}
                placeholder="my-desktop-app"
                className={inputCls}
              />
            </Field>
          )}

          {isOidc && (
            <div className="space-y-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-2">
              <label className="flex items-center gap-2 text-xs font-medium text-[var(--color-fg)]">
                <input type="checkbox" name="trustIssuerEmails" defaultChecked={existing?.trustIssuerEmails === true} />
                Trust every email address from this issuer
              </label>
              <p className="text-xs text-amber-700 dark:text-amber-400">
                For an issuer you run yourself, such as your own website, that does not send{' '}
                <code className="font-mono text-[0.7rem]">email_verified: true</code>. Without this, its customers get{' '}
                <code className="font-mono text-[0.7rem]">OAUTH_EMAIL_NOT_VERIFIED</code>. An explicit{' '}
                <code className="font-mono text-[0.7rem]">email_verified: false</code> is still refused.{' '}
                <strong>Security risk:</strong> anyone who can put an address on an account at this issuer, without
                proving they own it, can sign in to and take over the customer with that address here, including
                password accounts, which lose their password when claimed. Those customers are marked verified, pass{' '}
                <code className="font-mono text-[0.7rem]">requireEmailVerification</code>, and are reported as verified
                to apps that sign in through Rekey. Turn on only if the issuer never lets that happen. Saving a new
                issuer URL turns this off; save again with it ticked to trust the new issuer.
              </p>
            </div>
          )}

          {portalOption}
        </MoreOptions>
      ) : (
        portalOption
      )}

      <div className="flex items-center gap-2 pt-2">
        <SubmitButton pendingLabel="Saving…">{existing ? 'Save changes' : 'Add provider'}</SubmitButton>
      </div>
    </ActionForm>
  );
}

type ProviderConfig = {
  clientId: string;
  teamId?: string;
  keyId?: string;
  redirectUri: string;
  additionalRedirectUris?: string[];
  issuerUrl?: string;
  hostedPortal?: boolean;
  tokenExchangeAudiences?: string[];
  trustIssuerEmails?: boolean;
};

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm font-mono text-[var(--color-fg)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium text-[var(--color-fg)]">{label}</span>
      {children}
      {hint && <span className="block text-xs text-[var(--color-muted-fg)]">{hint}</span>}
    </label>
  );
}
