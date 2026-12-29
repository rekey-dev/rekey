/**
 * `rekey licenses …`, licence keys from a script.
 *
 *   rekey licenses list --app <id> [--customer <id>] [--batch <id>]
 *   rekey licenses issue --app <id> --customer <id> [--kind PERPETUAL|TIMED|SEATS]
 *                        [--seats <n>] [--expires <ISO>] [--plan <id>]
 *                        [--count <n> --label <text>] [--csv]
 *   rekey licenses revoke <licenseId> --app <id>
 *   rekey licenses revoke --batch <batchId> --app <id>
 *
 * A key is printed once, by `issue`. `--csv` prints `licence id,key` lines and
 * nothing else, for a file to hand to a reseller.
 */

import { Option, type Command } from 'commander';
import type { LicenseDto, Paged } from '@rekey.dev/node';
import { fail, ok, readGlobalOpts } from '../lib/output.js';
import { listQuery, operatorRequest, readListOpts, withListOptions } from '../lib/api.js';
import { appPath } from '../lib/input.js';

interface Issued {
  license: LicenseDto;
  rawKey: string;
}

function licenseLine(license: LicenseDto): string {
  return [
    license.id,
    `${license.keyPrefix}…`,
    license.kind,
    license.status,
    ...(license.seatsAllowed === null ? [] : [`${license.seatsAllowed} computers`]),
    ...(license.expiresAt === null ? [] : [`until ${license.expiresAt}`]),
    ...(license.batchId === null ? [] : [`batch ${license.batchId}`]),
  ].join('  ');
}

function wholeNumber(ctx: ReturnType<typeof readGlobalOpts>, flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    fail(ctx, { code: 'CLI_INVALID_OPTION', message: `${flag} must be a whole number of 1 or more.`, fix: `Pass ${flag} 5, for example.` });
  }
  return n;
}

/**
 * Attach `rekey licenses`.
 *
 * @example
 * registerLicensesCommand(program);
 */
