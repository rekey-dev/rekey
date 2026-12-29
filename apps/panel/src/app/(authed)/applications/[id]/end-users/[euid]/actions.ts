'use server';

/**
 * Server actions for the end-user tabs.
 *
 * One file rather than one per tab, because several of them are reachable from
 * more than one place (releasing a device is a row action on Devices and part
 * of "reset devices" on Overview) and because a `'use server'` module may only
 * export async functions, constants shared with the pages live in `shared.ts`.
 *
 * Every action follows the same shape the rest of the panel uses: call the API,
 * turn a `PanelApiError` into a `?<x>Error=CODE` redirect the page renders as a
 * banner, and redirect to a success flag otherwise. Errors are surfaced by code,
 * not by the API's message text, so the copy stays the panel's and the API's
 * wording cannot leak an internal detail into the UI.
 */

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import { cookieSecure } from '@/lib/cookie-secure';
import { formatDateTime } from '@/lib/date';
import type { RevealResult } from '@/lib/one-time-secret';
import { answersPatch, ProfileFormError } from '@/lib/profile-answers';
import { SUPPORT_FLASH_COOKIE, SUPPORT_FLASH_MAX_AGE } from './shared';

function tabBase(applicationId: string, euid: string): string {
  return `/applications/${applicationId}/end-users/${euid}`;
}

function apiBase(applicationId: string, euid: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users/${encodeURIComponent(euid)}`;
}

export async function grantCredits(
  applicationId: string,
  euid: string,
  formData: FormData,
): Promise<void> {
  const amount = Number(formData.get('amount') ?? 0);
  const reason = String(formData.get('reason') ?? 'GRANT');
  const description = String(formData.get('description') ?? '').trim();
  const base = `${tabBase(applicationId, euid)}/credits`;
  if (!Number.isInteger(amount) || amount === 0) {
    redirect(`${base}?creditError=AMOUNT`);
  }
  try {
    await api({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/credits/grant`,
      body: { amount, reason, description: description || undefined },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?creditError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?credited=1`);
}

/**
 * The impersonation token is a live credential for the end-user. It goes back
 * in this action's response to the dialog `RevealActionForm` opens, never a URL
 * or a cookie, and the Security tab is revalidated so the new audit row is in
 * "Recent impersonations" behind it.
 */
export async function impersonate(
  applicationId: string,
  euid: string,
  formData: FormData,
): Promise<RevealResult> {
  const reason = String(formData.get('reason') ?? '').trim();
  const base = `${tabBase(applicationId, euid)}/security`;
  let result: {
    accessToken: string;
    accessTokenExpiresAt: string;
    impersonatedUser: { id: string; email: string };
  };
  try {
    result = await api({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/impersonate`,
      body: { reason: reason || undefined },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?impError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  revalidatePath(base);
  return {
    secret: {
      title: `Sign-in token for ${result.impersonatedUser.email}`,
      value: result.accessToken,
      notes: [
        `Expires ${formatDateTime(result.accessTokenExpiresAt)}. Send it in the X-Rekey-User-Token header to the parts of your app that check sign-in with Rekey.`,
        'Rekey records this under your name, in Recent sign-ins as this customer on the Security tab.',
      ],
    },
  };
}

export async function eraseUser(applicationId: string, euid: string): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/data`;
  try {
    await api({
      method: 'DELETE',
      path: `${apiBase(applicationId, euid)}?erasure=true`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?eraseError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?erased=1`);
}

/**
 * The support bar. Each is one API call, and each reports what actually
 * happened rather than that it was attempted, "unlocked" when nothing was
 * locked, or "sent" when no transport is configured, is the kind of reassurance
 * that sends an operator back to the customer with the wrong answer.
 */
