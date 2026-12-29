import * as React from 'react';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { errorQuery, readErrorFlash, api, PanelApiError, type ApiKeyRow, getApplication } from '@/lib/api';

import { CopyButton } from '@/components/CopyButton';
import { ApiErrorText } from '@/components/api-error';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { Modal } from '@/components/Modal';
import { Banner } from '@/components/Banner';
import { SectionHeader } from '@/components/Card';
import Link from '@/components/Link';
import { publicApiBase } from '../billing/shared';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { EmptyState, EmptyStateCreate } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm, type RevealResult } from '@/components/RevealActionForm';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { SubmitButton } from '@/components/SubmitButton';
import { MoreOptions } from '@/components/MoreOptions';
import { formatDate, formatDateTime } from '@/lib/date';
import { keyPrefixFor } from '@/components/EnvironmentBadge';
import { isElevatedApiKeyScope, type ElevatedApiKeyScope, type StandardApiKeyScope } from '@rekey.dev/shared-types';
import { keyScopesFromForm } from '@/lib/api-key-scopes';

/**
 * Scopes an API key can carry, mirroring `SCOPE_IMPLICATIONS` in the API's
 * `middleware/api-key-auth.ts`. The API refuses any scope outside
 * `API_KEY_SCOPES` with `API_KEY_SCOPE_UNKNOWN`, so a value here that the API
 * does not know fails the mint rather than storing an inert permission.
 *
 * `webhooks:read` is declared in the API's implication table but has no
 * `requireScope('webhooks:read')` call site anywhere, so it grants nothing
 * today. It is offered here because a key minted with it will start working if
 * that changes, and the label says what it does now.
 *
 * Write implies read (one level, not transitive), which is why ticking
 * `auth:write` alone is sufficient.
 */
const KEY_SCOPES = [
  {
    value: 'auth:read',
    label: 'auth:read',
    help: 'Read customers, sessions, and profile state.',
  },
  {
    value: 'auth:write',
    label: 'auth:write',
    help: 'Create and modify customers, OAuth links, two-factor, team accounts. Includes auth:read.',
  },
  {
    value: 'billing:read',
    label: 'billing:read',
    help: 'Read plans, subscriptions, credits, usage, and coupons.',
  },
  {
    value: 'billing:write',
    label: 'billing:write',
    help: 'Create and modify subscriptions, credits, usage, licences. Includes billing:read.',
  },
  {
    value: 'webhooks:read',
    label: 'webhooks:read',
    help: 'Reserved. No endpoint enforces this scope yet.',
  },
  {
    value: 'contacts:write',
    label: 'contacts:write',
    help: 'Add people to lists with POST /lists/:key/subscribe and read a list form.',
  },
] as const satisfies ReadonlyArray<{ value: StandardApiKeyScope; label: string; help: string }>;

// A standard scope added to shared-types and left out above fails the typecheck here.
const everyStandardScopeListed: [Exclude<StandardApiKeyScope, (typeof KEY_SCOPES)[number]['value']>] extends [never]
  ? true
  : never = true;
void everyStandardScopeListed;

/**
 * Scopes "Full access" (`*`) does NOT include, mirroring
 * `ELEVATED_API_KEY_SCOPES` in shared-types. A key holds one only if it is
 * ticked here, which is the point: `*` is on nearly every key already minted,
 * so an authority added later must be something an operator adds to one
 * key on purpose. They combine with either "Full access" or a narrow list.
 */
