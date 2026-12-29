/**
 * Rewrite every stored secret under the current `ENCRYPTION_KEY`. Run it while
 * the key is being replaced, with `ENCRYPTION_KEY_PREVIOUS` holding the old one.
 * See docs/secrets-leaked.md.
 *
 * Safe while the API is serving, to stop half way and to run again: a value
 * already under the current key is left alone, and each row is replaced only if
 * it still holds what was read. Prints counts and row ids, never a value.
 *
 *   docker compose exec api node apps/api/dist/scripts/reencrypt-secrets.js
 *   pnpm --filter @rekey.dev/api reencrypt      (from a checkout)
 */

import { pathToFileURL } from 'node:url';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { reencryptUnderCurrentKey } from '../lib/secrets.js';

export const REENCRYPT_BATCH_SIZE = 200;
const MAX_LOST_SWAPS = 5;
const UNREADABLE_IDS_SHOWN = 20;

interface EncryptedColumn {
  table: string;
  column: string;
  idColumn?: string;
  /** The ciphertext is a JSON string in a jsonb column, not a text column. */
  jsonb?: true;
}

/** Every column holding `encryptJson` output. A new one must be added here. */
export const ENCRYPTED_COLUMNS: readonly EncryptedColumn[] = [
  { table: 'applications', column: 'billing_credentials_ciphertext' },
  { table: 'applications', column: 'oauth_credentials_ciphertext' },
  { table: 'applications', column: 'email_credentials_ciphertext' },
  { table: 'billing_credentials', column: 'ciphertext' },
  { table: 'release_storage', column: 'credentials_ciphertext', idColumn: 'application_id' },
  { table: 'mfa_credentials', column: 'secret_ciphertext' },
  { table: 'mfa_credentials', column: 'backup_codes_ciphertext' },
  { table: 'tenant_mfa_credentials', column: 'secret_ciphertext' },
  { table: 'tenant_mfa_credentials', column: 'backup_codes_ciphertext' },
  { table: 'license_key_copies', column: 'ciphertext', idColumn: 'license_id' },
  { table: 'signing_keys', column: 'private_pem_ciphertext' },
  { table: 'license_file_key_sets', column: 'private_keys_ciphertext' },
  { table: 'idempotency_keys', column: 'response_body', jsonb: true },
];

export interface ReencryptedColumn {
  table: string;
  column: string;
  reencrypted: number;
  alreadyCurrent: number;
  /** Rows neither key opens. Left exactly as they were. */
  unreadableIds: string[];
}

type RowOutcome = 'reencrypted' | 'alreadyCurrent' | 'unreadable' | 'gone';

function columnSql(target: EncryptedColumn) {
  const name = Prisma.raw(`"${target.column}"`);
  return {
    table: Prisma.raw(`"${target.table}"`),
    id: Prisma.raw(`"${target.idColumn ?? 'id'}"`),
    name,
    text: target.jsonb ? Prisma.sql`(${name} #>> '{}')` : name,
    present: target.jsonb ? Prisma.sql`jsonb_typeof(${name}) = 'string'` : Prisma.sql`${name} IS NOT NULL`,
    written: (value: string) => (target.jsonb ? Prisma.sql`to_jsonb(${value}::text)` : Prisma.sql`${value}`),
  };
}

async function reencryptRow(target: EncryptedColumn, id: string, firstRead: string): Promise<RowOutcome> {
  const sql = columnSql(target);
  let stored = firstRead;
  for (let attempt = 0; attempt < MAX_LOST_SWAPS; attempt++) {
    let next: string | null;
    try {
      next = reencryptUnderCurrentKey(stored);
    } catch {
      return 'unreadable';
    }
    if (next === null) return 'alreadyCurrent';
    const swapped = await prisma.$executeRaw`
      UPDATE ${sql.table} SET ${sql.name} = ${sql.written(next)}
       WHERE ${sql.id} = ${id} AND ${sql.present} AND ${sql.text} = ${stored}`;
    if (swapped === 1) return 'reencrypted';
    const [current] = await prisma.$queryRaw<Array<{ stored: string }>>`
      SELECT ${sql.text} AS "stored" FROM ${sql.table} WHERE ${sql.id} = ${id} AND ${sql.present}`;
    if (!current) return 'gone';
    stored = current.stored;
  }
  throw new Error(`${target.table}.${target.column} row ${id} kept changing. Run the command again.`);
}

async function reencryptColumn(target: EncryptedColumn, batchSize: number): Promise<ReencryptedColumn> {
  const sql = columnSql(target);
  const result: ReencryptedColumn = {
    table: target.table,
    column: target.column,
    reencrypted: 0,
    alreadyCurrent: 0,
    unreadableIds: [],
  };
  let cursor = '';
  for (;;) {
    const rows = await prisma.$queryRaw<Array<{ id: string; stored: string }>>`
      SELECT ${sql.id} AS "id", ${sql.text} AS "stored" FROM ${sql.table}
       WHERE ${sql.id} > ${cursor} AND ${sql.present}
       ORDER BY ${sql.id} LIMIT ${batchSize}`;
    if (rows.length === 0) return result;
    for (const row of rows) {
      const outcome = await reencryptRow(target, row.id, row.stored);
      if (outcome === 'unreadable') result.unreadableIds.push(row.id);
      else if (outcome !== 'gone') result[outcome] += 1;
    }
    cursor = rows[rows.length - 1]!.id;
  }
}

function describeColumn(result: ReencryptedColumn): string {
  const counts =
    `${result.table}.${result.column}: ${result.reencrypted} re-encrypted, ` +
    `${result.alreadyCurrent} already current, ${result.unreadableIds.length} unreadable`;
  if (result.unreadableIds.length === 0) return counts;
  const shown = result.unreadableIds.slice(0, UNREADABLE_IDS_SHOWN).join(', ');
  const more = result.unreadableIds.length > UNREADABLE_IDS_SHOWN ? ', …' : '';
  return `${counts} (rows ${shown}${more})`;
}

/**
 * Walk every encrypted column and rewrite what is not under the current key.
 *
 * @example
 *   const results = await reencryptSecrets({ log: console.log });
 */
export async function reencryptSecrets(
  options: { batchSize?: number; log?: (line: string) => void } = {},
): Promise<ReencryptedColumn[]> {
  const results: ReencryptedColumn[] = [];
  for (const target of ENCRYPTED_COLUMNS) {
    const result = await reencryptColumn(target, options.batchSize ?? REENCRYPT_BATCH_SIZE);
    options.log?.(describeColumn(result));
    results.push(result);
  }
  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  reencryptSecrets({ log: (line) => process.stdout.write(`${line}\n`) })
    .then((results) => {
      if (results.some((r) => r.unreadableIds.length > 0)) {
        process.stderr.write(
          'Some values open with neither ENCRYPTION_KEY nor ENCRYPTION_KEY_PREVIOUS and were left as they are. ' +
            'Keep ENCRYPTION_KEY_PREVIOUS set, check that it is the key they were stored under, and run this again. ' +
            'If that key is lost, enter those credentials again in the panel.\n',
        );
        process.exitCode = 1;
        return;
      }
      process.stdout.write('done: every stored secret is under ENCRYPTION_KEY. ENCRYPTION_KEY_PREVIOUS can be removed.\n');
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => void prisma.$disconnect());
}
