/**
 * Team → Support agents: everyone who holds a support level, across every
 * app, one row per person. It is the overview; each app's own Support team
 * page is where a level is given, changed or taken away, and each row links
 * there. What can be done from here is what belongs to the person rather than
 * to one app: their panel access, and an invitation that has not been
 * accepted yet.
 *
 * Levels and invitations are owner and admin data in the API. A member who
 * opens this page is shown the people whose account is for the support portal
 * only (the roster carries that), and is told the rest is not theirs to see,
 * rather than being shown an empty list as if there were nothing.
 */

import * as React from 'react';
import Link from '@/components/Link';
import {
  api,
  getMe,
  publicGet,
  readErrorFlash,
  unlessBusy,
  type ApplicationRow,
  type InvitationRow,
  type MemberRow,
} from '@/lib/api';
import { emptyPage, type Page } from '@/lib/paginate';
import { ActionForm } from '@/components/ActionForm';
import { ApiErrorText } from '@/components/api-error';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Field, fieldInputCls } from '@/components/Field';
import { Modal } from '@/components/Modal';
import { RevealActionForm } from '@/components/RevealActionForm';
import { SavedBanner } from '@/components/SavedBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import {
  SUPPORT_LEVELS,
  SUPPORT_MEMBERSHIP_ERRORS,
  SUPPORT_TEAM_SAVED,
  isSupportLevel,
  type SupportLevel,
} from '@/lib/support-portal';
import { APP_GRANT_LABEL } from '@/lib/workspace-roles';
import { invitationState, listAllInvitations, listAllMembers } from '@/lib/workspace-people';
import { invite, resendInvite, revokeInvite, setMemberKind } from '../actions';

const PAGE = '/team/support';

const ERR: Record<string, string> = {
  missing: 'Enter the email address of the person you want to invite.',
  INVITE_TARGET_ALREADY_MEMBER:
    'That person is already in this workspace. Give them a level on the product’s Support team page, under "Someone already in the workspace".',
  EMAIL_NOT_VERIFIED: 'Confirm your own email address first (check your inbox), then invite people.',
  APPLICATION_NOT_FOUND: 'That product no longer exists. Pick another.',
  INVITATION_NOT_USABLE: 'That invitation was already accepted or withdrawn.',
  INVITATION_NOT_FOUND: 'That invitation no longer exists.',
  MEMBERSHIP_NOT_FOUND: 'That person is no longer in this workspace.',
  TENANT_ROLE_INSUFFICIENT: 'Your role cannot change that person. Ask an owner.',
  ...SUPPORT_MEMBERSHIP_ERRORS,
};

interface Held {
  applicationId: string;
  level: SupportLevel;
}

interface AgentRow {
  key: string;
  email: string;
  name: string | null;
  /** The support levels they hold, or that the invitation gives. */
  held: Held[];
  /** Whether the account works in the support portal only. For an invitation, what it will be once accepted. */
  portalOnly: boolean;
  /** Set on someone who has joined, whose panel access can be changed from here. */
  member?: {
    membershipId: string;
    /** A workspace member the API would accept as portal-only: a Member with support levels only. */
    canLimit: boolean;
  };
  /** Set on an invitation that has not been accepted: pending or expired. */
  invitation?: InvitationRow;
}

const linkCls = 'text-xs font-medium text-[var(--color-primary)] underline underline-offset-2';

