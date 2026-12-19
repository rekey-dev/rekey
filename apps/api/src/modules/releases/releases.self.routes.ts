/**
 * The signed-in customer's own downloads, `/api/v1/users/me/releases`: what a
 * web page such as the hosted portal shows before any machine has activated a
 * licence. Each item carries a token for `GET /api/v1/releases/download/:token/:fileName`.
 */

import type { FastifyInstance } from 'fastify';
import { errs, ok } from '../../lib/openapi.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { resolveSelfBillingSubject } from '../billing/self-subject.js';
import { accountDownloads } from './release-account-downloads.js';
import { DOWNLOAD_TOKEN_TTL_SECONDS } from './release-download-token.js';
import { RELEASE_FORMATS, RELEASE_PLATFORMS } from './release-schemas.js';

const ACCOUNT_DOWNLOAD_SCHEMA = {
  type: 'object',
  required: ['platform', 'arch', 'format', 'version', 'fileName', 'size', 'releaseDate', 'downloadToken'],
  properties: {
    platform: { type: 'string', enum: [...RELEASE_PLATFORMS] },
    arch: { type: 'string', description: 'For example `x64`, `arm64` or `universal`.' },
    format: {
      type: 'string',
      enum: [...RELEASE_FORMATS],
      description: 'The installer kind. A version can have several for one architecture, each its own item.',
    },
    version: { type: 'string' },
    fileName: { type: 'string', description: "The artefact's file name, decoded." },
    size: { type: 'integer', description: 'Bytes.' },
    releaseDate: { type: 'string', format: 'date-time' },
    downloadToken: {
      type: 'string',
      description: `For \`GET /api/v1/releases/download/{token}/{fileName}\`, valid for ${DOWNLOAD_TOKEN_TTL_SECONDS / 60} minutes.`,
    },
  },
} as const;

export async function releasesSelfRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireBillingEnabled);
  app.addHook('onRequest', requireScope('billing:read'));
  app.addHook('onRequest', requireUserSession);

  app.get(
    '/',
    {
      config: { rateLimit: licenseRateLimit(60) },
      schema: {
        tags: ['Public · Releases'],
        summary: 'List the installers the current end-user may download',
        description:
          'For each operating system, the newest release on the `latest` channel the caller may install, every ' +
          "architecture and format of it: through one of the caller's licences, and through the account itself when " +
          "the Application's `releaseAccountAccess` is on. A licence counts when it was issued " +
          'to the caller, or pooled to the organization the session bills (as `GET /users/me/licenses`), ' +
          'and only while it is not revoked or expired and its personal holder is not banned. Empty when ' +
          'the caller may install nothing or the Application has no release. No machine is involved, ' +
          'and no seat is taken.',
        security: [{ publishableKey: [], userToken: [] }, { apiKey: [], userToken: [] }],
        response: {
          200: ok(
            {
              type: 'object',
              required: ['items'],
              properties: { items: { type: 'array', items: ACCOUNT_DOWNLOAD_SCHEMA } },
            },
            'The installers, Windows first, then macOS, Linux and Android.',
          ),
          ...errs({
            401:
              'API_KEY_MISSING / API_KEY_INVALID / PUBLISHABLE_KEY_INVALID: the Application key is missing ' +
              'or unknown; or USER_TOKEN_MISSING / USER_TOKEN_INVALID / USER_TOKEN_WRONG_APPLICATION / ' +
              'IMPERSONATION_SESSION_ENDED: the user JWT is missing, invalid, issued by another ' +
              'Application, or its impersonation has ended.',
            403:
              "IP_NOT_ALLOWED / ORIGIN_NOT_ALLOWED: the key's allowlist refuses the caller; or " +
              'BILLING_DISABLED; or API_KEY_SCOPE_INSUFFICIENT: the secret key lacks `billing:read`.',
            429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req) => {
      const subject = await resolveSelfBillingSubject(req, undefined);
      const organizationId = 'organizationId' in subject ? subject.organizationId : undefined;
      const items = await accountDownloads(req.application!.id, req.endUser!.id, organizationId, req.application!.releaseAccountAccess);
      return { success: true, data: { items } };
    },
  );
}
