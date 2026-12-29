/**
 * A payment as its operator reads it: the shape the payments list and the
 * single payment read both return, and what either costs to build.
 */

import type { Prisma } from '@prisma/client';
import {
  REFUND_BLOCKED_REASONS,
  REFUND_OUTCOME_REASONS,
  type TenantPaymentDetailDto,
  type TenantPaymentDto,
} from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { REFUND_JUDGEMENT_SELECT, configuredProviderNames, judgeRefund } from './refund-eligibility.js';
import { fullRefundEnds } from './refund-ends-purchase.js';
import { paymentNotFound } from './refunds.service.js';

export const TENANT_PAYMENT_SELECT = {
  ...REFUND_JUDGEMENT_SELECT,
  id: true,
  endUserId: true,
  subscriptionId: true,
  currency: true,
  verification: true,
  description: true,
  metadata: true,
  createdAt: true,
} satisfies Prisma.PaymentSelect;

type TenantPaymentRow = Prisma.PaymentGetPayload<{ select: typeof TENANT_PAYMENT_SELECT }>;

const PAYMENT_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

export const TENANT_PAYMENT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    endUserId: { type: 'string', nullable: true },
    subscriptionId: { type: 'string', nullable: true },
    amount: { type: 'integer' },
    currency: { type: 'string' },
    status: { type: 'string', enum: [...PAYMENT_STATUSES] },
    refundedAmount: {
      type: 'integer',
      description: 'Cumulative amount refunded so far, smallest currency unit.',
    },
    taxAmount: {
      type: 'integer',
      nullable: true,
      description: 'The tax inside `amount`, smallest currency unit. Null when the provider worked none out.',
    },
    verification: {
      type: 'string',
      enum: ['verified', 'unverified'],
      description:
        '`unverified` for a charge that was recorded and not applied: it matched no subscription, or not the price it was for. It is in no revenue figure.',
    },
    provider: {
      type: 'string',
      nullable: true,
      description:
        'The provider that took the payment: the one recorded on the payment, else on its unapplied case, else on its subscription. Null when Rekey has no record of one.',
    },
    refundable: {
      type: 'boolean',
      description:
        'Whether a refund request for this payment would reach its provider. The same judgement `POST .../payments/{paymentId}/refunds` makes before it asks one. The provider can still refuse.',
    },
    refundBlockedReason: {
      type: 'string',
      nullable: true,
      enum: [...REFUND_BLOCKED_REASONS, null],
      description:
        'Why the payment cannot be refunded through Rekey. Null exactly when `refundable` is true. ' +
        '`payment_not_succeeded`: pending or failed, nothing was collected. `no_provider_charge_id`: no provider charge id was recorded. ' +
        '`already_refunded`: all of it has been refunded. `provider_unknown`: no record of which provider took it. ' +
        '`provider_cannot_refund`: Rekey cannot issue refunds through that provider. ' +
        '`provider_not_configured`: that provider has no credentials on this Application now.',
    },
    providerPaymentId: { type: 'string', nullable: true },
    description: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    endUserEmail: {
      type: 'string',
      nullable: true,
      description: 'Joined from EndUser; null when the payment is not attributable to one.',
    },
  },
  required: [
    'id',
    'amount',
    'currency',
    'status',
    'refundedAmount',
    'taxAmount',
    'verification',
    'provider',
    'refundable',
    'refundBlockedReason',
    'createdAt',
    'endUserEmail',
  ],
} as const;

const FULL_REFUND_ENDS_JSON_SCHEMA = {
  type: 'object',
  description:
    'What a full refund of this payment would end once it settles, worked out by the code that ends it. A partial refund ends nothing.',
  properties: {
    ends: { type: 'boolean', description: 'Whether a settled full refund would end anything this payment bought.' },
    reason: {
      type: 'string',
      enum: REFUND_OUTCOME_REASONS.filter((reason) => reason !== 'partial_refund' && reason !== 'dispute'),
      description:
        '`full_refund` when it would end something. Otherwise why it would end nothing: `recurring_plan` (a renewing subscription, left running), ' +
        '`other_payment` (another payment or a grant still pays for the plan), `already_ended` (refunded in full already, or nothing left to end), ' +
        'or a case where Rekey cannot tell what the payment ' +
        'bought: `no_subscription`, `plan_changed`, `credits_not_traced`.',
    },
    planName: { type: 'string', nullable: true, description: 'The plan the payment bought, when it is linked to one.' },
    subscriptionEnds: { type: 'boolean', description: 'Whether the customer would lose the plan at once.' },
    licences: { type: 'integer', description: 'Licences the purchase issued that would be revoked.' },
    credits: { type: 'integer', description: 'Credits that would be taken back, spent or not. The balance can go below zero.' },
  },
  required: ['ends', 'reason', 'planName', 'subscriptionEnds', 'licences', 'credits'],
} as const;

