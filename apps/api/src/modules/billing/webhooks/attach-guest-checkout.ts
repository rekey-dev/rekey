/**
 * Turns a paid guest checkout into an ordinary one.
 *
 * A guest checkout names nobody while it is open. When the provider's verified
 * completion arrives, the account is found or created from the address the
 * provider collected, and the rows a signed-in checkout would have written are
 * written then: the subscription, the checkout session with its exact price,
 * and the coupon's reservation. The completion applier then judges the charge,
 * records the payment and issues the licence as it does for any purchase.
 *
 * The claim on the `GuestCheckout` row commits with those rows, so a purchase
 * is attached once however often the event is delivered.
 */

import { endSignInsOfUnprovenAccount } from '../../auth/user-lifecycle.js';
import type { GuestCheckout, Prisma, Subscription } from '@prisma/client';
import { isEntitlingStatus } from '@rekey.dev/shared-types';
import { z } from 'zod';
import { prisma } from '../../../lib/prisma.js';
import { RekeyError } from '../../../lib/error.js';
import { RESERVATION_TTL_MS } from '../../coupons/coupon-redemptions.js';
import { sendLicenceReadyEmail } from '../../licenses/licence-ready-email.js';
import { licensesService } from '../../licenses/licenses.service.js';
import { buildCheckoutSessionMetadata } from '../checkout-sessions.js';
import { toPaymentMode } from '../checkout/sessions.service.js';
import type { GuestNotAppliedReason } from '../money-events.js';
import type { CheckoutCompletedEvent } from '../providers/module-types.js';
import { subscriberService } from '../subscriber.service.js';
import { lockedSubscription, TERMINAL_STATUSES, type ApplyContext } from './apply-shared.js';

export type GuestAttachment =
  /** The purchase is on an account, since `attachedAt`. An earlier delivery may have put it there. */
  | { kind: 'attached'; attachedAt: Date | null }
  /** Paid, and there is nobody to give it to. */
  | { kind: 'unapplied'; reason: GuestNotAppliedReason; endUserId: string | null }
  /** Not a payment this checkout can take. */
  | { kind: 'ignored' };

const PayerEmail = z.string().trim().toLowerCase().max(254).email();

type Payer = { endUserId: string; existed: boolean } | { refused: GuestNotAppliedReason; endUserId: string | null };

async function payerOf(ev: CheckoutCompletedEvent, guest: GuestCheckout, ctx: ApplyContext): Promise<Payer> {
  const email = PayerEmail.safeParse(ev.payerEmail);
  if (!email.success) return { refused: 'guest_email_missing', endUserId: null };
  const application = await prisma.application.findUniqueOrThrow({
    where: { id: guest.applicationId },
    select: { id: true, tenantId: true },
  });
  let found: { id: string; created: boolean };
  try {
    found = await subscriberService.resolveOrCreate({
      application,
      subscriber: { email: email.data, emailVerified: false },
      provider: guest.provider,
      providerEventId: ev.providerEventId,
      log: ctx.log,
    });
  } catch (error) {
    // A full workspace refuses the account every time the event is sent again,
    // so the money goes in front of the operator instead of into a retry loop.
    if (error instanceof RekeyError && error.code === 'TENANT_QUOTA_EXCEEDED') {
      return { refused: 'guest_account_refused', endUserId: null };
    }
    throw error;
  }
  const { bannedAt } = await prisma.endUser.findUniqueOrThrow({ where: { id: found.id }, select: { bannedAt: true } });
  return bannedAt !== null
    ? { refused: 'guest_customer_banned', endUserId: found.id }
    : { endUserId: found.id, existed: !found.created };
}

async function writeCheckout(tx: Prisma.TransactionClient, guest: GuestCheckout, sessionId: string, endUserId: string, held: Subscription): Promise<void> {
  const entitled = isEntitlingStatus(held.status);
  await tx.subscription.update({
    where: { id: held.id },
    data: {
      provider: guest.provider,
      ...(!entitled && {
        status: 'PENDING',
        cancelAt: null,
        canceledAt: null,
        ...(TERMINAL_STATUSES.has(held.status) && { providerSubId: null }),
      }),
      metadata: buildCheckoutSessionMetadata({
        previous: held.metadata,
        sessionId,
        isOneTime: true,
        provider: guest.provider,
        openedAt: guest.createdAt,
        coupon:
          guest.couponId === null
            ? null
            : { couponId: guest.couponId, discountAmount: guest.discountAmount, currency: guest.currency },
      }) as Prisma.InputJsonObject,
    },
  });
  await tx.checkoutSession.create({
    data: {
      applicationId: guest.applicationId,
      endUserId,
      subscriptionId: held.id,
      provider: guest.provider,
      providerSessionId: sessionId,
      mode: 'REDIRECT',
      paymentMode: guest.paymentMode,
      kind: 'ONE_TIME',
      successUrl: guest.successUrl,
      cancelUrl: guest.cancelUrl,
      buyerCountry: guest.buyerCountry,
      buyerCountrySource: guest.buyerCountrySource,
      currency: guest.currency,
      unitAmount: guest.unitAmount,
      discountAmount: guest.discountAmount,
      chargeAmount: guest.chargeAmount,
      planPriceId: guest.planPriceId,
      expiresAt: guest.expiresAt,
    },
  });
  if (guest.couponId !== null) {
    // The slot was held by the guest row, whose claim just gave it up. A
    // reservation is confirmed without counting again, as the discount is
    // already spent.
    await tx.couponRedemption.create({
      data: {
        couponId: guest.couponId,
        applicationId: guest.applicationId,
        endUserId,
        checkoutSessionId: sessionId,
        discountAmount: guest.discountAmount,
        currency: guest.currency,
        planPriceId: guest.planPriceId,
        status: 'RESERVED',
        expiresAt: new Date(Date.now() + RESERVATION_TTL_MS),
      },
    });
  }
}

