import { Prisma } from '@prisma/client';
import type { BillingLogLogger } from '../billing-log/index.js';

const DEADLOCK_OR_SERIALIZATION = /\b(40P01|40001)\b/;

/**
 * A deadlock or serialization failure, which fails the caller's transaction
 * so it is retried whole and the ledger write is not lost. Prisma reports one
 * from a model call as P2034, with no SQLSTATE in the message, and one from a
 * raw query with the SQLSTATE in `meta.code` or the message.
 *
 * @example
 * if (retriedWhole(err)) throw err;
 */
export function retriedWhole(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2034') return true;
    if (DEADLOCK_OR_SERIALIZATION.test(String(err.meta?.['code'] ?? ''))) return true;
  }
  return DEADLOCK_OR_SERIALIZATION.test(err instanceof Error ? err.message : String(err));
}

const stderr: BillingLogLogger = { warn: (details, message) => console.warn(message, details) };

/**
 * Run referral bookkeeping inside a money transaction without letting it fail
 * that transaction. A Postgres error aborts the whole transaction, so the work
 * runs under a savepoint and is rolled back to it alone: the payment or refund
 * the caller wrote still commits, and the miss is logged. A deadlock is the
 * exception: it fails the caller's transaction, whose source retries it.
 *
 * @example
 * await isolatedFromMoneyPath(tx, 'accrue', () => accrueCommission(tx, payment), log);
 */
export async function isolatedFromMoneyPath(
  tx: Prisma.TransactionClient,
  step: string,
  work: () => Promise<unknown>,
  log: BillingLogLogger = stderr,
): Promise<void> {
  await tx.$executeRawUnsafe('SAVEPOINT referral_bookkeeping');
  try {
    await work();
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT referral_bookkeeping');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (retriedWhole(err)) throw err;
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT referral_bookkeeping');
    log.warn({ step, err: message }, 'referral bookkeeping skipped');
  }
}
