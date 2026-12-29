/**
 * The checks `rekey doctor --production` adds, each a function of answers
 * already read. None of them sends a request.
 */

import { BlockList, isIP } from 'node:net';
import type { ApplicationDto, BillingCredentialDto } from '@rekey.dev/node';
import type { Finding } from './check.js';

const PROVIDERS_PANEL = 'Panel → your product → Settings → Billing setup → Providers → Edit';
const EMAIL_PANEL = 'Panel → your product → Settings → Email sending';
const WEBHOOKS_PANEL = 'Panel → your product → Developers → Webhooks';
const BACKUP_GUIDE = 'https://github.com/rekey-dev/rekey/blob/main/docs/deploy-single-server.md#backups';

/** `data` of `GET /tenant/applications/:id/email-config`, as far as the check reads it. */
export interface EmailConfigAnswer {
  transport: string;
}

/** One row of `GET /tenant/applications/:id/webhooks`, as far as the check reads it. */
export interface WebhookEndpointRow {
  url: string;
  enabled: boolean;
}

/** An answer of a public route, which has no `{success, data}` envelope. `status` is 0 when none arrived. */
export interface PublicAnswer {
  status: number;
  body: Record<string, unknown>;
  networkError?: string;
}

const PRIVATE_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
] as const) {
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv6');
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const version = isIP(host);
  if (version !== 0) return PRIVATE_ADDRESSES.check(host, version === 4 ? 'ipv4' : 'ipv6');
  return !host.includes('.') || /\.(localhost|local|internal)$/.test(host);
}

/** The URL customers' apps and payment providers must be able to reach, over TLS. */
export function publicUrlCheck(apiUrl: string): Finding {
  const fix = 'Put the API behind a public domain with a TLS certificate, then point REKEY_URL (or --api-url) at its https:// address.';
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return { status: 'fail', message: `${apiUrl} is not a URL.`, fix };
  }
  const problems = [
    ...(url.protocol === 'https:' ? [] : ['it is not https, so keys and customer data cross the network in clear']),
    ...(isPrivateHost(url.hostname) ? [`${url.hostname} is a local or private address, which customers cannot reach`] : []),
  ];
  if (problems.length === 0) return { status: 'ok', message: `${url.origin} is https and not a local or private address` };
  return { status: 'fail', message: `${apiUrl} is not a production address: ${problems.join('; ')}`, fix };
}

function httpFailure(answer: PublicAnswer): string {
  return answer.networkError ?? `HTTP ${answer.status}`;
}

export function readinessCheck(answer: PublicAnswer): Finding {
  const { status, db, redis, version } = answer.body;
  const release = typeof version === 'string' ? `server version ${version}` : 'server version not reported';
  if (answer.status === 200 && status === 'ready' && db === 'ok' && redis === 'ok') {
    return { status: 'ok', message: `database and Redis are up, ${release}` };
  }
  if (typeof db !== 'string' || typeof redis !== 'string') {
    return {
      status: 'fail',
      message: `/health/ready did not report the database and Redis: ${httpFailure(answer)}`,
      fix: 'Check that REKEY_URL is the address of the Rekey API itself, and that a proxy in front of it passes /health/ready through.',
    };
  }
  return {
    status: 'fail',
    message: `The server is not ready: database ${db}, Redis ${redis}, ${release}`,
    fix: 'Start whichever of Postgres and Redis is not ok, and check DATABASE_URL and REDIS_URL on the server. The API logs give the connection error.',
  };
}

export function licenceSigningKeysCheck(answer: PublicAnswer): Finding {
  const { keys } = answer.body;
  if (answer.status === 200 && Array.isArray(keys) && keys.length > 0) {
    return { status: 'ok', message: `${keys.length} licence file signing key set${keys.length === 1 ? '' : 's'} served` };
  }
  return {
    status: 'fail',
    message: `/.well-known/license-file-keys.json serves no signing keys (${httpFailure(answer)}), so apps cannot get the keys that verify offline licence files`,
    fix: 'Let the proxy pass /.well-known/ through to the API. If the API itself answers 404, upgrade it; if it answers 500, check that ENCRYPTION_KEY is the one the keys were stored under.',
  };
}

export function emailDeliveryCheck(config: EmailConfigAnswer): Finding {
  if (config.transport !== 'none') return { status: 'ok', message: `email goes out through ${config.transport}` };
  return {
    status: 'fail',
    message: 'No email delivery is set up, so password resets, email verification and licence key emails never reach the customer',
    fix: `Add a Resend key or an SMTP server in ${EMAIL_PANEL}, or set RESEND_DEFAULT_API_KEY and RESEND_DEFAULT_FROM on the server for every product.`,
  };
}

