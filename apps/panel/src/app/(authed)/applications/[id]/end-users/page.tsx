import * as React from 'react';
import Link from '@/components/Link';
import { Pager, readPageSize, DEFAULT_PAGE_SIZE } from '@/components/Pager';
import { ApiErrorText } from '@/components/api-error';
import { emptyPage, type Page } from '@/lib/paginate';
import { redirect } from 'next/navigation';
import { OnboardingBadge } from './onboarding-badge';
import { errorQuery, readErrorFlash, api, getApplication, getMe, unlessBusy, PanelApiError, type EndUserRow, type ApplicationRoleRow, type OrganizationRow } from '@/lib/api';
import { hasScope, type Scope } from '@/lib/operator-scopes';
import type { ProfileField } from '@rekey.dev/shared-types';
import { platformLabel } from './[euid]/insights';
import { isAnswered } from '@/lib/profile-answers';
import { Modal } from '@/components/Modal';
import { MoreOptions } from '@/components/MoreOptions';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { formatDate, formatDateTime, formatRelative } from '@/lib/date';
import { SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD, RowLink, readSort, sortToggleHref } from '@/components/Table';
import { Badge } from '@/components/Badge';
import { statusLabel } from '@/components/StatusPill';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { Banner } from '@/components/Banner';
import { savedStateKey } from '@/lib/saved-state-key';
import { SearchAsYouType } from '@/components/SearchAsYouType';
import { nearMatchSearch } from '@/lib/customer-near-match';


/** Most profile fields shown as list columns, so the table stays readable. */
const MAX_PROFILE_COLUMNS = 3;

