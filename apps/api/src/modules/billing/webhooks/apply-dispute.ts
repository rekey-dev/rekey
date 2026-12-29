import { formatMoney } from '@rekey.dev/shared-types';
import { prisma } from '../../../lib/prisma.js';
import { emailService } from '../../email/email.service.js';
import { enqueueEvent, kickDeliveries } from '../../webhooks/webhook.service.js';
import type { PaymentDisputedEvent } from '../providers/module-types.js';
import { operatorRecipients } from '../unapplied-payments.service.js';
import type { ApplyContext } from './apply-shared.js';

const NEXT_STEP = {
  opened:
    'Nothing has changed for the customer: their access is as it was. Answer the dispute in your payment provider before the date above, or accept it there. If you do nothing the provider decides for the customer.',
  lost: 'The provider has taken the money back, with its dispute fee. The purchase this payment bought has been ended where it was paid in full by this charge; a subscription is left for you to cancel.',
} as const;

/**
 * A customer's bank opened a dispute, or the seller lost one. Tells the
 * seller by email and, when opened, by the `payment.disputed` webhook. Changes
 * no access: a lost dispute's money is handled by the refund that travels
 * with it.
 *
 * @example
 * await applyPaymentDisputed(event, { log, provider: 'stripe' });
 */
export async function applyPaymentDisputed(ev: PaymentDisputedEvent, ctx: ApplyContext): Promise<void> {
  const payment = await prisma.payment.findFirst({
    where: { applicationId: ev.applicationId, providerPaymentId: ev.providerPaymentId },
    select: { id: true, endUserId: true, subscriptionId: true, amount: true, currency: true },
  });
  if (!payment) {
    ctx.note?.(`dispute ${ev.providerDisputeId} names a payment that is not on record`);
    return;
  }
  const amount = ev.amount ?? payment.amount;
  const currency = (ev.currency ?? payment.currency).toUpperCase();
  // The mark and the webhook row commit together, so a crash between them
  // cannot leave a dispute marked as told with nothing queued. The mark only
  // moves forward: `opened` arriving after `lost` announces nothing.
  const deliveryIds = await prisma.$transaction(async (tx) => {
    const first = await tx.$executeRaw`UPDATE payments
         SET metadata = jsonb_set(
           CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END,
           '{disputes}',
           COALESCE(metadata -> 'disputes', '{}'::jsonb) || jsonb_build_object(${ev.providerDisputeId}::text, ${ev.outcome}::text)
         )
       WHERE id = ${payment.id}
         AND CASE WHEN ${ev.outcome}::text = 'opened'
               THEN metadata #>> ARRAY['disputes', ${ev.providerDisputeId}::text] IS NULL
               ELSE COALESCE(metadata #>> ARRAY['disputes', ${ev.providerDisputeId}::text], '') <> 'lost'
             END`;
    if (first === 0 || ev.outcome !== 'opened') return [];
    return enqueueEvent(tx, {
      applicationId: ev.applicationId,
      type: 'payment.disputed',
      data: {
        payment: {
          id: payment.id,
          endUserId: payment.endUserId,
          subscriptionId: payment.subscriptionId,
          amount: payment.amount,
          currency: payment.currency,
          providerPaymentId: ev.providerPaymentId,
        },
        dispute: {
          providerDisputeId: ev.providerDisputeId,
          amount,
          currency,
          reason: ev.reason,
          respondBy: ev.respondBy?.toISOString() ?? null,
        },
      },
    });
  });
  kickDeliveries(deliveryIds);

  // The seller's email has its own mark, written after the sends. A delivery
  // that died before it is sent again when the provider retries.
  const told = await prisma.$queryRaw<Array<{ told: string | null }>>`
    SELECT metadata #>> ARRAY['disputesEmailed', ${ev.providerDisputeId}::text] AS told
      FROM payments WHERE id = ${payment.id}`;
  const emailed = told[0]?.told ?? null;
  if (emailed === 'lost' || emailed === ev.outcome) return;

  const endUser = payment.endUserId
    ? await prisma.endUser.findUnique({ where: { id: payment.endUserId }, select: { email: true } })
    : null;
  for (const to of await operatorRecipients(ev.applicationId)) {
    const outcome = await emailService.dispatchSystem({
      eventKey: 'billing_payment_disputed',
      to,
      variables: {
        status: ev.outcome,
        amount: formatMoney(amount, currency),
        provider: ctx.provider ?? 'your payment provider',
        providerDisputeId: ev.providerDisputeId,
        providerPaymentId: ev.providerPaymentId,
        endUserEmail: endUser?.email ?? 'unknown',
        disputeReason: ev.reason ?? 'not given',
        respondBy: ev.respondBy ? ev.respondBy.toISOString().slice(0, 10) : 'see your payment provider',
        nextStep: NEXT_STEP[ev.outcome],
      },
    });
    if (outcome.kind !== 'sent') {
      ctx.log.error({ outcome: outcome.kind, paymentId: payment.id }, 'payment dispute: seller notification not delivered');
    }
  }
  await prisma.$executeRaw`UPDATE payments
       SET metadata = jsonb_set(
         metadata,
         '{disputesEmailed}',
         COALESCE(metadata -> 'disputesEmailed', '{}'::jsonb) || jsonb_build_object(${ev.providerDisputeId}::text, ${ev.outcome}::text)
       )
     WHERE id = ${payment.id}`;
}
