/**
 * Operator MCP tools for the support work an agent is asked to do most: get a
 * customer signed in again, free a licence seat, get a webhook delivered, and
 * find out whether an email went.
 * Each does what its REST route does, through the same service, and writes the
 * same security event with `via: operator_mcp`.
 *
 * Session IPs and user agents are not returned. The REST route decides per
 * operator whether to show them; a tool result has no such projection.
 */

import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { clearFailures, euLoginLockScope, getScopeLockState } from '../../lib/brute-force.js';
import { listActiveSessions, revokeAllForEndUser } from '../../lib/refresh-tokens.js';
import { emailService } from '../email/email.service.js';
import { licensesService } from '../licenses/licenses.service.js';
import { webhookService } from '../webhooks/webhook.service.js';
import type { OperatorTool } from './operator-tools.js';
import { auditOperatorWrite, loadAppInTenant, loadEndUserInApp } from './operator-write-tools.js';
import { ApplicationIdArg, defineTool } from './tool-definition.js';

const Id = (what: string) => z.string().min(1).max(200).describe(what);
const EndUserIdArg = Id('The end-user id, from list_end_users.');
const Limit = z.number().int().min(1).max(100).default(50);
const Offset = z.number().int().min(0).max(1_000_000).default(0);

async function licenseInApp(applicationId: string, licenseId: string): Promise<void> {
  const license = await prisma.license.findUnique({ where: { id: licenseId }, select: { applicationId: true } });
  if (!license || license.applicationId !== applicationId) {
    throw new RekeyError({
      statusCode: 404,
      code: 'LICENSE_NOT_FOUND',
      message: `License "${licenseId}" not found in this application.`,
      fix: 'Call list_licenses to see what exists.',
    });
  }
}

