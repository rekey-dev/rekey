'use server';

/**
 * The support actions on one customer. Each is one call to the operator API,
 * which decides whether this agent may make it; nothing here grants anything.
 *
 * The Application is found from the portal's slug on every call, never taken
 * from the form, so an action can only reach the Application the page is for.
 * The reason travels in the header the API records it from. The answer shown
 * to the agent is chosen here from a fixed list: an API error's own text is
 * never passed through.
 */

import { revalidatePath } from 'next/cache';
import { SUPPORT_CREDIT_GRANT_MAX, SUPPORT_REASON_MAX } from '@rekey.dev/shared-types';
import { SupportApiError, api } from '@/lib/api';
import { resolvePortal } from '@/lib/portal';
import { isSlug } from '@/lib/session-refresh';
import { EMAIL_REASON_MAX, reasonHeaders } from '@/lib/support-reason';
import type { ActionResult } from '@/components/ActionDialog';

/** Ids as the API mints them, and the dialog's idempotency key. Anything else is not sent. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const FAILURES: Readonly<Record<string, string>> = {
  SUPPORT_REASON_REQUIRED: 'This action needs a reason. Write one in the box.',
  SUPPORT_ACTION_NOT_ALLOWED: 'Your support level does not include this action. Ask a senior colleague or an admin.',
  SUPPORT_PORTAL_DISABLED: 'The support portal was switched off for this product. Ask a workspace owner or admin.',
  SUPPORT_PORTAL_NO_LEVEL: 'You no longer have a support level on this product. Ask a workspace owner or admin.',
  SUPPORT_MFA_REQUIRED: 'This product requires two-factor sign-in for support access. Set it up in the Rekey panel of this workspace, under Account then Security, and sign in here again.',
  SUPPORT_SESSION_REQUIRED: 'Sign in to the support portal again.',
  SCOPE_INSUFFICIENT: 'Your access does not include this action.',
  APP_ACCESS_DENIED: 'Your access to this product is read-only.',
  TENANT_ROLE_INSUFFICIENT: 'Your role does not include this action.',
  RATE_LIMITED: 'Too many requests. Wait a minute and try again.',
  END_USER_NOT_FOUND: 'That customer no longer exists in this product.',
  END_USER_BANNED: 'This customer is banned. Lift the ban first.',
  END_USER_ERASED: 'This customer was erased. There is no account left to act on.',
  BAN_REASON_INVALID: 'Write a reason for the ban, up to 500 characters.',
  SUPPORT_CASE_ALREADY_OPEN: 'This customer already has an open support case. Change that one, or end it first.',
  SUPPORT_CASE_NOT_OPEN: 'No support case is open on this customer. It may have been ended already.',
  SUPPORT_CAPABILITIES_REQUIRED: 'Pick at least one capability.',
  SUPPORT_CAPABILITY_UNKNOWN: 'One of those capabilities no longer exists. Reload and pick again.',
  SUPPORT_REASON_INVALID: 'The reason is too long for this action. Shorten it to the length the box allows.',
  SUPPORT_NOTE_INVALID: 'Write a note of up to 2000 characters.',
  CREDITS_AMOUNT_INVALID: 'Enter a whole number of credits greater than zero.',
  // Raised here, not by the API: a form field only the page sets is missing.
  SUPPORT_FORM_STALE: 'This form is out of date. Nothing was changed. Close it, reload the page and try again.',
  BILLING_PAYMENT_ALREADY_REFUNDED: 'This payment has already been refunded in full. Nothing was changed.',
  BILLING_REFUND_AMOUNT_EXCEEDED:
    'Part of this payment was refunded since this page was loaded, so the amount shown is no longer what is left. Nothing was changed. Reload the page to see the new amount.',
  BILLING_PAYMENT_NOT_REFUNDABLE: 'This payment cannot be refunded from here. Nothing was changed. Ask an admin to refund it in the payment provider.',
  BILLING_REFUND_UNSUPPORTED: 'This payment provider does not take refunds from Rekey. Nothing was changed. Ask an admin to refund it in the provider.',
  BILLING_REFUND_EXCEEDS_PAYMENT:
    'The payment provider made the refund, but it is more than Rekey had on record and was not recorded here. Do not refund again. Tell an admin.',
  LICENSE_ACTIVATION_NOT_FOUND: 'That computer is no longer on this licence. Reload the page.',
  SESSION_NOT_FOUND: 'That session has already ended.',
  DEVICE_NOT_FOUND: 'That device is no longer on this account. Reload the page.',
  SUPPORT_UPSTREAM_TIMEOUT:
    'The service did not answer in time. This change may or may not have been applied: reload the page and check before trying again.',
};

/**
 * Refusals after which the agent must look before acting again: the change
 * may have been made (or was made, but is not on record). The dialog offers
 * no second try for these, only a reload.
 */
