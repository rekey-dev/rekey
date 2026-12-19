/**
 * The machines holding seats on a customer's licence, read with their own
 * token, and the words the licenses page uses about them.
 */

import 'server-only';
import type { EndUserLicenseActivationDto, EndUserLicenseDto } from '@rekey.dev/shared-types';
import type { PortalConfig } from './config';
import { customerCall } from './customer-call';
import { listOrganizations, managesMembers } from './organizations';

export function licensesPath(slug: string): string {
  return `/${slug}/licenses`;
}

/**
 * For each active licence, its machines (null when unreadable), and whether
 * this customer may remove them: their own licence, or one pooled to an
 * organization they own or administer.
 */
export async function machinesOfLiveLicenses(
  config: PortalConfig,
  accessToken: string,
  licenses: EndUserLicenseDto[],
): Promise<{ machines: Map<string, EndUserLicenseActivationDto[] | null>; canRemove: (license: EndUserLicenseDto) => boolean }> {
  const live = licenses.filter((l) => l.status === 'ACTIVE');
  const [pairs, organizations] = await Promise.all([
    Promise.all(live.map(async (l) => [l.id, await activeMachines(config, accessToken, l.id)] as const)),
    live.some((l) => l.organizationId !== null) ? listOrganizations(config, accessToken) : Promise.resolve(null),
  ]);
  const managed = new Set((organizations ?? []).filter((o) => managesMembers(o.baseRole)).map((o) => o.id));
  return {
    machines: new Map(pairs),
    canRemove: (license) => license.organizationId === null || managed.has(license.organizationId),
  };
}

/** The machines holding a seat on the licence, or null when they cannot be read. */
export async function activeMachines(
  config: PortalConfig,
  accessToken: string,
  licenseId: string,
): Promise<EndUserLicenseActivationDto[] | null> {
  const result = await customerCall<{ items: EndUserLicenseActivationDto[] }>(
    config,
    accessToken,
    'GET',
    `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/activations?limit=100`,
  );
  return result.ok ? result.data.items.filter((m) => m.status === 'ACTIVE') : null;
}
