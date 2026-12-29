/**
 * Device authorization (RFC 8628): where a device asks for a code, and the
 * page this API renders for the person typing it. A hosted page answers
 * through device-answer.routes.ts instead, and the grant itself is on the
 * token endpoint in mcp.routes.ts.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Application } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { RekeyError } from '../../lib/error.js';
import { prisma } from '../../lib/prisma.js';
import { attributedAuthClientIp, authRateLimit } from '../../lib/rate-limit.js';
import { TOKEN_BODY_LIMIT } from '../../lib/body-limits.js';
import { boundStamp } from '../../lib/session-basis.js';
import { issueDeviceSignInToken, verifyDeviceSignInToken } from '../../lib/jwt.js';
import { errs, raw } from '../../lib/openapi.js';
import { hostedPortalUrl } from '../../lib/portal-origins.js';
import { consentOrganizationChoices, OAuthError } from './oauth.service.js';
import { authorizePageCsp, type PageBranding } from './consent-page.js';
import { signInForConsent } from './consent-sign-in.js';
import { DEVICE_GATE_404, deviceAnswerRoutes, recordDeviceApproval } from './device-answer.routes.js';
import { renderDevicePage, type DevicePageStep } from './device-page.js';
import { formatUserCode, normalizeUserCode } from './device-codes.js';
import {
  approveDeviceRequest,
  denyDeviceRequest,
  openDeviceRequest,
  resolveDeviceApp,
  startDeviceAuthorization,
  type OpenDeviceRequest,
} from './device-authorization.js';

const SlugParam = z.object({ slug: z.string().min(1).max(40) });

const StartBody = z.object({
  client_id: z.string().min(1).max(200),
  scope: z.string().max(1024).optional(),
  // A repeated parameter arrives as an array and is refused as `invalid_target`.
  resource: z.union([z.string(), z.array(z.string())]).optional(),
});

const RATE_LIMITED = 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.';
const SIGN_IN_EXPIRED = 'Your sign-in expired. Sign in again to continue.';

/** What the form may be told: a typed refusal in the page's own words, anything else is a fault. */
function pageError(err: unknown): string {
  if (err instanceof RekeyError && err.code === 'DEVICE_USER_CODE_INVALID') {
    return 'That code is wrong, has expired, or was already answered. Check the code on your device, or start again there.';
  }
  if (err instanceof RekeyError && err.code === 'RATE_LIMITED') {
    return 'Too many wrong codes. Wait a few minutes, then start again on your device.';
  }
  throw err;
}