const INDETERMINATE = new Set(['SUPPORT_UPSTREAM_TIMEOUT', 'BILLING_REFUND_EXCEEDS_PAYMENT']);

function failure(err: SupportApiError): ActionResult {
  // Set only on a 429 or 503: the API said "not now", not "no".
  if (err.digest !== undefined) return { ok: false, message: 'The service is busy. Nothing was changed. Try again in a moment.' };
  const known = FAILURES[err.code];
  if (known) return { ok: false, message: known, ...(INDETERMINATE.has(err.code) && { indeterminate: true }) };
  // The request id is an opaque handle an admin can find in the request log.
  const id = err.requestId && ID.test(err.requestId) ? ` Reference: ${err.requestId}.` : '';
  return { ok: false, message: `That did not work, and nothing was changed.${id}` };
}

interface Call {
  /** `/api/v1/tenant/applications/<id>` */
  app: string;
  /** `<app>/end-users/<euid>` */
  customer: string;
  /** The reason header, or none. */
  headers: Record<string, string>;
  reason: string | null;
  /** The dialog's idempotency key, for an action that asked for one. */
  idempotencyKey: string;
}

interface ActOptions {
  /** Every other id the action puts in a path. */
  ids?: readonly string[];
  /** The longest reason the route takes. */
  reasonMax?: number;
  /**
   * The action moves money or credits and must carry the key its dialog
   * minted when it opened. Without one it is not sent: a key made here would
   * be a new one on every try, and a retry would be a second refund or grant.
   */
  idempotent?: boolean;
}

/**
 * Run one action for the portal at `slug`, on customer `euid`, and say what
 * happened. `run` returns the sentence for success.
 */
async function act(
  slug: string,
  euid: string,
  formData: FormData,
  run: (call: Call) => Promise<string>,
  { ids = [], reasonMax = SUPPORT_REASON_MAX, idempotent = false }: ActOptions = {},
): Promise<ActionResult> {
  if (!isSlug(slug) || ![euid, ...ids].every((id) => ID.test(id))) {
    return { ok: false, message: 'That request was not valid.' };
  }
  const key = String(formData.get('idempotencyKey') ?? '');
  if (idempotent && !ID.test(key)) {
    return failure(new SupportApiError({ code: 'SUPPORT_FORM_STALE', message: 'idempotency key', statusCode: 400 }));
  }
  const reason = reasonHeaders(formData.get('reason'), false, reasonMax);
  if (!reason.ok) return { ok: false, message: `Shorten the reason to ${reasonMax} characters or fewer.` };

  try {
    const resolved = await resolvePortal(slug);
    if (resolved === null || !resolved.activeWorkspace) {
      return { ok: false, message: 'You no longer have access to this portal. Reload the page.' };
    }
    const app = `/api/v1/tenant/applications/${encodeURIComponent(resolved.applicationId)}`;
    const message = await run({
      app,
      customer: `${app}/end-users/${encodeURIComponent(euid)}`,
      headers: reason.headers,
      reason: reason.reason,
      idempotencyKey: key,
    });
    revalidatePath(`/${slug}/customers/${euid}`);
    return { ok: true, message };
  } catch (err) {
    // Anything else (a redirect to sign-in included) is not this action's to answer.
    if (!(err instanceof SupportApiError)) throw err;
    revalidatePath(`/${slug}/customers/${euid}`);
    return failure(err);
  }
}

