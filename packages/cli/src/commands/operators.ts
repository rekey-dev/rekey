/**
 * `rekey operators …`, the accounts that sign in to the panel.
 *
 *   rekey operators reset-link --email <email>
 *
 * Prints a password-reset link for a server that cannot send email. Whoever
 * opens the link sets the password, so the output is a secret.
 */

import type { Command } from 'commander';
import { ok, readGlobalOpts } from '../lib/output.js';
import { adminRequest } from '../lib/api.js';

interface ResetLinkDto {
  url: string;
  expiresAt: string;
  warning: string | null;
}

export function registerOperatorsCommand(program: Command): void {
  const operators = program.command('operators').description('Manage panel accounts');

  operators
    .command('reset-link')
    .description('Create a single-use password-reset link for a panel account, without sending email')
    .requiredOption('--email <email>', 'Email address of the account')
    .option('--address-confirmed', 'You vouch the address belongs to whoever set the account up: its API keys and webhook endpoints are kept')
    .action(async function (this: Command, opts: { email: string; addressConfirmed?: boolean }) {
      const ctx = readGlobalOpts(this);
      const data = await adminRequest<ResetLinkDto>({
        ctx,
        method: 'POST',
        path: '/api/v1/admin/operators/reset-link',
        body: { email: opts.email, ...(opts.addressConfirmed && { addressConfirmed: true }) },
      });
      ok(ctx, data, (d) => {
        process.stdout.write(`${d.url}\n\nWorks once, until ${d.expiresAt}. Anyone who opens it can set the password.\n`);
        if (d.warning) process.stdout.write(`\n! ${d.warning}\n`);
      });
    });
}
