import * as React from 'react';
import Link from '@/components/Link';
import { RecordHeader } from '@/components/RecordHeader';
import { notFound, redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { errorQuery, readErrorFlash, api, PanelApiError, type OrganizationDetail, type OrganizationRoleRow, type EndUserRow, type OrgBillingDto } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { Modal } from '@/components/Modal';
import { MoreOptions } from '@/components/MoreOptions';
import { ApiErrorText } from '@/components/api-error';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Badge, type BadgeTone } from '@/components/Badge';
import { StatusPill } from '@/components/StatusPill';
import { EmptyState } from '@/components/EmptyState';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm, type RevealResult } from '@/components/RevealActionForm';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { SubmitButton } from '@/components/SubmitButton';
import { MemberRoleSelect } from '@/components/MemberRoleSelect';
import { formatDate } from '@/lib/date';
import { Banner } from '@/components/Banner';
import { savedStateKey } from '@/lib/saved-state-key';

// Organization roles are a per-Application catalog, not this fixed list. These
// three are only the built-ins every Application is seeded with, kept as a
// fallback for the (impossible in practice) case where the catalog fetch
// returns nothing. Rendering a member's role from a hardcoded list is a real
// hazard: a &lt;select&gt; whose defaultValue matches no option silently falls back
// to the FIRST option, so a member holding a custom role displayed as OWNER and
// one Save promoted them for real.
const BUILT_IN_ROLE_NAMES = ['OWNER', 'ADMIN', 'MEMBER'] as const;

const ORG_TIER_CONSEQUENCE: Record<'OWNER' | 'ADMIN' | 'MEMBER', string> = {
  OWNER: 'This role has OWNER rights: full control of the team account, including handing ownership to someone else.',
  ADMIN: 'This role has ADMIN rights: it manages members below OWNER.',
  MEMBER: 'This role has MEMBER rights: it can only view the team account.',
};

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

const ERR: Record<string, string> = {
  missing: 'Required fields are empty.',
  metadata_invalid_json: 'The extra data is not valid JSON.',
  metadata_not_object: 'The extra data must be a JSON object, written inside { }.',
  ORGANIZATION_ALREADY_MEMBER: 'That customer is already a member.',
  END_USER_NOT_FOUND: 'That customer was not found in this product.',
  ORGANIZATION_MEMBER_NOT_FOUND: 'That customer is not a member.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can manage team accounts.',
  LICENSE_NOT_FOUND: 'That shared licence no longer exists for this team account.',
  LICENSE_REVOKED: 'That licence is revoked, so its key cannot be shown.',
};

/**
 * `role` is the catalog NAME shown to the operator; `tier` decides the colour.
 * They differ for every custom role, so the tone must not be derived from the
 * label.
 */
function RoleBadge({
  role,
  tier,
}: {
  role: string;
  tier: 'OWNER' | 'ADMIN' | 'MEMBER';
}): React.JSX.Element {
  const tone: BadgeTone = tier === 'OWNER' ? 'brand' : tier === 'ADMIN' ? 'info' : 'neutral';
  return (
    <Badge tone={tone} mono>
      {role}
    </Badge>
  );
}

const orgBase = (appId: string, orgId: string): string =>
  `/api/v1/tenant/applications/${encodeURIComponent(appId)}/organizations/${encodeURIComponent(orgId)}`;
const pageUrl = (appId: string, orgId: string): string =>
  `/applications/${appId}/organizations/${orgId}`;