export default async function TeamSupportAgentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const saved = typeof sp.saved === 'string' ? SUPPORT_TEAM_SAVED[sp.saved] : undefined;
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  const me = await getMe();
  const canManage = me.activeRole === 'OWNER' || me.activeRole === 'ADMIN';

  const [members, invitations, applicationPage, signupClosed] = await Promise.all([
    listAllMembers(),
    // Invitations are OWNER/ADMIN data; the API refuses a MEMBER.
    canManage ? listAllInvitations() : Promise.resolve<InvitationRow[]>([]),
    canManage
      ? api<Page<ApplicationRow>>({ method: 'GET', path: '/api/v1/tenant/applications/?limit=100&offset=0' }).catch(
          unlessBusy(() => emptyPage<ApplicationRow>(100)),
        )
      : Promise.resolve(emptyPage<ApplicationRow>(0)),
    // A closed installation creates no accounts, so an invitation to someone
    // new cannot be accepted. Unknown counts as not closed: no false alarm.
    publicGet<{ mode: string }>('/api/v1/tenant/auth/signup-mode')
      .then((d) => d.mode === 'closed')
      .catch(() => false),
  ]);

  if (!canManage) return <MemberView members={members} />;

  const applications = applicationPage.items;
  const appName = new Map(applications.map((a) => [a.id, a.name]));
  const kindByEmail = new Map(members.map((m) => [m.email.toLowerCase(), m.kind]));
  const supportLevels = (gs: ReadonlyArray<{ applicationId: string; role: string }>): Held[] =>
    gs.flatMap((g) => (isSupportLevel(g.role) ? [{ applicationId: g.applicationId, level: g.role }] : []));

  const rows: AgentRow[] = [
    ...members.flatMap((m): AgentRow[] => {
      const grants = m.grants ?? [];
      const held = supportLevels(grants);
      // A portal-only agent whose last level was removed is still in the
      // workspace. Listed, so they can be given a level again or removed.
      if (held.length === 0 && m.kind !== 'SUPPORT') return [];
      return [
        {
          key: m.membershipId,
          email: m.email,
          name: m.name,
          held,
          portalOnly: m.kind === 'SUPPORT',
          member: {
            membershipId: m.membershipId,
            canLimit: m.kind === 'STANDARD' && m.role === 'MEMBER' && grants.every((g) => isSupportLevel(g.role)),
          },
        },
      ];
    }),
    ...invitations
      .filter((i) => i.status === 'pending' || i.status === 'expired')
      .flatMap((i): AgentRow[] => {
        const held = supportLevels(i.appGrants);
        if (held.length === 0 && i.kind !== 'SUPPORT') return [];
        // What accepting makes of the invitee. Someone already in the
        // workspace keeps what they are; anyone else joins as the kind the API
        // stored on the invitation when it was sent.
        const portalOnly = (kindByEmail.get(i.email.toLowerCase()) ?? i.kind) === 'SUPPORT';
        return [{ key: i.id, email: i.email, name: null, held, portalOnly, invitation: i }];
      }),
  ];
  const invitedOpen = rows.filter((r) => r.invitation && !invitationState(r.invitation).expired).length;

  return (
    <div className="space-y-6">
      {saved && <SavedBanner message={saved} />}
      {error && sp.addAgent !== '1' && (
        <WhileUrlHas param="error">
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        </WhileUrlHas>
      )}

      <section className="space-y-3" aria-labelledby="agents-heading">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="agents-heading" className="text-base font-semibold">
              Support agents <span className="font-normal text-[var(--color-muted-fg)]">({rows.length})</span>
            </h2>
            <p className="text-sm text-[var(--color-muted-fg)]">
              People who help a product&apos;s customers in its support portal, with the Support or Senior support
              level. Give, change or remove a level on the product&apos;s own Support team page.
            </p>
          </div>
          {applications.length > 0 && (
            <Modal
              trigger="Add support agent"
              title="Invite a support agent"
              description="They join with a support level on one product. Their account is for the support portal only, with no admin panel."
              modalKey="addAgent"
            >
              <RevealActionForm action={invite} clearParams={['addAgent']} className="space-y-4">
                {error && sp.addAgent === '1' && (
                  <WhileUrlHas param="error">
                    <p
                      role="alert"
                      className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
                    >
                      <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
                    </p>
                  </WhileUrlHas>
                )}
                <input type="hidden" name="role" value="MEMBER" />
                <input type="hidden" name="returnTo" value={PAGE} />
                <input type="hidden" name="reopen" value="addAgent" />
                <Field label="Email address">
                  <input
                    type="email"
                    name="email"
                    required
                    autoComplete="off"
                    placeholder="name@company.com"
                    className={fieldInputCls}
                  />
                </Field>
                <Field label="Product">
                  <select name="appId" required className={fieldInputCls}>
                    {applications.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Level">
                  <select name="appRoleDefault" defaultValue="APP_SUPPORT" className={fieldInputCls}>
                    {SUPPORT_LEVELS.map((l) => (
                      <option key={l} value={l}>
                        {APP_GRANT_LABEL[l]}
                      </option>
                    ))}
                  </select>
                </Field>
                <p className="text-xs text-[var(--color-muted-fg)]">
                  For someone already in the workspace, open the product&apos;s Support team page instead.
                </p>
                {signupClosed && (
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    This installation is not creating new accounts, so the invitation works only for
                    someone who already has an account here.
                  </p>
                )}
                <div className="flex justify-end">
                  <SubmitButton
                    pendingLabel="Sending…"
                    className="rounded-md bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60"
                  >
                    Send invite
                  </SubmitButton>
                </div>
              </RevealActionForm>
            </Modal>
          )}
        </div>

        {applications.length === 0 && (
          <Banner tone="info">
            Support agents are added per product, on its Support team page. This workspace has no
            product yet.{' '}
            <Link href="/applications?newApp=1" className="underline underline-offset-2">
              Create one
            </Link>
            .
          </Banner>
        )}

        {invitedOpen > 0 && signupClosed && (
          <Banner tone="warning">
            This installation is not creating new accounts (OPERATOR_SIGNUP_MODE is closed), so an invited
            person can accept only if they already have an account here. To let invited people create one,
            the administrator sets OPERATOR_SIGNUP_MODE=invite and restarts the API.
          </Banner>
        )}

        <Table minWidth="min-w-[52rem]">
          <THead>
            <TR>
              <TH>Person</TH>
              <TH>Products and levels</TH>
              <TH>Panel access</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {rows.map((r) => {
              const state = r.invitation ? invitationState(r.invitation) : null;
              return (
                <TR key={r.key} hover>
                  <TD>
                    <div className="font-medium">{r.name ?? r.email}</div>
                    {r.name && <div className="text-xs text-[var(--color-muted-fg)]">{r.email}</div>}
                    {state && (
                      <div className="mt-0.5 text-xs">
                        <Badge tone={state.expired ? 'neutral' : 'warning'}>{state.label}</Badge>
                      </div>
                    )}
                  </TD>
                  <TD>
                    {r.held.length === 0 ? (
                      <span className="text-xs text-[var(--color-muted-fg)]">
                        No level, so they reach nothing. Give them one on a product&apos;s Support team page, or
                        remove them on the{' '}
                        <Link href="/team" className="underline underline-offset-2">
                          People tab
                        </Link>
                        .
                      </span>
                    ) : (
                      <ul className="space-y-1">
                        {r.held.map((h) => (
                          <li key={h.applicationId} className="flex flex-wrap items-center gap-2 text-sm">
                            {appName.has(h.applicationId) ? (
                              <Link
                                href={`/applications/${h.applicationId}/support-team`}
                                className="underline underline-offset-2"
                                title="Open this product's Support team page"
                              >
                                {appName.get(h.applicationId)}
                              </Link>
                            ) : (
                              <span className="text-[var(--color-muted-fg)]">A product you cannot see</span>
                            )}
                            <Badge tone="neutral">{APP_GRANT_LABEL[h.level]}</Badge>
                          </li>
                        ))}
                      </ul>
                    )}
                  </TD>
                  <TD>
                    <div className="text-sm">{r.portalOnly ? 'Support portal only' : 'Workspace member'}</div>
                    {r.member && r.portalOnly && (
                      <ActionForm action={setMemberKind.bind(null, r.member.membershipId, 'STANDARD', PAGE)}>
                        <ConfirmButton
                          title={`Make ${r.email} a workspace member?`}
                          confirm="They will be able to sign in to this panel as a member of the workspace. They keep their support levels. Anything more is yours to give on the Product access tab."
                          confirmLabel="Make workspace member"
                        >
                          Make workspace member
                        </ConfirmButton>
                      </ActionForm>
                    )}
                    {r.member?.canLimit && (
                      <ActionForm action={setMemberKind.bind(null, r.member.membershipId, 'SUPPORT', PAGE)}>
                        <ConfirmButton
                          title={`Limit ${r.email} to the support portal?`}
                          confirm="They will no longer be able to use this panel or the API for this workspace. Their personal access tokens and connected MCP clients for this workspace are revoked now and do not come back. They keep their account and their support levels. You can make them a workspace member again at any time."
                          confirmLabel="Support portal only"
                        >
                          Limit to support portal
                        </ConfirmButton>
                      </ActionForm>
                    )}
                  </TD>
                  <TD align="right">
                    {r.invitation && (
                      <div className="flex items-center justify-end gap-3">
                        <RevealActionForm action={resendInvite.bind(null, r.invitation.id, r.email, PAGE)}>
                          <SubmitButton
                            title="Sends a new link. Any link you sent before stops working."
                            pendingLabel="Sending…"
                            className={`${linkCls} disabled:opacity-60`}
                          >
                            {state?.expired ? 'Send again' : 'Resend'}
                          </SubmitButton>
                        </RevealActionForm>
                        <ActionForm action={revokeInvite.bind(null, r.invitation.id, PAGE)}>
                          <ConfirmButton
                            title={`Withdraw the invitation to ${r.email}?`}
                            confirm="The link they were sent stops working."
                            confirmLabel="Withdraw"
                          >
                            Withdraw
                          </ConfirmButton>
                        </ActionForm>
                      </div>
                    )}
                  </TD>
                </TR>
              );
            })}
            {rows.length === 0 && (
              <TR>
                <TD colSpan={4} muted>
                  No support agents yet.
                  {applications.length > 0 && ' Invite one with the button above, or add someone on a product’s Support team page.'}
                </TD>
              </TR>
            )}
          </TBody>
        </Table>

        {applications.length > 0 && (
          <p className="text-xs text-[var(--color-muted-fg)]">
            Each product decides what its levels may do and whether its support portal is on:{' '}
            {applications.map((a, i) => (
              <React.Fragment key={a.id}>
                {i > 0 && ', '}
                <Link href={`/applications/${a.id}/support-team`} className="underline underline-offset-2">
                  {a.name}
                </Link>
              </React.Fragment>
            ))}
            .
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * What a member who is not an owner or admin may see here: the roster tells
 * them who has a support-portal-only account, and nothing about levels.
 */
function MemberView({ members }: { members: MemberRow[] }): React.JSX.Element {
  const portalOnly = members.filter((m) => m.kind === 'SUPPORT');
  return (
    <section className="space-y-3" aria-labelledby="agents-heading">
      <div>
        <h2 id="agents-heading" className="text-base font-semibold">
          Support agents
        </h2>
        <p className="text-sm text-[var(--color-muted-fg)]">
          People who help a product&apos;s customers in its support portal.
        </p>
      </div>
      <Banner tone="info">
        Which products and levels each agent holds, members who also hold a support level, and pending
        invitations are visible to workspace owners and admins only. Listed here are the people whose
        account is for the support portal only.
      </Banner>
      <Table minWidth="min-w-[28rem]">
        <THead>
          <TR>
            <TH>Person</TH>
            <TH>Panel access</TH>
          </TR>
        </THead>
        <TBody>
          {portalOnly.map((m) => (
            <TR key={m.membershipId}>
              <TD>
                <div className="font-medium">{m.name ?? m.email}</div>
                {m.name && <div className="text-xs text-[var(--color-muted-fg)]">{m.email}</div>}
              </TD>
              <TD>Support portal only</TD>
            </TR>
          ))}
          {portalOnly.length === 0 && (
            <TR>
              <TD colSpan={2} muted>
                Nobody in this workspace has a support-portal-only account.
              </TD>
            </TR>
          )}
        </TBody>
      </Table>
    </section>
  );
}