async function createUser(applicationId: string, formData: FormData): Promise<void> {
  'use server';
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  const role = String(formData.get('role') ?? '').trim();
  const metadataRaw = String(formData.get('metadata') ?? '').trim();
  const emailVerified = formData.get('emailVerified') === 'on';

  if (!email) redirect(`/applications/${applicationId}/end-users?error=missing&newUser=1`);

  let metadata: unknown = undefined;
  if (metadataRaw) {
    try {
      metadata = JSON.parse(metadataRaw);
      if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
        redirect(`/applications/${applicationId}/end-users?error=metadata_not_object&newUser=1`);
      }
    } catch {
      redirect(`/applications/${applicationId}/end-users?error=metadata_invalid_json&newUser=1`);
    }
  }

  const organizationId = String(formData.get('organizationId') ?? '').trim();
  const orgRole = String(formData.get('orgRole') ?? 'MEMBER');

  let created: { id: string };
  try {
    created = await api<{ id: string }>({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users`,
      body: {
        email,
        ...(password ? { password } : {}),
        ...(role ? { role } : {}),
        emailVerified,
        ...(metadata !== undefined ? { metadata } : {}),
      },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/end-users?${await errorQuery(err, { newUser: '1' })}`);
    }
    throw err;
  }

  // Optional: drop the freshly-created user into an organization. The user is
  // already created at this point, so an org-add failure surfaces as a warning
  // (we don't roll back the user).
  if (organizationId) {
    try {
      await api({
        method: 'POST',
        path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/organizations/${encodeURIComponent(organizationId)}/members`,
        body: { endUserId: created.id, role: orgRole },
      });
    } catch (err) {
      if (err instanceof PanelApiError) {
        redirect(
          `/applications/${applicationId}/end-users?created=${encodeURIComponent(email)}&orgError=${encodeURIComponent(err.code)}`,
        );
      }
      throw err;
    }
  }
  redirect(`/applications/${applicationId}/end-users?created=${encodeURIComponent(email)}`);
}

async function updateUser(applicationId: string, euid: string, formData: FormData): Promise<void> {
  'use server';
  const role = String(formData.get('role') ?? '').trim();
  const metadataRaw = String(formData.get('metadata') ?? '').trim();
  const emailVerified = formData.get('emailVerified') === 'on';

  let metadata: unknown = null;
  if (metadataRaw) {
    try {
      metadata = JSON.parse(metadataRaw);
    } catch {
      redirect(`/applications/${applicationId}/end-users?error=metadata_invalid_json&editUser=${euid}`);
    }
    // Outside the try: `redirect()` throws, and inside it the catch above
    // turned "not an object" into "invalid JSON".
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
      redirect(`/applications/${applicationId}/end-users?error=metadata_not_object&editUser=${euid}`);
    }
  }

  try {
    await api({
      method: 'PATCH',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users/${encodeURIComponent(euid)}`,
      body: { role, emailVerified, metadata },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/end-users?${await errorQuery(err, { editUser: euid })}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/end-users?updated=${encodeURIComponent(euid)}`);
}

async function deleteUser(applicationId: string, euid: string): Promise<void> {
  'use server';
  try {
    await api({
      method: 'DELETE',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users/${encodeURIComponent(euid)}`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/end-users?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/end-users`);
}


const ERR: Record<string, string> = {
  missing: 'Required fields are empty.',
  metadata_invalid_json: 'The extra data is not valid JSON.',
  metadata_not_object: 'The extra data must be a JSON object, written inside { }.',
  EMAIL_ALREADY_EXISTS: 'A customer with that email already exists in this product.',
  END_USER_NOT_FOUND: 'Customer not found.',
  END_USER_ROLE_UNKNOWN: 'That role does not exist. Pick an existing role or add it first.',
  END_USER_ROLE_NAME_TAKEN: 'A role with that name already exists.',
  END_USER_ROLE_NAME_INVALID:
    'A role name takes 2 to 40 lowercase letters, digits, hyphens or underscores.',
  END_USER_ROLE_NOT_FOUND: 'Role not found.',
  END_USER_ROLE_IS_DEFAULT: 'Cannot delete the default role. Mark another as default first.',
  END_USER_ROLE_IN_USE: 'Cannot delete: customers still hold this role. Reassign them first.',
  TENANT_ROLE_INSUFFICIENT: 'Your workspace role cannot make this change. Only the workspace owner can delete a customer.',
  ORGANIZATIONS_NOT_ENABLED: 'team accounts are turned off for this product',
  ORGANIZATION_NOT_FOUND: 'the team account no longer exists',
  ORGANIZATION_ALREADY_MEMBER: 'they are already a member of that team account',
};

const NEW_CUSTOMER_MORE_OPTIONS_ERRORS = new Set(['metadata_invalid_json', 'metadata_not_object', 'END_USER_ROLE_UNKNOWN']);


/** List filters the API accepts that the form here does not edit, kept when linked in. */
const LINKED_FILTERS = [
  'activeFrom',
  'activeTo',
  'inactiveForDays',
  'createdFrom',
  'createdTo',
  'minSignIns',
  'platform',
  'country',
  'lastSignInVia',
  'createdVia',
  'mfa',
  'plan',
  'org',
] as const;
const LINKED_VALUE = /^[A-Za-z0-9:_,.-]{1,64}$/;
/** The same scope checks the API applies, so a link never costs the caller the whole list. */
const LINKED_SCOPE: Partial<Record<(typeof LINKED_FILTERS)[number], Scope>> = {
  plan: 'billing:read',
  org: 'organizations:read',
};
function linkedLabel(k: string): string {
  const label = LINKED_LABEL[k];
  return label === undefined ? k : label;
}
const LINKED_LABEL: Record<string, string> = {
  activeFrom: 'active since',
  activeTo: 'active until',
  inactiveForDays: 'inactive days',
  createdFrom: 'created since',
  createdTo: 'created until',
  minSignIns: 'at least sign-ins',
  lastSignInVia: 'last sign-in',
  createdVia: 'sign-up source',
};

export default async function EndUsersPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const search = typeof sp.search === 'string' ? sp.search.trim() : '';
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  // The API's own message and fix for this failure, left by `errorQuery`
  // in a short-lived httpOnly cookie. Not in the URL: a query parameter is
  // written by whoever composes the link, and this text renders inside the
  // panel's own error banner.
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  const newUserError = sp.newUser === '1' ? error : undefined;
  const editUser = typeof sp.editUser === 'string' ? sp.editUser : undefined;
  const listError = !newUserError && !editUser ? error : undefined;
  const orgError = typeof sp.orgError === 'string' ? sp.orgError : undefined;
  const createdEmail = typeof sp.created === 'string' ? sp.created : undefined;

  const verified =
    sp.verified === 'true' ? 'true' : sp.verified === 'false' ? 'false' : '';
  const SUB_STATUSES = ['PENDING', 'ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED'] as const;
  const subscription =
    typeof sp.subscription === 'string' &&
    (SUB_STATUSES as readonly string[]).includes(sp.subscription)
      ? sp.subscription
      : '';
  const onboarding =
    typeof sp.onboarding === 'string' && ['pending', 'completed', 'skipped'].includes(sp.onboarding) ? sp.onboarding : '';
  // Filters other pages link here with (Users > Insights's "At risk"), passed
  // straight to the API, which validates them.
  const app = await getApplication(id);
  const scopes = app.access.scopes;
  const dropped: string[] = [];
  const linked = LINKED_FILTERS.flatMap((k) => {
    const v = sp[k];
    if (typeof v !== 'string' || !LINKED_VALUE.test(v)) return [];
    // The API refuses these with a 403 for a caller without the scope, which
    // would take the whole list down; drop them and say so instead.
    const need = LINKED_SCOPE[k];
    if (need !== undefined && !hasScope(scopes, need)) {
      dropped.push(`${linkedLabel(k)} (needs ${need === 'organizations:read' ? 'team accounts' : need.split(':')[0]} read access)`);
      return [];
    }
    return [[k, v] as [string, string]];
  });
  const banned = sp.banned === 'true' ? 'true' : sp.banned === 'false' ? 'false' : '';
  const filtered = Boolean(search || verified || subscription || banned || onboarding || linked.length);

  const PAGE_SIZE = readPageSize(sp);
  const offset = typeof sp.offset === 'string' ? Math.max(0, parseInt(sp.offset, 10) || 0) : 0;
  const sorted = readSort(sp, ['email', 'createdAt', 'lastSignedInAt', 'lastActiveOn'] as const);
  const qs = new URLSearchParams();
  if (search) qs.set('search', search);
  if (verified) qs.set('emailVerified', verified);
  if (subscription) qs.set('subscriptionStatus', subscription);
  if (banned) qs.set('banned', banned);
  if (onboarding) qs.set('onboarding', onboarding);
  for (const [k, v] of linked) qs.set(k, v);
  if (sorted) {
    qs.set('sort', sorted.sort);
    qs.set('order', sorted.order);
  }
  qs.set('limit', String(PAGE_SIZE));
  if (offset) qs.set('offset', String(offset));

  const filterParams: Record<string, string> = {
    ...(search ? { search } : {}),
    ...(verified ? { verified } : {}),
    ...(subscription ? { subscription } : {}),
    ...(banned ? { banned } : {}),
    ...(onboarding ? { onboarding } : {}),
    ...Object.fromEntries(linked),
  };
  const basePath = `/applications/${id}/end-users`;
  // Sort links preserve filters + page size; offset resets on re-sort.
  const sortTH = (column: 'email' | 'createdAt' | 'lastSignedInAt' | 'lastActiveOn') =>
    sortToggleHref({
      basePath,
      column,
      current: sorted,
      extraParams: {
        ...filterParams,
        ...(PAGE_SIZE !== DEFAULT_PAGE_SIZE ? { ps: String(PAGE_SIZE) } : {}),
      },
    });

  let refused: PanelApiError | null = null;
  const [usersPage, roles, orgsPage, profileSchema, me] = await Promise.all([
    api<Page<EndUserRow>>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/end-users?${qs.toString()}`,
      // A linked filter the API rejects (a bad date, an id from elsewhere)
      // is a banner on this page, not an error page in place of the list.
      interruptOnAccessError: linked.length === 0,
    }).catch((err: unknown) => {
      if (linked.length > 0 && err instanceof PanelApiError && (err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 404)) {
        refused = err;
        return emptyPage<EndUserRow>(PAGE_SIZE);
      }
      throw err;
    }),
    // Role catalog, for the role pickers in the new-user and edit-user modals.
    // Managing the catalog itself moved to the Roles tab. Bare array: this
    // endpoint is not paginated.
    api<ApplicationRoleRow[]>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/application-roles`,
    }),
    // Organization picker for the new-user modal, first page only, never paged.
    api<Page<OrganizationRow>>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/organizations`,
    }),
    // Profile fields marked `showInList` become columns. The list is still
    // the list when the schema cannot be read.
    api<{ fields: ProfileField[] }>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/profile-schema`,
    }).catch(unlessBusy(() => ({ fields: [] as ProfileField[] }))),
    getMe(),
  ]);
  const { items: users, page } = usersPage;
  // Deleting a customer is workspace-owner only; nobody else gets a button that cannot work.
  const canDelete = me.activeRole === 'OWNER';
  const nearSearch = search && users.length === 0 ? nearMatchSearch(search) : null;
  const nearMatches = nearSearch
    ? (
        await api<Page<EndUserRow>>({
          method: 'GET',
          path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/end-users?search=${encodeURIComponent(nearSearch)}&limit=3`,
        })
      ).items
    : [];
  const listFields = profileSchema.fields.filter((f) => f.showInList).slice(0, MAX_PROFILE_COLUMNS);
  const organizations = orgsPage.items;

  const listRefusal = refused as PanelApiError | null;

  return (
    <div className="space-y-8">
      {listError && (
        <Banner tone="error">
          <ApiErrorText code={listError} detail={errorDetail} fix={errorFix} map={ERR} />
        </Banner>
      )}
      {listRefusal && (
        <Banner tone="error">
          These filters could not be applied: <strong className="font-medium">{listRefusal.message}</strong>
          {listRefusal.fix ? ` ${listRefusal.fix}` : ''}{' '}
          <Link href={`/applications/${id}/end-users`} className="font-medium underline underline-offset-2">
            Clear filters
          </Link>
        </Banner>
      )}
      {dropped.length > 0 && (
        <Banner tone="info">Ignored {dropped.length === 1 ? 'filter' : 'filters'}: {dropped.join(', ')}.</Banner>
      )}
      {orgError && (
        <Banner tone="warning">
          Customer{createdEmail ? ` ${createdEmail}` : ''} was created, but adding them to the
          team account failed ({ERR[orgError] ?? 'something went wrong'}). Add them manually from the
          Team accounts tab.
        </Banner>
      )}

      {/* ─── End-users section ─────────────────────── */}
      <section className="space-y-3">
        <SectionHeader
          title="Customers"
          count={`(${users.length === 0 ? 0 : `${offset + 1}–${offset + users.length}`})`}
          description={
            <>
              The people who sign up to your app. People usually join through your app&apos;s sign-up
              page, and you can also add someone by hand here. Only your team can change a
              person&apos;s role or extra data; people cannot change their own.
            </>
          }
          action={
            <div className="flex items-center gap-2">
              {app.access.level === 'workspace-admin' && (
                <a
                  href={`/applications/${id}/end-users/export`}
                  className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-surface-muted)]"
                >
                  Export CSV
                </a>
              )}
              <NewUserModal applicationId={id} roles={roles} organizations={organizations} error={newUserError} errorDetail={errorDetail} errorFix={errorFix} />
            </div>
          }
        />

        <form className="flex flex-wrap items-center gap-2">
          <SearchAsYouType
            name="search"
            defaultValue={search}
            placeholder="Search by email…"
            className="w-full max-w-sm rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]"
          />
          <select
            name="verified"
            defaultValue={verified}
            aria-label="Filter by email verification"
            className={filterSelectCls}
          >
            <option value="">Verified: any</option>
            <option value="true">Verified only</option>
            <option value="false">Unverified only</option>
          </select>
          <select
            name="onboarding"
            defaultValue={onboarding}
            aria-label="Filter by onboarding status"
            className={filterSelectCls}
          >
            <option value="">Onboarding: any</option>
            <option value="pending">Pending</option>
            <option value="completed">Completed</option>
            <option value="skipped">Skipped</option>
          </select>
          {linked.map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <select
            name="subscription"
            defaultValue={subscription}
            aria-label="Filter by subscription status"
            className={filterSelectCls}
          >
            <option value="">Subscription: any</option>
            {SUB_STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </select>
          <select
            name="banned"
            defaultValue={banned}
            aria-label="Filter by ban"
            className={filterSelectCls}
          >
            <option value="">Access: any</option>
            <option value="true">Banned only</option>
            <option value="false">Not banned</option>
          </select>
          <button
            type="submit"
            className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)]"
          >
            Apply
          </button>
          {linked.length > 0 && (
            <span className="text-xs text-[var(--color-muted-fg)]">
              Also filtered by {linked.map(([k, v]) => `${linkedLabel(k)} ${v}`).join(', ')}
            </span>
          )}
          {filtered && (
            <a
              href={`/applications/${id}/end-users`}
              className="text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
            >
              filtered (clear)
            </a>
          )}
        </form>

        {users.length === 0 ? (
          <EmptyState
            icon={<Icon name="users" size={24} />}
            title={
              search
                ? `No customers matching "${search}"`
                : filtered
                  ? 'No customers match these filters'
                  : 'No customers yet'
            }
            description={
              <>
                People appear here when they sign up through your app. You can also add someone by
                hand with the &quot;+ New customer&quot; button.
              </>
            }
            action={
              nearMatches.length > 0 ? (
                <p className="text-sm text-[var(--color-muted-fg)]">
                  Did you mean{' '}
                  {nearMatches.map((u, i) => (
                    <React.Fragment key={u.id}>
                      {i > 0 && ', '}
                      <Link href={`/applications/${id}/end-users/${u.id}`} className="font-medium text-[var(--color-fg)] underline">
                        {u.email}
                      </Link>
                    </React.Fragment>
                  ))}
                  ?
                </p>
              ) : undefined
            }
          />
        ) : (
          <Table minWidth="min-w-[70rem]">
            <THead>
              <TR>
                <TH sort={sortTH('email')}>Email</TH>
                <TH>Role</TH>
                <TH>Verified</TH>
                <TH sort={sortTH('createdAt')}>Joined</TH>
                <TH sort={sortTH('lastSignedInAt')}>Last sign-in</TH>
                <TH sort={sortTH('lastActiveOn')}>Last active</TH>
                <TH>Platform</TH>
                <TH>Onboarding</TH>
                {listFields.map((f) => (
                  <TH key={f.key}>{f.label}</TH>
                ))}
                <TH align="right"> </TH>
              </TR>
            </THead>
            <TBody>
              {users.map((u) => (
                <TR key={u.id} hover>
                  <TD>
                    <span className="inline-flex items-center gap-2">
                      <RowLink href={`/applications/${id}/end-users/${u.id}`}>{u.email}</RowLink>
                      {u.bannedAt && (
                        <Badge tone="danger" dot>
                          banned
                        </Badge>
                      )}
                    </span>
                  </TD>
                  <TD>
                    <Badge tone="neutral" mono>{u.role}</Badge>
                  </TD>
                  <TD>
                    {u.emailVerified ? (
                      <Badge tone="success" dot>verified</Badge>
                    ) : (
                      <Badge tone="warning" dot>pending</Badge>
                    )}
                  </TD>
                  <TD muted className="whitespace-nowrap text-xs">
                    {formatDate(u.createdAt)}
                  </TD>
                  <TD muted className="whitespace-nowrap text-xs" title={u.lastSignedInAt ? formatDateTime(u.lastSignedInAt) : undefined}>
                    {u.lastSignedInAt ? formatRelative(u.lastSignedInAt) : 'Never'}
                  </TD>
                  <TD muted className="whitespace-nowrap text-xs">
                    {u.lastActiveOn ?? '—'}
                  </TD>
                  <TD muted className="text-xs">
                    {u.lastPlatform ? platformLabel(u.lastPlatform) : '—'}
                  </TD>
                  <TD>
                    <OnboardingBadge status={u.onboardingStatus} />
                  </TD>
                  {listFields.map((f) => {
                    const v = isAnswered(u.profile, f.key) ? u.profile![f.key] : undefined;
                    return (
                      <TD key={f.key} muted className="max-w-[10rem] truncate text-xs">
                        {v === undefined ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)}
                      </TD>
                    );
                  })}
                  <TD align="right">
                    <div className="flex items-center justify-end gap-3">
                      <Link
                        href={`/applications/${id}/end-users/${u.id}`}
                        className="text-xs font-medium text-[var(--color-fg)] hover:underline"
                      >
                        Details
                      </Link>
                      <EditUserModal
                        applicationId={id}
                        user={u}
                        roles={roles}
                        error={editUser === u.id ? error : undefined}
                        errorDetail={errorDetail}
                        errorFix={errorFix}
                      />
                      {canDelete && (
                        <ActionForm action={deleteUser.bind(null, id, u.id)} className="inline">
                          <TypedConfirmButton
                            expected={u.email}
                            title={`Delete ${u.email}?`}
                            description="This permanently removes the customer and everything tied to them: subscriptions, payments, licences, credits, usage, sign-ins and linked accounts. A subscription still billing with a payment provider is cancelled there first; if the provider refuses, nothing is deleted. To answer a data request and keep the payment records, use Erase on the customer's Data & privacy tab instead. This cannot be undone."
                            triggerLabel="Delete"
                            confirmLabel="Delete customer"
                          />
                        </ActionForm>
                      )}
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}

        <Pager
          basePath={basePath}
          offset={offset}
          pageSize={PAGE_SIZE}
          count={users.length}
          hasMore={page.hasMore}
          extraParams={
            filtered || sorted
              ? {
                  ...filterParams,
                  ...(sorted ? { sort: sorted.sort, order: sorted.order } : {}),
                }
              : undefined
          }
        />
      </section>
    </div>
  );
}


function NewUserModal({
  applicationId,
  roles,
  organizations,
  error, errorDetail, errorFix,
}: {
  applicationId: string;
  roles: ApplicationRoleRow[];
  organizations: OrganizationRow[];
  error?: string;
  errorDetail?: string;
  errorFix?: string;
}): React.JSX.Element {
  const defaultRoleName = roles.find((r) => r.isDefault)?.name ?? roles[0]?.name ?? 'user';
  return (
    <Modal
      modalKey="newUser"
      title="Add a customer"
      description="Add someone by hand, for example when moving customers over from another system. Most people sign up through your app instead. Their email is marked verified by default, since you are vouching for it."
      trigger="+ New customer"
    >
      <ActionForm action={createUser.bind(null, applicationId)} className="space-y-3">
        {error && (
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        )}
        <Field label="Email" required>
          <input type="email" name="email" required autoFocus className={inputCls} />
        </Field>
        <Field
          label="Password"
          hint="Optional. Without one, they can sign in with another account such as Google, or reset their password to set one."
        >
          <input type="password" name="password" minLength={8} autoComplete="new-password" className={inputCls} />
        </Field>
        <MoreOptions
          form="customer-create"
          summary={organizations.length > 0 ? 'Role, extra data, verified, team account' : 'Role, extra data, verified'}
          mustOpen={error !== undefined && NEW_CUSTOMER_MORE_OPTIONS_ERRORS.has(error)}
        >
        <Field
          label="Role"
          hint="The default role is already selected. Add or edit roles on the Roles tab."
        >
          <select name="role" defaultValue={defaultRoleName} className={inputCls}>
            {roles.map((r) => (
              <option key={r.id} value={r.name}>
                {r.name}{r.isDefault ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Extra data for your app (JSON object)"
          hint='Extra data your app keeps for each customer, such as a display name or picture address. For example {"name":"Alice","tier":"pro"}'
        >
          <textarea
            name="metadata"
            rows={4}
            placeholder='{"name":"Alice"}'
            className={`${inputCls} font-mono`}
          />
        </Field>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" name="emailVerified" defaultChecked className="h-4 w-4 rounded border-[var(--color-border)]" />
          <span className="text-xs">Mark email as verified</span>
        </label>
        {organizations.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-[var(--color-border)] pt-3">
            <Field label="Add to team account" hint="Optional. Puts the new customer in a team account.">
              <select name="organizationId" defaultValue="" className={inputCls}>
                <option value="">(None)</option>
                {organizations.map((o) => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
            </Field>
            <Field label="Team account role">
              <select name="orgRole" defaultValue="MEMBER" className={inputCls}>
                <option value="OWNER">OWNER</option>
                <option value="ADMIN">ADMIN</option>
                <option value="MEMBER">MEMBER</option>
              </select>
            </Field>
          </div>
        )}
        </MoreOptions>
        <SubmitButton pendingLabel="Adding customer…">Add customer</SubmitButton>
      </ActionForm>
    </Modal>
  );
}

function EditUserModal({
  applicationId,
  user,
  roles,
  error, errorDetail, errorFix,
}: {
  applicationId: string;
  user: EndUserRow;
  roles: ApplicationRoleRow[];
  error?: string;
  errorDetail?: string;
  errorFix?: string;
}): React.JSX.Element {
  const metadataDefault = user.metadata ? JSON.stringify(user.metadata, null, 2) : '';
  return (
    <Modal
      modalKey="editUser"
      modalValue={user.id}
      title={`Edit ${user.email}`}
      description="The email cannot change: it identifies the customer in this product. To change a password, send a password reset. Extra data is replaced as a whole, not merged."
      trigger="Edit"
      triggerClassName="text-xs text-[var(--color-fg)] font-medium hover:underline cursor-pointer"
    >
      <ActionForm
        key={savedStateKey({
          role: user.role,
          metadata: user.metadata,
          emailVerified: user.emailVerified,
        })}
        action={updateUser.bind(null, applicationId, user.id)}
        className="space-y-3"
      >
        {error && (
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        )}
        <Field
          label="Role"
          hint="Pick from your roles. Add or edit roles on the Roles tab."
        >
          <select name="role" defaultValue={user.role} required className={inputCls}>
            {roles.map((r) => (
              <option key={r.id} value={r.name}>
                {r.name}{r.isDefault ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Extra data for your app (JSON object)"
          hint="Leave empty to clear it. Anything you enter replaces all of it."
        >
          <textarea
            name="metadata"
            rows={6}
            defaultValue={metadataDefault}
            placeholder='{"name":"Alice"}'
            className={`${inputCls} font-mono`}
          />
        </Field>
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            name="emailVerified"
            defaultChecked={user.emailVerified}
            className="h-4 w-4 rounded border-[var(--color-border)]"
          />
          <span className="text-xs">Email verified</span>
        </label>
        <SubmitButton pendingLabel="Saving…">Save changes</SubmitButton>
      </ActionForm>
    </Modal>
  );
}


const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

/** Compact select used in the list-filter row (auto width, same chrome). */
const filterSelectCls =
  'rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  required?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium">
        {label}
        {required && <span className="text-[var(--color-primary)] ml-0.5">*</span>}
      </span>
      {children}
      {hint && <span className="block text-xs text-[var(--color-muted-fg)]">{hint}</span>}
    </label>
  );
}