function count(n: unknown, one: string, many: string): string {
  const value = typeof n === 'number' ? n : 0;
  return `${value} ${value === 1 ? one : many}`;
}

export async function unlock(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const data = await api<{ unlocked?: boolean }>({ method: 'POST', path: `${c.customer}/unlock`, body: {}, headers: c.headers });
    return data.unlocked === true ? 'The account is unlocked.' : 'The account was not locked. Nothing changed.';
  });
}

export async function sendVerification(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const data = await api<{ emailSent?: boolean }>({
      method: 'POST',
      path: `${c.customer}/send-verification`,
      body: c.reason ? { reason: c.reason } : {},
      headers: c.headers,
    });
    return data.emailSent === true
      ? 'The verification email was sent.'
      : 'No email was sent: this product cannot send email right now, or the address is already verified.';
  }, { reasonMax: EMAIL_REASON_MAX });
}

export async function sendPasswordReset(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    if (c.reason === null) throw new SupportApiError({ code: 'SUPPORT_REASON_REQUIRED', message: 'reason', statusCode: 400 });
    const data = await api<{ emailSent?: boolean }>({
      method: 'POST',
      path: `${c.customer}/send-password-reset`,
      body: { reason: c.reason },
      headers: c.headers,
    });
    return data.emailSent === true
      ? 'The password reset email was sent.'
      : 'No email was sent: this product cannot send email right now.';
  }, { reasonMax: EMAIL_REASON_MAX });
}

export async function endAllSessions(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const data = await api<{ revoked?: number }>({ method: 'POST', path: `${c.customer}/sessions/revoke-all`, body: {}, headers: c.headers });
    return `${count(data.revoked, 'session', 'sessions')} ended. The customer is signed out everywhere.`;
  });
}

export async function endSession(
  slug: string,
  euid: string,
  sessionId: string,
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    await api({ method: 'DELETE', path: `${c.customer}/sessions/${encodeURIComponent(sessionId)}`, headers: c.headers });
    return 'That session was ended.';
  }, { ids: [sessionId] });
}

export async function releaseAllDevices(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const data = await api<{ released?: number; sessionsRevoked?: number; skippedBlocked?: number }>({
      method: 'POST',
      path: `${c.customer}/devices/release-all`,
      body: {},
      headers: c.headers,
    });
    const skipped = typeof data.skippedBlocked === 'number' && data.skippedBlocked > 0
      ? ` ${count(data.skippedBlocked, 'blocked device was', 'blocked devices were')} left as they are.`
      : '';
    return `${count(data.released, 'device', 'devices')} released and ${count(data.sessionsRevoked, 'session', 'sessions')} ended.${skipped}`;
  });
}

async function deviceAction(
  slug: string,
  euid: string,
  deviceId: string,
  op: 'release' | 'block' | 'unblock',
  formData: FormData,
  done: string,
): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const data = await api<{ sessionsRevoked?: number }>({
      method: 'POST',
      path: `${c.customer}/devices/${encodeURIComponent(deviceId)}/${op}`,
      body: op === 'block' && c.reason ? { reason: c.reason } : {},
      headers: c.headers,
    });
    const ended = typeof data.sessionsRevoked === 'number' && data.sessionsRevoked > 0
      ? ` ${count(data.sessionsRevoked, 'session', 'sessions')} ended.`
      : '';
    return `${done}${ended}`;
  }, { ids: [deviceId] });
}

export async function releaseDevice(slug: string, euid: string, deviceId: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return deviceAction(slug, euid, deviceId, 'release', formData, 'The device was released.');
}

export async function blockDevice(slug: string, euid: string, deviceId: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return deviceAction(slug, euid, deviceId, 'block', formData, 'The device was blocked.');
}

export async function unblockDevice(slug: string, euid: string, deviceId: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return deviceAction(slug, euid, deviceId, 'unblock', formData, 'The device was unblocked.');
}

