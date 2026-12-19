/**
 * Operator referral routes, `/api/v1/tenant/applications/:id/referrals/...`.
 *
 * Registered inside `tenantApplicationsRoutes`, so the tenant-session hook
 * and the path prefix are that plugin's. Programs, partners and codes live
 * here; attributions and money have files of their own.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import { errs, ok, okPage } from '../../lib/openapi.js';
import { PaginationQuery, paged, paginationJsonSchema, parsePagination } from '../../lib/pagination.js';
import {
  BALANCE_SCHEMA,
  CODE_SCHEMA,
  PARTNER_SCHEMA,
  PROGRAM_SCHEMA,
  serializeBalance,
  serializeCode,
  serializePartner,
  serializeProgram,
} from './referral-dto.js';
import { partnerBalances } from './referral-payouts.service.js';
import { prisma } from '../../lib/prisma.js';
import { referralProgramsService } from './referral-programs.service.js';
import { referralAttributionTenantRoutes } from './referral-attribution.tenant.routes.js';
import { referralMoneyTenantRoutes } from './referral-money.tenant.routes.js';
import {
  TAG,
  SECURITY,
  Currency,
  AppParam,
  PartnerParam,
  P,
  idParam,
  SESSION_401,
  APP_404,
  READ_403,
  WRITE_403,
  READ_ACCESS,
  WRITE_ACCESS,
  audit,
  emailsOf,
  withEmail,
} from './referral-route-parts.js';

const Key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);

const Code = z.string().trim().regex(/^[A-Za-z0-9_-]{4,40}$/);

const BasisPoints = z.number().int().min(1).max(10_000);

const Days = (max: number) => z.number().int().min(1).max(max);

const ProgramParam = AppParam.extend({ programId: z.string().min(1) });

const CodeParam = PartnerParam.extend({ codeId: z.string().min(1) });

const CreateProgram = z
  .object({
    key: Key,
    name: z.string().trim().min(1).max(120),
    commissionKind: z.enum(['PERCENT', 'FLAT']),
    basisPoints: BasisPoints.optional(),
    amounts: z.array(z.object({ currency: Currency, amount: z.number().int().min(1).max(100_000_000) })).max(50).optional(),
    appliesTo: z.enum(['FIRST_PAYMENT', 'RECURRING']),
    maxCommissionedPayments: z.number().int().min(1).max(1000).nullable().optional(),
    commissionMonths: z.number().int().min(1).max(120).nullable().optional(),
    attributionModel: z.enum(['FIRST_TOUCH', 'LAST_TOUCH']).optional(),
    attributionWindowDays: Days(365).optional(),
    conversionWindowDays: Days(3650).nullable().optional(),
    holdDays: z.number().int().min(0).max(365).optional(),
    planSlugs: z.array(z.string().min(1).max(40)).max(100).optional(),
    partnerApproval: z.boolean().optional(),
  })
  .strict();

const UpdateProgram = CreateProgram.omit({ key: true, commissionKind: true, amounts: true, appliesTo: true })
  .partial()
  .extend({ status: z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED']).optional(), basisPoints: BasisPoints.nullable().optional() })
  .strict();

const PartnerList = PaginationQuery.extend({
  programId: z.string().min(1).optional(),
  status: z.enum(['PENDING', 'APPROVED', 'SUSPENDED']).optional(),
});

const AddPartner = z
  .object({
    programId: z.string().min(1),
    endUserId: z.string().min(1),
    status: z.enum(['PENDING', 'APPROVED', 'SUSPENDED']).optional(),
    basisPoints: BasisPoints.nullable().optional(),
  })
  .strict();

const UpdatePartner = z
  .object({ status: z.enum(['PENDING', 'APPROVED', 'SUSPENDED']).optional(), basisPoints: BasisPoints.nullable().optional() })
  .strict();

const PARTNER_WITH_EMAIL = withEmail(PARTNER_SCHEMA, 'email', 'The partner\'s email. Null once they are erased.');

const AddCode = z.object({ code: Code.optional() }).strict();

/** What partners earn is money: only a workspace OWNER or ADMIN sets it, as only they pay it out. */
const setsEarnings = requireTenantRole(['OWNER', 'ADMIN']);

const TERMS_ACCESS = 'Requires the **OWNER or ADMIN** workspace role and **billing-write** access to this Application.';