export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  await deviceAnswerRoutes(app);

  app.post(
    '/:slug/oauth/device_authorization',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      config: { rateLimit: authRateLimit(20), acceptsForm: true },
      schema: {
        tags: ['MCP · OAuth'],
        security: [],
        summary: 'Start a sign-in from a CLI or TV (RFC 8628)',
        description:
          'For a registered client on a device that cannot open a browser. Takes `client_id`, `scope` and ' +
          '`resource` (RFC 8707, checked exactly as `/oauth/authorize` checks it), form-encoded or JSON. Show the ' +
          'user `user_code` and `verification_uri`, then ask the token endpoint with `grant_type` ' +
          '`urn:ietf:params:oauth:grant-type:device_code` every `interval` seconds. No Rekey credential. ' +
          'Needs `authConfig.deviceAuthorizationEnabled`.',
        response: {
          200: {
            description: 'The codes. `device_code` is a secret of the device; only `user_code` is shown.',
            type: 'object',
            properties: {
              device_code: { type: 'string' },
              user_code: { type: 'string', description: 'Eight letters, as `XXXX-XXXX`.' },
              verification_uri: { type: 'string', format: 'uri' },
              verification_uri_complete: {
                type: 'string',
                format: 'uri',
                description: 'The same page with the code filled in, for a QR code.',
              },
              expires_in: { type: 'integer', description: 'Seconds. 600.' },
              interval: { type: 'integer', description: 'Seconds to wait between polls. 5.' },
            },
            required: [
              'device_code',
              'user_code',
              'verification_uri',
              'verification_uri_complete',
              'expires_in',
              'interval',
            ],
          },
          400: {
            description:
              'invalid_request: `client_id` is missing; invalid_scope: nothing asked for can be granted; ' +
              'invalid_target: `resource` is not an MCP server this Application accepts.',
            type: 'object',
            properties: { error: { type: 'string' }, error_description: { type: 'string' } },
            required: ['error'],
          },
          401: {
            description: 'invalid_client: unknown `client_id`.',
            type: 'object',
            properties: { error: { type: 'string' }, error_description: { type: 'string' } },
            required: ['error'],
          },
          ...errs({ 404: DEVICE_GATE_404, 429: RATE_LIMITED, 503: 'DEPENDENCY_UNAVAILABLE: the code store is unreachable.' }),
        },
      },
    },
    async (req, reply) => {
      const { slug } = SlugParam.parse(req.params);
      const application = await resolveDeviceApp(slug);
      reply.header('cache-control', 'no-store');
      const body = StartBody.safeParse(req.body ?? {});
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid_request', error_description: 'Send client_id, and scope as one string.' });
      }
      try {
        return await startDeviceAuthorization(application, {
          clientId: body.data.client_id,
          scope: body.data.scope,
          resource: body.data.resource,
        });
      } catch (err) {
        if (!(err instanceof OAuthError)) throw err;
        return reply.code(err.status as 400 | 401).send({ error: err.error, error_description: err.errorDescription });
      }
    },
  );

  const sendPage = (reply: FastifyReply, application: Application, page: DevicePageStep): FastifyReply =>
    reply
      .header('content-security-policy', authorizePageCsp(null, randomBytes(16).toString('base64')))
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .type('text/html')
      .send(
        renderDevicePage({
          actionUrl: `/api/v1/mcp/${application.slug}/oauth/device`,
          appName: application.name,
          branding: (application.portalBranding ?? null) as PageBranding,
          page,
        }),
      );

  app.get(
    '/:slug/oauth/device',
    {
      schema: {
        tags: ['MCP · OAuth'],
        security: [],
        summary: 'Verification page for a sign-in from a CLI or TV',
        description:
          'The `verification_uri` of an Application without the hosted portal. `user_code` fills the code in; ' +
          'nothing is said about whether it is a real one. With the portal on, sends the browser there.',
        querystring: { type: 'object', properties: { user_code: { type: 'string' } } },
        response: {
          200: raw('The sign-in and code form.', 'text/html'),
          302: { description: 'The Application uses the hosted portal: the same page there.' },
          ...errs({ 404: DEVICE_GATE_404 }),
        },
      },
    },
    async (req, reply) => {
      const { slug } = SlugParam.parse(req.params);
      const application = await resolveDeviceApp(slug);
      const code = normalizeUserCode((req.query as Record<string, unknown>).user_code);
      const portal = hostedPortalUrl(application);
      if (portal) {
        return reply
          .header('cache-control', 'no-store')
          .header('referrer-policy', 'no-referrer')
          .redirect(`${portal}/activate${code ? `?user_code=${formatUserCode(code)}` : ''}`);
      }
      return sendPage(reply, application, { step: 'sign-in', code: code ? formatUserCode(code) : '' });
    },
  );

  app.post(
    '/:slug/oauth/device',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10), acceptsForm: true },
      schema: {
        tags: ['MCP · OAuth'],
        security: [],
        summary: 'Submit the verification page',
        description:
          'Browser form. The first step carries the end user’s email, password (and MFA code) and the user code; ' +
          'the next ones carry a ten-minute proof of that sign-in, bound to the request that was shown. No ' +
          'cookie authenticates it, so another site cannot submit it for someone.',
        response: {
          200: raw('The next step, the outcome, or the same step with an inline error.', 'text/html'),
          ...errs({ 404: DEVICE_GATE_404, 429: RATE_LIMITED }),
        },
      },
    },
    async (req, reply) => {
      const { slug } = SlugParam.parse(req.params);
      const application = await resolveDeviceApp(slug);
      const form = (req.body ?? {}) as Record<string, unknown>;
      const field = (name: string): string => (typeof form[name] === 'string' ? (form[name] as string) : '');
      const render = (page: DevicePageStep) => sendPage(reply, application, page);
      const typed = field('user_code');

      let signIn: { endUserId: string; sessionsInvalidBefore: Date | null; signedInAt: number };
      let shown: { code: string; scope: string } | null = null;
      if (field('sign_in')) {
        const claims = verifyDeviceSignInToken(field('sign_in'), application.id, application.tokenGeneration);
        const stamp = boundStamp(claims?.sib);
        if (!claims || stamp === undefined) return render({ step: 'sign-in', code: typed, error: SIGN_IN_EXPIRED });
        signIn = { endUserId: claims.sub, sessionsInvalidBefore: stamp, signedInAt: claims.auth_ms };
        if (claims.code !== undefined && claims.scope !== undefined) shown = { code: claims.code, scope: claims.scope };
      } else {
        const email = field('email');
        const outcome = await signInForConsent(req, application, {
          email,
          password: field('password'),
          mfaCode: field('mfaCode'),
        });
        if ('error' in outcome) {
          return render({ step: 'sign-in', code: typed, email, mfa: outcome.mfa, error: outcome.error });
        }
        signIn = { ...outcome, signedInAt: Date.now() };
      }

      const user = await prisma.endUser.findFirst({
        where: { id: signIn.endUserId, applicationId: application.id },
        select: { id: true, email: true, bannedAt: true, erasedAt: true, sessionsInvalidBefore: true },
      });
      const stillSignedIn =
        user &&
        !user.bannedAt &&
        !user.erasedAt &&
        (user.sessionsInvalidBefore?.getTime() ?? 0) === (signIn.sessionsInvalidBefore?.getTime() ?? 0);
      if (!stillSignedIn) return render({ step: 'sign-in', code: '', error: SIGN_IN_EXPIRED });

      const proof = (forRequest?: { code: string; scope: string }): string =>
        issueDeviceSignInToken({
          ...signIn,
          applicationId: application.id,
          tokenGeneration: application.tokenGeneration,
          shown: forRequest,
        });
      const askForCode = (err: unknown) => render({ step: 'code', token: proof(), error: pageError(err) });

      let open: OpenDeviceRequest;
      try {
        open = await openDeviceRequest({
          application,
          endUserId: user.id,
          address: attributedAuthClientIp(req),
          typed: shown?.code ?? typed,
        });
      } catch (err) {
        return askForCode(err);
      }

      const organizations = await consentOrganizationChoices(application, user.id, open.grant);
      const ask = (error?: string) =>
        render({
          step: 'answer',
          token: proof({ code: open.code, scope: open.grant.scope }),
          open,
          email: user.email,
          organizations,
          ...(error !== undefined && { error }),
        });
      const answer = field('consent');
      // An answer counts only with a proof that names what was shown, and only
      // while that is still what would be granted.
      if (!shown || shown.scope !== open.grant.scope || (answer !== 'allow' && answer !== 'deny')) return ask();

      try {
        if (answer === 'deny') {
          await denyDeviceRequest(application, open);
          return await render({ step: 'done', allowed: false });
        }
        const picked = field('organization') || 'personal';
        if (picked !== 'personal' && !organizations.some((o) => o.id === picked)) {
          return await ask('You cannot act for that organization. Choose another account.');
        }
        const organizationId = picked === 'personal' ? null : picked;
        await approveDeviceRequest(application, open, {
          endUserId: user.id,
          organizationId,
          signedInAt: new Date(signIn.signedInAt),
          sessionsInvalidBefore: signIn.sessionsInvalidBefore,
        });
        recordDeviceApproval(req, application, user.id, open, organizationId, 'api_page');
        return await render({ step: 'done', allowed: true });
      } catch (err) {
        return askForCode(err);
      }
    },
  );
}
