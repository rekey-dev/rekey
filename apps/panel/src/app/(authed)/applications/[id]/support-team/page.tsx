import * as React from 'react';
import { redirect } from 'next/navigation';
import Link from '@/components/Link';
import {
  api,
  errorQuery,
  PanelApiError,
  publicGet,
  readErrorFlash,
  type InvitationRow,
  type MemberRow,
} from '@/lib/api';
import { ActionForm } from '@/components/ActionForm';
import { ApiErrorText } from '@/components/api-error';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { Card, SectionHeader } from '@/components/Card';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Field, fieldInputCls } from '@/components/Field';
import { Modal } from '@/components/Modal';
import { RevealActionForm } from '@/components/RevealActionForm';
import { SavedBanner } from '@/components/SavedBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { savedStateKey } from '@/lib/saved-state-key';
import {
  SUPPORT_LEVELS,
  SUPPORT_MEMBERSHIP_ERRORS,
  SUPPORT_TEAM_SAVED,
  isSupportLevel,
  supportConfigBody,
  type SupportLevel,
  type SupportPortalSettings,
} from '@/lib/support-portal';
import { APP_GRANT_LABEL, type AppGrantRole } from '@/lib/workspace-roles';
import { invitationState, listAllInvitations, listAllMembers } from '@/lib/workspace-people';
import { invite, resendInvite, revokeInvite } from '../../../team/actions';
import { ExistingMemberPicker } from './existing-member-picker';
import {
  SupportTeamTabs,
  notForThisRole,
  supportPortalSettingsPath,
  supportTeamHref,
  supportTeamPath as pagePath,
  type SupportTeamTab,
} from './tabs';

/** The tabs this page draws itself. Activity is its own route. */
type PageTab = Exclude<SupportTeamTab, 'activity'>;
const PAGE_TABS: readonly PageTab[] = ['agents', 'permissions'];

async function backWith(appId: string, err: unknown, extra?: Record<string, string>): Promise<never> {
  if (err instanceof PanelApiError) redirect(`${pagePath(appId)}?${await errorQuery(err, extra)}`);
  throw err;
}

/**
 * Each tab's form shows part of the settings and carries the rest in hidden
 * fields, because the API replaces the settings whole.
 */
async function saveSettings(appId: string, tab: PageTab, formData: FormData): Promise<void> {
  'use server';
  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/applications/${encodeURIComponent(appId)}/support-portal`,
      body: supportConfigBody(formData),
    });
  } catch (err) {
    await backWith(appId, err, { tab });
  }
  redirect(`${pagePath(appId)}?tab=${tab}&saved=1`);
}

/**
 * Give a member a support level on this app, or change the one they have.
 * From the Add agent dialog (`from=dialog`) a refusal reopens the dialog, and
 * someone whose other access to this app the level would replace must have
 * ticked the confirmation; the picker asks for it, and this checks it again.
 */
async function setLevel(appId: string, formData: FormData): Promise<void> {
  'use server';
  const fromDialog = formData.get('from') === 'dialog';
  const reopen: Record<string, string> = fromDialog ? { addAgent: '1' } : {};
  const membershipId = String(formData.get('membershipId') ?? '');
  const role = String(formData.get('level') ?? '');
  if (!membershipId || !isSupportLevel(role)) {
    redirect(`${pagePath(appId)}?${new URLSearchParams({ ...reopen, error: 'agent-missing' }).toString()}`);
  }
  if (fromDialog && formData.get('confirmReplace') !== 'on') {
    const member = (await listAllMembers()).find((m) => m.membershipId === membershipId);
    const current = member?.grants?.find((g) => g.applicationId === appId)?.role;
    if (current && !isSupportLevel(current)) redirect(`${pagePath(appId)}?addAgent=1&error=replace-unconfirmed`);
  }
  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/workspace/members/${encodeURIComponent(membershipId)}/grants`,
      body: { applicationId: appId, role },
    });
  } catch (err) {
    await backWith(appId, err, reopen);
  }
  redirect(`${pagePath(appId)}?saved=${fromDialog ? 'added' : 'level'}`);
}

