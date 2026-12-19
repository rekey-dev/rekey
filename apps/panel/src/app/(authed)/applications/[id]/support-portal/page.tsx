import * as React from 'react';
import { redirect } from 'next/navigation';
import Link from '@/components/Link';
import { api, errorQuery, PanelApiError, readErrorFlash } from '@/lib/api';
import { ActionForm } from '@/components/ActionForm';
import { ApiErrorText } from '@/components/api-error';
import { Banner } from '@/components/Banner';
import { Card, SectionHeader } from '@/components/Card';
import { CopyButton } from '@/components/CopyButton';
import { Field, fieldInputCls } from '@/components/Field';
import { MoreOptions } from '@/components/MoreOptions';
import { SavedBanner } from '@/components/SavedBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { savedStateKey } from '@/lib/saved-state-key';
import {
  SUPPORT_TEAM_SAVED,
  isSupportLevel,
  supportConfigBody,
  supportPortalBase,
  type SupportPortalSettings,
} from '@/lib/support-portal';
import { listAllMembers } from '@/lib/workspace-people';
import { notForThisRole, supportPortalSettingsPath as pagePath, supportTeamPath } from '../support-team/tabs';

/** The form carries the level permissions in hidden fields, because the API replaces the settings whole. */
async function saveSettings(appId: string, formData: FormData): Promise<void> {
  'use server';
  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/applications/${encodeURIComponent(appId)}/support-portal`,
      body: supportConfigBody(formData),
    });
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${pagePath(appId)}?${await errorQuery(err)}`);
    throw err;
  }
  redirect(`${pagePath(appId)}?saved=1`);
}

const ERR: Record<string, string> = {
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can change the support portal.',
  VALIDATION_ERROR: 'Those settings were not accepted. Check the portal title is 60 characters or fewer.',
};

const primaryBtn =
  'rounded-md bg-[var(--color-primary)] px-3 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60';

export default async function SupportPortalSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const saved = typeof sp.saved === 'string' ? SUPPORT_TEAM_SAVED[sp.saved] : undefined;
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);

  const refused = await notForThisRole();
  if (refused) return refused;

  const [{ config, application }, members] = await Promise.all([
    api<SupportPortalSettings>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/support-portal`,
    }),
    listAllMembers(),
  ]);
  const agents = members.filter(
    (m) => m.role === 'MEMBER' && isSupportLevel(m.grants?.find((g) => g.applicationId === id)?.role),
  );
  // The portal refuses a support level without a second factor while
  // "Require two-factor" is on. `hasSecondFactor` is the API's own test.
  const withoutSecondFactor = agents.filter((m) => m.hasSecondFactor === false);

  const base = supportPortalBase();
  const address = base ? `${base}/${application.slug}` : null;

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Support portal"
        description={`Where your support agents help ${application.applicationName} customers, and the rules they work under.`}
      />
      <p className="text-sm text-[var(--color-muted-fg)]">
        Agents and what each level may do are under{' '}
        <Link href={supportTeamPath(id)} className="underline underline-offset-2">
          Customers, Support team
        </Link>
        .
      </p>

      {saved && <SavedBanner message={saved} />}
      {error && (
        <WhileUrlHas param="error">
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
          </Banner>
        </WhileUrlHas>
      )}

      <Card className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[var(--color-muted-fg)]">Support portal address</p>
          {address ? (
            <>
              <p className="break-all font-mono text-sm">{address}</p>
              {!config.enabled && (
                <p className="text-xs text-[var(--color-muted-fg)]">
                  Opens nothing while the portal is switched off for this product.
                </p>
              )}
            </>
          ) : (
            <p className="text-sm">
              This panel does not know the support portal&apos;s address. If the portal runs, set{' '}
              <code className="font-mono text-xs">SUPPORT_PORTAL_URL</code> on the panel to its public
              address and restart the panel. This product&apos;s portal is that address followed by{' '}
              <code className="font-mono text-xs">/{application.slug}</code>.
            </p>
          )}
        </div>
        {address && config.enabled && <CopyButton value={address} label="Copy link" />}
      </Card>

      <Card className="space-y-4">
        <h3 className="text-sm font-semibold">Settings</h3>
        <ActionForm key={savedStateKey(config)} action={saveSettings.bind(null, id)} className="space-y-5">
          {config.agentActions.map((k) => (
            <input key={k} type="hidden" name="agentActions" value={k} />
          ))}
          {config.seniorActions.map((k) => (
            <input key={k} type="hidden" name="seniorActions" value={k} />
          ))}
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" name="enabled" defaultChecked={config.enabled} className="mt-0.5 accent-[var(--color-primary)]" />
            <span>
              <span className="block font-medium">Support portal on</span>
              <span className="block text-xs text-[var(--color-muted-fg)]">
                Off: nobody can use the support portal for this product and support levels reach nothing.
                Agents, bans and history are kept.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" name="requireMfa" defaultChecked={config.requireMfa} className="mt-0.5 accent-[var(--color-primary)]" />
            <span>
              <span className="block font-medium">Require two-factor</span>
              <span className="block text-xs text-[var(--color-muted-fg)]">
                An agent without an authenticator app or passkey on their account is refused.
              </span>
              {withoutSecondFactor.length > 0 && (
                <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">
                  {withoutSecondFactor.length} of {agents.length} agent{agents.length === 1 ? '' : 's'} on this product{' '}
                  {withoutSecondFactor.length === 1 ? 'has' : 'have'} no second factor (
                  {withoutSecondFactor.map((m) => m.email).join(', ')}).{' '}
                  {config.requireMfa ? 'They are refused' : 'With this on they are refused'} until they add one
                  under Account, Security in this panel.
                </span>
              )}
            </span>
          </label>
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" name="requireReason" defaultChecked={config.requireReason} className="mt-0.5 accent-[var(--color-primary)]" />
            <span>
              <span className="block font-medium">Require a reason for every action</span>
              <span className="block text-xs text-[var(--color-muted-fg)]">
                The reason is recorded with the agent&apos;s name in the activity log.
              </span>
            </span>
          </label>
          <MoreOptions
            form="support-portal-settings"
            summary="Portal title"
            mustOpen={Boolean(config.name) || error === 'VALIDATION_ERROR'}
          >
            <Field label="Portal title" hint={`Leave empty to use "${application.applicationName} Support".`}>
              <input type="text" name="name" maxLength={60} defaultValue={config.name ?? ''} className={fieldInputCls} />
            </Field>
            <p className="text-xs text-[var(--color-muted-fg)]">
              The logo and colour are the hosted portal&apos;s, so the two match. Change them on the{' '}
              <Link href={`/applications/${id}/portal`} className="underline underline-offset-2">
                Portal
              </Link>{' '}
              page.
            </p>
          </MoreOptions>
          <SubmitButton pendingLabel="Saving…" className={primaryBtn}>
            Save settings
          </SubmitButton>
        </ActionForm>
      </Card>
    </div>
  );
}