/** What a guest row says once a delivery has settled it. */
function settled(guest: GuestCheckout): GuestAttachment {
  if (guest.status !== 'UNAPPLIED') return { kind: 'attached', attachedAt: guest.completedAt };
  return { kind: 'unapplied', reason: guest.unappliedReason as GuestNotAppliedReason, endUserId: guest.endUserId };
}

async function claim(guest: GuestCheckout, sessionId: string, payer: Payer): Promise<GuestAttachment> {
  return prisma.$transaction(async (tx): Promise<GuestAttachment> => {
    // Two deliveries of one event serialise here; the second reads what the first settled.
    await tx.$queryRaw`SELECT id FROM guest_checkouts WHERE id = ${guest.id} FOR UPDATE`;
    const current = await tx.guestCheckout.findUniqueOrThrow({ where: { id: guest.id } });
    if (current.status === 'COMPLETED' || current.status === 'UNAPPLIED') return settled(current);

    const refuse = async (reason: GuestNotAppliedReason, endUserId: string | null): Promise<GuestAttachment> => {
      await tx.guestCheckout.update({
        where: { id: guest.id },
        data: { status: 'UNAPPLIED', unappliedReason: reason, endUserId, completedAt: new Date() },
      });
      return { kind: 'unapplied', reason, endUserId };
    };
    if ('refused' in payer) return refuse(payer.refused, payer.endUserId);

    const { endUserId } = payer;
    if (payer.existed) await endSignInsOfUnprovenAccount(tx, endUserId);
    const key = { applicationId: guest.applicationId, endUserId, planId: guest.planId };
    await tx.subscription.createMany({ data: [{ ...key, provider: guest.provider, status: 'PENDING' }], skipDuplicates: true });
    const { id } = await tx.subscription.findUniqueOrThrow({ where: { applicationId_endUserId_planId: key }, select: { id: true } });
    const held = await lockedSubscription(tx, id);
    // One buyer holds a plan once. A row that benefits an organization would
    // hand it a licence the payer bought for themselves.
    if (held === null || held.beneficiaryOrgId !== null) return refuse('guest_account_refused', endUserId);

    const attachedAt = new Date();
    await writeCheckout(tx, guest, sessionId, endUserId, held);
    await tx.guestCheckout.update({ where: { id: guest.id }, data: { status: 'COMPLETED', endUserId, completedAt: attachedAt } });
    return { kind: 'attached', attachedAt };
  });
}

/**
 * Attach a completed guest checkout to its payer. Null when the session is not
 * a guest checkout, which is every other completion.
 *
 * @example
 * const guest = await attachGuestCheckout(ev, ctx);
 * if (guest?.kind === 'unapplied') { … record the payment, open a case … }
 */
export async function attachGuestCheckout(ev: CheckoutCompletedEvent, ctx: ApplyContext): Promise<GuestAttachment | null> {
  const guest = await prisma.guestCheckout.findFirst({
    where: {
      applicationId: ev.applicationId,
      providerSessionId: ev.checkoutSessionId,
      ...(ctx.provider != null && { provider: ctx.provider }),
    },
  });
  if (guest === null) return null;
  if (ctx.mode !== undefined && guest.paymentMode !== toPaymentMode(ctx.mode)) {
    ctx.log.error(
      { applicationId: ev.applicationId, sessionId: ev.checkoutSessionId, verifiedMode: ctx.mode, code: 'CHECKOUT_MODE_MISMATCH' },
      'guest checkout completion verified in a different payment mode than its checkout was started in, not applied',
    );
    ctx.note?.(`CHECKOUT_MODE_MISMATCH: not applied, the checkout for ${ev.checkoutSessionId} was started in the other payment mode`);
    return { kind: 'ignored' };
  }
  if (guest.status === 'COMPLETED' || guest.status === 'UNAPPLIED') return settled(guest);
  if (ev.payment === undefined) {
    ctx.note?.(`checkout.completed: the guest checkout ${ev.checkoutSessionId} completed with no payment, so nothing was issued.`);
    return { kind: 'ignored' };
  }
  return claim(guest, ev.checkoutSessionId, await payerOf(ev, guest, ctx));
}

/**
 * Email the key a guest already held before this purchase. Buying a licence
 * again issues no second key, and a guest has no page open that shows the
 * first one, so without this they would pay and hear nothing.
 *
 * @example
 * await emailHeldKeys(subscription, attachment.attachedAt, ctx);
 */
export async function emailHeldKeys(subscription: Subscription, attachedAt: Date, ctx: ApplyContext): Promise<void> {
  try {
    const held = await prisma.license.findMany({
      where: {
        applicationId: subscription.applicationId,
        endUserId: subscription.endUserId,
        organizationId: null,
        planId: subscription.planId,
        status: 'ACTIVE',
        revokedAt: null,
        createdAt: { lt: attachedAt },
      },
      include: { application: true, endUser: { select: { email: true } }, plan: { select: { name: true } } },
    });
    for (const licence of held) {
      const licenseKey = await licensesService.currentKey(licence);
      if (licenseKey === null || licence.plan === null) continue;
      sendLicenceReadyEmail(licence.application, licence.endUser.email, { planName: licence.plan.name, licenseKey });
    }
  } catch (err) {
    ctx.log.error({ err, subscriptionId: subscription.id }, 'could not email a returning guest the key they hold');
  }
}