async function supportAction(
  applicationId: string,
  euid: string,
  path: string,
  body: unknown,
  tab: string,
  flag: (data: Record<string, unknown>) => string,
): Promise<never> {
  const base = `${tabBase(applicationId, euid)}${tab}`;
  let data: Record<string, unknown>;
  try {
    data = await api<Record<string, unknown>>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}${path}`,
      body,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      await supportFlash(applicationId, euid, tab, { error: err.code });
      redirect(`${base}?supportError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  const done = flag(data);
  await supportFlash(applicationId, euid, tab, { done });
  redirect(`${base}?support=${done}`);
}

/**
 * Leave the outcome where the next render of the Overview tab can find it
 * without the redirect having to arrive. See `SUPPORT_FLASH_COOKIE`.
 *
 * Only for the Overview actions (`tab === ''`). The Security and Devices tabs
 * read their result out of the URL and reach it by a navigation of their own;
 * writing a flash for them would leave one lying in wait for an operator who
 * comes back to Overview later.
 */
async function supportFlash(
  applicationId: string,
  euid: string,
  tab: string,
  value: { done?: string; error?: string },
): Promise<void> {
  if (tab !== '') return;
  const jar = await cookies();
  jar.set(SUPPORT_FLASH_COOKIE, JSON.stringify(value), {
    httpOnly: true,
    sameSite: 'lax',
    secure: await cookieSecure(),
    path: tabBase(applicationId, euid),
    maxAge: SUPPORT_FLASH_MAX_AGE,
  });
}

export async function unlockAccount(applicationId: string, euid: string): Promise<void> {
  await supportAction(applicationId, euid, '/unlock', {}, '/security', (d) =>
    d.unlocked === true ? 'unlocked' : 'not-locked',
  );
}

export async function removeTwoFactor(applicationId: string, euid: string, formData: FormData): Promise<void> {
  const reason = String(formData.get('reason') ?? '').trim();
  if (!reason) redirect(`${tabBase(applicationId, euid)}/security?supportError=TWO_FACTOR_REASON_REQUIRED`);
  await supportAction(applicationId, euid, '/mfa/remove', { reason }, '/security', (d) =>
    d.removed === true ? 'two-factor-removed' : 'two-factor-not-on',
  );
}

export async function changeEmail(applicationId: string, euid: string, formData: FormData): Promise<void> {
  const email = String(formData.get('email') ?? '').trim();
  const reason = String(formData.get('reason') ?? '').trim();
  const refusal = !email ? 'NEW_EMAIL_REQUIRED' : !reason ? 'EMAIL_REASON_REQUIRED' : null;
  if (refusal !== null) {
    await supportFlash(applicationId, euid, '', { error: refusal });
    redirect(`${tabBase(applicationId, euid)}?supportError=${refusal}`);
  }
  await supportAction(
    applicationId,
    euid,
    '/email',
    { email, reason, confirmedWithCustomer: formData.get('confirmedWithCustomer') === 'on' },
    '',
    (d) => `email-changed:${d.emailVerified === true ? 1 : 0}:${d.oldAddressNotified === true ? 1 : 0}`,
  );
}

export async function sendVerification(
  applicationId: string,
  euid: string,
  formData: FormData,
): Promise<void> {
  const reason = String(formData.get('reason') ?? '').trim();
  await supportAction(
    applicationId,
    euid,
    '/send-verification',
    reason ? { reason } : {},
    '',
    (d) => (d.emailSent === true ? 'verification-sent' : 'verification-not-sent'),
  );
}