export const TENANT_PAYMENT_DETAIL_JSON_SCHEMA = {
  ...TENANT_PAYMENT_JSON_SCHEMA,
  properties: { ...TENANT_PAYMENT_JSON_SCHEMA.properties, fullRefundEnds: FULL_REFUND_ENDS_JSON_SCHEMA },
  required: [...TENANT_PAYMENT_JSON_SCHEMA.required, 'fullRefundEnds'],
} as const;

/**
 * The tax a provider said was inside a payment, or null when it worked none out.
 *
 * @example
 * taxAmountOf({ taxAmount: 317 }); // 317
 */
export function taxAmountOf(metadata: Prisma.JsonValue): number | null {
  const tax = (metadata as { taxAmount?: unknown } | null)?.taxAmount;
  return typeof tax === 'number' && Number.isSafeInteger(tax) && tax >= 0 ? tax : null;
}

/**
 * Payment rows as the operator API returns them. Two queries whatever the
 * number of rows: the payers' emails and the Application's providers.
 *
 * @example
 * const rows = await prisma.payment.findMany({ where: { applicationId }, select: TENANT_PAYMENT_SELECT });
 * const payments = await toTenantPayments(applicationId, rows);
 */
export async function toTenantPayments(applicationId: string, rows: readonly TenantPaymentRow[]): Promise<TenantPaymentDto[]> {
  if (rows.length === 0) return [];
  // Payment has no relation to EndUser, so the email is a second bounded query.
  const userIds = [...new Set(rows.map((row) => row.endUserId).filter((id): id is string => id !== null))];
  const [users, configured] = await Promise.all([
    userIds.length === 0
      ? []
      : prisma.endUser.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true } }),
    configuredProviderNames(applicationId),
  ]);
  const emailById = new Map(users.map((user) => [user.id, user.email]));
  return rows.map((row) => {
    const judged = judgeRefund(row, configured);
    return {
      id: row.id,
      endUserId: row.endUserId,
      subscriptionId: row.subscriptionId,
      amount: row.amount,
      currency: row.currency,
      status: row.status,
      refundedAmount: row.refundedAmount,
      taxAmount: taxAmountOf(row.metadata),
      verification: row.verification === 'VERIFIED' ? 'verified' : 'unverified',
      provider: judged.provider,
      refundable: judged.refundable,
      refundBlockedReason: judged.reason,
      providerPaymentId: row.providerPaymentId,
      description: row.description,
      createdAt: row.createdAt.toISOString(),
      endUserEmail: row.endUserId === null ? null : (emailById.get(row.endUserId) ?? null),
    };
  });
}

/**
 * One payment of one Application, or `PAYMENT_NOT_FOUND`.
 *
 * @example
 * const payment = await getTenantPayment(application.id, 'pay_1');
 * payment.refundable; // false
 * payment.refundBlockedReason; // 'already_refunded'
 * payment.fullRefundEnds; // { ends: true, reason: 'full_refund', planName: 'Pro pack', subscriptionEnds: true, licences: 1, credits: 500 }
 */
export async function getTenantPayment(applicationId: string, paymentId: string): Promise<TenantPaymentDetailDto> {
  const row = await prisma.payment.findFirst({
    where: { id: paymentId, applicationId },
    select: { ...TENANT_PAYMENT_SELECT, planPriceId: true },
  });
  if (row === null) throw paymentNotFound(applicationId, paymentId);
  const [payment] = await toTenantPayments(applicationId, [row]);
  if (payment === undefined) throw paymentNotFound(applicationId, paymentId);
  return {
    ...payment,
    fullRefundEnds: await fullRefundEnds({
      id: row.id,
      applicationId,
      subscriptionId: row.subscriptionId,
      planPriceId: row.planPriceId,
      status: row.status,
    }),
  };
}
