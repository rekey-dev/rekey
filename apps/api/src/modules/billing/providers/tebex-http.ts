/**
 * Plain `fetch` to Tebex's two APIs, with a deadline and a refusal type that
 * never carries the credentials.
 *
 * The Checkout API authenticates with HTTP Basic (project id, private key);
 * the Headless API is keyed by the public token in the path and takes Basic
 * (public token, private key) where it needs the private key.
 */

import { RekeyError } from '../../../lib/error.js';

export const CHECKOUT_API_BASE = 'https://checkout.tebex.io/api';
export const HEADLESS_API_BASE = 'https://headless.tebex.io/api';

/** Same outbound budget as the PayPal calls: a person is waiting on each one. */
export const TEBEX_TIMEOUT_MS = 10_000;

/**
 * Tebex answered with a non-2xx status. Holds the status and the RFC 9457
 * `title` and `detail` only: the request, and with it the Authorization
 * header, is never kept on the error, so logging one cannot leak a key.
 */
export class TebexRefusal extends Error {
  constructor(
    readonly status: number,
    readonly title: string | null,
    readonly detail: string | null,
  ) {
    super(`Tebex answered HTTP ${status}${title ? ` (${title})` : ''}${detail ? `: ${detail}` : ''}`);
    this.name = 'TebexRefusal';
  }
}

export function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function problemText(body: unknown, key: 'title' | 'detail'): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 200) : null;
}

/**
 * One request to Tebex. Resolves the parsed JSON body (null for an empty
 * one), and throws `TebexRefusal` for any non-2xx answer.
 *
 * @example
 * const basket = await tebexRequest('POST', `${CHECKOUT_API_BASE}/checkout`, { authorization: basicAuth(id, key), body });
 */
export async function tebexRequest(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  opts: { authorization?: string; body?: unknown } = {},
): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.authorization !== undefined) headers.authorization = opts.authorization;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
    signal: AbortSignal.timeout(TEBEX_TIMEOUT_MS),
    // Only the two Tebex hosts are ever called: a redirect is refused, not followed.
    redirect: 'error',
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    throw new TebexRefusal(response.status, problemText(parsed, 'title'), problemText(parsed, 'detail'));
  }
  return parsed;
}

/**
 * A Tebex refusal as the operator or buyer should read it.
 *
 * @example
 * throw tebexError('checkout', refusal, 'Check the Tebex credentials.');
 */
export function tebexError(operation: string, error: unknown, fix: string): RekeyError {
  if (error instanceof RekeyError) return error;
  const refusal = error instanceof TebexRefusal ? error : null;
  return new RekeyError({
    statusCode: 502,
    code: 'BILLING_PROVIDER_REFUSED',
    message: refusal
      ? `Tebex refused the ${operation} (HTTP ${refusal.status}${refusal.title ? `, ${refusal.title}` : ''}).`
      : `Tebex did not answer the ${operation}.`,
    fix: refusal ? fix : 'Tebex could not be reached in time. Retry in a few minutes.',
    cause: error,
  });
}