export async function sendPasswordReset(
  applicationId: string,
  euid: string,
  formData: FormData,
): Promise<RevealResult> {
  const reason = String(formData.get('reason') ?? '').trim();
  const base = tabBase(applicationId, euid);
  if (!reason) {
    await supportFlash(applicationId, euid, '', { error: 'REASON_REQUIRED' });
    redirect(`${base}?supportError=REASON_REQUIRED`);
  }
  let data: { emailSent: boolean; resetLink: string | null };
  try {
    data = await api<{ emailSent: boolean; resetLink: string | null }>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/send-password-reset`,
      body: { reason },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      await supportFlash(applicationId, euid, '', { error: err.code });
      redirect(`${base}?supportError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  if (!data.resetLink) {
    const done = data.emailSent ? 'reset-sent' : 'reset-not-sent';
    await supportFlash(applicationId, euid, '', { done });
    redirect(`${base}?support=${done}`);
  }
  // No email could be sent, so the link comes back to hand over another way.
  // It goes to the dialog in this response: never a URL, never a cookie.
  revalidatePath(base);
  return {
    secret: {
      title: 'Password-reset link',
      value: data.resetLink,
      notes: [
        'This product has no working way to send email, so the link was not sent. Pass it to the customer yourself.',
        'It works once and expires like an emailed one. Your reason was recorded.',
      ],
      reissuable: true,
    },
  };
}

export async function revokeAllSessions(applicationId: string, euid: string): Promise<void> {
  await supportAction(
    applicationId,
    euid,
    '/sessions/revoke-all',
    {},
    '/security',
    (d) => `signed-out:${typeof d.revoked === 'number' ? d.revoked : 0}`,
  );
}

export async function revokeSession(
  applicationId: string,
  euid: string,
  sessionId: string,
): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/security`;
  try {
    await api({
      method: 'DELETE',
      path: `${apiBase(applicationId, euid)}/sessions/${encodeURIComponent(sessionId)}`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?supportError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?support=session-revoked`);
}

/**
 * "I changed laptop and cannot sign in", as one button. Reports the blocked
 * devices it deliberately did not touch, because a count that is quietly short
 * is how an operator concludes the feature is broken.
 *
 * From Overview the result stays on Overview, through the support flash: a
 * redirect from there to the Devices tab is not always committed (rekey issue
 * #569), which left Overview highlighted over the Devices content.
 */
export async function releaseAllDevices(applicationId: string, euid: string, from: 'overview' | 'devices'): Promise<void> {
  if (from === 'overview') {
    await supportAction(
      applicationId,
      euid,
      '/devices/release-all',
      undefined,
      '',
      (d) => `devices-reset:${Number(d.released) || 0}:${Number(d.sessionsRevoked) || 0}:${Number(d.skippedBlocked) || 0}`,
    );
  }
  const base = `${tabBase(applicationId, euid)}/devices`;
  let data: { released: number; sessionsRevoked: number; skippedBlocked: number };
  try {
    data = await api<{ released: number; sessionsRevoked: number; skippedBlocked: number }>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/devices/release-all`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?deviceError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(
    `${base}?device=release-all&released=${data.released}&revoked=${data.sessionsRevoked}&blocked=${data.skippedBlocked}`,
  );
}

/**
 * Grant a subscription with no payment provider behind it, an invoiced sale, a
 * comped account, a migration off a previous billing system.
 *
 * The note is optional to the API and required here. A comped subscription with
 * no stated reason is unauditable six months later, and the person who has to
 * reconstruct it is not the person granting it now.
 */
export async function grantSubscription(
  applicationId: string,
  euid: string,
  formData: FormData,
): Promise<void> {
  const planSlug = String(formData.get('planSlug') ?? '').trim();
  const note = String(formData.get('note') ?? '').trim();
  const periodEnd = String(formData.get('currentPeriodEnd') ?? '').trim();
  // Empty is the "Plan default" choice: nothing is sent, and the subscription
  // follows the plan's default price.
  const currency = String(formData.get('currency') ?? '').trim().toUpperCase();
  const base = `${tabBase(applicationId, euid)}/subscriptions`;

  // Re-open the modal on the values the operator chose, so a refusal does not
  // cost them the form. The NOTE is deliberately not echoed: it is free text
  // that in practice carries a customer name or an invoice reference, and this
  // goes in a URL, browser history, the referer header, access logs. Losing a
  // sentence beats leaking one.
  const keep = (code: string): string => {
    const q = new URLSearchParams({ grantError: code, grant: '1' });
    if (planSlug) q.set('planSlug', planSlug);
    if (currency) q.set('currency', currency);
    if (periodEnd) q.set('periodEnd', periodEnd);
    return `${base}?${q.toString()}`;
  };

  if (!planSlug) redirect(keep('PLAN_REQUIRED'));
  if (!note) redirect(keep('NOTE_REQUIRED'));

  let activated: boolean;
  try {
    const result = await api<{ activated: boolean }>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/subscriptions`,
      body: {
        planSlug,
        note,
        // A date input gives YYYY-MM-DD; the API wants an instant. End of that
        // day UTC, so "ends on the 30th" means the 30th is still covered.
        ...(periodEnd ? { currentPeriodEnd: `${periodEnd}T23:59:59.000Z` } : {}),
        ...(currency ? { currency } : {}),
      },
    });
    activated = result.activated;
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(keep(err.code));
    }
    throw err;
  }
  // `activated: false` is the idempotent no-op, the subscriber was already
  // entitled on this plan. Saying "granted" there would be a lie the operator
  // acts on, so the two outcomes get different banners.
  redirect(`${base}?granted=${activated ? '1' : 'already'}`);
}

