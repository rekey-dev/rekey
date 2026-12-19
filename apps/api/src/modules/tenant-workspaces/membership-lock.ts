import type { Prisma, TenantMembership } from '@prisma/client';

/**
 * Take the row lock on one membership and return the row as it is now, or
 * null when it is gone.
 *
 * What a membership may hold depends on three of its own facts together: its
 * role, its kind, and the levels of its app grants. A support agent (kind
 * SUPPORT) is always a MEMBER and holds support levels only. Each write that
 * changes one of the three checks the other two first, and a check followed
 * by a write is only worth something when no other request can change the row
 * in between. So every such write calls this as the first statement of its
 * transaction and reads what it checks afterwards: two of them on the same
 * membership then run one after the other, and the second sees what the first
 * committed.
 *
 * The callers are `setMemberGrant`, `changeMemberRole` and `setMemberKind` in
 * `tenant-workspaces.service.ts`, and `applyInvitationGrants`. A new write to
 * a membership's role, kind or grant levels belongs on that list.
 *
 * The other side of the same lock: a credential that a change of kind
 * revokes (a personal access token, an MCP authorization code or refresh
 * token) is written holding it, with the kind read after it is taken
 * (`lockMembershipOf`). Otherwise a token written while a conversion to
 * SUPPORT is in flight would miss the revocation and stay in the database,
 * refused at use but live again the day the member is converted back.
 *
 * `FOR UPDATE` needs raw SQL, Prisma has no lock clause. The lock is held
 * until the transaction ends. It does not block a plain read, so signing in
 * and every authenticated request go on as usual.
 *
 * @example
 * ```ts
 * await prisma.$transaction(async (tx) => {
 *   const membership = await lockMembership(tx, membershipId);
 *   if (!membership || membership.tenantId !== tenantId) throw membershipNotFound();
 *   // check role, kind and grants here, then write
 * });
 * ```
 */
export async function lockMembership(
  tx: Prisma.TransactionClient,
  membershipId: string,
): Promise<TenantMembership | null> {
  await tx.$queryRaw`SELECT id FROM tenant_memberships WHERE id = ${membershipId} FOR UPDATE`;
  return tx.tenantMembership.findUnique({ where: { id: membershipId } });
}

/**
 * `lockMembership` for the membership of one operator in one workspace, for a
 * caller that knows the two ids and not the membership's. Null when there is
 * none.
 *
 * Take it before `lockOperatorCredentials` in the same transaction: writes
 * that hold both take the membership first, so two of them never wait on
 * each other in opposite orders.
 *
 * @example
 * ```ts
 * await prisma.$transaction(async (tx) => {
 *   const membership = await lockMembershipOf(tx, tenantUserId, tenantId);
 *   if (membership?.kind === 'SUPPORT') throw supportPortalOnly();
 *   // write the credential here
 * });
 * ```
 */
export async function lockMembershipOf(
  tx: Prisma.TransactionClient,
  tenantUserId: string,
  tenantId: string,
): Promise<TenantMembership | null> {
  await tx.$queryRaw`SELECT id FROM tenant_memberships WHERE tenant_user_id = ${tenantUserId} AND tenant_id = ${tenantId} FOR UPDATE`;
  return tx.tenantMembership.findUnique({ where: { tenantUserId_tenantId: { tenantUserId, tenantId } } });
}
