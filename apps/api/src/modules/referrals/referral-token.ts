/**
 * The referral token a browser keeps after following a partner's link.
 *
 * It binds the Application, the code and the moment of the click under a key
 * only the server holds, so a buyer cannot stretch the attribution window by
 * editing the time or swap in another partner's code. It holds ids only, no
 * personal data.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';

const TOKEN_KEY = createHmac('sha256', env.JWT_SECRET).update('rekey:referral-token:v1').digest();

export interface ReferralClick {
  applicationId: string;
  codeId: string;
  clickedAt: Date;
}

function mac(body: string): Buffer {
  return createHmac('sha256', TOKEN_KEY).update(body).digest();
}

/**
 * @example
 * const token = signReferralToken({ applicationId, codeId, clickedAt: new Date() });
 */
export function signReferralToken(click: ReferralClick): string {
  const body = Buffer.from(
    JSON.stringify({ a: click.applicationId, c: click.codeId, t: Math.floor(click.clickedAt.getTime() / 1000) }),
  ).toString('base64url');
  return `${body}.${mac(body).toString('base64url')}`;
}

/**
 * The click a token records, or null when it was not signed here, names
 * another Application, or is malformed.
 *
 * @example
 * const click = verifyReferralToken(token, applicationId);
 */
export function verifyReferralToken(token: string, applicationId: string): ReferralClick | null {
  const [body, signature, extra] = token.split('.');
  if (body === undefined || signature === undefined || extra !== undefined) return null;
  const expected = mac(body);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { a?: unknown; c?: unknown; t?: unknown };
    if (parsed.a !== applicationId || typeof parsed.c !== 'string' || typeof parsed.t !== 'number') return null;
    return { applicationId, codeId: parsed.c, clickedAt: new Date(parsed.t * 1000) };
  } catch {
    return null;
  }
}
