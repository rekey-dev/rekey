import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSuperAdmin } from '../../middleware/admin-auth.js';
import { RekeyError } from '../../lib/error.js';
import { errs, ok } from '../../lib/openapi.js';
import { panelBaseUrl } from '../../lib/panel-url.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { issueTenantResetToken } from '../../lib/tenant-password-reset.js';

const ResetLinkBody = z.object({ email: z.string().trim().email().max(254), addressConfirmed: z.boolean().optional() });

/**
 * What using the link does beyond changing the password. Completing a reset
 * claims an account whose address nobody confirmed, which revokes the keys it
 * minted and switches off the endpoints it created. On a server that never
 * sent mail every account is unconfirmed, so whoever hands the link over has
 * to know before it is used.
 */
async function claimWarning(user: {
  id: string;
  emailVerified: boolean;
  mfaCredential: { enrolledAt: Date | null } | null;
}): Promise<string | null> {
  if (user.emailVerified || user.mfaCredential?.enrolledAt) return null;
  const [apiKeys, endpoints] = await Promise.all([
    prisma.apiKey.count({ where: { createdByTenantUserId: user.id, revokedAt: null } }),
    prisma.webhookEndpoint.count({ where: { createdByTenantUserId: user.id, enabled: true } }),
  ]);
  return (
    'The email address of this account was never confirmed. Using the link confirms it and removes what the ' +
    `account set up before: ${apiKeys} live API key(s) it created are revoked, ${endpoints} webhook endpoint(s) ` +
    'it created are switched off, and its passkeys, personal access tokens and unaccepted invitations are ' +
    'removed. Create new keys afterwards and switch the endpoints back on.'
  );
}

/**
 * Super-admin password-reset links for operators, for a server that cannot
 * send email. All under /api/v1/admin/operators, gated by SUPER_ADMIN_KEY.
 */
export async function operatorResetLinksRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSuperAdmin);

  app.post(
    '/reset-link',
    {
      schema: {
        tags: ['Admin · Operators'],
        security: [{ superAdminKey: [] }],
        summary: 'Create a password-reset link for an operator, without sending email',
        description:
          'Returns the link a password-reset email would carry. It works once, for an hour, and is shown ' +
          'only in this response. Give it to the account owner over a channel you trust: whoever opens it ' +
          'sets the password. Two-factor authentication still applies at the next sign-in. Recorded in the ' +
          'security log as `admin.operator_reset_link.minted`.',
        body: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            addressConfirmed: {
              type: 'boolean',
              description:
                'You vouch that this address belongs to the person who set the account up. The address is marked confirmed now, so using the link changes the password and removes nothing. Leave it out when you are not sure who registered the account.',
            },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'The panel page that sets a new password.' },
                expiresAt: { type: 'string', format: 'date-time' },
                warning: {
                  type: 'string',
                  nullable: true,
                  description:
                    'Set when the address of the account was never confirmed: what using the link removes.',
                },
              },
              required: ['url', 'expiresAt', 'warning'],
            },
            'The reset link. It is not stored and cannot be read again.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `email` is missing or not an email address.',
            401:
              'ADMIN_AUTH_MISSING: no `Authorization: Bearer` header; or ADMIN_AUTH_INVALID: the value does ' +
              'not match `SUPER_ADMIN_KEY`.',
            403:
              'ADMIN_IP_NOT_ALLOWED: the caller IP is outside `ADMIN_IP_ALLOWLIST`; or ADMIN_IP_UNVERIFIABLE: ' +
              'an allowlist is set but the caller has no address the API can check.',
            404: 'TENANT_USER_NOT_FOUND: no operator account has that email.',
            429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.',
            503: 'PANEL_URL_NOT_CONFIGURED: the API does not know the address of the panel.',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = ResetLinkBody.parse(req.body);
      const email = body.email.toLowerCase();
      const base = panelBaseUrl();
      if (base === null) {
        throw new RekeyError({
          statusCode: 503,
          code: 'PANEL_URL_NOT_CONFIGURED',
          message: 'The API does not know the address of the panel, so it cannot build the link.',
          fix: 'Set PANEL_URL to your panel origin (e.g. https://panel.example.com) and restart the API.',
        });
      }
      const user = await prisma.tenantUser.findUnique({
        where: { email },
        select: {
          id: true,
          emailVerified: true,
          mfaCredential: { select: { enrolledAt: true } },
          memberships: { orderBy: { createdAt: 'asc' }, take: 1, select: { tenantId: true } },
        },
      });
      if (!user) {
        throw new RekeyError({
          statusCode: 404,
          code: 'TENANT_USER_NOT_FOUND',
          message: 'No operator account has that email address.',
          fix: 'Check the address. If the person has no account yet, invite them with POST /api/v1/admin/operator-invites.',
        });
      }
      const vouched = body.addressConfirmed === true && !user.emailVerified;
      if (vouched) await prisma.tenantUser.update({ where: { id: user.id }, data: { emailVerified: true } });
      const warning = vouched ? null : await claimWarning(user);
      const issued = await issueTenantResetToken(user.id);
      await recordSecurityEvent({
        type: 'admin.operator_reset_link.minted',
        actorType: 'system',
        ...requestContext(req),
        tenantId: user.memberships[0]?.tenantId ?? null,
        metadata: { operatorId: user.id, expiresAt: issued.record.expiresAt.toISOString(), addressConfirmed: vouched },
      });
      return reply
        .status(201)
        .header('Cache-Control', 'no-store')
        .send({
          success: true,
          data: {
            url: `${base}/reset-password?token=${encodeURIComponent(issued.raw)}`,
            expiresAt: issued.record.expiresAt.toISOString(),
            warning,
          },
        });
    },
  );
}