/**
 * Always asks for cancellation at period end, the panel offers no immediate
 * option, because the honest answer to "which will this be" is `cancelEffect`,
 * not a checkbox: a subscription with no paid period left stops on the spot
 * whatever is requested, and one with a period cannot be made to stop sooner
 * from here. The dialog states which it will be before the operator confirms.
 */
export async function cancelSubscription(
  applicationId: string,
  euid: string,
  subId: string,
): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/subscriptions`;
  let result: { cancelAt: string | null };
  try {
    result = await api<{ cancelAt: string | null }>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/subscriptions/${encodeURIComponent(subId)}/cancel`,
      body: { atPeriodEnd: true },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?cancelError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  // Report what HAPPENED, not what was asked for. `atPeriodEnd: true` is a
  // request; `cancelEffect` decides, and it schedules nothing for a
  // subscription with no period left, which is every open-ended grant. A
  // banner reading "keeps entitling until the end of the period" over an
  // account that just lost access is worse than no banner.
  const scheduled = result.cancelAt !== null && new Date(result.cancelAt) > new Date();
  redirect(`${base}?canceled=${scheduled ? 'period-end' : 'now'}`);
}

/**
 * Turn one form value into what the overrides route expects. Empty, `null` or
 * `remove` lifts the override; `true`/`false` are flags; a number is a number;
 * anything else is a string. The route is sparse: only keys sent are touched.
 */
function parseOverrideValue(raw: string): unknown {
  const v = raw.trim();
  if (v === '' || v.toLowerCase() === 'null' || v.toLowerCase() === 'remove') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

const OVERRIDE_KINDS = new Set(['FEATURE', 'CREDIT', 'LICENSE', 'USAGE']);

export async function setEntitlementOverrides(
  applicationId: string,
  euid: string,
  subId: string,
  formData: FormData,
): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/subscriptions`;
  const kinds = formData.getAll('kind').map(String);
  const keys = formData.getAll('key').map(String);
  const values = formData.getAll('value').map(String);
  const body: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = (keys[i] ?? '').trim();
    const kind = (kinds[i] ?? '').trim().toUpperCase();
    if (!key) continue;
    // Same shape the API accepts (`[A-Za-z0-9_.:-]{0,64}` after the kind), so
    // the panel never refuses a key the route would take. `sub=<id>` is the
    // Modal reopen flag for this row.
    if (!OVERRIDE_KINDS.has(kind) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(key)) {
      redirect(`${base}?error=OVERRIDE_KEY_INVALID&sub=${encodeURIComponent(subId)}`);
    }
    body[`${kind}:${key}`] = parseOverrideValue(values[i] ?? '');
  }
  if (Object.keys(body).length === 0) {
    redirect(`${base}?error=OVERRIDE_EMPTY&sub=${encodeURIComponent(subId)}`);
  }
  let changed: boolean;
  try {
    const r = await api<{ changed?: boolean }>({
      method: 'PATCH',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/subscriptions/${encodeURIComponent(subId)}/entitlement-overrides`,
      body,
    });
    changed = r.changed !== false;
  } catch (err) {
    if (err instanceof PanelApiError) {
      // The API's message and fix travel in the error flash; one code covers
      // a dozen distinct refusals and the operator needs the specific one.
      redirect(`${base}?${await errorQuery(err)}&sub=${encodeURIComponent(subId)}`);
    }
    throw err;
  }
  // Report what happened, not what was asked: the route says whether the
  // resolved entitlements actually moved.
  redirect(`${base}?overrides=${Object.keys(body).length}&changed=${changed ? 1 : 0}`);
}

