/** The routes a customer changes plan through: what it would cost, and doing it. */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { errs, ok, ref } from '../../../lib/openapi.js';
import { requirePublishableOrSecretKey, requireScope } from '../../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../../middleware/billing-enabled.js';
import { requireUserSession } from '../../../middleware/user-session.js';
import { organizationsService } from '../../organizations/organizations.service.js';
import { toSelfSubscription } from '../session-reads.js';
import { changePlan, previewPlanChange, type PlanChangeRequest } from './change-plan.service.js';

const ChangeBody = z.object({
  planSlug: z.string().min(1).max(40),
  subscriptionId: z.string().min(1).max(64).optional(),
  organizationId: z.string().min(1).optional(),
});

const BODY_SCHEMA = {
  type: 'object',
  required: ['planSlug'],
  properties: {
    planSlug: { type: 'string', description: 'The plan to move to.' },
    subscriptionId: { type: 'string', description: 'A subscription of the billing subject. Default: the current one.' },
    organizationId: { type: 'string', description: "Change an organization's subscription. Requires OWNER or ADMIN of it." },
  },
} as const;

const PLAN_NAME = {
  type: 'object',
  required: ['slug', 'name'],
  properties: { slug: { type: 'string' }, name: { type: 'string' } },
} as const;

const PREVIEW_SCHEMA = {
  type: 'object',
  required: [
    'subscriptionId', 'currentPlan', 'newPlan', 'currency', 'amountDueNow', 'credit', 'renewalAmount', 'renewsAt', 'unusedTimeCredited',
  ],
  properties: {
    subscriptionId: { type: 'string' },
    currentPlan: PLAN_NAME,
    newPlan: {
      type: 'object',
      required: ['slug', 'name', 'interval'],
      properties: { slug: { type: 'string' }, name: { type: 'string' }, interval: { type: 'string', enum: ['MONTH', 'YEAR'] } },
    },
    currency: { type: 'string' },
    amountDueNow: { type: 'integer', description: 'Charged to the saved card when the change is made, in the smallest unit of `currency`.' },
    credit: { type: 'integer', description: 'Taken off the payments that follow. Not paid out.' },
    renewalAmount: { type: 'integer', description: 'What each renewal costs after the change.' },
    renewsAt: { type: 'string', format: 'date-time', nullable: true, description: 'When the next renewal is charged.' },
    unusedTimeCredited: {
      type: 'boolean',
      description: 'False when the unused time on the current plan is not credited, because that plan handed out its credits up front.',
    },
  },
} as const;

const REFUSALS =
  'SUBSCRIPTION_CHANGE_NOT_AVAILABLE (the provider cannot change a plan: cancel, and buy the other one), ' +
  'SUBSCRIPTION_CHANGE_NOT_ACTIVE (in a trial, or the last payment failed), SUBSCRIPTION_CHANGE_CANCELLING (resume it first), ' +
  'SUBSCRIPTION_CHANGE_PLAN_NOT_RECURRING, SUBSCRIPTION_CHANGE_CUSTOM_TERMS, SUBSCRIPTION_CHANGE_CREDITS_GRANTED, ' +
  'SUBSCRIPTION_CHANGE_SAME_PLAN, SUBSCRIPTION_CHANGE_TARGET_HELD, SUBSCRIPTION_CHANGE_CURRENCY_UNAVAILABLE, ' +
  'SUBSCRIPTION_CHANGE_PLAN_NOT_READY, SUBSCRIPTION_CHANGE_OUT_OF_STEP (Stripe holds it differently), ' +
  'BILLING_PLAN_PRICE_NOT_READY, BILLING_PLAN_PRICE_MODE_MISMATCH or BILLING_REQUIRED_PLAN_NOT_HELD';

async function requestOf(req: FastifyRequest): Promise<PlanChangeRequest> {
  const body = ChangeBody.parse(req.body);
  if (body.organizationId) {
    await organizationsService.requireRole(
      { application: req.application!, actorEndUserId: req.endUser!.id, organizationId: body.organizationId },
      ['OWNER', 'ADMIN'],
    );
  }
  return body;
}

export async function planChangeRoutes(app: FastifyInstance, gateErrors: Record<number, string>): Promise<void> {
  const errors = {
    400:
      'VALIDATION_ERROR: the body failed schema validation; PLAN_INACTIVE: the plan is not on sale; or ' +
      'BILLING_ORGANIZATION_REQUIRED / BILLING_ORGANIZATION_NOT_ACCEPTED: the subscription is not billed the way the Application now bills.',
    ...gateErrors,
    403:
      `${gateErrors[403] ?? ''} ORGANIZATION_NOT_MEMBER or ORGANIZATION_ROLE_INSUFFICIENT: \`organizationId\` was passed ` +
      'and the caller is not an OWNER or ADMIN of it.',
    404: "SUBSCRIPTION_NOT_FOUND: no such live subscription belongs to the caller; or PLAN_NOT_FOUND: no plan has that slug.",
    409: REFUSALS + '.',
    502: 'BILLING_PROVIDER_ERROR: the payment provider refused or could not be reached.',
  };

  app.post(
    '/subscription/change/preview',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: 'See what moving a subscription to another plan would charge',
        description:
          'Returns what the payment provider would charge now, what each renewal would cost and when the next one is, ' +
          'as the provider itself works them out. Changes nothing for the customer. Show it before `POST /billing/subscription/change`, ' +
          'which refuses for the same reasons. The amount charged can differ by a few cents, because it is worked out to ' +
          'the second. Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: BODY_SCHEMA,
        response: { 200: ok(PREVIEW_SCHEMA, 'What the change would charge.'), ...errs(errors) },
      },
    },
    async (req) => ({
      success: true,
      data: await previewPlanChange(req.application!, { ...req.endUser!, passwordHash: null } as never, await requestOf(req)),
    }),
  );

  app.post(
    '/subscription/change',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write'), requireUserSession],
      config: { idempotency: true },
      schema: {
        tags: ['Public · Billing'],
        summary: 'Move a subscription to another plan',
        description:
          "Moves the caller's subscription, or the one `subscriptionId` names, to `planSlug` now. A dearer plan, or a " +
          'change between monthly and yearly, charges the difference to the saved card at once; a cheaper plan takes it ' +
          'off the next payments. A payment that does not go through changes nothing. Access follows the new plan as soon ' +
          'as this answers, and a licence key keeps working with the new plan\'s limits. Stripe only: other providers ' +
          'answer 409 `SUBSCRIPTION_CHANGE_NOT_AVAILABLE`. Sends `subscription.plan_changed` and ' +
          '`subscription.entitlements_updated`. Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: BODY_SCHEMA,
        response: {
          200: ok(ref('SelfSubscription'), 'The subscription on its new plan.'),
          ...errs({
            ...errors,
            402: 'SUBSCRIPTION_CHANGE_PAYMENT_FAILED: the card was declined or needs approval. The plan is unchanged.',
            409: `${REFUSALS}; SUBSCRIPTION_CHANGE_CONFLICT: it changed meanwhile; or IDEMPOTENCY_KEY_IN_FLIGHT / IDEMPOTENCY_KEY_REUSED.`,
          }),
        },
      },
    },
    async (req) => {
      const subscription = await changePlan(
        req.application!,
        { ...req.endUser!, passwordHash: null } as never,
        await requestOf(req),
        req.log,
      );
      return { success: true, data: toSelfSubscription(subscription) };
    },
  );
}
