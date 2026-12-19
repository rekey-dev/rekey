/**
 * Workspace roles in the words the panel shows people. The API's role codes
 * stay as they are; nothing here is sent back to it except the code.
 */

export type WorkspaceRole = 'OWNER' | 'ADMIN' | 'MEMBER';

export const WORKSPACE_ROLES: readonly WorkspaceRole[] = ['MEMBER', 'ADMIN', 'OWNER'];

export const ROLE_LABEL: Record<WorkspaceRole, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  MEMBER: 'Member',
};

export type AppGrantRole = 'APP_VIEWER' | 'APP_BILLING' | 'APP_ADMIN' | 'APP_SUPPORT' | 'APP_SUPPORT_SENIOR';

export const APP_GRANT_ROLES: readonly AppGrantRole[] = [
  'APP_VIEWER',
  'APP_BILLING',
  'APP_ADMIN',
  'APP_SUPPORT',
  'APP_SUPPORT_SENIOR',
];

/** What a member may do inside one app they are given. */
export const APP_GRANT_LABEL: Record<AppGrantRole, string> = {
  APP_ADMIN: 'Full access',
  APP_BILLING: 'Billing and payments',
  APP_VIEWER: 'View only',
  // The two support levels. "Agent" is the person holding either; whether
  // that person may also use this panel is their panel access, not the level.
  APP_SUPPORT: 'Support',
  APP_SUPPORT_SENIOR: 'Senior support',
};

/** One line on what a grant is for, under the pickers that offer it. */
export const APP_GRANT_HINT: Record<AppGrantRole, string> = {
  APP_VIEWER: 'View only: can look at customers, payments and settings, but change nothing.',
  APP_BILLING: 'Billing and payments: can manage plans, coupons, refunds and subscriptions.',
  APP_ADMIN: 'Full access: can change anything in the product, including its settings and keys.',
  APP_SUPPORT: 'Support: helps customers in the support portal, with the actions the product allows this level.',
  APP_SUPPORT_SENIOR: 'Senior support: the support portal, with the wider set of actions the product allows this level.',
};

/** One line on what the role is for, for pickers and badges. */
export const ROLE_SUMMARY: Record<WorkspaceRole, string> = {
  OWNER: 'Full control, including other owners and deleting the workspace.',
  ADMIN: 'Runs every product and invites members, but cannot change admins or owners.',
  MEMBER: 'Works only in the products you give them access to.',
};

const ROLE_CHANGE_CONSEQUENCE: Record<WorkspaceRole, string> = {
  OWNER: 'Owners manage admins and other owners, put products live, delete customers and can delete the workspace. Only choose this for people you fully trust.',
  ADMIN: 'Admins can see and change every product and invite members.',
  MEMBER: 'Members only see the products you give them on the Product access tab, so check that after this change.',
};

/**
 * The workspace roles as options for `MemberRoleSelect`.
 *
 * @example
 * <MemberRoleSelect email={m.email} currentRole={m.role} roles={workspaceRoleOptions(assignableRoles('OWNER'))} />
 */
export function workspaceRoleOptions(roles: readonly WorkspaceRole[]): { value: string; label: string; title: string; consequence: string }[] {
  return roles.map((r) => ({ value: r, label: ROLE_LABEL[r], title: ROLE_SUMMARY[r], consequence: ROLE_CHANGE_CONSEQUENCE[r] }));
}

/** What each role can and cannot do, for the role guide. */
export const ROLE_ABILITIES: Record<WorkspaceRole, { can: string[]; cannot: string[] }> = {
  OWNER: {
    can: [
      'Everything an admin can',
      'Add, remove and change admins and other owners',
      'Put a product live, or switch a product off and on',
      'Delete or erase customers',
      'Delete the workspace',
    ],
    cannot: [],
  },
  ADMIN: {
    can: ['See and change every product', 'Rename the workspace', 'Invite and remove members', 'Decide which products members can use'],
    cannot: ['Manage owners or other admins', 'Put a product live or switch it off', 'Delete customers or the workspace'],
  },
  MEMBER: {
    can: ['Use the products you give them access to'],
    cannot: ['See other products', 'Invite people', 'Change workspace settings'],
  },
};

/**
 * @example
 * roleLabel('ADMIN') // 'Admin'
 */
export function roleLabel(role: string): string {
  return ROLE_LABEL[role as WorkspaceRole] ?? role;
}

/** The roles `actor` may hand out: an admin manages members only. */
export function assignableRoles(actor: string): WorkspaceRole[] {
  if (actor === 'OWNER') return [...WORKSPACE_ROLES];
  if (actor === 'ADMIN') return ['MEMBER'];
  return [];
}