export function registerLicensesCommand(program: Command): void {
  const licenses = program.command('licenses').description('Issue, list, change and revoke licence keys (uses REKEY_OPERATOR_TOKEN)');

  withListOptions(
    licenses
      .command('list')
      .description('List licences, newest first')
      .requiredOption('--app <id>', 'Application id')
      .option('--customer <id>', 'Only this customer’s licences')
      .option('--batch <id>', 'Only the licences of this batch'),
  ).action(async function (this: Command, opts: { app: string; customer?: string; batch?: string; limit?: string; offset?: string }) {
    const ctx = readGlobalOpts(this);
    const qs = listQuery({
      ...(opts.customer ? { endUserId: opts.customer } : {}),
      ...(opts.batch ? { batchId: opts.batch } : {}),
      ...readListOpts(ctx, opts),
    });
    const data = await operatorRequest<Paged<LicenseDto>>({ ctx, method: 'GET', path: `${appPath(opts.app, '/licenses')}${qs}`, scope: 'read' });
    ok(ctx, { licenses: data.items, page: data.page }, (d) => {
      if (d.licenses.length === 0) process.stdout.write('(no licences)\n');
      for (const license of d.licenses) process.stdout.write(`${licenseLine(license)}\n`);
      if (d.page.hasMore) {
        process.stdout.write(`\nShowing ${d.licenses.length} of ${d.page.total}. Pass --offset ${d.page.offset + d.page.limit} for the next page.\n`);
      }
    });
  });

  licenses
    .command('issue')
    .description('Issue one licence, or several with --count. Each key is printed once')
    .requiredOption('--app <id>', 'Application id')
    .requiredOption('--customer <id>', 'The customer who will hold the licence')
    .addOption(new Option('--kind <kind>', 'What the licence allows').choices(['PERPETUAL', 'TIMED', 'SEATS']).default('PERPETUAL'))
    .option('--seats <n>', 'How many computers (SEATS)')
    .option('--expires <iso>', 'When it stops working (TIMED), as an ISO date-time')
    .option('--plan <id>', 'The plan this licence belongs to')
    .option('--count <n>', 'Issue this many, as one batch (up to 500)')
    .option('--label <text>', 'A name for the batch, such as the order it is for')
    .option('--email', 'Also email the key to the customer (one licence only)', false)
    .option('--csv', 'Print "licence id,key" lines only', false)
    .action(async function (
      this: Command,
      opts: { app: string; customer: string; kind: string; seats?: string; expires?: string; plan?: string; count?: string; label?: string; email: boolean; csv: boolean },
    ) {
      const ctx = readGlobalOpts(this);
      const shared = {
        endUserId: opts.customer,
        kind: opts.kind,
        ...(opts.seats === undefined ? {} : { seatsAllowed: wholeNumber(ctx, '--seats', opts.seats) }),
        ...(opts.expires === undefined ? {} : { expiresAt: opts.expires }),
        ...(opts.plan === undefined ? {} : { planId: opts.plan }),
      };
      let issued: Issued[];
      let batchId: string | null = null;
      if (opts.count === undefined) {
        if (opts.label !== undefined) {
          fail(ctx, { code: 'CLI_INVALID_OPTION', message: '--label names a batch, so it needs --count.', fix: 'Add --count, or drop --label.' });
        }
        issued = [await operatorRequest<Issued>({ ctx, method: 'POST', path: appPath(opts.app, '/licenses'), body: opts.email ? { ...shared, emailKey: true } : shared, scope: 'applications:write' })];
      } else {
        const batch = await operatorRequest<{ batchId: string; licenses: Issued[] }>({
          ctx,
          method: 'POST',
          path: appPath(opts.app, '/licenses/batch'),
          body: { ...shared, count: wholeNumber(ctx, '--count', opts.count), ...(opts.label === undefined ? {} : { label: opts.label }) },
          scope: 'applications:write',
        });
        issued = batch.licenses;
        batchId = batch.batchId;
      }
      ok(ctx, { batchId, licenses: issued }, (d) => {
        if (opts.csv) {
          for (const row of d.licenses) process.stdout.write(`${row.license.id},${row.rawKey}\n`);
          return;
        }
        for (const row of d.licenses) process.stdout.write(`${row.license.id}  ${row.rawKey}\n`);
        if (d.batchId !== null) process.stdout.write(`\nBatch ${d.batchId}: ${d.licenses.length} licences.\n`);
        process.stdout.write('Keep the keys now. The holder can see their own key in the portal; it is not printed here again.\n');
      });
    });

  licenses
    .command('revoke')
    .description('Revoke one licence, or every working licence of a batch')
    .argument('[licenseId]', 'Licence id')
    .requiredOption('--app <id>', 'Application id')
    .option('--batch <id>', 'Revoke a whole batch instead of one licence')
    .action(async function (this: Command, licenseId: string | undefined, opts: { app: string; batch?: string }) {
      const ctx = readGlobalOpts(this);
      if ((licenseId === undefined) === (opts.batch === undefined)) {
        fail(ctx, { code: 'CLI_INVALID_OPTION', message: 'Name one licence id, or a batch with --batch, not both.', fix: 'rekey licenses revoke <licenseId> --app <id>' });
      }
      if (opts.batch !== undefined) {
        const data = await operatorRequest<{ revoked: number; total: number }>({
          ctx,
          method: 'POST',
          path: appPath(opts.app, `/licenses/batch/${encodeURIComponent(opts.batch)}/revoke`),
          scope: 'applications:write',
        });
        ok(ctx, data, (d) => process.stdout.write(`Revoked ${d.revoked} of ${d.total} licences in the batch.\n`));
        return;
      }
      const data = await operatorRequest<LicenseDto>({
        ctx,
        method: 'DELETE',
        path: appPath(opts.app, `/licenses/${encodeURIComponent(licenseId!)}`),
        scope: 'applications:write',
      });
      ok(ctx, { license: data }, (d) => process.stdout.write(`${licenseLine(d.license)}\n`));
    });

  licenses
    .command('update')
    .description('Change when a licence ends, how many computers it covers or how long it gets updates; the key stays the same')
    .argument('<licenseId>', 'Licence id')
    .requiredOption('--app <id>', 'Application id')
    .option('--expires <date>', 'New end date (ISO 8601), or "never" to remove it')
    .option('--seats <n>', 'Number of computers, for a SEATS licence')
    .option('--updates-until <date>', 'Last release date the licence may install (ISO 8601), or "always" for every release')
    .action(async function (this: Command, licenseId: string, opts: { app: string; expires?: string; seats?: string; updatesUntil?: string }) {
      const ctx = readGlobalOpts(this);
      const seats = opts.seats === undefined ? undefined : Number.parseInt(opts.seats, 10);
      const expires = opts.expires === undefined || opts.expires === 'never' ? undefined : new Date(opts.expires);
      const updates = opts.updatesUntil === undefined || opts.updatesUntil === 'always' ? undefined : new Date(opts.updatesUntil);
      if (
        (opts.expires === undefined && opts.seats === undefined && opts.updatesUntil === undefined) ||
        (seats !== undefined && !(seats >= 1)) ||
        (expires !== undefined && Number.isNaN(expires.getTime())) ||
        (updates !== undefined && Number.isNaN(updates.getTime()))
      ) {
        fail(ctx, {
          code: 'CLI_INVALID_OPTION',
          message: 'Give at least one of --expires (a date or "never"), --seats (a whole number) and --updates-until (a date or "always").',
          fix: 'rekey licenses update <licenseId> --app <id> --expires 2027-12-31',
        });
      }
      const data = await operatorRequest<LicenseDto>({
        ctx,
        method: 'PATCH',
        path: appPath(opts.app, `/licenses/${encodeURIComponent(licenseId)}`),
        scope: 'applications:write',
        body: {
          ...(opts.expires !== undefined && { expiresAt: expires === undefined ? null : expires.toISOString() }),
          ...(seats !== undefined && { seatsAllowed: seats }),
          ...(opts.updatesUntil !== undefined && { updatesUntil: updates === undefined ? null : updates.toISOString() }),
        },
      });
      ok(ctx, { license: data }, (d) => process.stdout.write(`${licenseLine(d.license)}\n`));
    });
}
