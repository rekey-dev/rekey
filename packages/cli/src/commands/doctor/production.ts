/**
 * Runs the checks `rekey doctor --production` adds: the public address, the
 * public health and key routes, and each product's email, payment provider
 * and webhook setup with the operator token. Read-only requests, all of them.
 */

import type { ApplicationDto, BillingCredentialDto } from '@rekey.dev/node';
import { callApi, type ApiResult } from '../../lib/api.js';
import { appPath } from '../../lib/input.js';
import type { Check, Finding } from './check.js';
import { TOKEN_FIX } from './money.js';
import {
  BACKUPS_NOT_CHECKED,
  emailDeliveryCheck,
  licenceSigningKeysCheck,
  providerLiveModeCheck,
  providerWebhooksCheck,
  publicUrlCheck,
  readinessCheck,
  signUpVerificationCheck,
  webhookHttpsCheck,
  webhookHttpsRequiredCheck,
  type EmailConfigAnswer,
  type PublicAnswer,
  type SignUpSettings,
  type WebhookEndpointRow,
} from './production-checks.js';
import { allPages, ifRead, unread, type AllRows } from './reads.js';

const PRODUCT_CHECKS = ['email-delivery', 'sign-up-verification', 'provider-live-mode', 'provider-webhooks', 'webhook-https'] as const;
type ProductCheck = (typeof PRODUCT_CHECKS)[number];

const HTTPS_REQUIRED = 'webhook-https-required';

const DEVELOPER_SCOPE_FIX =
  'The operator token is not allowed this read. Use a token with the read scope whose workspace membership can read the developer settings of this product.';

export interface ProductionCheckInput {
  apiUrl: string | undefined;
  operatorToken: string | undefined;
  /** Check this product only. Left out, every product the token can see. */
  applicationId: string | undefined;
  /** Whether `/health` answered 200. The product checks are skipped when it did not. */
  apiAnswers: boolean;
}

type Product = Pick<ApplicationDto, 'id' | 'environment'> & { authConfig?: SignUpSettings };
type WebhookList = AllRows<WebhookEndpointRow, { httpsRequired: boolean }>;