/**
 * Stamps `endedAt` on every open impersonation of this end-user, whoever
 * minted it, which invalidates those tokens at once. Idempotent; the count
 * comes back so the banner can say "nothing was live" honestly.
 */
export async function endImpersonations(applicationId: string, euid: string): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/security`;
  let ended: number;
  try {
    const r = await api<{ ended: number }>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/impersonate/end`,
    });
    ended = r.ended;
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?supportError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?support=impersonations-ended:${ended}`);
}

/**
 * Release, block and unblock all return the device plus `sessionsRevoked`, and
 * the count is carried through to the banner on purpose: "released" on its own
 * does not tell an operator whether the person was signed out, which is the
 * half of the answer the support ticket is actually about.
 */
interface DeviceMutationResult {
  sessionsRevoked?: number;
}

async function deviceAction(
  applicationId: string,
  euid: string,
  deviceId: string,
  op: 'release' | 'block' | 'unblock',
  body?: unknown,
): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/devices`;
  let result: DeviceMutationResult;
  try {
    result = await api<DeviceMutationResult>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/devices/${encodeURIComponent(deviceId)}/${op}`,
      ...(body === undefined ? {} : { body }),
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?deviceError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  const revoked = typeof result?.sessionsRevoked === 'number' ? result.sessionsRevoked : 0;
  redirect(`${base}?device=${op}&revoked=${revoked}`);
}

export async function releaseDevice(
  applicationId: string,
  euid: string,
  deviceId: string,
): Promise<void> {
  await deviceAction(applicationId, euid, deviceId, 'release');
}

export async function blockDevice(
  applicationId: string,
  euid: string,
  deviceId: string,
  formData: FormData,
): Promise<void> {
  const reason = String(formData.get('reason') ?? '').trim();
  await deviceAction(applicationId, euid, deviceId, 'block', reason ? { reason } : {});
}

export async function unblockDevice(
  applicationId: string,
  euid: string,
  deviceId: string,
): Promise<void> {
  await deviceAction(applicationId, euid, deviceId, 'unblock');
}

/**
 * Ban and unban land on the Access tab. The reason is required by the API as
 * well; checking it here first keeps the modal's own error in the URL rather
 * than a round trip that says the same thing.
 */
export async function banEndUser(applicationId: string, euid: string, formData: FormData): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/access`;
  const reason = String(formData.get('reason') ?? '').trim();
  if (!reason) redirect(`${base}?banError=BAN_REASON_INVALID`);
  let data: { alreadyBanned: boolean; sessionsRevoked: number };
  try {
    data = await api<{ alreadyBanned: boolean; sessionsRevoked: number }>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/ban`,
      body: { reason },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?banError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(data.alreadyBanned ? `${base}?ban=already` : `${base}?ban=done&revoked=${data.sessionsRevoked}`);
}

export async function unbanEndUser(applicationId: string, euid: string): Promise<void> {
  const base = `${tabBase(applicationId, euid)}/access`;
  try {
    await api({ method: 'POST', path: `${apiBase(applicationId, euid)}/unban` });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?banError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?ban=lifted`);
}

/**
 * Support mode lands on its own tab. Nothing is validated here: the API
 * refuses a bad form with a code the tab turns into a message.
 */
function caseTab(applicationId: string, euid: string): string {
  return `${tabBase(applicationId, euid)}/support-mode`;
}

function formStrings(formData: FormData, name: string): string[] {
  return formData
    .getAll(name)
    .filter((v): v is string => typeof v === 'string' && v !== '');
}