async function addMember(applicationId: string, orgId: string, formData: FormData): Promise<void> {
  'use server';
  const endUserId = String(formData.get('endUserId') ?? '').trim();
  const role = String(formData.get('role') ?? 'MEMBER');
  if (!endUserId) redirect(`${pageUrl(applicationId, orgId)}?error=missing&addMember=1`);
  try {
    await api({
      method: 'POST',
      path: `${orgBase(applicationId, orgId)}/members`,
      body: { endUserId, role },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${pageUrl(applicationId, orgId)}?${await errorQuery(err, { addMember: '1' })}`);
    }
    throw err;
  }
  redirect(`${pageUrl(applicationId, orgId)}?memberAdded=1`);
}

async function setMemberRole(
  applicationId: string,
  orgId: string,
  euid: string,
  formData: FormData,
): Promise<void> {
  'use server';
  const role = String(formData.get('role') ?? 'MEMBER');
  try {
    await api({ method: 'PATCH', path: `${orgBase(applicationId, orgId)}/members/${encodeURIComponent(euid)}`, body: { role } });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${pageUrl(applicationId, orgId)}?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`${pageUrl(applicationId, orgId)}?roleChanged=1`);
}

async function removeMember(applicationId: string, orgId: string, euid: string): Promise<void> {
  'use server';
  await api({ method: 'DELETE', path: `${orgBase(applicationId, orgId)}/members/${encodeURIComponent(euid)}` });
  redirect(`${pageUrl(applicationId, orgId)}?memberRemoved=1`);
}

async function updateOrg(applicationId: string, orgId: string, formData: FormData): Promise<void> {
  'use server';
  const name = String(formData.get('name') ?? '').trim();
  const metadataRaw = String(formData.get('metadata') ?? '').trim();
  if (!name) redirect(`${pageUrl(applicationId, orgId)}?error=missing&editOrg=1`);
  let metadata: unknown = undefined;
  if (metadataRaw) {
    try {
      metadata = JSON.parse(metadataRaw);
      if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
        redirect(`${pageUrl(applicationId, orgId)}?error=metadata_not_object&editOrg=1`);
      }
    } catch {
      redirect(`${pageUrl(applicationId, orgId)}?error=metadata_invalid_json&editOrg=1`);
    }
  }
  try {
    await api({
      method: 'PATCH',
      path: orgBase(applicationId, orgId),
      body: { name, ...(metadata !== undefined ? { metadata } : {}) },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${pageUrl(applicationId, orgId)}?${await errorQuery(err, { editOrg: '1' })}`);
    }
    throw err;
  }
  redirect(`${pageUrl(applicationId, orgId)}?orgUpdated=1`);
}

/**
 * Mint + reveal the raw key for an org-pooled license. Org license keys are
 * issued during provisioning and stored hash-only, so the raw value is never
 * readable afterwards, this rotates the key to deliver a fresh one (shown
 * once). Rotating resets the key and clears existing activations, so it's
 * confirmed before submit.
 */
