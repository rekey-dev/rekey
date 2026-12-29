/**
 * How many test workers run at once, and which database each one uses.
 *
 * Test files share nothing but Postgres (Redis is off under test), so files
 * can run side by side once each worker has a database of its own.
 */

import os from 'node:os';

/**
 * `TEST_WORKERS` when set, else one per core, at most 4.
 *
 * @example
 *   TEST_WORKERS=1 pnpm test   // one file at a time, one database
 */
export function testWorkerCount(): number {
  const asked = Number(process.env.TEST_WORKERS);
  if (Number.isInteger(asked) && asked >= 1) return Math.min(asked, 16);
  return Math.max(1, Math.min(4, os.availableParallelism()));
}

/**
 * The database for one worker. Worker 1 uses `base` itself; worker 3 of
 * `rekey_test` uses `rekey_test_w3_test`, which keeps the `_test` suffix the
 * suite requires of anything it truncates.
 */
export function workerDatabaseUrl(base: string, worker: number): string {
  if (!Number.isInteger(worker) || worker <= 1) return base;
  const url = new URL(base);
  url.pathname = `${url.pathname}_w${worker}_test`;
  return url.toString();
}
