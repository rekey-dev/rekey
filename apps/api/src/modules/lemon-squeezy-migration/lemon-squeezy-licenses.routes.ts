/**
 * Lemon Squeezy's License API, served under
 * `/api/v1/lemon-squeezy/:slug/v1/licenses/{activate,validate,deactivate}`.
 *
 * An app that called `https://api.lemonsqueezy.com/v1/licenses/activate`
 * changes its base URL to `<rekey>/api/v1/lemon-squeezy/<application slug>`
 * and keeps everything else. The original protocol carries no credential, so
 * the Application comes from the path. The slug, not the publishable key,
 * because a publishable key can be rotated and a shipped app cannot follow it.
 * Same per-(Application, IP) rate limit as `POST /licenses/verify`, under a
 * per-IP ceiling that is checked before the slug is looked up.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Application } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { globalRateLimitMax, licenseRateLimit, rateLimitedAfter } from '../../lib/rate-limit.js';
import { errs } from '../../lib/openapi.js';
import { applicationDisabled } from '../../middleware/api-key-auth.js';
import { assertBillingEnabled } from '../../middleware/billing-enabled.js';
import { answerLemonSqueezy, type LemonSqueezyAction } from './lemon-squeezy-licenses.service.js';

const SlugParam = z.object({ slug: z.string().min(1).max(120) });

/**
 * Requests one address may send to these routes in a minute, across every
 * slug. Well above the 60 a minute one Application allows, so that bucket
 * stays the limit an app meets; this one bounds the slug lookups.
 */
const LOOKUPS_PER_IP_PER_MINUTE = 300;

/**
 * Why a request gets no licence answer. Held here and thrown after the
 * per-(Application, IP) limiter has counted the request, so a refused request
 * is counted like an answered one and gets 429 past 60 a minute. That limiter
 * runs after the lookup, so it does not bound the lookups: the per-IP ceiling
 * in `lemonSqueezyLicenseRoutes` does.
 */
const refusals = new WeakMap<FastifyRequest, RekeyError>();

async function resolveApplication(req: FastifyRequest): Promise<void> {
  try {
    req.application = await answeringApplication(req);
  } catch (err) {
    if (!(err instanceof RekeyError)) throw err;
    refusals.set(req, err);
  }
}

async function refuseUnanswered(req: FastifyRequest): Promise<void> {
  const refusal = refusals.get(req);
  if (refusal) throw refusal;
}

async function answeringApplication(req: FastifyRequest): Promise<Application> {
  const { slug } = SlugParam.parse(req.params);
  const application = await prisma.application.findUnique({ where: { slug } });
  // Only an Application that imported from Lemon Squeezy answers here, so no
  // other one gains a credential-free licence API it never asked for.
  const migrated =
    application !== null &&
    (await prisma.lemonSqueezyImportRun.count({
      where: { applicationId: application.id, status: { not: 'ready' } },
      take: 1,
    })) > 0;
  if (!application || !migrated) {
    throw new RekeyError({
      statusCode: 404,
      code: 'APPLICATION_NOT_FOUND',
      message: `No Application with the slug "${slug}" answers Lemon Squeezy's License API.`,
      fix: 'Set the base URL to <rekey>/api/v1/lemon-squeezy/<slug of the Application you applied a Lemon Squeezy import to>.',
    });
  }
  if (application.disabledAt !== null) throw applicationDisabled();
  assertBillingEnabled(application);
  // A desktop app sends no Origin. A browser does, and then the Application's
  // browser allowlist applies as it does to the publishable key.
  const origin = req.headers.origin;
  if (origin !== undefined && application.corsOrigins.length > 0 && !application.corsOrigins.includes(origin)) {
    throw new RekeyError({
      statusCode: 403,
      code: 'ORIGIN_NOT_ALLOWED',
      message: `The Origin "${origin}" is not allowed for this Application.`,
      fix: 'Add the origin in Panel → your product → Settings → Allowed origins & IPs, or call from a server or desktop app.',
    });
  }
  return application;
}

const LICENSE_KEY = { type: 'object', additionalProperties: true } as const;
const LS_BODY = {
  type: 'object',
  properties: {
    error: { type: 'string', nullable: true },
    license_key: LICENSE_KEY,
    instance: { type: 'object', nullable: true, additionalProperties: true },
    meta: { type: 'object', additionalProperties: true },
  },
  additionalProperties: true,
} as const;

