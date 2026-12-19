/**
 * Referral routes an Application's own code calls, `/api/v1/referrals/...`:
 * a visitor following a partner's link, a buyer being attributed, and an end
 * user who is a partner reading what they have earned.
 *
 * A buyer is never told why an attribution did not happen: a partner probing
 * which of their accounts counts as "the same person" learns nothing.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errs, ok } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { requireApiKey, requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { attributeReferee, normalizeReferralCode } from './attribution.js';
import { BALANCE_SCHEMA, PARTNER_SCHEMA, PAYOUT_SCHEMA, serializeBalance, serializePartner, serializePayout } from './referral-dto.js';
import { referralErrors } from './referral-errors.js';
import { partnerBalances } from './referral-payouts.service.js';
import { referralProgramsService } from './referral-programs.service.js';
import { signReferralToken, verifyReferralToken } from './referral-token.js';

const TAG = 'Public · Referrals';
const CodeInput = z.string().trim().min(1).max(40);
const Reference = z.object({ token: z.string().min(1).max(512).optional(), code: CodeInput.optional() }).strict();
const ServerReference = Reference.extend({ endUserId: z.string().min(1) }).strict();

const ATTRIBUTION_RESULT = ok(
  {
    type: 'object',
    properties: {
      attributed: {
        type: 'boolean',
        description: 'Whether the buyer is now credited to a partner. Why not, when not, is shown to the operator only.',
      },
    },
    required: ['attributed'],
  },
  'Whether the buyer was attributed.',
);

const REFERENCE_BODY = {
  token: { type: 'string', maxLength: 512, description: 'The token from POST /referrals/clicks, for a buyer who followed a link.' },
  code: { type: 'string', maxLength: 40, description: 'A code the buyer typed.' },
};

/** What the token or the typed code names, as the inputs `attributeReferee` takes. */
async function referenceOf(applicationId: string, body: z.infer<typeof Reference>): Promise<{ code: string; source: 'LINK' | 'CODE'; clickedAt?: Date }> {
  if ((body.token === undefined) === (body.code === undefined)) throw referralErrors.referenceRequired();
  if (body.code !== undefined) return { code: body.code, source: 'CODE' };
  const click = verifyReferralToken(body.token!, applicationId);
  if (click === null) throw referralErrors.tokenInvalid();
  const code = await prisma.referralCode.findFirst({ where: { id: click.codeId, applicationId }, select: { code: true } });
  if (code === null) throw referralErrors.tokenInvalid();
  return { code: code.code, source: 'LINK', clickedAt: click.clickedAt };
}

