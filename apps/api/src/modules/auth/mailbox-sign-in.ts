/**
 * The account behind a mailbox its holder has just proved, by an emailed link
 * or an emailed code: signed in to, claimed, or created.
 */

import type { Application, EndUser, Prisma } from '@prisma/client';
import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import type { RekeyError } from '../../lib/error.js';
import { assertSignupAllowed, type AuthKind } from '../../lib/signup-policy.js';
import { assertEndUserQuota } from '../../lib/tenant-limits.js';
import { withSavepoint } from '../../lib/savepoint.js';
import { applicationRolesService } from '../application-roles/application-roles.service.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import { assertDeviceBindingSatisfiable, assertEndUserCanAuthenticate, type DeviceContext } from './auth.service.js';
import {
  claimUnverifiedAccount,
  sendAccountClaimedEmail,
  sendWelcomeEmail,
  userSnapshot,
  welcomeTiming,
} from './user-lifecycle.js';

interface ProvenMailbox {
  application: Application;
  /** The address the proof was sent to, lowercased. */
  email: string;
  /** The account the proof was issued for, or null when the address had none. */
  endUserId: string | null;
  device: DeviceContext | undefined;
  authKind: AuthKind | undefined;
  /** Marks the proof used, in the transaction that acts on it. Throws when another request already did. */
  spendProof: (tx: Prisma.TransactionClient) => Promise<void>;
  /** The refusal for a proof sent to an address the account no longer has. */
  staleProof: () => RekeyError;
}

export interface MailboxAccount {
  endUser: EndUser;
  createdHere: boolean;
  /** The account is still unconfirmed because its second factor has to pass first. */
  mailboxProven: boolean;
}

interface Settled extends MailboxAccount {
  deliveryIds: string[];
  welcomeNow: boolean;
  claimNoticeDue: boolean;
}

/**
 * Find or create the account for a proven mailbox. A new one follows the
 * sign-up policy and is created verified, with the Application's default role.
 * The caller issues the session, or the MFA challenge.
 *
 * @example
 *   const { endUser, createdHere } = await accountForProvenMailbox({ application, email, endUserId, ... });
 */
export async function accountForProvenMailbox(input: ProvenMailbox): Promise<MailboxAccount> {
  // Before the proof is spent, so a banned account's link leaves no trace: no
  // `emailVerified` promotion, no `user.updated`, no welcome mail. The ban
  // deletes outstanding links; this catches one minted by a racing request.
  // `issueSessionOrMfaChallenge` still gates whatever slips past this read.
  const holder = await prisma.endUser.findFirst({
    where: input.endUserId ? { id: input.endUserId } : { applicationId: input.application.id, email: input.email },
    select: { erasedAt: true, bannedAt: true },
  });
  if (holder) assertEndUserCanAuthenticate(holder);

  // Read before the transaction: `getDefault` goes through the global client,
  // which inside the callback would hold a second pool connection.
  const defaultRole = await applicationRolesService.getDefault(input.application.id);

  // Spending the proof and creating the user commit or roll back together, so
  // a refusal here leaves the proof usable.
  const settled = await prisma.$transaction(async (tx): Promise<Settled> => {
    await input.spendProof(tx);

    if (input.endUserId) {
      const existing = await tx.endUser.findUniqueOrThrow({ where: { id: input.endUserId } });
      if (existing.email !== input.email) throw input.staleProof();
      return signInTo(tx, existing, input.device);
    }

    // Re-check the sign-up policy at the moment of creation: a proof issued
    // earlier must not let a publishable key create a user in a `secret_only`
    // app.
    assertSignupAllowed(AuthConfigSchema.parse(input.application.authConfig), input.authKind, input.email);
    assertDeviceBindingSatisfiable(input.application, input.device);
    await assertEndUserQuota(input.application.tenantId, tx);
    let created: EndUser;
    try {
      // Inside a savepoint so the P2002 below leaves the transaction usable
      // for the read that recovers from it.
      created = await withSavepoint(tx, () =>
        tx.endUser.create({
          data: {
            applicationId: input.application.id,
            email: input.email,
            emailVerified: true,
            role: defaultRole.name,
            createdVia: 'magic_link',
          },
        }),
      );
    } catch (e) {
      // The address gained an account after the proof was issued: another
      // proof won the create, or someone signed up with a password in between.
      // This one still proves the mailbox, so it signs in to that user. Whoever
      // created the row announced it, so no `user.created` is enqueued here.
      if ((e as { code?: string }).code !== 'P2002') throw e;
      const winner = await tx.endUser.findUniqueOrThrow({
        where: { applicationId_email: { applicationId: input.application.id, email: input.email } },
      });
      return signInTo(tx, winner, input.device);
    }
    const deliveryIds = await enqueueEvent(tx, {
      applicationId: input.application.id,
      type: 'user.created',
      data: { user: userSnapshot(created), via: 'magic_link' },
    });
    return {
      endUser: created,
      deliveryIds,
      welcomeNow: welcomeTiming(input.application, created.emailVerified) === 'now',
      createdHere: true,
      claimNoticeDue: false,
      mailboxProven: false,
    };
  });

  kickDeliveries(settled.deliveryIds);
  if (settled.welcomeNow) sendWelcomeEmail(input.application, settled.endUser.email);
  if (settled.claimNoticeDue) sendAccountClaimedEmail(input.application, settled.endUser.email);
  return { endUser: settled.endUser, createdHere: settled.createdHere, mailboxProven: settled.mailboxProven };
}

/**
 * An account nobody had confirmed goes to the mailbox's holder with every
 * earlier credential removed: whoever registered the address first must not
 * keep a way in.
 */
async function signInTo(
  tx: Prisma.TransactionClient,
  existing: EndUser,
  device: DeviceContext | undefined,
): Promise<Settled> {
  const claim = await claimUnverifiedAccount(tx, existing, {
    via: 'magic_link',
    ip: device?.ip ?? null,
    userAgent: device?.userAgent ?? null,
  });
  if (claim.kind === 'claimed') {
    return {
      endUser: claim.user,
      deliveryIds: claim.deliveryIds,
      welcomeNow: claim.welcome,
      createdHere: false,
      claimNoticeDue: claim.signInMethodsRemoved,
      mailboxProven: false,
    };
  }
  return {
    endUser: existing.emailVerified ? existing : await tx.endUser.findUniqueOrThrow({ where: { id: existing.id } }),
    deliveryIds: [],
    welcomeNow: false,
    createdHere: false,
    claimNoticeDue: false,
    mailboxProven: claim.kind === 'held_for_mfa',
  };
}
