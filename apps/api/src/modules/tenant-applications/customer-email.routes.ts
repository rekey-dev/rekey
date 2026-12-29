/**
 * POST /api/v1/tenant/applications/:id/end-users/:euid/email: an operator
 * corrects the address on a customer's account.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, ok } from '../../lib/openapi.js';
import { authRateLimit } from '../../lib/rate-limit.js';
import { requestContext } from '../../lib/security-events.js';
import { requireTenantSession } from '../../middleware/tenant-session.js';
import { OPERATOR_END_USER_ERRORS } from '../end-user-bans/end-user-bans.routes.js';
import { assertOperatorVerifiedForCredential } from '../tenant-auth/operator-claim.js';
import { correctCustomerEmail } from './customer-email.service.js';

const Params = z.object({ id: z.string().min(1), euid: z.string().min(1) });
const Body = z.object({
  email: z.string().trim().email().max(254),
  reason: z.string().trim().min(1).max(280),
  confirmedWithCustomer: z.boolean().default(false),
});

export async function tenantCustomerEmailRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.post(
    '/:id/end-users/:euid/email',
    {
      // No support action: moving an account to another mailbox is how a help
      // desk is talked into a takeover, so a support agent's grant never
      // reaches it.
      config: { access: { scope: 'end-users:write' }, rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Correct an end-user's email address",
        description:
          'Requires **write** access to this Application and a confirmed operator email address.\n\n' +
          'For a customer who mistyped their address and can receive nothing. The change is immediate. The ' +
          'new address is unverified unless `confirmedWithCustomer` is true. Every session ends, and every ' +
          'unspent link mailed to the old address stops working. The old address gets a notice when email can ' +
          'be sent; the notice does not name the new one. The address must pass the sign-up domain rules. ' +
          'Fires `user.updated` with `via: "operator"` and records `end_user.email_changed_by_operator` with ' +
          'the `reason`. Confirm who is asking first: whoever reads the new mailbox can reset the password.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        body: {
          type: 'object',
          required: ['email', 'reason'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            reason: { type: 'string', minLength: 1, maxLength: 280, description: 'Why, for the audit trail.' },
            confirmedWithCustomer: {
              type: 'boolean',
              default: false,
              description: 'True marks the new address verified. Send it only after checking the address with the customer.',
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                email: { type: 'string', format: 'email' },
                emailVerified: { type: 'boolean' },
                sessionsRevoked: { type: 'integer' },
                oldAddressNotified: {
                  type: 'boolean',
                  description: 'False when no notice went to the old address: no working email delivery, or that mail is switched off.',
                },
              },
              required: ['email', 'emailVerified', 'sessionsRevoked', 'oldAddressNotified'],
            },
            'The address the account has now.',
          ),
          ...errs({
            ...OPERATOR_END_USER_ERRORS,
            400: 'VALIDATION_ERROR: `email` or `reason` is missing or malformed; or EMAIL_CHANGE_SAME_ADDRESS.',
            403:
              `${OPERATOR_END_USER_ERRORS[403]} Or EMAIL_NOT_VERIFIED: the operator's own address is unconfirmed; ` +
              'EMAIL_CHANGE_DOMAIN_NOT_ALLOWED: the sign-up domain rules refuse the address; END_USER_BANNED: lift the ban first.',
            409: 'EMAIL_ALREADY_EXISTS: another account in this Application has that address.',
            410: 'END_USER_ERASED: that end-user is a tombstone.',
            429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.',
          }),
        },
      },
    },
    async (req) => {
      const { id, euid } = Params.parse(req.params);
      const body = Body.parse(req.body);
      await ensureAppAccess(req, id, 'write');
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, "change an end user's email address");
      const data = await correctCustomerEmail({
        applicationId: id,
        endUserId: euid,
        newEmail: body.email,
        reason: body.reason,
        confirmedWithCustomer: body.confirmedWithCustomer,
        actor: { operatorUserId: req.tenantUser!.id, tenantId: req.tenantId!, ...requestContext(req) },
      });
      return { success: true, data };
    },
  );
}
