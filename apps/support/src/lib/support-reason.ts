/**
 * The reason an agent gives for a support action, as the API reads it: one
 * request header, percent-encoded so any language survives an ASCII header.
 */

import { SUPPORT_REASON_HEADER, SUPPORT_REASON_MAX } from '@rekey.dev/shared-types';

export type ReasonHeaders =
  | { ok: true; reason: string | null; headers: Record<string, string> }
  | { ok: false; problem: 'missing' | 'too-long' };

/**
 * The longest reason the send-verification and send-password-reset routes
 * take, since they also carry it in their body (`SupportReasonBody` in the
 * API). Shorter than the header allows.
 */
export const EMAIL_REASON_MAX = 280;

/**
 * The header for a reason typed into a form.
 *
 * A blank reason is `missing` only when the Application requires one; the API
 * refuses it again either way. `max` is the longest the action's route takes.
 *
 * @example
 * reasonHeaders('Locked out', true); // { ok: true, reason: 'Locked out', headers: { 'x-rekey-support-reason': 'Locked%20out' } }
 */
export function reasonHeaders(raw: unknown, required: boolean, max: number = SUPPORT_REASON_MAX): ReasonHeaders {
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason === '') return required ? { ok: false, problem: 'missing' } : { ok: true, reason: null, headers: {} };
  if (reason.length > Math.min(max, SUPPORT_REASON_MAX)) return { ok: false, problem: 'too-long' };
  return { ok: true, reason, headers: { [SUPPORT_REASON_HEADER]: encodeURIComponent(reason) } };
}
