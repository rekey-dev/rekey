'use server';

/**
 * Give a licence seat back on the holder's behalf: a re-imaged laptop, a new
 * computer, a departed employee. Reached from the licence list and from a
 * customer's Devices tab, and each returns to where it was started.
 */

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import type { Page } from '@/lib/paginate';

async function releaseSeat(
  applicationId: string,
  licenseId: string,
  activationId: string,
  back: string,
  doneFlag: string,
): Promise<void> {
  const join = back.includes('?') ? '&' : '?';
  try {
    await api({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses/${encodeURIComponent(licenseId)}/activations/${encodeURIComponent(activationId)}/release`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${back}${join}${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`${back}${join}${doneFlag}`);
}

/** From the licence list, back to the same licence's activations and the same customer filter. */
export async function releaseActivation(
  applicationId: string,
  licenseId: string,
  activationId: string,
  customer: string | null,
): Promise<void> {
  const q = new URLSearchParams({ activations: licenseId });
  if (customer) q.set('customer', customer);
  await releaseSeat(applicationId, licenseId, activationId, `/applications/${applicationId}/licenses?${q.toString()}`, 'released=1');
}

/**
 * From a customer's Devices tab, back to it. The seat is looked up among the
 * seats that customer holds, so an id the browser changed cannot free another
 * customer's computer, and a seat freed already says so instead of erroring.
 */
export async function freeCustomerSeat(applicationId: string, euid: string, activationId: string): Promise<void> {
  const back = `/applications/${applicationId}/end-users/${euid}/devices`;
  let held: Page<{ id: string; licenseId: string }>;
  try {
    held = await api({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users/${encodeURIComponent(euid)}/license-activations?limit=100`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${back}?${await errorQuery(err)}`);
    throw err;
  }
  const seat = held.items.find((a) => a.id === activationId);
  if (!seat) redirect(`${back}?seat=gone`);
  await releaseSeat(applicationId, seat.licenseId, activationId, back, 'seat=freed');
}