const ELEVATED_KEY_SCOPES = [
  {
    value: 'credits:grant',
    label: 'credits:grant',
    help: 'Grant credits to customers and team accounts with POST /credits/grant (up to 1,000,000 per call, audited per key). Not part of Full access.',
  },
  {
    value: 'email:send',
    label: 'email:send',
    help: "Send published custom email templates with POST /email/send, through this product's own email provider and within its send limits. Not part of Full access.",
  },
  {
    value: 'contacts:read',
    label: 'contacts:read',
    help: 'Read every address on a list with GET /lists/:key/members, to sync it to your email tool. Minting it needs the Lists and contacts scope. Not part of Full access.',
  },
  {
    value: 'users:manage',
    label: 'users:manage',
    help: 'Ban, unban, sign out and delete any customer from your server. Only a workspace owner can create a key with it. Not part of Full access.',
  },
  {
    value: 'data:read',
    label: 'data:read',
    help: 'Read every app data document of this product, server-only collections included. Not part of Full access.',
  },
  {
    value: 'data:write',
    label: 'data:write',
    help: 'Create, replace and delete every app data document of this product. Includes data:read. Not part of Full access.',
  },
] as const satisfies ReadonlyArray<{ value: ElevatedApiKeyScope; label: string; help: string }>;

// An elevated scope added to shared-types and left out above fails the typecheck here.
const everyElevatedScopeListed: [Exclude<ElevatedApiKeyScope, (typeof ELEVATED_KEY_SCOPES)[number]['value']>] extends [never]
  ? true
  : never = true;
void everyElevatedScopeListed;

const ERR: Record<string, string> = {
  missing: 'A key name is required.',
  EXPIRY_INVALID: 'That expiry date could not be read. Use the date picker.',
  API_KEY_LIMIT_REACHED:
    'This product already has 25 active API keys, the most allowed. Revoke one you no longer use first.',
  API_KEY_EXPIRY_IN_PAST: 'The expiry date must be in the future.',
  API_KEY_SCOPE_UNKNOWN: 'One of the selected scopes is not recognised. Reload the page and pick again.',
  PUBLIC_KEY_ROTATION_IN_GRACE:
    'A previous publishable key is still in its grace window. Confirm the forced rotation to drop it.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can manage API keys.',
  APPLICATION_NOT_FOUND: 'Product not found.',
};

const KEY_MORE_OPTIONS_ERRORS = new Set(['EXPIRY_INVALID', 'API_KEY_EXPIRY_IN_PAST', 'API_KEY_SCOPE_UNKNOWN']);

interface CreateKeyResp {
  apiKey: ApiKeyRow;
  rawKey: string;
  warning: string;
}

// No action here pairs revalidatePath with redirect: that pairing is what
// blanked this page after a key was minted (reasoning in `(authed)/layout.tsx`).
// A refusal redirects; a successful mint revalidates and returns the key.

