/**
 * Plain `fetch` to the Dodo Payments API, with a deadline and a refusal type
 * that never carries the API key.
 *
 * Test mode and live mode are separate hosts, and an API key works only on
 * the host of the mode it was made in, so the credential's recorded mode picks
 * the host.
 */

import { RekeyError } from '../../../lib/error.js';

export const DODO_API_BASE = {
  test: 'https://test.dodopayments.com',
  live: 'https://live.dodopayments.com',
} as const;

/** Same outbound budget as the other providers: a person is waiting on each call. */
export const DODO_TIMEOUT_MS = 10_000;

/**
 * Dodo answered with a non-2xx status. Holds the status and Dodo's error code
 * and message only: the request, and with it the Authorization header, is
 * never kept on the error, so logging one cannot leak a key.
 */
export class DodoRefusal extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | null,
    readonly detail: string | null,
  ) {
    super(`Dodo Payments answered HTTP ${status}${errorCode ? ` (${errorCode})` : ''}${detail ? `: ${detail}` : ''}`);
    this.name = 'DodoRefusal';
  }
}

function text(body: unknown, key: string): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 200) : null;
}

/**
 * One request to Dodo. Resolves the parsed JSON body (null for an empty one),
 * and throws `DodoRefusal` for any non-2xx answer.
 *
 * @example
 * const session = await dodoRequest({ mode: 'test', apiKey }, 'POST', '/checkouts', { body });
 */
export async function dodoRequest(
  auth: { mode: 'test' | 'live'; apiKey: string },
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  opts: { body?: unknown; idempotencyKey?: string } = {},
): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${auth.apiKey}` };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
  const response = await fetch(`${DODO_API_BASE[auth.mode]}${path}`, {
    method,
    headers,
    ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
    signal: AbortSignal.timeout(DODO_TIMEOUT_MS),
    // Only Dodo's own host is ever called: a redirect is refused, not followed.
    redirect: 'error',
  });
  const raw = await response.text();
  let parsed: unknown = null;
  if (raw !== '') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) throw new DodoRefusal(response.status, text(parsed, 'code'), text(parsed, 'message'));
  return parsed;
}

/**
 * A Dodo refusal as the operator or buyer should read it.
 *
 * @example
 * throw dodoError('checkout', refusal, 'Check the API key.');
 */
export function dodoError(operation: string, error: unknown, fix: string): RekeyError {
  if (error instanceof RekeyError) return error;
  const refusal = error instanceof DodoRefusal ? error : null;
  return new RekeyError({
    statusCode: 502,
    code: 'BILLING_PROVIDER_REFUSED',
    message: refusal
      ? `Dodo Payments refused the ${operation} (HTTP ${refusal.status}${refusal.errorCode ? `, ${refusal.errorCode}` : ''}).`
      : `Dodo Payments did not answer the ${operation}.`,
    fix: refusal ? fix : 'Dodo Payments could not be reached in time. Retry in a few minutes.',
    cause: error,
  });
}