export const operatorSupportActionTools: OperatorTool[] = [
  defineTool({
    name: 'list_webhook_endpoints',
    description:
      "An application's webhook endpoints: id, url, subscribed events and whether each is enabled. " +
      'Use the id with list_webhook_deliveries, retry_webhook_delivery and update_webhook_endpoint. ' +
      'Signing secrets are never returned.',
    args: z.object({ applicationId: ApplicationIdArg, limit: Limit, offset: Offset }).strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'read');
      const [endpoints, total] = await Promise.all([
        webhookService.listEndpoints(app.id, { take: input.limit, skip: input.offset }),
        webhookService.countEndpoints(app.id),
      ]);
      return {
        endpoints: endpoints.map((e) => ({
          id: e.id,
          url: e.url,
          events: e.events,
          enabled: e.enabled,
          createdAt: e.createdAt.toISOString(),
        })),
        total,
        hasMore: input.offset + endpoints.length < total,
      };
    },
  }),
  defineTool({
    name: 'retry_webhook_delivery',
    description:
      'Queue one PENDING or FAILED webhook delivery to be sent again now. The receiver gets the same event ' +
      'with the same id, so a receiver that dedupes on it is safe. Delivery ids come from list_webhook_deliveries.',
    args: z
      .object({
        applicationId: ApplicationIdArg,
        endpointId: Id('The webhook endpoint id, from list_webhook_endpoints.'),
        deliveryId: Id('The delivery id, from list_webhook_deliveries.'),
      })
      .strict(),
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'write');
      const queued = await webhookService.retryDelivery(app.id, input.endpointId, input.deliveryId);
      if (!queued) {
        throw new RekeyError({
          statusCode: 404,
          code: 'WEBHOOK_DELIVERY_NOT_FOUND',
          message: 'Delivery not found in this endpoint (or it already succeeded).',
          fix: 'Call list_webhook_deliveries and retry a PENDING or FAILED row.',
        });
      }
      return { queued: true };
    },
  }),
  defineTool({
    name: 'send_test_webhook_event',
    description:
      'Send one `webhook.test` event to a webhook endpoint now, to check the receiver is reachable and verifies ' +
      'signatures. It describes nothing that happened. Read the outcome with list_webhook_deliveries.',
    args: z
      .object({
        applicationId: ApplicationIdArg,
        endpointId: Id('The webhook endpoint id, from list_webhook_endpoints.'),
      })
      .strict(),
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'write');
      const deliveryId = await webhookService.sendTestEvent(app.id, input.endpointId);
      if (deliveryId === null) {
        throw new RekeyError({
          statusCode: 404,
          code: 'WEBHOOK_ENDPOINT_NOT_FOUND',
          message: 'No webhook endpoint with that id in this application.',
          fix: 'Call list_webhook_endpoints for the ids.',
        });
      }
      return { deliveryId };
    },
  }),
  defineTool({
    name: 'list_email_logs',
    description:
      'Emails Rekey tried to send for an application, newest first, with what happened to each: `sent`, ' +
      '`error`, `no_transport` (no email delivery is set up), `suppressed` (switched off, or the address is ' +
      'on the suppression list), `pending`, `scheduled` or `canceled`. Filter by `toAddress` to answer whether ' +
      'one customer was sent a link, and why not.',
    args: z
      .object({
        applicationId: ApplicationIdArg,
        toAddress: z.string().min(1).max(254).optional().describe('Only mail to this address.'),
        status: z.enum(['sent', 'error', 'no_transport', 'suppressed', 'pending', 'unknown', 'scheduled', 'canceled']).optional(),
        limit: Limit,
        offset: Offset,
      })
      .strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'read');
      const filter = { applicationId: app.id, status: input.status, toAddress: input.toAddress };
      const [rows, total] = await Promise.all([
        emailService.listAppLogs({ ...filter, limit: input.limit, offset: input.offset }),
        emailService.countAppLogs(filter),
      ]);
      return {
        logs: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
        total,
        hasMore: input.offset + rows.length < total,
      };
    },
  }),
  defineTool({
    name: 'list_license_activations',
    description:
      'The machines on one license, most recently seen first: fingerprint, label, first and last seen, and ' +
      '`releasedAt` when the seat was freed. License ids come from list_licenses.',
    args: z
      .object({ applicationId: ApplicationIdArg, licenseId: Id('The license id, from list_licenses.'), limit: Limit, offset: Offset })
      .strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'read');
      await licenseInApp(app.id, input.licenseId);
      const where = { licenseId: input.licenseId };
      const [items, total] = await Promise.all([
        prisma.licenseActivation.findMany({ where, orderBy: { lastSeenAt: 'desc' }, take: input.limit, skip: input.offset }),
        prisma.licenseActivation.count({ where }),
      ]);
      return { activations: items, total, hasMore: input.offset + items.length < total };
    },
  }),
  defineTool({
    name: 'release_license_activation',
    description:
      'Free the seat one machine holds on a license, for a customer who replaced or lost that computer. ' +
      'The machine can activate again while a seat is free. Activation ids come from list_license_activations.',
    args: z
      .object({
        applicationId: ApplicationIdArg,
        licenseId: Id('The license id, from list_licenses.'),
        activationId: Id('The activation id, from list_license_activations.'),
      })
      .strict(),
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'write');
      return licensesService.releaseActivation({
        applicationId: app.id,
        licenseId: input.licenseId,
        activationId: input.activationId,
      });
    },
  }),
  defineTool({
    name: 'list_end_user_sessions',
    description:
      'Where an end-user is signed in right now, newest first: session id, when it started and expires, and ' +
      'the device it is bound to, if any. IP addresses and user agents are not returned.',
    args: z.object({ applicationId: ApplicationIdArg, endUserId: EndUserIdArg, limit: Limit, offset: Offset }).strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      await loadEndUserInApp(ctx, input.applicationId, input.endUserId, 'read');
      const { items, total } = await listActiveSessions(input.endUserId, { take: input.limit, skip: input.offset });
      return {
        sessions: items.map((s) => ({ id: s.id, createdAt: s.createdAt, expiresAt: s.expiresAt, deviceId: s.deviceId })),
        total,
        hasMore: input.offset + items.length < total,
      };
    },
  }),
  defineTool({
    name: 'revoke_end_user_sessions',
    description:
      'Sign an end-user out everywhere: every session ends and they must sign in again. An access token ' +
      'already issued keeps working until it expires (15 minutes by default). Use it when an account may be ' +
      'in the wrong hands. Returns how many sessions ended.',
    args: z.object({ applicationId: ApplicationIdArg, endUserId: EndUserIdArg }).strict(),
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadEndUserInApp(ctx, input.applicationId, input.endUserId, 'write');
      const revoked = await revokeAllForEndUser(input.endUserId);
      if (revoked > 0) {
        auditOperatorWrite(ctx, 'end_user.sessions_revoked_by_operator', app.id, {
          endUserId: input.endUserId,
          count: revoked,
          all: true,
        });
      }
      return { revoked };
    },
  }),
  defineTool({
    name: 'unlock_end_user',
    description:
      "Clear an end-user's sign-in lockout and failed-attempt count, so they can try again now instead of " +
      'waiting for the lock to expire. `unlocked: false` means nothing was locked: the lockout is not why ' +
      'they cannot sign in.',
    args: z.object({ applicationId: ApplicationIdArg, endUserId: EndUserIdArg }).strict(),
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadEndUserInApp(ctx, input.applicationId, input.endUserId, 'write');
      const endUser = await prisma.endUser.findUniqueOrThrow({
        where: { id: input.endUserId },
        select: { email: true, erasedAt: true },
      });
      if (endUser.erasedAt !== null) {
        throw new RekeyError({
          statusCode: 410,
          code: 'END_USER_ERASED',
          message: 'That end-user was erased; support actions no longer apply to the tombstone.',
          fix: 'An erasure cannot be undone. If this person is a customer again, they create a new account.',
        });
      }
      const scope = euLoginLockScope(app.id, endUser.email);
      const before = await getScopeLockState(scope);
      await clearFailures(scope);
      const unlocked = before !== null && (before.lockedForSec !== null || before.failuresInWindow > 0);
      auditOperatorWrite(ctx, 'end_user.unlocked_by_operator', app.id, {
        endUserId: input.endUserId,
        hadLockoutState: unlocked,
      });
      return { unlocked };
    },
  }),
];