async function rotatePublicKey(applicationId: string, force: boolean): Promise<void> {
  'use server';
  try {
    await api({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/rotate-public-key`,
      // force only when the operator confirmed a rotation while a previous key
      // is still in its grace window (the card shows the warning in that case).
      body: { force },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/api-keys?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/api-keys?e=pubkey_rotated`);
}

async function createKey(applicationId: string, formData: FormData): Promise<RevealResult> {
  'use server';
  const name = String(formData.get('name') ?? '').trim();
  if (!name) {
    redirect(`/applications/${applicationId}/api-keys?error=missing&newKey=1`);
  }

  // Scopes. The API takes `scopes: z.array(z.string()).default([])` and its
  // service turns an EMPTY array into `['*']`, so posting "nothing selected"
  // silently mints a full-access key. Only send the list when the operator
  // narrowed it; otherwise omit the field entirely so the default is explicit
  // rather than an accident of an empty checkbox group.
  // Elevated scopes ride on top of either choice (Full access does not include
  // them), or alone with "Nothing else". See `keyScopesFromForm`.
  const scopes = keyScopesFromForm({
    fullAccess: String(formData.get('fullAccess') ?? '') === '1',
    picked: formData.getAll('scopes').map(String).filter((s) => KEY_SCOPES.some((k) => k.value === s)),
    elevated: formData.getAll('elevatedScopes').map(String),
    elevatedOnly: String(formData.get('elevatedOnly') ?? '') === '1',
  });

  // Expiry. `<input type="date">` gives a bare yyyy-mm-dd; the API wants a
  // strict ISO-8601 datetime (Zod `.datetime()` rejects an offset, so it must
  // be a UTC `Z` string) and rejects anything in the past with
  // API_KEY_EXPIRY_IN_PAST. End of the chosen day, so "expires 2026-12-31"
  // means the key works throughout the 31st.
  const expiresOn = String(formData.get('expiresOn') ?? '').trim();
  let expiresAt: string | undefined;
  if (expiresOn !== '') {
    const parsed = new Date(`${expiresOn}T23:59:59.999Z`);
    if (Number.isNaN(parsed.getTime())) {
      redirect(`/applications/${applicationId}/api-keys?error=EXPIRY_INVALID&newKey=1`);
    }
    expiresAt = parsed.toISOString();
  }

  let result: CreateKeyResp;
  try {
    result = await api<CreateKeyResp>({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/api-keys`,
      // The prefix follows the application's environment; it is not a choice here.
      body: {
        name,
        ...(scopes !== undefined ? { scopes } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/api-keys?${await errorQuery(err, { newKey: '1' })}`);
    }
    throw err;
  }
  // The key goes back in this action's response, to the dialog that
  // `RevealActionForm` opens. Never a URL, never a cookie. Revalidating (and
  // not redirecting) puts the new row in the table behind the dialog.
  revalidatePath(`/applications/${applicationId}/api-keys`);
  return {
    secret: {
      title: 'Your new API key',
      value: result.rawKey,
      flag: 'apikey_created',
      notes: [
        `"${result.apiKey.name}" is in the list below. Only a hash of the key is stored.`,
        'Pass it as Authorization: Bearer <key> from your server-side code, for example via @rekey.dev/node.',
      ],
    },
  };
}

async function revokeKey(applicationId: string, keyId: string): Promise<void> {
  'use server';
  await api({
    method: 'DELETE',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/api-keys/${encodeURIComponent(keyId)}`,
  });
  redirect(`/applications/${applicationId}/api-keys?e=apikey_revoked`);
}

const CONNECT_ROW = 'flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4';
const CONNECT_LABEL = 'shrink-0 text-sm font-medium text-[var(--color-fg)] sm:w-56';
const CONNECT_HINT = 'block text-xs font-normal text-[var(--color-muted-fg)]';
const CONNECT_VALUE = 'flex min-w-0 flex-1 items-center gap-2';
const CONNECT_CODE = 'min-w-0 flex-1 break-all rounded-md bg-[var(--color-bg)] px-3 py-2 font-mono text-xs';

export default async function ApiKeysPage({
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
  // The mint modal reopens itself only when the redirect carries `newKey=1`
  // (createKey failures). Errors without it, e.g. rotatePublicKey, would
  // otherwise render invisibly inside the closed modal, so show those at page
  // level instead (never both).
  const mintModalOpen = sp.newKey === '1';
  // Earliest expiry the API will accept is "later than now"; make the picker
  // refuse a past date up front rather than round-tripping API_KEY_EXPIRY_IN_PAST.
  const tomorrowIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [keys, app] = await Promise.all([
    api<ApiKeyRow[]>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/api-keys`,
    }),
    getApplication(id),
  ]);
  const graceUntil =
    app.previousPublicKeyValidUntil && new Date(app.previousPublicKeyValidUntil) > new Date()
      ? app.previousPublicKeyValidUntil
      : null;
  const hasCors = (app.corsOrigins?.length ?? 0) > 0;
  const apiUrl = publicApiBase();

  return (
    <div className="space-y-6">
      {error && !mintModalOpen && (
        <WhileUrlHas param="error">
          <p role="alert" className="rounded-lg border border-red-300 bg-red-50 dark:bg-red-950 px-3 py-2 text-sm text-red-700 dark:text-red-300">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
          </p>
        </WhileUrlHas>
      )}
      <section aria-labelledby="connect-heading" className="space-y-3">
        <h2 id="connect-heading" className="text-sm font-semibold text-[var(--color-fg)]">
          Connect your app
        </h2>
        <dl className="divide-y divide-[var(--color-border)] rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className={CONNECT_ROW}>
            <dt className={CONNECT_LABEL}>
              API URL
              <span className={CONNECT_HINT}>Where the SDK sends requests</span>
            </dt>
            <dd className={CONNECT_VALUE}>
              {apiUrl ? (
                <>
                  <code className={CONNECT_CODE}>{apiUrl}</code>
                  <CopyButton value={apiUrl} label="Copy" />
                </>
              ) : (
                <span className="text-xs text-[var(--color-muted-fg)]">
                  Set <code className="font-mono">NEXT_PUBLIC_API_URL</code> on the panel to show it here.
                </span>
              )}
            </dd>
          </div>
          <div className={CONNECT_ROW}>
            <dt className={CONNECT_LABEL}>
              Publishable key
              <span className={CONNECT_HINT}>For browsers and apps. Safe to ship.</span>
            </dt>
            <dd className={CONNECT_VALUE}>
              <code className={CONNECT_CODE}>{app.publicKey}</code>
              <CopyButton value={app.publicKey} label="Copy" />
              <ActionForm action={rotatePublicKey.bind(null, id, Boolean(graceUntil))}>
                <TypedConfirmButton
                  expected={app.name}
                  title="Rotate the publishable key?"
                  description={
                    graceUntil
                      ? `A previous key is still active until ${formatDateTime(graceUntil)}. Rotating again will drop that key immediately, and any client still on it stops working at once. Only do this if the previous key leaked. Type the product name to confirm.`
                      : 'Mints a new publishable key and keeps the current one valid for a 30-day grace window, so already-shipped clients keep working while you roll out the new key. After the window the old key stops working. Type the product name to confirm.'
                  }
                  triggerLabel="Rotate"
                  confirmLabel={graceUntil ? 'Drop previous + rotate' : 'Rotate key'}
                />
              </ActionForm>
            </dd>
          </div>
        </dl>
        {graceUntil && (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/60 dark:bg-amber-950/60 dark:text-amber-300">
            Rotation in progress. The <strong>previous</strong> key keeps working until{' '}
            <strong>{formatDateTime(graceUntil)}</strong>. Deploy the new key to all clients before
            then, after which the old key stops verifying.
          </p>
        )}
        {!hasCors && (
          <p className="text-xs text-[var(--color-muted-fg)]">
            Any website can use the publishable key until you list yours under{' '}
            <Link href={`/applications/${id}/access`} className="underline underline-offset-2 hover:text-[var(--color-fg)]">
              Allowed origins &amp; IPs
            </Link>
            .
          </p>
        )}
        <details className="group text-xs text-[var(--color-muted-fg)]">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded font-medium text-[var(--color-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]">
            <Icon name="chevron-down" size={14} className="-rotate-90 transition-transform group-open:rotate-0 motion-reduce:transition-none" />
            Which key goes where
          </summary>
          <div className="mt-2 max-w-2xl space-y-2 leading-relaxed">
            <p>
              The publishable key (<code className="font-mono">rp_pub_…</code>) goes in your web,
              mobile or desktop app. Pass it to <code className="font-mono">@rekey.dev/react</code>{' '}
              for sign-in, sign-up, magic links, passkeys, licence checks and plan listing, with no
              backend required. It only names this product. Anything that touches a
              customer&apos;s account also needs that customer to be signed in.
            </p>
            <p>
              A secret key stays on your server. It can act on every customer of this product, so
              never ship one inside an app. Send it as{' '}
              <code className="font-mono">Authorization: Bearer &lt;key&gt;</code>.
            </p>
          </div>
        </details>
      </section>

      {/* Promotion deliberately does not touch existing keys: revoking them
          would break the integration at the exact moment the operator goes
          live. The cost is a cosmetic mismatch, production application, keys
          labelled rp_test_, which is confusing precisely because the prefix
          is supposed to tell you what you are holding. Say so, rather than
          leaving the operator to notice and mistrust it. Shown only on a
          PROMOTED application (`promotedAt` set); one born production never
          had a test-prefixed key to begin with. */}
      {app.promotedAt != null && keys.some((k) => k.keyPrefix.startsWith('rp_test_')) && (
        <Banner tone="info">
          This product was promoted to production on{' '}
          {new Date(app.promotedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}. Keys
          minted before then still start with <code>rp_test_</code> and keep working exactly as
          they did: the prefix is a label, not a capability. Mint a{' '}
          <code>rp_live_</code> key and retire the old one when it suits you.
        </Banner>
      )}

      <SectionHeader
        title="Secret API keys"
        description="For your server. You see a key once, when you create it."
        action={
          <Modal
            modalKey="newKey"
            title="Create an API key"
            description={`A secret key for your server. It starts with ${keyPrefixFor(app.environment)} because of this product's environment.`}
            trigger="+ New API key"
          >
            <RevealActionForm action={createKey.bind(null, id)} className="space-y-3">
              {error && mintModalOpen && (
                <WhileUrlHas param="error">
                  <p role="alert" className="rounded-lg border border-red-300 bg-red-50 dark:bg-red-950 px-3 py-2 text-sm text-red-700 dark:text-red-300">
                    <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
                  </p>
                </WhileUrlHas>
              )}
              <label className="block space-y-1">
                <span className="text-xs font-medium">Name</span>
                <input type="text" name="name" required autoFocus placeholder="Production server"
                  className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]" />
                <span className="block text-xs text-[var(--color-muted-fg)]">Internal label, to help you identify the key in this list later.</span>
              </label>

              <MoreOptions
                form="api-key-create"
                summary="Permissions, expiry"
                mustOpen={mintModalOpen && error !== undefined && KEY_MORE_OPTIONS_ERRORS.has(error)}
              >
                {/* Scopes and expiry: the API has always accepted both on this
                    POST, but the panel sent neither, so every panel-minted key
                    was full-access and never expired. */}
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium">Permissions</legend>
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" name="fullAccess" value="1" defaultChecked className="mt-0.5" />
                    <span>
                      Full access
                      <span className="block text-xs text-[var(--color-muted-fg)]">
                        Every standard scope. Fine for a first key; narrow it for a key that only
                        does one job. Elevated scopes, below, are never included.
                      </span>
                    </span>
                  </label>
                  <div className="rounded-md border border-[var(--color-border)] px-3 py-2">
                    <p className="text-xs text-[var(--color-muted-fg)]">Or pick specific scopes…</p>
                    <div className="mt-2 space-y-1.5">
                      {KEY_SCOPES.map((s) => (
                        <label key={s.value} className="flex items-start gap-2 text-xs">
                          <input type="checkbox" name="scopes" value={s.value} className="mt-0.5" />
                          <span>
                            <span className="font-mono">{s.label}</span>
                            <span className="block text-[var(--color-muted-fg)]">{s.help}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-[var(--color-muted-fg)]">
                      Untick “Full access” above to use this list. Otherwise it is ignored. Leaving
                      every box clear also mints a full-access key.
                    </p>
                  </div>
                  <div className="rounded-md border border-[var(--color-border)] px-3 py-2">
                    <p className="text-xs font-medium">Elevated scopes</p>
                    <p className="mt-0.5 text-xs text-[var(--color-muted-fg)]">
                      Never part of Full access. Tick one to add it to this key, whichever of the two
                      choices above you made.
                    </p>
                    <div className="mt-2 space-y-1.5">
                      {ELEVATED_KEY_SCOPES.map((s) => (
                        <label key={s.value} className="flex items-start gap-2 text-xs">
                          <input type="checkbox" name="elevatedScopes" value={s.value} className="mt-0.5" />
                          <span>
                            <span className="font-mono">{s.label}</span>
                            <span className="block text-[var(--color-muted-fg)]">{s.help}</span>
                          </span>
                        </label>
                      ))}
                      <label className="flex items-start gap-2 text-xs">
                        <input type="checkbox" name="elevatedOnly" value="1" className="mt-0.5" />
                        <span>
                          Nothing else
                          <span className="block text-[var(--color-muted-fg)]">
                            The key gets only the elevated scopes ticked here, ignoring the choice
                            above. Use it for the one service that grants credits.
                          </span>
                        </span>
                      </label>
                    </div>
                  </div>
                </fieldset>

                <label className="block space-y-1">
                  <span className="text-xs font-medium">Expires on <span className="font-normal text-[var(--color-muted-fg)]">(optional)</span></span>
                  <input
                    type="date"
                    name="expiresOn"
                    min={tomorrowIso}
                    className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]"
                  />
                  <span className="block text-xs text-[var(--color-muted-fg)]">
                    The key stops working at the end of this day (UTC). Leave empty for a key that
                    never expires.
                  </span>
                </label>
              </MoreOptions>

              <SubmitButton pendingLabel="Creating key…">Create key</SubmitButton>
              <p className="text-xs text-[var(--color-muted-fg)]">
                You see the key once, right after you create it, so copy it then. Rekey keeps only a hash of it.
              </p>
            </RevealActionForm>
          </Modal>
        }
      />

      {keys.length === 0 ? (
        <EmptyState
          icon={<Icon name="key" size={24} />}
          title="No API keys yet"
          description="Your server needs a secret API key to call Rekey."
          action={<EmptyStateCreate modalKey="newKey">Create API key</EmptyStateCreate>}
        />
      ) : (
        <Table minWidth="min-w-[52rem]">
          <THead>
            <TR>
              <TH>Name</TH>
              <TH>Prefix</TH>
              <TH>Scopes</TH>
              <TH>Last used</TH>
              <TH>Expires</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {keys.map((k) => (
              <TR key={k.id} hover>
                <TD>{k.name}</TD>
                <TD mono>{k.keyPrefix}…</TD>
                <TD className="text-xs">
                  {/* Elevated scopes are flagged: they are the ones Full access
                      does not include, so this is how an operator finds the
                      key that can mint credits. */}
                  <span className="flex flex-wrap gap-1">
                    {k.scopes.map((s) =>
                      isElevatedApiKeyScope(s) ? (
                        <span
                          key={s}
                          title="Elevated scope: not part of Full access"
                          className="rounded border border-amber-500/25 bg-amber-500/10 px-1 font-mono text-amber-700 dark:text-amber-400"
                        >
                          {s} (elevated)
                        </span>
                      ) : (
                        <span key={s} className="font-mono text-[var(--color-muted-fg)]">
                          {s === '*' ? 'full access' : s}
                        </span>
                      ),
                    )}
                  </span>
                </TD>
                <TD muted className="text-xs">
                  {k.lastUsedAt ? formatDateTime(k.lastUsedAt) : 'never'}
                </TD>
                <TD muted className="text-xs">
                  {k.expiresAt ? formatDate(k.expiresAt) : 'never'}
                </TD>
                <TD align="right">
                  <ActionForm action={revokeKey.bind(null, id, k.id)}>
                    <TypedConfirmButton
                      expected={k.name}
                      title={`Revoke API key "${k.name}"?`}
                      description="Rekey refuses every request made with this key from now on. This cannot be undone: create a new key and deploy it everywhere the old one is used."
                      triggerLabel="Revoke"
                      confirmLabel="Revoke key"
                    />
                  </ActionForm>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
    </div>
  );
}