async function removeAgent(appId: string, membershipId: string): Promise<void> {
  'use server';
  try {
    await api({
      method: 'DELETE',
      path: `/api/v1/tenant/workspace/members/${encodeURIComponent(membershipId)}/grants/${encodeURIComponent(appId)}`,
    });
  } catch (err) {
    await backWith(appId, err);
  }
  redirect(`${pagePath(appId)}?saved=removed`);
}

const ERR: Record<string, string> = {
  'agent-missing': 'Pick a person and a level first.',
  'replace-unconfirmed':
    'That person already has other access to this product. Tick the box to confirm the support level replaces it.',
  missing: 'Enter the email address of the person you want to invite.',
  INVITE_TARGET_ALREADY_MEMBER:
    'They’re already in the workspace. Pick them under “Someone already in the workspace” above. Owners and admins are not listed there: they already have full access.',
  EMAIL_NOT_VERIFIED: 'Confirm your own email address first (check your inbox), then invite people.',
  INVITATION_NOT_USABLE: 'That invitation was already accepted or withdrawn.',
  INVITATION_NOT_FOUND: 'That invitation no longer exists.',
  MEMBERSHIP_NOT_FOUND: 'That person is no longer in this workspace.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can manage the support team.',
  APP_GRANT_MEMBER_ONLY: 'Owners and admins already have full access, so they cannot be given a support level.',
  VALIDATION_ERROR: 'Those settings were not accepted. Check the portal title is 60 characters or fewer.',
  ...SUPPORT_MEMBERSHIP_ERRORS,
};

/**
 * What taking this app's support level away leaves the person with. It
 * differs by their panel access: a portal-only account reaches nothing but
 * its portals, so losing the last one leaves an account that signs in and
 * reaches nothing, while a workspace member keeps the rest.
 */
function removalOutcome(m: MemberRow, applicationName: string): string {
  const lost = `They lose the support portal for ${applicationName} straight away.`;
  if (m.kind !== 'SUPPORT') {
    return `${lost} They stay a member of the workspace and keep any other access they have.`;
  }
  return (m.grants ?? []).length > 1
    ? `${lost} They keep the support portal for their other products.`
    : `${lost} It is their only product, so they keep their account but reach nothing until you give them a level again. To take them out of the workspace as well, remove them on the Team page.`;
}

const primaryBtn =
  'rounded-md bg-[var(--color-primary)] px-3 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60';
const plainBtn =
  'rounded-md border border-[var(--color-border)] px-3 py-2 text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] disabled:opacity-60';
const linkBtn = 'text-xs font-medium text-[var(--color-primary)] underline underline-offset-2 disabled:opacity-60';

const levelOptions = SUPPORT_LEVELS.map((l) => (
  <option key={l} value={l}>
    {APP_GRANT_LABEL[l]}
  </option>
));

function panelAccess(portalOnly: boolean): string {
  return portalOnly ? 'Support portal only' : 'Workspace member';
}