async function revealOrgLicenseKey(
  applicationId: string,
  orgId: string,
  licenseId: string,
): Promise<RevealResult> {
  'use server';
  let result: { rawKey: string; activationsReset: number };
  try {
    result = await api<{ rawKey: string; activationsReset: number }>({
      method: 'POST',
      path: `${orgBase(applicationId, orgId)}/licenses/${encodeURIComponent(licenseId)}/rotate-key`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${pageUrl(applicationId, orgId)}?${await errorQuery(err)}`);
    }
    throw err;
  }
  // Returned to the dialog `RevealActionForm` opens: never a URL (history,
  // Referer, access logs), never a cookie.
  revalidatePath(pageUrl(applicationId, orgId));
  const reset = result.activationsReset;
  return {
    secret: {
      title: 'Shared licence key',
      value: result.rawKey,
      notes: [
        "Give this to the team account. Your software on their computers checks it with POST /api/v1/licenses/verify.",
        ...(reset > 0
          ? [`${reset} computer${reset === 1 ? ' was' : 's were'} using the old key and must now check the new one.`]
          : []),
      ],
    },
  };
}

export default async function OrganizationDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, orgId } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  // The API's own message and fix for this failure, left by `errorQuery`
  // in a short-lived httpOnly cookie. Not in the URL: a query parameter is
  // written by whoever composes the link, and this text renders inside the
  // panel's own error banner.
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  const addMemberError = sp.addMember === '1' ? error : undefined;
  const editOrgError = sp.editOrg === '1' ? error : undefined;

  let detail: OrganizationDetail;
  try {
    detail = await api<OrganizationDetail>({ method: 'GET', path: orgBase(id, orgId) });
  } catch (err) {
    if (err instanceof PanelApiError && err.statusCode === 404) notFound();
    throw err;
  }
  const { items: endUsers } = await api<Page<EndUserRow>>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/end-users?limit=100`,
  });
  // The assignable vocabulary for this Application. NOT swallowed on failure:
  // an empty catalog silently degrades this page to the three built-ins, and a
  // member holding a custom role would then render as the first option in the
  // list rather than their own role. Let the error surface instead.
  const orgRoles = await api<OrganizationRoleRow[]>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/organization-roles`,
  });
  // Disabled roles are excluded: assigning one is refused by the API, so
  // offering it is a dead end the operator only discovers after submitting.
  const assignable = orgRoles.filter((r) => !r.disabled);
  const catalogNames =
    assignable.length > 0 ? assignable.map((r) => r.name) : [...BUILT_IN_ROLE_NAMES];
  const tierOf = (name: string): 'OWNER' | 'ADMIN' | 'MEMBER' =>
    orgRoles.find((r) => r.name === name)?.baseRole ?? 'MEMBER';
  /**
   * The options for one member's role picker.
   *
   * Their CURRENT role is always included, even if the catalog no longer lists
   * it. A `<select>` whose `defaultValue` matches no option does not render
   * blank: the browser selects the FIRST option, so the row would claim the
   * member holds whatever sorts first and one Save would make that true.
   */
  const roleOptionsFor = (current: string): string[] =>
    catalogNames.includes(current) ? catalogNames : [current, ...catalogNames];
  /** Why a member's own role is not in the assignable list, when it is not. */
  const roleNote = (name: string): string => {
    if (catalogNames.includes(name)) return '';
    return orgRoles.some((r) => r.name === name) ? ' (disabled)' : ' (no longer defined)';
  };

  const billing = await api<OrgBillingDto>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/organizations/${encodeURIComponent(orgId)}/billing`,
  }).catch(() => null);

  const { organization: org, members, invitations } = detail;
  const memberIds = new Set(members.map((m) => m.endUserId));
  const candidates = endUsers.filter((u) => !memberIds.has(u.id));
  const metadataPretty =
    org.metadata && Object.keys(org.metadata).length > 0 ? JSON.stringify(org.metadata, null, 2) : null;

  return (
    <div className="space-y-6">
      {/* One of four detail pages that each hand-rolled this same header with
          their own back link. The trail replaces the link, it says where you
          are as well as how to leave, and the Team accounts tab above is
          already highlighted, so a bare "← All organizations" was navigation
          to somewhere visible. */}
      <RecordHeader
        crumbs={[
          { label: 'Team accounts', href: `/applications/${id}/organizations` },
          { label: org.name },
        ]}
        title={
          <>
            <span className="min-w-0 truncate">{org.name}</span>
            <Badge tone="neutral" mono>
              {org.slug}
            </Badge>
          </>
        }
        meta={
          <>
            <span className="font-mono">{org.id}</span>
            <span aria-hidden="true" className="px-1.5 text-[var(--color-faint-fg)]">
              ·
            </span>
            created {formatDate(org.createdAt)}
          </>
        }
        action={
          <EditOrgModal applicationId={id} orgId={orgId} name={org.name} metadata={metadataPretty} error={editOrgError} errorDetail={errorDetail} errorFix={errorFix} />
        }
      />

      {error && !addMemberError && !editOrgError && (
        <WhileUrlHas param="error">
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        </WhileUrlHas>
      )}

      {/* ─── Members ─────────────────────────────── */}
      <section className="space-y-3">
        <SectionHeader
          title="Members"
          count={`(${members.length})`}
          action={<AddMemberModal applicationId={id} orgId={orgId} candidates={candidates} roleNames={catalogNames} error={addMemberError} errorDetail={errorDetail} errorFix={errorFix} />}
        />
        {members.length === 0 ? (
          <EmptyState
            variant="inline"
            title="No members"
            description="Add one with “+ Add member”."
          />
        ) : (
        <Table minWidth="min-w-[40rem]">
          <THead>
            <TR>
              <TH>Email</TH>
              <TH>Role</TH>
              <TH>Joined</TH>
              <TH align="right"> </TH>
            </TR>
          </THead>
          <TBody>
            {members.map((m) => (
                <TR key={m.id} hover>
                  <TD>{m.email}</TD>
                  <TD>
                    <ActionForm key={savedStateKey(m.role)} action={setMemberRole.bind(null, id, orgId, m.endUserId)}>
                      <MemberRoleSelect
                        email={m.email}
                        currentRole={m.role}
                        roles={roleOptionsFor(m.role).map((r) => ({
                          value: r,
                          label: `${r}${roleNote(r)}`,
                          consequence: ORG_TIER_CONSEQUENCE[tierOf(r)],
                        }))}
                      />
                    </ActionForm>
                  </TD>
                  <TD muted className="text-xs">
                    {formatDate(m.createdAt)}
                  </TD>
                  <TD align="right">
                    <ActionForm action={removeMember.bind(null, id, orgId, m.endUserId)} className="inline">
                      <ConfirmButton title="Remove team account member?" confirm={`Remove ${m.email} from "${org.name}"? Their own customer account is not deleted.`}>
                        Remove
                      </ConfirmButton>
                    </ActionForm>
                  </TD>
                </TR>
              ))}
          </TBody>
        </Table>
        )}
        <p className="text-xs text-[var(--color-muted-fg)]">
          <RoleBadge role="OWNER" tier="OWNER" /> manage the team account and members ·{' '}
          <RoleBadge role="ADMIN" tier="ADMIN" /> manage members ·{' '}
          <RoleBadge role="MEMBER" tier="MEMBER" /> view only. A role you add gets the rights of one of
          these. Changes you make here are not limited by these roles.
        </p>
      </section>

      {/* ─── Pending invitations ─────────────────── */}
      <section className="space-y-3">
        <SectionHeader title="Pending invitations" count={`(${invitations.length})`} />
        {invitations.length === 0 ? (
          <EmptyState variant="inline" title="No pending invitations" />
        ) : (
          <Table minWidth="min-w-[36rem]">
            <THead>
              <TR>
                <TH>Email</TH>
                <TH>Role</TH>
                <TH>Invited</TH>
                <TH>Expires</TH>
              </TR>
            </THead>
            <TBody>
              {invitations.map((inv) => {
                const expired = new Date(inv.expiresAt).getTime() < Date.now();
                return (
                  <TR key={inv.id} hover>
                    <TD>{inv.email}</TD>
                    <TD><RoleBadge role={inv.role} tier={tierOf(inv.role)} /></TD>
                    <TD muted className="text-xs">
                      {formatDate(inv.createdAt)}
                    </TD>
                    <TD className="text-xs">
                      {expired ? (
                        <Badge tone="warning">expired</Badge>
                      ) : (
                        <span className="text-[var(--color-muted-fg)]">
                          {formatDate(inv.expiresAt)}
                        </span>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        )}
      </section>

      {/* ─── Billing (owner+beneficiary) ─────────── */}
      {billing && (
        <section className="space-y-3">
          <SectionHeader title="Billing" />
          <div className="flex flex-wrap gap-4">
            <Card className="px-4 py-3" padded={false}>
              <div className="text-xs text-[var(--color-muted-fg)]">Shared credit pool</div>
              <div className="text-lg font-semibold text-[var(--color-fg)]">{billing.creditBalance}</div>
            </Card>
            <Card className="min-w-[12rem] flex-1 px-4 py-3" padded={false}>
              <div className="mb-1 text-xs text-[var(--color-muted-fg)]">Feature flags</div>
              {Object.keys(billing.features).length === 0 ? (
                <div className="text-xs text-[var(--color-faint-fg)]">none</div>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {Object.entries(billing.features).map(([k, v]) => (
                    <Badge key={k} tone="neutral" mono>
                      {k}={String(v)}
                    </Badge>
                  ))}
                </div>
              )}
            </Card>
          </div>
          {billing.subscriptions.length > 0 ? (
            <Table minWidth="min-w-[40rem]">
              <THead>
                <TR>
                  <TH>Plan</TH>
                  <TH>Status</TH>
                  <TH>Owner</TH>
                  <TH>Renews</TH>
                </TR>
              </THead>
              <TBody>
                {billing.subscriptions.map((s) => (
                  <TR key={s.id} hover>
                    <TD>{s.planName} <span className="font-mono text-[11px] text-[var(--color-muted-fg)]">{s.planSlug}</span></TD>
                    <TD>
                      <StatusPill status={s.status} />
                    </TD>
                    <TD>
                      <Link href={`/applications/${id}/end-users/${s.ownerEndUserId}`} title={s.ownerEndUserId} className="inline-block max-w-[12rem] truncate align-bottom font-mono text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] hover:underline">
                        {s.ownerEndUserId}
                      </Link>
                    </TD>
                    <TD muted className="text-xs">
                      {s.currentPeriodEnd ? formatDate(s.currentPeriodEnd) : '—'}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          ) : (
            <p className="text-xs text-[var(--color-muted-fg)]">
              No subscriptions bill this team account yet. When this product bills team accounts, an
              OWNER or ADMIN of the team can buy a plan for it at checkout. Your app passes
              <code className="text-xs"> organizationId</code> to the checkout to do this.
            </p>
          )}
          {billing.licenses.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs text-[var(--color-muted-fg)]">
                Shared licences <span className="text-[var(--color-faint-fg)]">(seats shared by the team)</span>
              </div>
              <Table minWidth="min-w-[44rem]">
                <THead>
                  <TR>
                    <TH>Key</TH>
                    <TH>Kind</TH>
                    <TH>Seats</TH>
                    <TH>Status</TH>
                    <TH>Expires</TH>
                    <TH align="right"> </TH>
                  </TR>
                </THead>
                <TBody>
                  {billing.licenses.map((l) => (
                    <TR key={l.id} hover>
                      <TD mono className="text-[11px]">{l.keyPrefix}…</TD>
                      <TD className="text-xs">{l.kind}</TD>
                      <TD className="text-xs">{l.seatsAllowed ?? '—'}</TD>
                      <TD className="text-xs">
                        <Badge tone={l.status === 'ACTIVE' ? 'success' : 'neutral'}>{l.status}</Badge>
                      </TD>
                      <TD muted className="text-xs">
                        {l.expiresAt ? formatDate(l.expiresAt) : '—'}
                      </TD>
                      <TD align="right">
                        {l.status === 'ACTIVE' && (
                          <RevealActionForm action={revealOrgLicenseKey.bind(null, id, orgId, l.id)} className="inline">
                            <ConfirmButton title="Show a new licence key?"
                              variant="subtle"
                              confirm={`This replaces ${l.keyPrefix}… with a new key and shows it once. The old key stops working, and every computer using it loses its seat until it checks the new key. Rekey never stores a team account's key in a readable form, so this is the only way to get one.`}
                            >
                              Reveal key
                            </ConfirmButton>
                          </RevealActionForm>
                        )}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
              <p className="text-[11px] text-[var(--color-faint-fg)]">
                Rekey never stores these keys in a readable form. “Reveal key” replaces the key with a new one and shows it once, so the old key stops working. Use it to give the team account its key.
              </p>
            </div>
          )}
        </section>
      )}

      {/* ─── Metadata ────────────────────────────── */}
      {metadataPretty && (
        <section className="space-y-2">
          <SectionHeader title="Extra data for your app" />
          <pre tabIndex={0} className="overflow-x-auto rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4 font-mono text-xs">
            {metadataPretty}
          </pre>
        </section>
      )}
    </div>
  );
}

function AddMemberModal({
  applicationId,
  orgId,
  candidates,
  roleNames,
  error, errorDetail, errorFix,
}: {
  applicationId: string;
  orgId: string;
  candidates: EndUserRow[];
  /** The Application's organization-role catalog, built-ins included. */
  roleNames: string[];
  error?: string;
  errorDetail?: string;
  errorFix?: string;
}): React.JSX.Element {
  return (
    <Modal
      modalKey="addMember"
      title="Add member"
      description="Add an existing customer of this product to the team account, with a role."
      trigger="+ Add member"
      triggerClassName="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)] whitespace-nowrap"
    >
      <ActionForm action={addMember.bind(null, applicationId, orgId)} className="space-y-3">
        {error && (
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        )}
        {candidates.length === 0 ? (
          <p className="text-sm text-[var(--color-muted-fg)]">
            Every customer is already a member. Create more customers on the Customers tab first.
          </p>
        ) : (
          <>
            <label className="block space-y-1">
              <span className="text-xs font-medium">Customer<span className="text-[var(--color-primary)] ml-0.5">*</span></span>
              <select name="endUserId" required defaultValue="" className={inputCls}>
                <option value="" disabled>Choose a customer…</option>
                {candidates.map((u) => (
                  <option key={u.id} value={u.id}>{u.email}</option>
                ))}
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium">Role</span>
              <select name="role" defaultValue="MEMBER" className={inputCls}>
                {roleNames.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </label>
            <SubmitButton pendingLabel="Adding member…">
              Add member
            </SubmitButton>
          </>
        )}
      </ActionForm>
    </Modal>
  );
}

function EditOrgModal({
  applicationId,
  orgId,
  name,
  metadata,
  error, errorDetail, errorFix,
}: {
  applicationId: string;
  orgId: string;
  name: string;
  metadata: string | null;
  error?: string;
  errorDetail?: string;
  errorFix?: string;
}): React.JSX.Element {
  return (
    <Modal
      modalKey="editOrg"
      title="Edit team account"
      description="Rename the team account or replace its extra data. The short name cannot be changed."
      trigger="Edit"
      triggerClassName="inline-block py-1.5 text-xs text-[var(--color-fg)] font-medium hover:underline cursor-pointer"
    >
      <ActionForm action={updateOrg.bind(null, applicationId, orgId)} className="space-y-3">
        {error && (
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        )}
        <label className="block space-y-1">
          <span className="text-xs font-medium">Name<span className="text-[var(--color-primary)] ml-0.5">*</span></span>
          <input type="text" name="name" required defaultValue={name} className={inputCls} />
        </label>
        <MoreOptions
          form="team-account-edit"
          summary="Extra data"
          mustOpen={metadata !== null || error === 'metadata_invalid_json' || error === 'metadata_not_object'}
        >
          <label className="block space-y-1">
            <span className="text-xs font-medium">Extra data for your app (JSON object)</span>
            <textarea name="metadata" rows={5} defaultValue={metadata ?? ''} placeholder='{"plan":"team"}' className={`${inputCls} font-mono`} />
            <span className="block text-xs text-[var(--color-muted-fg)]">Leave empty to keep it as it is. Anything you enter replaces all of it.</span>
          </label>
        </MoreOptions>
        <SubmitButton pendingLabel="Saving…">
          Save changes
        </SubmitButton>
      </ActionForm>
    </Modal>
  );
}
