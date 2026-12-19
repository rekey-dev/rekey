/**
 * What a referral partner is owed: their ledger, the payable report, and the
 * payouts and adjustments that change it. Writes take a workspace OWNER or
 * ADMIN in a panel session, never an operator token, an API key or the MCP.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, ok, okPage } from '../../lib/openapi.js';
import { PaginationQuery, paged, paginationJsonSchema, parsePagination } from '../../lib/pagination.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import {
  ENTRY_SCHEMA,
  PAYOUT_SCHEMA,
  serializeEntry,
  serializePayout,
} from './referral-dto.js';
import { payableReport, referralPayoutsService } from './referral-payouts.service.js';
import { referralProgramsService } from './referral-programs.service.js';
import {
  TAG,
  SECURITY,
  SESSION_ONLY,
  Currency,
  AppParam,
  PartnerParam,
  PayoutParam,
  P,
  idParam,
  SESSION_401,
  APP_404,
  READ_403,
  MONEY_403,
  READ_ACCESS,
  MONEY_ACCESS,
  audit,
} from './referral-route-parts.js';

const RecordPayout = z
  .object({
    amount: z.number().int().min(1).max(1_000_000_000),
    currency: Currency,
    method: z.string().trim().min(1).max(60),
    externalReference: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
const RecordAdjustment = z
  .object({
    amount: z.number().int().min(-1_000_000_000).max(1_000_000_000).refine((n) => n !== 0, 'amount must not be zero'),
    currency: Currency,
    note: z.string().trim().min(1).max(500),
  })
  .strict();

export async function referralMoneyTenantRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/:id/referrals/partners/:partnerId/ledger',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'A referral partner\'s commission ledger',
        description: `${READ_ACCESS}\n\nEvery entry, newest first. Amounts are signed; a balance is their sum per currency.`,
        params: P({ partnerId: idParam('The partner id.') }),
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: { 200: okPage(ENTRY_SCHEMA, 'A page of ledger entries.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.` }) },
      },
    },
    async (req) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      await referralProgramsService.getPartner(id, partnerId);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [items, total] = await referralPayoutsService.ledger(id, partnerId, { take, skip });
      return { success: true, data: paged(items.map(serializeEntry), total, take, skip) };
    },
  );

  app.get(
    '/:id/referrals/payable',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'What is payable to partners now',
        description:
          `${READ_ACCESS}\n\nOne row per partner and currency with a positive payable amount, largest first within a currency. ` +
          'Pay partners on your own rails, then record each transfer.',
        params: P(),
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(
            {
              type: 'object',
              properties: {
                partnerId: { type: 'string' },
                endUserId: { type: 'string', nullable: true },
                email: { type: 'string', nullable: true, description: 'The partner\'s email. Null once they are erased.' },
                currency: { type: 'string' },
                payable: { type: 'integer', description: 'Minor units of `currency`.' },
              },
              required: ['partnerId', 'endUserId', 'email', 'currency', 'payable'],
            },
            'A page of payable rows.',
          ),
          ...errs({ 401: SESSION_401, 403: READ_403, 404: APP_404 }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await payableReport(id, { take, skip });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.get(
    '/:id/referrals/partners/:partnerId/payouts',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'A referral partner\'s recorded payouts',
        description: READ_ACCESS,
        params: P({ partnerId: idParam('The partner id.') }),
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: { 200: okPage(PAYOUT_SCHEMA, 'A page of payouts, newest first.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.` }) },
      },
    },
    async (req) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      await referralProgramsService.getPartner(id, partnerId);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [items, total] = await referralPayoutsService.payouts(id, partnerId, { take, skip });
      return { success: true, data: paged(items.map(serializePayout), total, take, skip) };
    },
  );

  app.post(
    '/:id/referrals/partners/:partnerId/payouts',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: [TAG],
        security: SESSION_ONLY,
        summary: 'Record a payout you made to a referral partner',
        description:
          `${MONEY_ACCESS}\n\n**Moves no money.** Records a transfer you made outside Rekey and takes it off the partner's ` +
          'balance. Refused above what is payable in that currency.',
        params: P({ partnerId: idParam('The partner id.') }),
        body: {
          type: 'object',
          required: ['amount', 'currency', 'method'],
          properties: {
            amount: { type: 'integer', minimum: 1, description: 'Minor units of `currency`.' },
            currency: { type: 'string', minLength: 3, maxLength: 3 },
            method: { type: 'string', minLength: 1, maxLength: 60, description: 'How you paid: "PayPal", "bank transfer".' },
            externalReference: { type: 'string', minLength: 1, maxLength: 200, description: 'Your own id for the transfer.' },
          },
        },
        response: {
          201: ok(PAYOUT_SCHEMA, 'The recorded payout.'),
          ...errs({
            400: 'VALIDATION_ERROR.',
            401: SESSION_401,
            403: MONEY_403,
            404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.`,
            409: 'REFERRAL_PAYOUT_EXCEEDS_PAYABLE: more than is payable in that currency; `details.payable` says how much is.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = RecordPayout.parse(req.body);
      const payout = await referralPayoutsService.recordPayout(id, partnerId, input, req.tenantUser!.id);
      audit(req, id, 'app.referral_payout_recorded', { partnerId, payoutId: payout.id, amount: payout.amount, currency: payout.currency, method: payout.method });
      return reply.status(201).send({ success: true, data: serializePayout(payout) });
    },
  );

  app.post(
    '/:id/referrals/payouts/:payoutId/void',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: [TAG],
        security: SESSION_ONLY,
        summary: 'Void a payout recorded in error',
        description: `${MONEY_ACCESS}\n\nThe partner's balance gets the amount back. The payout stays on record as VOIDED.`,
        params: P({ payoutId: idParam('The payout id.') }),
        response: {
          200: ok(PAYOUT_SCHEMA, 'The voided payout.'),
          ...errs({
            401: SESSION_401,
            403: MONEY_403,
            404: `${APP_404}; or REFERRAL_PAYOUT_NOT_FOUND.`,
            409: 'REFERRAL_PAYOUT_ALREADY_VOIDED.',
          }),
        },
      },
    },
    async (req) => {
      const { id, payoutId } = PayoutParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const payout = await referralPayoutsService.voidPayout(id, payoutId, req.tenantUser!.id);
      audit(req, id, 'app.referral_payout_voided', { partnerId: payout.partnerId, payoutId, amount: payout.amount, currency: payout.currency });
      return { success: true, data: serializePayout(payout) };
    },
  );

  app.post(
    '/:id/referrals/partners/:partnerId/adjustments',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: [TAG],
        security: SESSION_ONLY,
        summary: 'Correct a referral partner\'s balance',
        description: `${MONEY_ACCESS}\n\nA positive amount is in the partner's favour, a negative one is taken off. Payable at once.`,
        params: P({ partnerId: idParam('The partner id.') }),
        body: {
          type: 'object',
          required: ['amount', 'currency', 'note'],
          properties: {
            amount: { type: 'integer', description: 'Signed minor units of `currency`, never zero.' },
            currency: { type: 'string', minLength: 3, maxLength: 3 },
            note: { type: 'string', minLength: 1, maxLength: 500, description: 'Why. Kept on the entry and in the audit log.' },
          },
        },
        response: {
          201: ok(ENTRY_SCHEMA, 'The adjustment.'),
          ...errs({ 400: 'VALIDATION_ERROR.', 401: SESSION_401, 403: MONEY_403, 404: `${APP_404}; or REFERRAL_PARTNER_NOT_FOUND.` }),
        },
      },
    },
    async (req, reply) => {
      const { id, partnerId } = PartnerParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = RecordAdjustment.parse(req.body);
      const entry = await referralPayoutsService.recordAdjustment(id, partnerId, input, req.tenantUser!.id);
      audit(req, id, 'app.referral_adjustment_recorded', { partnerId, entryId: entry.id, amount: entry.amount, currency: entry.currency, note: input.note });
      return reply.status(201).send({ success: true, data: serializeEntry(entry) });
    },
  );
}

