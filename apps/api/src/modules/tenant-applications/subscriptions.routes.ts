/**
 * An Application's subscriptions, under
 * /api/v1/tenant/applications/:id/subscriptions: a filterable page, and the
 * same rows as CSV. The CSV is OWNER or ADMIN and session-only, like the
 * payments export: it hands out every subscriber's address.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, okPage, raw } from '../../lib/openapi.js';
import { paged, paginationJsonSchema, parsePagination, PaginationQuery } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireOperatorAuth } from '../../middleware/operator-auth.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import {
  exportSubscriptionsCsv,
  listApplicationSubscriptions,
  NEXT_EVENTS,
  SUBSCRIPTION_STATUSES,
  SUBSCRIPTION_VIEWS,
} from './subscriptions.service.js';

const AppParam = z.object({ id: z.string().min(1) });
const Filter = z.object({
  status: z.enum(SUBSCRIPTION_STATUSES).optional(),
  planId: z.string().min(1).max(64).optional(),
  view: z.enum(SUBSCRIPTION_VIEWS).optional(),
});

const PARAMS_SCHEMA = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } as const;

const FILTER_PROPERTIES = {
  status: { type: 'string', enum: [...SUBSCRIPTION_STATUSES] },
  planId: { type: 'string', minLength: 1, maxLength: 64 },
  view: {
    type: 'string',
    enum: [...SUBSCRIPTION_VIEWS],
    description:
      '`live`: active, in a trial or past due, and not past its end date. `renewing`: active, renews within 30 days. ' +
      '`trial_ending`: the trial ends within 7 days. `cancelling`: still live with an end date set by a cancellation. ' +
      '`past_due`: the last renewal payment failed. `ended`: cancelled, expired, or past its end date.',
  },
} as const;

const DATE = { type: 'string', format: 'date-time', nullable: true } as const;

const SUBSCRIPTION_ROW = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    endUserId: { type: 'string' },
    endUserEmail: { type: 'string' },
    plan: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        slug: { type: 'string' },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['SUBSCRIPTION', 'LICENSE', 'USAGE', 'CREDIT'] },
        interval: { type: 'string', enum: ['MONTH', 'YEAR'] },
      },
      required: ['id', 'slug', 'name', 'kind', 'interval'],
    },
    status: { type: 'string', enum: [...SUBSCRIPTION_STATUSES] },
    price: {
      type: 'object',
      nullable: true,
      description: "What this subscription costs, smallest currency unit. Null when it has no price of its own; the plan's is not reported instead.",
      properties: { amount: { type: 'integer' }, currency: { type: 'string' } },
      required: ['amount', 'currency'],
    },
    provider: { type: 'string', nullable: true },
    nextEvent: {
      type: 'string',
      nullable: true,
      enum: [...NEXT_EVENTS, null],
      description:
        'What happens next, at `nextEventAt`. `access_ends`: a past-due subscription stops granting access unless a payment succeeds. ' +
        'Null when nothing is scheduled: a one-time purchase, or a grant with no end.',
    },
    nextEventAt: DATE,
    currentPeriodEnd: DATE,
    trialEndsAt: DATE,
    cancelAt: DATE,
    canceledAt: DATE,
    createdAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'endUserId', 'endUserEmail', 'plan', 'status', 'price', 'provider', 'nextEvent', 'nextEventAt', 'createdAt'],
} as const;

const NOT_FOUND = 'APPLICATION_NOT_FOUND: no Application with that id in this workspace.';
const RATE_LIMITED = 'RATE_LIMITED: too many requests. Honour the Retry-After header.';
const BAD_FILTER = 'VALIDATION_ERROR: an invalid `status` or `view`, or `limit`/`offset` out of range.';

export async function tenantSubscriptionsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireOperatorAuth);

  app.get(
    '/:id/subscriptions',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: "List an Application's subscriptions",
        description:
          'Requires **read** access to this Application.\n\n' +
          'Filter by `status`, `planId` and `view`; they combine. `renewing`, `trial_ending` and `cancelling` come ' +
          'soonest first, everything else newest first.',
        params: PARAMS_SCHEMA,
        querystring: { type: 'object', properties: { ...FILTER_PROPERTIES, ...paginationJsonSchema } },
        response: {
          200: okPage(SUBSCRIPTION_ROW, 'A page of subscriptions.'),
          ...errs({
            400: BAD_FILTER,
            401: 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID / OPERATOR_TOKEN_INVALID: no valid operator credential.',
            403: 'SCOPE_INSUFFICIENT: your access to this Application does not include `billing:read`.',
            404: NOT_FOUND,
            429: RATE_LIMITED,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const query = Filter.merge(PaginationQuery).parse(req.query);
      const { take, skip } = parsePagination(query);
      const { items, total } = await listApplicationSubscriptions(id, query, { take, skip });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.get(
    '/:id/subscriptions/export.csv',
    {
      config: { access: { floor: true }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: "Download an Application's subscriptions as CSV",
        description:
          'Requires the **OWNER or ADMIN** workspace role and an operator session; no grant, scope or ' +
          'personal access token unlocks it. One row per subscription, oldest first, with the amount in the ' +
          'smallest unit. `status`, `planId` and `view` narrow it as on the list. Cells starting with ' +
          "`= + - @` are prefixed with `'` so a spreadsheet never runs them. Records an " +
          '`app.subscriptions_exported` security event.',
        params: PARAMS_SCHEMA,
        querystring: { type: 'object', properties: FILTER_PROPERTIES },
        response: {
          200: raw('CSV, one subscription per row, with a header row.', 'text/csv'),
          ...errs({
            400: BAD_FILTER,
            401: 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID: no valid operator session.',
            403:
              'TENANT_ROLE_INSUFFICIENT: requires the OWNER or ADMIN workspace role; or ' +
              'OPERATOR_TOKEN_NOT_ACCEPTED: called with a personal access token.',
            404: NOT_FOUND,
            429: RATE_LIMITED,
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      const filter = Filter.parse(req.query);
      await ensureAppAccess(req, id, 'read');
      const application = await prisma.application.findUnique({ where: { id }, select: { slug: true } });
      const { csv, count } = await exportSubscriptionsCsv(id, filter);
      void recordSecurityEvent({
        type: 'app.subscriptions_exported',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { count },
      });
      const slug = application?.slug ?? 'product';
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${slug}-subscriptions.csv"`)
        .send(csv);
    },
  );
}