export async function referralsPublicRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (browser) => {
    browser.addHook('onRequest', requirePublishableOrSecretKey);

    browser.post(
      '/clicks',
      {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        schema: {
          tags: [TAG],
          security: [{ publishableKey: [] }, { apiKey: [] }],
          summary: 'Record a visit from a referral link',
          description:
            'Call when a visitor lands with `?ref=<code>`. Returns a signed `token` to keep in a first-party cookie and ' +
            'send to POST /referrals/attribution once the visitor has an account. The token binds the code and the time ' +
            'of the click, so the program\'s window is measured from here and cannot be stretched. It carries no personal data.',
          body: { type: 'object', required: ['code'], properties: { code: { type: 'string', minLength: 1, maxLength: 40 } } },
          response: {
            200: ok(
              {
                type: 'object',
                properties: {
                  token: { type: 'string', description: 'Opaque. Keep it as it is.' },
                  expiresAt: { type: 'string', format: 'date-time', description: 'When the program\'s attribution window closes for this click.' },
                  attributionModel: {
                    type: 'string',
                    enum: ['FIRST_TOUCH', 'LAST_TOUCH'],
                    description: 'Whether a token already kept should stay (FIRST_TOUCH) or give way to this one (LAST_TOUCH).',
                  },
                },
                required: ['token', 'expiresAt', 'attributionModel'],
              },
              'The referral token.',
            ),
            ...errs({
              400: 'VALIDATION_ERROR.',
              401: 'API_KEY_MISSING or API_KEY_INVALID.',
              404: 'REFERRAL_CODE_UNKNOWN: no active code by that name, or its partner or program is not active.',
              429: 'RATE_LIMITED: more than 30 a minute from one address.',
            }),
          },
        },
      },
      async (req) => {
        const { code } = z.object({ code: CodeInput }).parse(req.body);
        const applicationId = req.application!.id;
        const row = await prisma.referralCode.findUnique({
          where: { applicationId_code: { applicationId, code: normalizeReferralCode(code) } },
          include: { partner: { select: { status: true, program: { select: { status: true, attributionWindowDays: true, attributionModel: true } } } } },
        });
        if (row === null || row.disabledAt !== null || row.partner.status !== 'APPROVED' || row.partner.program.status !== 'ACTIVE') {
          throw referralErrors.unknownCode();
        }
        const clickedAt = new Date();
        return {
          success: true,
          data: {
            token: signReferralToken({ applicationId, codeId: row.id, clickedAt }),
            expiresAt: new Date(clickedAt.getTime() + row.partner.program.attributionWindowDays * 86_400_000).toISOString(),
            attributionModel: row.partner.program.attributionModel,
          },
        };
      },
    );

    browser.register(async (signedIn) => {
      signedIn.addHook('onRequest', requireUserSession);

      signedIn.post(
        '/attribution',
        {
          config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
          schema: {
            tags: [TAG],
            security: [
              { publishableKey: [], userToken: [] },
              { apiKey: [], userToken: [] },
            ],
            summary: 'Credit the signed-in buyer to the partner who referred them',
            description:
              'Send the `token` from the referral link once the buyer has an account. A code the buyer typed is not ' +
              'accepted here, since anyone could send any code: send it from your server to POST /referrals/attribute. ' +
              'A buyer who has already paid, or who is already credited to a partner, is not moved.',
            body: { type: 'object', properties: { token: REFERENCE_BODY.token } },
            response: {
              200: ATTRIBUTION_RESULT,
              ...errs({
                400: 'REFERRAL_TOKEN_REQUIRED: send `token`, and no `code`; or REFERRAL_TOKEN_INVALID.',
                401: 'API_KEY_MISSING, API_KEY_INVALID, or USER_TOKEN_MISSING / USER_TOKEN_INVALID.',
                429: 'RATE_LIMITED.',
              }),
            },
          },
        },
        async (req) => {
          const applicationId = req.application!.id;
          const body = Reference.parse(req.body ?? {});
          if (body.token === undefined || body.code !== undefined) throw referralErrors.tokenRequired();
          const ref = await referenceOf(applicationId, body);
          const result = await attributeReferee(prisma, { applicationId, refereeEndUserId: req.endUser!.id, ...ref });
          return { success: true, data: { attributed: result.outcome === 'attributed' } };
        },
      );

      signedIn.get(
        '/me',
        {
          schema: {
            tags: [TAG],
            security: [
              { publishableKey: [], userToken: [] },
              { apiKey: [], userToken: [] },
            ],
            summary: 'The signed-in end user\'s partner accounts',
            description:
              'For an affiliate dashboard: each program the end user is a partner in, with codes, how many buyers they ' +
              'brought and how many paid, balances by currency, and recent payouts. Nothing about any buyer.',
            response: {
              200: ok(
                {
                  type: 'object',
                  properties: {
                    partners: {
                      type: 'array',
                      description: 'At most one per program.',
                      items: {
                        type: 'object',
                        properties: {
                          partner: PARTNER_SCHEMA,
                          programName: { type: 'string' },
                          referred: { type: 'integer', description: 'Buyers credited to the partner.' },
                          paying: { type: 'integer', description: 'Of those, buyers who have paid.' },
                          balances: { type: 'array', items: BALANCE_SCHEMA },
                          payouts: { type: 'array', items: PAYOUT_SCHEMA, description: 'The 20 most recent.' },
                        },
                        required: ['partner', 'programName', 'referred', 'paying', 'balances', 'payouts'],
                      },
                    },
                  },
                  required: ['partners'],
                },
                'The end user\'s partner accounts, if any.',
              ),
              ...errs({ 401: 'API_KEY_MISSING, API_KEY_INVALID, or USER_TOKEN_MISSING / USER_TOKEN_INVALID.' }),
            },
          },
        },
        async (req) => {
          const applicationId = req.application!.id;
          const partners = await prisma.referralPartner.findMany({
            where: { applicationId, endUserId: req.endUser!.id },
            include: { codes: { orderBy: { createdAt: 'asc' } }, program: { select: { key: true, name: true } } },
            orderBy: { createdAt: 'asc' },
          });
          const views = await Promise.all(
            partners.map(async (p) => {
              // Every status counts: a count that dropped on a rejection would tell the partner which account was caught.
              const counted = { partnerId: p.id };
              const [referred, paying, balances, payouts] = await Promise.all([
                prisma.referralAttribution.count({ where: counted }),
                prisma.referralAttribution.count({ where: { ...counted, firstPaidAt: { not: null } } }),
                partnerBalances(prisma, p.id),
                prisma.referralPayout.findMany({ where: { partnerId: p.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
              ]);
              return {
                partner: serializePartner(p),
                programName: p.program.name,
                referred,
                paying,
                balances: balances.map(serializeBalance),
                payouts: payouts.map(serializePayout),
              };
            }),
          );
          return { success: true, data: { partners: views } };
        },
      );

      signedIn.post(
        '/programs/:key/join',
        {
          config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
          schema: {
            tags: [TAG],
            security: [
              { publishableKey: [], userToken: [] },
              { apiKey: [], userToken: [] },
            ],
            summary: 'Join a referral program as a partner',
            description:
              'The end user becomes a partner with one random code. In a program that approves partners the code works ' +
              'only once the operator approves. Joining again returns the existing partner.',
            params: { type: 'object', properties: { key: { type: 'string', description: 'The program key.' } }, required: ['key'] },
            response: {
              200: ok(PARTNER_SCHEMA, 'The partner.'),
              ...errs({
                401: 'API_KEY_MISSING, API_KEY_INVALID, or USER_TOKEN_MISSING / USER_TOKEN_INVALID.',
                404: 'REFERRAL_PROGRAM_NOT_FOUND: no ACTIVE program with that key.',
                429: 'RATE_LIMITED.',
              }),
            },
          },
        },
        async (req) => {
          const applicationId = req.application!.id;
          const { key } = z.object({ key: z.string().min(1).max(40) }).parse(req.params);
          const program = await prisma.referralProgram.findFirst({ where: { applicationId, key, status: 'ACTIVE' }, select: { id: true } });
          if (program === null) throw referralErrors.programNotFound();
          const existing = await prisma.referralPartner.findFirst({ where: { programId: program.id, endUserId: req.endUser!.id }, select: { id: true } });
          const partner =
            existing === null
              ? await referralProgramsService.addPartner(applicationId, { programId: program.id, endUserId: req.endUser!.id }).catch(async (err: unknown) => {
                  const raced = await prisma.referralPartner.findFirst({ where: { programId: program.id, endUserId: req.endUser!.id }, select: { id: true } });
                  if (raced === null) throw err;
                  return referralProgramsService.getPartner(applicationId, raced.id);
                })
              : await referralProgramsService.getPartner(applicationId, existing.id);
          return { success: true, data: serializePartner(partner) };
        },
      );
    });
  });

  app.register(async (server) => {
    server.addHook('onRequest', requireApiKey);
    server.addHook('onRequest', requireScope('billing:write'));

    server.post(
      '/attribute',
      {
        schema: {
          tags: [TAG],
          security: [{ apiKey: [] }],
          summary: 'Credit a buyer to a partner, from your server',
          description:
            'Secret key with `billing:write`. For when you capture referrals your own way: name the buyer in `endUserId` ' +
            'and send the code, or a token from POST /referrals/clicks. The same rules apply as for the browser route.',
          body: { type: 'object', required: ['endUserId'], properties: { endUserId: { type: 'string' }, ...REFERENCE_BODY } },
          response: {
            200: ATTRIBUTION_RESULT,
            ...errs({
              400: 'VALIDATION_ERROR; REFERRAL_REFERENCE_REQUIRED; or REFERRAL_TOKEN_INVALID.',
              401: 'API_KEY_MISSING or API_KEY_INVALID: a secret key is required.',
              403: 'SCOPE_INSUFFICIENT: the key lacks `billing:write`.',
            }),
          },
        },
      },
      async (req) => {
        const applicationId = req.application!.id;
        const body = ServerReference.parse(req.body);
        const ref = await referenceOf(applicationId, { token: body.token, code: body.code });
        const result = await attributeReferee(prisma, { applicationId, refereeEndUserId: body.endUserId, ...ref, source: body.code !== undefined ? 'API' : 'LINK' });
        return { success: true, data: { attributed: result.outcome === 'attributed' } };
      },
    );
  });
}
