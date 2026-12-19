/**
 * Tenant service.
 *
 * A Tenant is the *outer* entity in Rekey's two-level model:
 *   Tenant → Application → EndUser.
 *
 * One Tenant typically owns multiple Applications (e.g. a company with
 * staging/prod or a holding company with several SaaS products).
 *
 * This is the bootstrap super-admin surface, but it is no longer the only
 * creation path. There are three `tenant.create` sites: here, operator sign-up
 * (`tenant-auth/workspace-join.ts`, shared by password sign-up and OAuth first
 * login, gated by `OPERATOR_SIGNUP_MODE`), and workspace-create
 * (`tenant-workspaces.service.ts`, gated by `WORKSPACE_CREATION`). Anything that
 * must hold for every workspace has to be enforced in all three, not just here.
 *
 * That is what `resolveNewTenantLimits` (lib/tenant-limits.ts) is for: it
 * resolves the deployment's `DEFAULT_TENANT_LIMITS` against any explicitly
 * passed limits and returns the `limits` fragment to spread into the create.
 * All three sites spread it. If you add a fourth `tenant.create`, spread it there
 * too, a workspace created without it starts unlimited, which is precisely the
 * hole the variable exists to close.
 */

import { countContacts, countLiveContactLists } from '../contacts/quota.js';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import {
  countActiveEndUsers,
  countProductionApps,
  parseTenantLimits,
  resolveNewTenantLimits,
} from '../../lib/tenant-limits.js';
import type { Prisma, Tenant, TenantRole } from '@prisma/client';
import { workspaceManagedBytes } from '../releases/release-storage-limits.js';
import type { TenantLimits } from '@rekey.dev/shared-types';

export interface CreateTenantInput {
  name: string;
  ownerEmail: string;
  /**
   * Ceilings for this specific workspace, overriding `DEFAULT_TENANT_LIMITS`.
   * Omitted means "whatever this deployment defaults to"; `{}` means "unlimited,
   * deliberately". This is the bespoke-provisioning path, so an explicit value
   * always wins over the deployment default.
   */
  limits?: TenantLimits | undefined;
}

/** What the limits endpoints return, the ceilings plus what's used against them. */
export interface TenantLimitsView {
  limits: TenantLimits;
  usage: {
    /** Non-erased end-users across every Application in this workspace. */
    activeEndUsers: number;
    /** Applications in this workspace whose environment is PRODUCTION. */
    productionApps: number;
    /** Contacts across every Application, one per address per Application. */
    contacts: number;
    /** Lists that are not archived, across every Application. */
    contactLists: number;
    /** Bytes of installers held in the managed release storage, across every Application. */
    releaseStorageBytes: number;
  };
}

export const tenantsService = {
  async list(opts?: { take?: number; skip?: number }): Promise<Tenant[]> {
    return prisma.tenant.findMany({
      orderBy: { createdAt: 'desc' },
      ...(opts?.take !== undefined ? { take: opts.take } : {}),
      ...(opts?.skip !== undefined ? { skip: opts.skip } : {}),
    });
  },

  /** Total workspaces, ignoring take/skip, the `page.total` of `list`. */
  async count(): Promise<number> {
    return prisma.tenant.count();
  },

  async get(id: string): Promise<Tenant> {
    const tenant = await prisma.tenant.findUnique({ where: { id } });
    if (!tenant) {
      throw new RekeyError({
        statusCode: 404,
        code: 'TENANT_NOT_FOUND',
        message: `Tenant "${id}" not found.`,
        fix: 'List tenants with GET /api/v1/admin/tenants to see valid ids.',
      });
    }
    return tenant;
  },

  async create(input: CreateTenantInput): Promise<Tenant> {
    const { limits, ...rest } = input;
    return prisma.tenant.create({
      data: { ...rest, ...resolveNewTenantLimits(limits) },
    });
  },

  /**
   * Read a workspace's ceilings plus current usage. Absent keys mean
   * unlimited, see lib/tenant-limits.ts.
   */
  async getLimits(id: string): Promise<TenantLimitsView> {
    const tenant = await this.get(id);
    return {
      limits: parseTenantLimits(tenant.limits),
      usage: {
        activeEndUsers: await countActiveEndUsers(id),
        productionApps: await countProductionApps(id),
        contacts: await countContacts(id, prisma),
        contactLists: await countLiveContactLists(id, prisma),
        releaseStorageBytes: await workspaceManagedBytes(id),
      },
    };
  },

  /**
   * Grant an EXISTING operator a membership in a workspace.
   *
   * Exists because `create()` above writes a Tenant and nothing else, and
   * `ownerEmail` on that row is a denormalised label, access runs entirely
   * through `TenantMembership`. Without this, an admin-created workspace is one
   * nobody can open.
   *
   * Idempotent, and deliberately does NOT rewrite the role of a membership that
   * already exists: provisioning automation retries, and a retry must not
   * silently promote someone who was later demoted to MEMBER. Changing a role
   * is a separate, explicit operation.
   *
   * Never creates the operator. An email with no operator behind it is a 404,
   * not an invitation, creating one here would bypass `OPERATOR_SIGNUP_MODE`
   * entirely, which is the gate the whole invite system rests on.
   */
  async addMember(input: {
    tenantId: string;
    email: string;
    role: TenantRole;
  }): Promise<{
    membershipId: string;
    tenantId: string;
    tenantUserId: string;
    role: TenantRole;
    created: boolean;
  }> {
    await this.get(input.tenantId);
    const email = input.email.toLowerCase();
    const user = await prisma.tenantUser.findUnique({ where: { email } });
    if (!user) {
      throw new RekeyError({
        statusCode: 404,
        code: 'OPERATOR_NOT_FOUND',
        message: 'No operator account exists with that email.',
        fix:
          'This route grants an EXISTING operator access to a workspace. Have them register ' +
          'first (POST /api/v1/tenant/auth/sign-up, subject to OPERATOR_SIGNUP_MODE).',
      });
    }

    const existing = await prisma.tenantMembership.findFirst({
      where: { tenantId: input.tenantId, tenantUserId: user.id },
    });
    if (existing) {
      return {
        membershipId: existing.id,
        tenantId: existing.tenantId,
        tenantUserId: existing.tenantUserId,
        role: existing.role,
        created: false,
      };
    }

    const created = await prisma.tenantMembership.create({
      data: { tenantId: input.tenantId, tenantUserId: user.id, role: input.role },
    });
    return {
      membershipId: created.id,
      tenantId: created.tenantId,
      tenantUserId: created.tenantUserId,
      role: created.role,
      created: true,
    };
  },

  /**
   * Replace a workspace's ceilings wholesale (PUT semantics, a key you omit
   * becomes unlimited, it does not keep its previous value).
   *
   * Setting a limit BELOW current usage is allowed on purpose: a workspace has
   * to be able to shrink, and the ceiling only ever blocks *new* end-users, so
   * doing this strands nobody. It just means no new sign-ups until the count
   * comes back under the line.
   */
  async setLimits(id: string, limits: TenantLimits): Promise<TenantLimitsView> {
    await this.get(id);
    await prisma.tenant.update({
      where: { id },
      data: { limits: limits as Prisma.InputJsonValue },
    });
    return this.getLimits(id);
  },
};
