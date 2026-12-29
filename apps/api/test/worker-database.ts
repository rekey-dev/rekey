/**
 * Points each test worker at its own database.
 *
 * Listed before `setup.ts` in `setupFiles`, so `DATABASE_URL` is set before
 * anything imports the Prisma client. Worker 1 keeps the database the
 * migrations were applied to; the others use the copies `global-setup.ts`
 * made from it.
 */

import { workerDatabaseUrl } from './worker-database-url.js';

process.env.REKEY_TEST_BASE_DATABASE_URL ??= process.env.DATABASE_URL;
const base = process.env.REKEY_TEST_BASE_DATABASE_URL;
if (base) process.env.DATABASE_URL = workerDatabaseUrl(base, Number(process.env.VITEST_POOL_ID ?? '1'));