const ACTIONS: Record<LemonSqueezyAction, { summary: string; fields: Record<string, string>; flag: string }> = {
  activate: {
    summary: 'Activate a licence key, in Lemon Squeezy\'s License API shape',
    fields: { license_key: 'The licence key.', instance_name: 'A label for this activation.' },
    flag: 'activated',
  },
  validate: {
    summary: 'Validate a licence key, in Lemon Squeezy\'s License API shape',
    fields: { license_key: 'The licence key.', instance_id: 'Optional. The activation to check.' },
    flag: 'valid',
  },
  deactivate: {
    summary: 'Deactivate a licence key instance, in Lemon Squeezy\'s License API shape',
    fields: { license_key: 'The licence key.', instance_id: 'The activation to give back.' },
    flag: 'deactivated',
  },
};

export async function lemonSqueezyLicenseRoutes(app: FastifyInstance): Promise<void> {
  // Checked before the slug is looked up, so past it a request costs no
  // query whatever its slug or body. Skipped for an address we cannot vouch
  // for, which is every caller behind that proxy, and open when the store is
  // down, both as the licence bucket does.
  const perIpCeiling = app.createRateLimit({
    max: globalRateLimitMax(LOOKUPS_PER_IP_PER_MINUTE),
    timeWindow: '1 minute',
    keyGenerator: (req) => `lemon-squeezy-ip:${req.ip}`,
    skipOnError: true,
  });
  app.addHook('onRequest', async (req) => {
    if (!req.clientIpVouched) return;
    const result = await perIpCeiling(req);
    if (result.isAllowed || !result.isExceeded) return;
    throw rateLimitedAfter(result.ttl, result.max);
  });
  app.addHook('onRequest', resolveApplication);
  app.addHook('preHandler', refuseUnanswered);
  const LICENSE_RATE_LIMIT = licenseRateLimit(60);

  for (const [action, doc] of Object.entries(ACTIONS) as Array<[LemonSqueezyAction, (typeof ACTIONS)[LemonSqueezyAction]]>) {
    app.post(
      `/:slug/v1/licenses/${action}`,
      {
        config: { rateLimit: LICENSE_RATE_LIMIT, acceptsForm: true },
        // Lemon Squeezy answers a missing field with its own 422 body, so the
        // handler does, rather than Rekey's validation envelope.
        attachValidation: true,
        schema: {
          tags: ['Public · Licenses'],
          summary: doc.summary,
          description:
            'For an app migrated from Lemon Squeezy: the same form-encoded (or JSON) request and the ' +
            'same response body as Lemon Squeezy\'s License API. No Rekey credential; the Application ' +
            'is the slug in the path. An `instance_id` is the activation\'s machine fingerprint, so ' +
            'an instance imported from Lemon Squeezy keeps its id. Seat limits, revocation, expiry ' +
            'and holder bans apply as on `POST /licenses/verify`. An unknown key and a key from ' +
            'another Application get the same 404.',
          params: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
          body: {
            type: 'object',
            properties: Object.fromEntries(
              Object.entries(doc.fields).map(([name, description]) => [name, { type: 'string', description }]),
            ),
          },
          response: {
            200: { description: `\`${doc.flag}: true\`.`, ...LS_BODY },
            400: { description: `\`${doc.flag}: false\`: the key is disabled or expired, or has no activations left.`, ...LS_BODY },
            404: {
              description:
                'The key is unknown here, or `instance_id` is not one of its live activations. An ' +
                'unknown slug, or one whose Application never applied a Lemon Squeezy import, answers ' +
                'APPLICATION_NOT_FOUND in the Rekey error envelope.',
              ...LS_BODY,
            },
            422: { description: 'A required field is missing or too long.', ...LS_BODY },
            ...errs({
              403:
                'APPLICATION_DISABLED: the Application is disabled; or BILLING_DISABLED: billing is ' +
                'not enabled for it; or ORIGIN_NOT_ALLOWED: a browser Origin outside its allowlist.',
              429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
            }),
          },
        },
      },
      async (req, reply) => {
        const body = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
        const answer = await answerLemonSqueezy({ applicationId: req.application!.id, action, body });
        return reply.status(answer.status).send(answer.body);
      },
    );
  }
}