export interface SignUpSettings {
  signupMode?: string | undefined;
  allowPublicSignup?: boolean | undefined;
  requireEmailVerification?: boolean | undefined;
}

/** Open sign-up with no proof of the mailbox lets anyone hold an account under an address that is not theirs. */
export function signUpVerificationCheck(auth: SignUpSettings | undefined): Finding {
  const open = auth?.signupMode === undefined ? auth?.allowPublicSignup !== false : auth.signupMode === 'public';
  if (!open) return { status: 'ok', message: 'sign-up is not open to the public' };
  if (auth?.requireEmailVerification === true) return { status: 'ok', message: 'new accounts confirm their email address before signing in' };
  return {
    status: 'warn',
    message: 'Anyone can sign up and use an account without confirming the email address they typed',
    fix: 'Turn on "Require email verification" in Panel → your product → Sign-in methods, once email delivery works. Leave it off only if you sell through checkout and never rely on the address being real.',
  };
}

/** Counts enabled providers only: a disabled one takes no payment, whatever its mode. */
export function providerLiveModeCheck(
  environment: ApplicationDto['environment'],
  credentials: readonly BillingCredentialDto[],
): Finding {
  const testing = credentials.filter((row) => row.enabled && row.mode === 'test').map((row) => row.provider);
  if (testing.length === 0) return { status: 'ok', message: 'no enabled payment provider is in test mode' };
  if (environment !== 'PRODUCTION') {
    return { status: 'ok', message: `${testing.join(', ')} in test mode, on a ${environment} product` };
  }
  return {
    status: 'fail',
    message: `In test mode on a production product, so no real payment is taken: ${testing.join(', ')}`,
    fix: `Save the provider's live credentials in ${PROVIDERS_PANEL}, or disable the provider there.`,
  };
}

export function providerWebhooksCheck(credentials: readonly BillingCredentialDto[]): Finding {
  const enabled = credentials.filter((row) => row.enabled);
  const missing = enabled.filter((row) => !row.webhookConfigured).map((row) => row.provider);
  if (missing.length === 0) {
    return {
      status: 'ok',
      message: enabled.length === 0 ? 'no payment provider is enabled' : 'every enabled payment provider has its webhook configured',
    };
  }
  return {
    status: 'fail',
    message: `Enabled with no webhook configured, so payments would not be recorded: ${missing.join(', ')}`,
    fix: `Set up the provider's webhook in ${PROVIDERS_PANEL}, or disable the provider there.`,
  };
}

function isPlainHttp(url: string): boolean {
  return /^http:/i.test(url);
}

/**
 * A server that requires https sends nothing to a stored http endpoint, so
 * its events are lost. One that does not sends them unencrypted.
 */
export function webhookHttpsCheck(endpoints: readonly WebhookEndpointRow[], httpsRequired: boolean): Finding {
  const plain = endpoints.filter((endpoint) => endpoint.enabled && isPlainHttp(endpoint.url)).map((endpoint) => endpoint.url);
  if (plain.length === 0) return { status: 'ok', message: 'no enabled webhook endpoint uses plain http' };
  const fix = `Change each endpoint to its https:// address in ${WEBHOOKS_PANEL}.`;
  if (httpsRequired) {
    return { status: 'fail', message: `This server sends nothing to a plain http webhook endpoint: ${plain.join(', ')}`, fix };
  }
  return { status: 'warn', message: `Webhook events, customer data included, are sent unencrypted to: ${plain.join(', ')}`, fix };
}

export function webhookHttpsRequiredCheck(httpsRequired: boolean): Finding {
  if (httpsRequired) return { status: 'ok', message: 'the server refuses plain http webhook endpoints' };
  return {
    status: 'warn',
    message:
      'The server permits plain http webhook endpoints. Either it is not in production mode or it allows private webhook targets; the API does not say which',
    fix: 'On the server, set NODE_ENV=production, and remove WEBHOOK_ALLOW_PRIVATE_TARGETS unless your webhooks go to services on its own network.',
  };
}

export const BACKUPS_NOT_CHECKED: Finding = {
  status: 'skipped',
  message: 'not checked: the CLI cannot see whether this server is backed up',
  fix: `Set up a database backup and keep a copy of the server's .env, then try a restore: ${BACKUP_GUIDE}`,
};