export default async function SupportTeamPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  // `?tab=activity` is a link someone typed or kept; Activity is its own route.
  if (sp.tab === 'activity') redirect(supportTeamHref(id, 'activity'));
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const saved = typeof sp.saved === 'string' ? SUPPORT_TEAM_SAVED[sp.saved] : undefined;
  const dialogOpen = sp.addAgent === '1';
  const tab: PageTab = PAGE_TABS.find((key) => key === sp.tab) ?? 'agents';
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);

  const refused = await notForThisRole();
  if (refused) return refused;

  const [settings, members, invitations, signupClosed] = await Promise.all([
    api<SupportPortalSettings>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/support-portal`,
    }),
    listAllMembers(),
    listAllInvitations().catch(() => [] as InvitationRow[]),
    // A closed installation creates no accounts, so an invitation to someone
    // new cannot be accepted. Unknown counts as not closed: no false alarm.
    publicGet<{ mode: string }>('/api/v1/tenant/auth/signup-mode')
      .then((d) => d.mode === 'closed')
      .catch(() => false),
  ]);
  const { config, actions, application } = settings;
  const grantOf = (m: MemberRow): string | undefined => m.grants?.find((g) => g.applicationId === id)?.role;
  const kindByEmail = new Map(members.map((m) => [m.email.toLowerCase(), m.kind]));
  const memberRole = members.filter((m) => m.role === 'MEMBER');
  const agents = memberRole.filter((m) => isSupportLevel(grantOf(m)));
  const candidates = memberRole
    .filter((m) => !isSupportLevel(grantOf(m)))
    .map((m) => {
      const current = grantOf(m);
      return {
        membershipId: m.membershipId,
        email: m.email,
        replaces: current ? (APP_GRANT_LABEL[current as AppGrantRole] ?? current) : null,
      };
    });
  const invited = invitations
    .filter((i) => i.status === 'pending' || i.status === 'expired')
    .map((i) => ({ invitation: i, level: i.appGrants.find((g) => g.applicationId === id)?.role }))
    .filter((x): x is { invitation: InvitationRow; level: SupportLevel } => isSupportLevel(x.level));
  const admins = members.filter((m) => m.role !== 'MEMBER');

  const dialogError = error && dialogOpen && (
    <WhileUrlHas param="error">
      <p
        role="alert"
        className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
      >
        <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
      </p>
    </WhileUrlHas>
  );

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Support team"
        description={`People who help ${application.applicationName} customers in the support portal. An agent sees this product's customers and nothing else in the workspace.`}
        action={
          <Modal
            trigger="Add agent"
            title="Add a support agent"
            description={`For ${application.applicationName}. They get the support portal for this product only.`}
            modalKey="addAgent"
          >
            <div className="space-y-6">
              {dialogError}
              {candidates.length > 0 && (
                <ActionForm action={setLevel.bind(null, id)} className="space-y-3">
                  <input type="hidden" name="from" value="dialog" />
                  <ExistingMemberPicker candidates={candidates} />
                  <Field label="Level">
                    <select name="level" defaultValue="APP_SUPPORT" aria-label="Support level" className={fieldInputCls}>
                      {levelOptions}
                    </select>
                  </Field>
                  <p className="text-xs text-[var(--color-muted-fg)]">
                    Their panel access stays as it is: a workspace member keeps using this panel.
                  </p>
                  <div className="flex justify-end">
                    <SubmitButton pendingLabel="Adding…" className={primaryBtn}>
                      Give them the level
                    </SubmitButton>
                  </div>
                </ActionForm>
              )}
              <RevealActionForm
                action={invite}
                clearParams={['addAgent']}
                className={`space-y-3 ${candidates.length > 0 ? 'border-t border-[var(--color-border)] pt-5' : ''}`}
              >
                <input type="hidden" name="role" value="MEMBER" />
                <input type="hidden" name="appId" value={id} />
                <input type="hidden" name="returnTo" value={pagePath(id)} />
                <input type="hidden" name="reopen" value="addAgent" />
                <Field label="Someone new">
                  <input
                    type="email"
                    name="email"
                    required
                    autoComplete="off"
                    placeholder="name@company.com"
                    className={fieldInputCls}
                  />
                </Field>
                <Field label="Level">
                  <select name={`appRole.${id}`} defaultValue="APP_SUPPORT" className={fieldInputCls}>
                    {levelOptions}
                  </select>
                </Field>
                <p className="text-xs text-[var(--color-muted-fg)]">
                  Rekey emails them an invitation. Their account reaches only the support portal for this
                  product, not this panel.
                </p>
                {signupClosed && (
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    This installation is not creating new accounts, so the invitation works only for
                    someone who already has an account here.
                  </p>
                )}
                <div className="flex justify-end">
                  <SubmitButton pendingLabel="Sending…" className={plainBtn}>
                    Send invite
                  </SubmitButton>
                </div>
              </RevealActionForm>
            </div>
          </Modal>
        }
      />

      {saved && <SavedBanner message={saved} />}
      {error && !dialogOpen && (
        <WhileUrlHas param="error">
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
          </Banner>
        </WhileUrlHas>
      )}
      {!config.enabled && (
        <Banner tone="warning">
          The support portal is switched off for this product, so agents cannot sign in to it or do
          anything. Switch it on under{' '}
          <Link href={supportPortalSettingsPath(id)} className="underline underline-offset-2">
            Settings, Support portal
          </Link>
          .
        </Banner>
      )}

      {config.enabled && (
        <p className="text-sm text-[var(--color-muted-fg)]">
          The portal&apos;s address, two-factor rule and title are under{' '}
          <Link href={supportPortalSettingsPath(id)} className="underline underline-offset-2">
            Settings, Support portal
          </Link>
          .
        </p>
      )}

      <SupportTeamTabs appId={id} current={tab} agentCount={agents.length + invited.length} />

      {tab === 'agents' && (
        <div className="space-y-6">
          {invited.some((x) => !invitationState(x.invitation).expired) && signupClosed && (
            <Banner tone="warning">
              This installation is not creating new accounts (OPERATOR_SIGNUP_MODE is closed), so an invited
              person can accept only if they already have an account here. To let invited people create
              one, the administrator sets OPERATOR_SIGNUP_MODE=invite and restarts the API.
            </Banner>
          )}

          <Table minWidth="min-w-[48rem]">
            <THead>
              <TR>
                <TH>Person</TH>
                <TH>Level</TH>
                <TH>Panel access</TH>
                <TH>Two-factor</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {agents.map((m) => (
                <TR key={m.membershipId}>
                  <TD>
                    <div className="font-medium text-[var(--color-fg)]">{m.name ?? m.email}</div>
                    {m.name && <div className="text-xs text-[var(--color-muted-fg)]">{m.email}</div>}
                  </TD>
                  <TD>
                    <ActionForm key={savedStateKey(grantOf(m))} action={setLevel.bind(null, id)} className="flex items-center gap-2">
                      <input type="hidden" name="membershipId" value={m.membershipId} />
                      <div className="w-40">
                        <select name="level" defaultValue={grantOf(m)} aria-label={`Level for ${m.email}`} className={fieldInputCls}>
                          {levelOptions}
                        </select>
                      </div>
                      <SubmitButton pendingLabel="Saving…" className={plainBtn}>
                        Change
                      </SubmitButton>
                    </ActionForm>
                  </TD>
                  <TD className="text-sm">
                    <Link href="/team/support" className="hover:underline" title="Change panel access on Team, Support agents">
                      {panelAccess(m.kind === 'SUPPORT')}
                    </Link>
                  </TD>
                  <TD>
                    {m.hasSecondFactor === undefined ? (
                      <span className="text-xs text-[var(--color-muted-fg)]">Unknown</span>
                    ) : m.hasSecondFactor ? (
                      <Badge tone="success">On</Badge>
                    ) : (
                      <Badge tone={config.requireMfa ? 'warning' : 'neutral'} title={config.requireMfa ? 'Refused by the portal until they add an authenticator app or a passkey.' : undefined}>
                        {config.requireMfa ? 'None, refused' : 'None'}
                      </Badge>
                    )}
                  </TD>
                  <TD className="text-right">
                    <ActionForm action={removeAgent.bind(null, id, m.membershipId)}>
                      <ConfirmButton
                        title={`Remove ${m.email} from the support team?`}
                        confirm={removalOutcome(m, application.applicationName)}
                        confirmLabel="Remove"
                      >
                        Remove
                      </ConfirmButton>
                    </ActionForm>
                  </TD>
                </TR>
              ))}
              {invited.map(({ invitation: i, level }) => {
                const state = invitationState(i);
                const portalOnly = (kindByEmail.get(i.email.toLowerCase()) ?? i.kind) === 'SUPPORT';
                return (
                  <TR key={i.id}>
                    <TD>
                      <div className="font-medium text-[var(--color-fg)]">{i.email}</div>
                      <div className="mt-0.5 text-xs">
                        <Badge tone={state.expired ? 'neutral' : 'warning'}>{state.label}</Badge>
                      </div>
                    </TD>
                    <TD>
                      <Badge tone="neutral">{APP_GRANT_LABEL[level]}</Badge>
                    </TD>
                    <TD className="text-sm">{panelAccess(portalOnly)}</TD>
                    <TD className="text-xs text-[var(--color-muted-fg)]">Once they join</TD>
                    <TD className="text-right">
                      <div className="flex items-center justify-end gap-3">
                        <RevealActionForm action={resendInvite.bind(null, i.id, i.email, pagePath(id))}>
                          <SubmitButton title="Sends a new link. Any link you sent before stops working." pendingLabel="Sending…" className={linkBtn}>
                            {state.expired ? 'Send again' : 'Resend'}
                          </SubmitButton>
                        </RevealActionForm>
                        <ActionForm action={revokeInvite.bind(null, i.id, pagePath(id))}>
                          <ConfirmButton
                            title={`Withdraw the invitation to ${i.email}?`}
                            confirm="The link they were sent stops working."
                            confirmLabel="Withdraw"
                          >
                            Withdraw
                          </ConfirmButton>
                        </ActionForm>
                      </div>
                    </TD>
                  </TR>
                );
              })}
              {agents.length === 0 && invited.length === 0 && (
                <TR>
                  <TD colSpan={5} muted>
                    No support agents yet. Add one with the button above.
                  </TD>
                </TR>
              )}
              <TR>
                <TD colSpan={5} muted className="text-xs">
                  Owners and admins always have access
                  {admins.length > 0 ? `: ${admins.map((m) => m.email).join(', ')}.` : '.'}
                </TD>
              </TR>
            </TBody>
          </Table>

          <p className="text-xs text-[var(--color-muted-fg)]">
            An agent is someone in the workspace with a support level on this product, not one of its customers.
            They sign in to the support portal with their workspace account. Panel access says whether they
            can also use this panel. What each level may do is under{' '}
            <Link href={supportTeamHref(id, 'permissions')} className="underline underline-offset-2">
              Permissions
            </Link>
            .
          </p>
        </div>
      )}

      {tab === 'permissions' && (
        <Card className="space-y-4">
          <div>
            <h3 className="text-sm font-semibold">What each level may do</h3>
            <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
              Both levels can always find and view this product&apos;s customers. Tick what else each one may do.
            </p>
          </div>
          <ActionForm key={savedStateKey(config)} action={saveSettings.bind(null, id, 'permissions')} className="space-y-5">
            {config.enabled && <input type="hidden" name="enabled" value="on" />}
            <input type="hidden" name="name" value={config.name ?? ''} />
            {config.requireMfa && <input type="hidden" name="requireMfa" value="on" />}
            {config.requireReason && <input type="hidden" name="requireReason" value="on" />}
            <div className="grid gap-5 sm:grid-cols-2">
              {(
                [
                  ['agentActions', 'APP_SUPPORT', config.agentActions],
                  ['seniorActions', 'APP_SUPPORT_SENIOR', config.seniorActions],
                ] as const
              ).map(([field, level, chosen]) => (
                <fieldset key={field} className="space-y-1.5">
                  <legend className="mb-1 text-sm font-medium">The {APP_GRANT_LABEL[level]} level may</legend>
                  {actions.map((a) => (
                    <label key={a.key} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        name={field}
                        value={a.key}
                        defaultChecked={chosen.includes(a.key)}
                        className="accent-[var(--color-primary)]"
                      />
                      {a.label}
                    </label>
                  ))}
                </fieldset>
              ))}
            </div>
            <div className="space-y-1 border-t border-[var(--color-border)] pt-3 text-sm">
              <p className="text-xs font-semibold text-red-700 dark:text-red-400">Neither level, whatever is ticked</p>
              <ul className="space-y-0.5 text-[var(--color-muted-fg)]">
                <li>Change a customer&apos;s role or plan, delete or export them, or sign in as them</li>
                <li>See API keys, settings, this panel or other products</li>
              </ul>
            </div>
            <SubmitButton pendingLabel="Saving…" className={primaryBtn}>
              Save permissions
            </SubmitButton>
          </ActionForm>
        </Card>
      )}
    </div>
  );
}