const RATE_ACCESS = `${WRITE_ACCESS} Setting \`basisPoints\` also requires the **OWNER or ADMIN** workspace role.`;

const TERMS_403 = 'TENANT_ROLE_INSUFFICIENT: only a workspace OWNER or ADMIN may set what partners earn; or APP_ACCESS_DENIED or SCOPE_INSUFFICIENT.';

export async function referralsTenantRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/:id/referrals/programs',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'List referral programs',
        description: READ_ACCESS,
        params: P(),
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: { 200: okPage(PROGRAM_SCHEMA, 'A page of programs, newest first.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: APP_404 }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [items, total] = await referralProgramsService.list(id, { take, skip });
      return { success: true, data: paged(items.map(serializeProgram), total, take, skip) };
    },
  );

  app.post(
    '/:id/referrals/programs',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true, idempotency: true },
      preHandler: setsEarnings,
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Create a referral program',
        description:
          `${TERMS_ACCESS}\n\n` +
          'A PERCENT program pays `basisPoints` of what each referred buyer pays; a FLAT program pays a fixed amount per ' +
          'payment in each currency listed in `amounts` and nothing in any other. FIRST_PAYMENT pays once per buyer; ' +
          'RECURRING pays on every payment up to `maxCommissionedPayments` or `commissionMonths`. Commission is ' +
          'payable after `holdDays` and is taken back, in proportion, when a payment is refunded or charged back. ' +
          'Rekey never pays partners: you pay them and record it.',
        params: P(),
        body: {
          type: 'object',
          required: ['key', 'name', 'commissionKind', 'appliesTo'],
          properties: {
            key: { type: 'string', pattern: '^[a-z0-9][a-z0-9_\\-]{0,39}$', description: 'Your stable name for the program.' },
            name: { type: 'string', minLength: 1, maxLength: 120 },
            commissionKind: { type: 'string', enum: ['PERCENT', 'FLAT'] },
            basisPoints: { type: 'integer', minimum: 1, maximum: 10000, description: 'PERCENT only. 2000 is 20%.' },
            amounts: {
              type: 'array',
              maxItems: 50,
              description: 'FLAT only. Minor units per currency.',
              items: {
                type: 'object',
                required: ['currency', 'amount'],
                properties: { currency: { type: 'string', minLength: 3, maxLength: 3 }, amount: { type: 'integer', minimum: 1 } },
              },
            },
            appliesTo: { type: 'string', enum: ['FIRST_PAYMENT', 'RECURRING'] },
            maxCommissionedPayments: { type: 'integer', nullable: true, minimum: 1, maximum: 1000 },
            commissionMonths: { type: 'integer', nullable: true, minimum: 1, maximum: 120 },
            attributionModel: { type: 'string', enum: ['FIRST_TOUCH', 'LAST_TOUCH'], description: 'Default FIRST_TOUCH.' },
            attributionWindowDays: { type: 'integer', minimum: 1, maximum: 365, description: 'Default 60.' },
            conversionWindowDays: { type: 'integer', nullable: true, minimum: 1, maximum: 3650 },
            holdDays: { type: 'integer', minimum: 0, maximum: 365, description: 'Default 30.' },
            planSlugs: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'Empty is every plan.' },
            partnerApproval: { type: 'boolean', description: 'Default true.' },
          },
        },
        response: {
          201: ok(PROGRAM_SCHEMA, 'The program.'),
          ...errs({
            400: 'VALIDATION_ERROR; or REFERRAL_TERMS_INVALID: the commission kind, rate, amounts and caps do not fit together.',
            401: SESSION_401,
            403: TERMS_403,
            404: APP_404,
            409: 'REFERRAL_PROGRAM_KEY_TAKEN: another program here uses that key.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const { key, ...terms } = CreateProgram.parse(req.body);
      const program = await referralProgramsService.create(id, key, terms);
      audit(req, id, 'app.referral_program_created', { programId: program.id, key });
      return reply.status(201).send({ success: true, data: serializeProgram(program) });
    },
  );

  app.patch(
    '/:id/referrals/programs/:programId',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      preHandler: setsEarnings,
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Change a referral program',
        description:
          `${TERMS_ACCESS}\n\nNew terms apply to payments recorded from now on. Commission already earned stays as it was. ` +
          'The kind of commission, its amounts and FIRST_PAYMENT or RECURRING cannot change: create a new program instead.',
        params: P({ programId: idParam('The program id or key.') }),
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            status: { type: 'string', enum: ['ACTIVE', 'PAUSED', 'ARCHIVED'] },
            basisPoints: { type: 'integer', nullable: true, minimum: 1, maximum: 10000 },
            maxCommissionedPayments: { type: 'integer', nullable: true, minimum: 1, maximum: 1000 },
            commissionMonths: { type: 'integer', nullable: true, minimum: 1, maximum: 120 },
            attributionModel: { type: 'string', enum: ['FIRST_TOUCH', 'LAST_TOUCH'] },
            attributionWindowDays: { type: 'integer', minimum: 1, maximum: 365 },
            conversionWindowDays: { type: 'integer', nullable: true, minimum: 1, maximum: 3650 },
            holdDays: { type: 'integer', minimum: 0, maximum: 365 },
            planSlugs: { type: 'array', items: { type: 'string' }, maxItems: 100 },
            partnerApproval: { type: 'boolean' },
          },
        },
        response: {
          200: ok(PROGRAM_SCHEMA, 'The program after the change.'),
          ...errs({
            400: 'VALIDATION_ERROR; or REFERRAL_TERMS_INVALID.',
            401: SESSION_401,
            403: TERMS_403,
            404: `${APP_404}; or REFERRAL_PROGRAM_NOT_FOUND.`,
          }),
        },
      },
    },
    async (req) => {
      const { id, programId } = ProgramParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const patch = UpdateProgram.parse(req.body);
      const program = await referralProgramsService.update(id, programId, patch);
      audit(req, id, 'app.referral_program_updated', { programId: program.id, changed: Object.keys(patch) });
      return { success: true, data: serializeProgram(program) };
    },
  );

  app.get(
    '/:id/referrals/partners',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'List referral partners',
        description: READ_ACCESS,
        params: P(),
        querystring: {
          type: 'object',
          properties: {
            ...paginationJsonSchema,
            programId: { type: 'string' },
            status: { type: 'string', enum: ['PENDING', 'APPROVED', 'SUSPENDED'] },
          },
        },
        response: { 200: okPage(PARTNER_WITH_EMAIL, 'A page of partners, newest first.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: APP_404 }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const query = PartnerList.parse(req.query);
      const { take, skip } = parsePagination(query);
      const [items, total] = await referralProgramsService.listPartners(id, { programId: query.programId, status: query.status }, { take, skip });
      const emails = await emailsOf(id, items.map((p) => p.endUserId));
      const rows = items.map((p) => ({ ...serializePartner(p), email: emails.get(p.endUserId ?? '') ?? null }));
      return { success: true, data: paged(rows, total, take, skip) };
    },
  );

  app.post(
    '/:id/referrals/partners',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Add an end user as a referral partner',
        description: `${RATE_ACCESS}\n\nThe partner gets one random code. Without \`status\`, the program decides: PENDING when it approves partners, APPROVED otherwise.`,
        params: P(),
        body: {
          type: 'object',
          required: ['programId', 'endUserId'],
          properties: {
            programId: { type: 'string', description: 'The program id or key.' },
            endUserId: { type: 'string' },
            status: { type: 'string', enum: ['PENDING', 'APPROVED', 'SUSPENDED'] },
            basisPoints: { type: 'integer', nullable: true, minimum: 1, maximum: 10000, description: 'This partner\'s own rate. PERCENT programs only.' },
          },
        },
        response: {
          201: ok(PARTNER_SCHEMA, 'The partner.'),
          ...errs({
            400: 'VALIDATION_ERROR; or REFERRAL_TERMS_INVALID: a partner rate on a FLAT program.',
            401: SESSION_401,
            403: `${WRITE_403} Or ${TERMS_403}`,
            404: `${APP_404}; or REFERRAL_PROGRAM_NOT_FOUND; or END_USER_NOT_FOUND.`,
            409: 'REFERRAL_PARTNER_EXISTS: that end user is already a partner in this program.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = AddPartner.parse(req.body);
      if (input.basisPoints !== undefined) await setsEarnings(req, reply);
      const partner = await referralProgramsService.addPartner(id, input);
      audit(req, id, 'app.referral_partner_changed', { partnerId: partner.id, status: partner.status, added: true });
      return reply.status(201).send({ success: true, data: serializePartner(partner) });
    },
  );

  app.get(
    '/:id/referrals/partners/:partnerId',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Get a referral partner with balances',
        description: `${READ_ACCESS}\n\n\`balances\` has one row per currency the partner has earned in. Currencies are never added together.`,
        params: P({ partnerId: idParam('The partner id.') }),
        response: {
          200: ok(
            { type: 'object', properties: { partner: PARTNER_WITH_EMAIL, balances: { type: 'array', items: BALANCE_SCHEMA } }, required: ['partner', 'balances'] },
            'The partner and what they are owed.',
          ),
          ...errs({ 401: SESSION_401, 403: READ_403, 404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.` }),
        },
      },
    },
    async (req) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const partner = await referralProgramsService.getPartner(id, partnerId);
      const balances = await partnerBalances(prisma, partner.id);
      const emails = await emailsOf(id, [partner.endUserId]);
      const email = emails.get(partner.endUserId ?? '') ?? null;
      return { success: true, data: { partner: { ...serializePartner(partner), email }, balances: balances.map(serializeBalance) } };
    },
  );

  app.patch(
    '/:id/referrals/partners/:partnerId',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Approve, suspend or re-rate a referral partner',
        description: `${RATE_ACCESS}\n\nA SUSPENDED partner's codes stop attributing and their buyers' payments stop earning. What is already in the ledger stays.`,
        params: P({ partnerId: idParam('The partner id.') }),
        body: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['PENDING', 'APPROVED', 'SUSPENDED'] },
            basisPoints: { type: 'integer', nullable: true, minimum: 1, maximum: 10000 },
          },
        },
        response: {
          200: ok(PARTNER_SCHEMA, 'The partner after the change.'),
          ...errs({
            400: 'VALIDATION_ERROR; or REFERRAL_TERMS_INVALID.',
            401: SESSION_401,
            403: `${WRITE_403} Or ${TERMS_403}`,
            404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.`,
          }),
        },
      },
    },
    async (req, reply) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const patch = UpdatePartner.parse(req.body);
      if (patch.basisPoints !== undefined) await setsEarnings(req, reply);
      const partner = await referralProgramsService.updatePartner(id, partnerId, patch);
      audit(req, id, 'app.referral_partner_changed', { partnerId: partner.id, ...patch });
      return { success: true, data: serializePartner(partner) };
    },
  );

  app.post(
    '/:id/referrals/partners/:partnerId/codes',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Add a code to a referral partner',
        description: `${WRITE_ACCESS}\n\nLeave \`code\` out for a random one. A chosen code is stored lowercase. A partner holds at most 10 active codes.`,
        params: P({ partnerId: idParam('The partner id.') }),
        body: { type: 'object', properties: { code: { type: 'string', pattern: '^\\s*[A-Za-z0-9_\\-]{4,40}\\s*$' } } },
        response: {
          201: ok(CODE_SCHEMA, 'The code.'),
          ...errs({
            400: 'VALIDATION_ERROR.',
            401: SESSION_401,
            403: WRITE_403,
            404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.`,
            409: 'REFERRAL_CODE_TAKEN; or REFERRAL_CODE_LIMIT: the partner already has 10 active codes.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const { code } = AddCode.parse(req.body ?? {});
      const created = await referralProgramsService.addCode(id, partnerId, code);
      audit(req, id, 'app.referral_partner_changed', { partnerId, codeAdded: created.code });
      return reply.status(201).send({ success: true, data: serializeCode(created) });
    },
  );

  app.delete(
    '/:id/referrals/partners/:partnerId/codes/:codeId',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'Disable a referral code',
        description: `${WRITE_ACCESS}\n\nThe code stops attributing new buyers. Buyers it already brought stay with the partner.`,
        params: P({ partnerId: idParam('The partner id.'), codeId: idParam('The code id.') }),
        response: {
          200: ok({ type: 'object', properties: { disabled: { type: 'boolean', enum: [true] } }, required: ['disabled'] }, 'Disabled.'),
          ...errs({ 401: SESSION_401, 403: WRITE_403, 404: `${APP_404}; or REFERRAL_CODE_NOT_FOUND.` }),
        },
      },
    },
    async (req) => {
      const { id, partnerId, codeId } = CodeParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      await referralProgramsService.disableCode(id, partnerId, codeId);
      audit(req, id, 'app.referral_partner_changed', { partnerId, codeDisabled: codeId });
      return { success: true, data: { disabled: true as const } };
    },
  );

  await referralAttributionTenantRoutes(app);
  await referralMoneyTenantRoutes(app);
}