async function readPublic(apiUrl: string, path: string): Promise<PublicAnswer> {
  try {
    const res = await fetch(`${apiUrl.replace(/\/$/, '')}${path}`);
    const body: unknown = await res.json().catch(() => null);
    return { status: res.status, body: typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {} };
  } catch (err) {
    return { status: 0, body: {}, networkError: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A route that takes only panel sessions refuses every operator token: 401
 * `TENANT_SESSION_INVALID` or 403 `OPERATOR_TOKEN_NOT_ACCEPTED`. The token has
 * already read the product by then, so the 401 is about the route.
 */
function ifDeveloperRead<T>(what: string, panelPlace: string, result: ApiResult<T>, check: (data: T) => Finding): Finding {
  if (result.ok) return check(result.data);
  if (['TENANT_SESSION_INVALID', 'OPERATOR_TOKEN_NOT_ACCEPTED'].includes(result.error.code)) {
    return {
      status: 'skipped',
      message: `not checked: this server does not let an operator token read ${what}`,
      fix: `Check it yourself in Panel → your product → ${panelPlace}.`,
    };
  }
  return unread(what, result, DEVELOPER_SCOPE_FIX);
}

async function checkProduct(
  apiUrl: string,
  token: string,
  product: Product,
): Promise<{ checks: Check[]; webhooks: ApiResult<WebhookList> }> {
  const get = <T>(rest: string) => callApi<T>(apiUrl, token, { method: 'GET', path: appPath(product.id, rest) });
  const [email, credentials, webhooks] = await Promise.all([
    get<EmailConfigAnswer>('/email-config'),
    get<BillingCredentialDto[]>('/billing-credentials'),
    allPages<WebhookEndpointRow, { httpsRequired: boolean }>(apiUrl, token, appPath(product.id, '/webhooks')),
  ]);
  const findings: Record<ProductCheck, Finding> = {
    'email-delivery': ifDeveloperRead('the email setup', 'Settings → Email sending', email, emailDeliveryCheck),
    'sign-up-verification': signUpVerificationCheck(product.authConfig),
    'provider-live-mode': ifRead('the billing providers', credentials, (rows) => providerLiveModeCheck(product.environment, rows)),
    'provider-webhooks': ifRead('the billing providers', credentials, providerWebhooksCheck),
    'webhook-https': ifDeveloperRead('the webhook endpoints', 'Developers → Webhooks', webhooks, (list) =>
      webhookHttpsCheck(list.items, list.firstPage.httpsRequired),
    ),
  };
  return { checks: PRODUCT_CHECKS.map((name) => ({ name, ...findings[name], applicationId: product.id })), webhooks };
}

function skippedProductChecks(message: string, fix: string): Check[] {
  return [...PRODUCT_CHECKS, HTTPS_REQUIRED].map((name) => ({ name, status: 'skipped', message, fix }));
}

async function readProducts(apiUrl: string, token: string, applicationId: string | undefined): Promise<ApiResult<Product[]>> {
  if (applicationId !== undefined) {
    const one = await callApi<Product>(apiUrl, token, { method: 'GET', path: appPath(applicationId, '') });
    return one.ok ? { ok: true, data: [one.data] } : one;
  }
  const all = await allPages<Product>(apiUrl, token, '/api/v1/tenant/applications');
  return all.ok ? { ok: true, data: all.data.items } : all;
}

async function checkProducts(apiUrl: string, token: string, applicationId: string | undefined): Promise<Check[]> {
  const products = await readProducts(apiUrl, token, applicationId);
  if (!products.ok) {
    const { code, message, fix } = products.error;
    return [
      { name: 'products', status: 'fail', message: `Could not read the products to check: ${code}: ${message}`, fix: fix ?? TOKEN_FIX },
      ...skippedProductChecks('not checked: the products could not be read', 'Fix the products check, then run `rekey doctor --production` again.'),
    ];
  }
  if (products.data.length === 0) {
    return skippedProductChecks('not checked: the operator token sees no product', 'Create a product, or use a token whose membership can see one.');
  }

  const checks: Check[] = [];
  let httpsRequired: boolean | undefined;
  for (const product of products.data) {
    const result = await checkProduct(apiUrl, token, product);
    checks.push(...result.checks);
    if (result.webhooks.ok) httpsRequired ??= result.webhooks.data.firstPage.httpsRequired;
  }
  const rule: Finding =
    httpsRequired === undefined
      ? {
          status: 'skipped',
          message: 'not checked: no webhook list could be read',
          fix: 'See the webhook-https check of each product for why.',
        }
      : webhookHttpsRequiredCheck(httpsRequired);
  return [...checks, { name: HTTPS_REQUIRED, ...rule }];
}

async function checkServer(apiUrl: string): Promise<Check[]> {
  const [ready, keys] = await Promise.all([
    readPublic(apiUrl, '/health/ready'),
    readPublic(apiUrl, '/.well-known/license-file-keys.json'),
  ]);
  return [
    { name: 'public-url', ...publicUrlCheck(apiUrl) },
    { name: 'readiness', ...readinessCheck(ready) },
    { name: 'licence-signing-keys', ...licenceSigningKeysCheck(keys) },
  ];
}

/**
 * The checks `--production` adds to one run.
 *
 * @example
 * const checks = await runProductionChecks({ apiUrl, operatorToken, applicationId: undefined, apiAnswers: true });
 */
export async function runProductionChecks(input: ProductionCheckInput): Promise<Check[]> {
  const { apiUrl, operatorToken, applicationId, apiAnswers } = input;
  const backups: Check = { name: 'backups', ...BACKUPS_NOT_CHECKED };
  if (!apiUrl) {
    const fix = 'Set REKEY_URL, then run `rekey doctor --production` again.';
    const server = ['public-url', 'readiness', 'licence-signing-keys'].map(
      (name): Check => ({ name, status: 'skipped', message: 'not checked: no API URL', fix }),
    );
    return [...server, ...skippedProductChecks('not checked: no API URL', fix), backups];
  }
  const server = await checkServer(apiUrl);
  if (!apiAnswers) {
    const skipped = skippedProductChecks(
      'not checked: the API did not answer /health',
      'Fix the health check, then run `rekey doctor --production` again.',
    );
    return [...server, ...skipped, backups];
  }
  if (!operatorToken) return [...server, ...skippedProductChecks('not checked: no operator token', TOKEN_FIX), backups];
  return [...server, ...(await checkProducts(apiUrl, operatorToken, applicationId)), backups];
}