export async function releaseMachine(
  slug: string,
  euid: string,
  licenseId: string,
  activationId: string,
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    await api({
      method: 'POST',
      path: `${c.app}/licenses/${encodeURIComponent(licenseId)}/activations/${encodeURIComponent(activationId)}/release`,
      body: {},
      headers: c.headers,
    });
    return 'The computer was released. Its seat is free.';
  }, { ids: [licenseId, activationId] });
}

function strings(formData: FormData, name: string): string[] {
  return formData.getAll(name).filter((v): v is string => typeof v === 'string' && v !== '');
}

export async function openCase(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    await api({
      method: 'POST',
      path: `${c.customer}/support`,
      body: { capabilities: strings(formData, 'capabilities'), reason: c.reason ?? '' },
      headers: c.headers,
    });
    return 'Support mode is on for this customer.';
  });
}

export async function changeCase(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    await api({
      method: 'PATCH',
      path: `${c.customer}/support`,
      body: { capabilities: strings(formData, 'capabilities') },
      headers: c.headers,
    });
    return 'The support case was changed.';
  });
}

export async function addNote(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    await api({
      method: 'POST',
      path: `${c.customer}/support/notes`,
      body: { body: String(formData.get('body') ?? '') },
      headers: c.headers,
    });
    return 'The note was added.';
  });
}

export async function endCase(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const data = await api<{ case?: unknown } | null>({ method: 'POST', path: `${c.customer}/support/end`, body: {}, headers: c.headers });
    return data?.case ? 'Support mode was ended.' : 'No support case was open. Nothing changed.';
  });
}

export async function ban(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    if (c.reason === null) throw new SupportApiError({ code: 'BAN_REASON_INVALID', message: 'reason', statusCode: 400 });
    const data = await api<{ alreadyBanned?: boolean; sessionsRevoked?: number }>({
      method: 'POST',
      path: `${c.customer}/ban`,
      body: { reason: c.reason },
      headers: c.headers,
    });
    return data.alreadyBanned === true
      ? 'This customer was already banned. Nothing changed.'
      : `The customer is banned and ${count(data.sessionsRevoked, 'session was', 'sessions were')} ended. Billing is unchanged.`;
  });
}

export async function unban(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    await api({ method: 'POST', path: `${c.customer}/unban`, body: {}, headers: c.headers });
    return 'The ban was lifted. The customer can sign in again.';
  });
}

/**
 * Refund what is left of one payment: the amount the dialog showed, sent as
 * it was shown, never a typed one. A partial refund is an amount in the
 * currency's smallest unit, and a slip there moves real money. If part of the
 * payment was refunded since the page was loaded, the API refuses the amount
 * (BILLING_REFUND_AMOUNT_EXCEEDED) rather than refund a different one.
 */
export async function refund(slug: string, euid: string, paymentId: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const amount = Number(formData.get('amount'));
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new SupportApiError({ code: 'SUPPORT_FORM_STALE', message: 'amount', statusCode: 400 });
    }
    await api({
      method: 'POST',
      path: `${c.app}/payments/${encodeURIComponent(paymentId)}/refunds`,
      body: { amount, ...(c.reason && { reason: c.reason }), idempotencyKey: c.idempotencyKey },
      headers: c.headers,
    });
    return 'The refund was requested from the payment provider.';
  }, { ids: [paymentId], idempotent: true });
}

export async function grantCredits(slug: string, euid: string, _prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  return act(slug, euid, formData, async (c) => {
    const amount = Number(formData.get('amount'));
    if (!Number.isInteger(amount) || amount <= 0 || amount > SUPPORT_CREDIT_GRANT_MAX) {
      throw new SupportApiError({ code: 'CREDITS_AMOUNT_INVALID', message: 'amount', statusCode: 400 });
    }
    const data = await api<{ balance?: number }>({
      method: 'POST',
      path: `${c.customer}/credits/grant`,
      body: {
        amount,
        reason: 'GRANT',
        ...(c.reason && { description: c.reason }),
        idempotencyKey: c.idempotencyKey,
      },
      headers: c.headers,
    });
    return typeof data.balance === 'number'
      ? `${amount} credits granted. The balance is now ${data.balance}.`
      : `${amount} credits granted.`;
  }, { idempotent: true });
}