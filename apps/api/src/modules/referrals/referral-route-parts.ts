/** Schemas, parameters and response wording the operator referral routes share. */

import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { SecurityEventType } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import type { ObjectSchema } from './referral-dto.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';

export const TAG = 'Tenant · Referrals';

export const SECURITY = [{ tenantSession: [] }, { operatorPat: [] }];

export const SESSION_ONLY = [{ tenantSession: [] }];

export const Currency = z.string().regex(/^[A-Za-z]{3}$/);

export const AppParam = z.object({ id: z.string().min(1) });

export const PartnerParam = AppParam.extend({ partnerId: z.string().min(1) });

export const PayoutParam = AppParam.extend({ payoutId: z.string().min(1) });

export const P = (extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: { id: { type: 'string', description: 'The Application id.' }, ...extra },
  required: ['id', ...Object.keys(extra)],
});

export const idParam = (description: string) => ({ type: 'string', description });

export const SESSION_401 = 'TENANT_SESSION_MISSING or TENANT_SESSION_INVALID: no valid operator session.';

export const APP_404 = 'APPLICATION_NOT_FOUND: no application with that id in this workspace.';

export const READ_403 = 'SCOPE_INSUFFICIENT: the session or token lacks `billing:read`; or TENANT_MEMBERSHIP_REVOKED.';

export const WRITE_403 = 'APP_ACCESS_DENIED or SCOPE_INSUFFICIENT: needs billing-write access to this Application.';

export const MONEY_403 = 'TENANT_ROLE_INSUFFICIENT: only a workspace OWNER or ADMIN may change what a partner is owed; or APP_ACCESS_DENIED.';

export const READ_ACCESS = 'Requires **read** access to this Application.';

export const WRITE_ACCESS = 'Requires **billing-write** access to this Application.';

export const MONEY_ACCESS =
  'Requires the **OWNER or ADMIN** workspace role and **billing-write** access, in a panel session. ' +
  'Not available to operator tokens, API keys or the MCP.';

export function audit(req: FastifyRequest, applicationId: string, type: SecurityEventType, metadata: Record<string, unknown>): void {
  void recordSecurityEvent({
    type,
    actorType: 'operator',
    actorId: req.tenantUser!.id,
    tenantId: req.tenantId!,
    applicationId,
    ...requestContext(req),
    metadata,
  });
}

/**
 * The email of each end user named, in one query. For operator responses
 * only: no route an end user can call shows another person's email.
 */
export async function emailsOf(applicationId: string, ids: ReadonlyArray<string | null>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((i): i is string => i !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await prisma.endUser.findMany({ where: { applicationId, id: { in: wanted } }, select: { id: true, email: true } });
  return new Map(rows.map((r) => [r.id, r.email]));
}

/** `schema` with one more required, nullable email property. */
export function withEmail(schema: ObjectSchema, field: string, description: string): ObjectSchema {
  return {
    ...schema,
    properties: { ...schema.properties, [field]: { type: 'string', nullable: true, description } },
    required: [...schema.required, field],
  };
}
