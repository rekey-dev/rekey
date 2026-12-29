'use server';

/** Freeing a licence seat, and getting a new licence key, from the customer's account. The API decides who may. */

import { redirect } from 'next/navigation';
import type { EndUserLicenseKeyDto, LicenseDeactivateResultDto } from '@rekey.dev/shared-types';
import { getPortalConfig } from './config';
import { customerCall } from './customer-call';
import { getAccessToken } from './session';
import { isSessionRefusal } from './devices';
import { licensesPath } from './license-machines';
import { LICENSE_INACTIVE, MACHINE_REMOVED, licenseKeyErrorCopy } from './license-machines-copy';

/** Which page the customer removed the machine from, and so lands back on. */
export type MachineRemovalReturn = 'home' | 'licenses';

export async function removeLicenseMachineAction(
  slug: string,
  licenseId: string,
  activationId: string,
  returnTo: MachineRemovalReturn = 'licenses',
): Promise<void> {
  // A bound argument comes back from the browser, so it picks one of two known paths and never names one.
  const back = returnTo === 'home' ? `/${slug}` : licensesPath(slug);
  const [config, accessToken] = await Promise.all([getPortalConfig(slug), getAccessToken()]);
  if (!config || !accessToken) redirect(`/${slug}/login?reason=expired`);
  const result = await customerCall<LicenseDeactivateResultDto>(
    config,
    accessToken,
    'DELETE',
    `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/activations/${encodeURIComponent(activationId)}`,
  );
  if (!result.ok) {
    if (isSessionRefusal(result.code)) redirect(`/${slug}/login?reason=expired`);
    redirect(`${back}?error=${encodeURIComponent(result.code)}`);
  }
  if (!result.data.ok) redirect(`${back}?error=${LICENSE_INACTIVE}`);
  redirect(`${back}?done=${MACHINE_REMOVED}`);
}

export type LicenseKeyResult = { ok: true; key: string } | { ok: false; message: string; notStored?: true };

/** The customer's current key, read back. Nothing changes; `notStored` says to replace it. */
export async function showLicenseKeyAction(slug: string, licenseId: string): Promise<LicenseKeyResult> {
  const [config, accessToken] = await Promise.all([getPortalConfig(slug), getAccessToken()]);
  if (!config || !accessToken) return { ok: false, message: licenseKeyErrorCopy('SESSION_EXPIRED') };
  const result = await customerCall<EndUserLicenseKeyDto>(
    config,
    accessToken,
    'GET',
    `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/key`,
  );
  if (result.ok) return { ok: true, key: result.data.key };
  if (result.code === 'LICENSE_KEY_NOT_STORED') return { ok: false, message: licenseKeyErrorCopy(result.code), notStored: true };
  return { ok: false, message: licenseKeyErrorCopy(isSessionRefusal(result.code) ? 'SESSION_EXPIRED' : result.code) };
}

/** The new key goes back in this response only, so it reaches no URL, cookie or log. */
export async function replaceLicenseKeyAction(slug: string, licenseId: string): Promise<LicenseKeyResult> {
  const [config, accessToken] = await Promise.all([getPortalConfig(slug), getAccessToken()]);
  if (!config || !accessToken) return { ok: false, message: licenseKeyErrorCopy('SESSION_EXPIRED') };
  const result = await customerCall<EndUserLicenseKeyDto>(
    config,
    accessToken,
    'POST',
    `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/key`,
  );
  if (result.ok) return { ok: true, key: result.data.key };
  return { ok: false, message: licenseKeyErrorCopy(isSessionRefusal(result.code) ? 'SESSION_EXPIRED' : result.code) };
}
