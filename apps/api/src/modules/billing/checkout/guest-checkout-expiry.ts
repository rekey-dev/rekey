import { prisma } from '../../../lib/prisma.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Longer than any delayed payment method takes to settle, so a row is never gone when its money arrives. */
const KEEP_UNPAID_MS = 30 * DAY_MS;

/**
 * Close guest checkouts nobody paid in time, and delete the ones abandoned a
 * month ago: they name no buyer and hold no money, and anybody can open one.
 * A closed checkout whose payment settles late is still honoured.
 *
 * @example
 * await expireGuestCheckouts(); // 12, rows closed or deleted
 */
export async function expireGuestCheckouts(now: Date = new Date()): Promise<number> {
  const closed = await prisma.guestCheckout.updateMany({
    where: { status: 'PENDING', expiresAt: { lte: now } },
    data: { status: 'EXPIRED' },
  });
  const deleted = await prisma.guestCheckout.deleteMany({
    where: { status: 'EXPIRED', expiresAt: { lte: new Date(now.getTime() - KEEP_UNPAID_MS) } },
  });
  return closed.count + deleted.count;
}