export async function openSupportCase(applicationId: string, euid: string, formData: FormData): Promise<void> {
  const base = caseTab(applicationId, euid);
  const capabilities = formStrings(formData, 'capabilities');
  const reason = String(formData.get('reason') ?? '');
  const devices = formData.get('scope') === 'DEVICES' ? { deviceIds: formStrings(formData, 'deviceIds') } : {};
  try {
    await api({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/support`,
      body: { capabilities, reason, ...devices },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?caseError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?case=opened`);
}

/**
 * `scope` is `USER`, `DEVICES`, or absent when the device list could not be
 * read. Absent leaves the case's devices alone; `USER` sends `deviceIds: null`,
 * which is how the API is told to widen a case to every device.
 */
export async function changeSupportCase(applicationId: string, euid: string, formData: FormData): Promise<void> {
  const base = caseTab(applicationId, euid);
  const capabilities = formStrings(formData, 'capabilities');
  const scope = formData.get('scope');
  const devices =
    scope === 'USER' ? { deviceIds: null } : scope === 'DEVICES' ? { deviceIds: formStrings(formData, 'deviceIds') } : {};
  try {
    await api({
      method: 'PATCH',
      path: `${apiBase(applicationId, euid)}/support`,
      body: { capabilities, ...devices },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?caseError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?case=changed`);
}

export async function addSupportCaseNote(applicationId: string, euid: string, formData: FormData): Promise<void> {
  const base = caseTab(applicationId, euid);
  try {
    await api({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/support/notes`,
      body: { body: String(formData.get('body') ?? '') },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?caseError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  redirect(`${base}?case=noted`);
}

export async function endSupportCase(applicationId: string, euid: string): Promise<void> {
  const base = caseTab(applicationId, euid);
  let result: { case: unknown } | null;
  try {
    result = await api<{ case: unknown } | null>({
      method: 'POST',
      path: `${apiBase(applicationId, euid)}/support/end`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?caseError=${encodeURIComponent(err.code)}`);
    }
    throw err;
  }
  if (!result?.case) redirect(`${base}?caseError=SUPPORT_CASE_NOT_OPEN`);
  redirect(`${base}?case=ended`);
}

/**
 * Save the onboarding answers from the Overview's edit dialog. Only the fields
 * the operator changed are sent (`answersPatch`), so an answer the user gave
 * while the dialog was open, or a select answer that is no longer an option,
 * is left as it is. The API validates everything again.
 */
export async function saveProfileAnswers(
  applicationId: string,
  euid: string,
  formData: FormData,
): Promise<void> {
  const base = tabBase(applicationId, euid);
  let patch: Record<string, unknown>;
  try {
    patch = answersPatch(formData);
  } catch (err) {
    if (err instanceof ProfileFormError) redirect(`${base}?profileError=${err.code}&editProfile=1`);
    throw err;
  }
  if (Object.keys(patch).length > 0) {
    try {
      await api({ method: 'PATCH', path: `${apiBase(applicationId, euid)}/profile`, body: patch });
    } catch (err) {
      if (err instanceof PanelApiError) {
        redirect(`${base}?profileError=${encodeURIComponent(err.code)}&editProfile=1`);
      }
      throw err;
    }
  }
  redirect(`${base}?profileSaved=1`);
}

/**
 * Mark the user's onboarding complete, or record that they skipped it. The
 * API refuses completion with PROFILE_INCOMPLETE while a required answer is
 * missing, and the Overview shows that as a banner.
 */
export async function setOnboardingOutcome(
  applicationId: string,
  euid: string,
  outcome: 'complete' | 'skip',
): Promise<void> {
  const base = tabBase(applicationId, euid);
  try {
    await api({ method: 'POST', path: `${apiBase(applicationId, euid)}/onboarding/${outcome}` });
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${base}?onboardingError=${encodeURIComponent(err.code)}`);
    throw err;
  }
  redirect(`${base}?onboarding=${outcome === 'complete' ? 'completed' : 'skipped'}`);
}
