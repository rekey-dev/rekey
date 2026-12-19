/**
 * What the portal reads about customers. Paths and shapes are the operator
 * API's, under `/api/v1/tenant/applications/:id`.
 *
 * Every secondary read resolves to **null on failure, not to an empty value**:
 * an empty list on screen is a claim about the customer ("no devices"), and a
 * failed read is not that claim. A busy API is rethrown instead, so the error
 * boundary says "try again" rather than a section saying "could not be read".
 *
 * Server-only module, never import from a client component.
 */

import type { SupportCapabilityDto, SupportCaseDto } from '@rekey.dev/shared-types';
import { apiGet, unlessBusy } from '@/lib/api';

export interface Page<T> {
  items: T[];
  page: { total: number; limit: number; offset: number; hasMore: boolean };
}

export interface CustomerRow {
  id: string;
  email: string;
  emailVerified: boolean;
  bannedAt: string | null;
  createdAt: string;
  lastActiveOn: string | null;
}

export interface CustomerDetail {
  endUser: {
    id: string;
    email: string;
    emailVerified: boolean;
    role: string;
    failedSignInAttempts: number;
    lockedUntil: string | null;
    erasedAt: string | null;
    bannedAt: string | null;
    banReason: string | null;
    createdAt: string;
  };
}

export interface SessionRow {
  id: string;
  createdAt: string;
  expiresAt: string;
  userAgent: string | null;
  ip: string | null;
}

export interface DeviceRow {
  id: string;
  fingerprint: string;
  label: string | null;
  status: 'ACTIVE' | 'RELEASED' | 'BLOCKED';
  lastSeenAt: string;
  blockedReason: string | null;
}

export interface LicenseRow {
  id: string;
  kind: string;
  status: string;
  keyPrefix: string;
  seatsAllowed: number | null;
  expiresAt: string | null;
}

export interface ActivationRow {
  id: string;
  licenseId: string;
  machineFingerprint: string;
  label: string | null;
  lastSeenAt: string;
  releasedAt: string | null;
}

export interface SupportRead {
  open: SupportCaseDto | null;
  history: SupportCaseDto[];
  events: Array<{ id: string; type: string; actorEmail: string | null; createdAt: string }>;
}

export interface BillingRead {
  subscriptions: Array<{
    id: string;
    status: string;
    currentPeriodEnd: string | null;
    plan: { name: string };
  }>;
  payments: PaymentRow[];
}

export interface PaymentRow {
  id: string;
  amount: number;
  /** How much of `amount` has been refunded, in the same unit. Absent from an older API: read as none. */
  refundedAmount?: number;
  currency: string;
  status: string;
  description: string | null;
  createdAt: string;
}

export interface CreditsRead {
  balance: number;
}

function app(applicationId: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}`;
}

function customer(applicationId: string, euid: string): string {
  return `${app(applicationId)}/end-users/${encodeURIComponent(euid)}`;
}

function orNull<T>(path: string): Promise<T | null> {
  return apiGet<T>(path).catch(unlessBusy(() => null));
}

const SEARCH_LIMIT = 20;

/**
 * Customers matching `search`: an email fragment, or exactly a customer id, a
 * device id, a subscription id or a linked sign-in account id.
 */
export function searchCustomers(applicationId: string, search: string): Promise<Page<CustomerRow> | null> {
  const query = new URLSearchParams({ search, limit: String(SEARCH_LIMIT) });
  return orNull<Page<CustomerRow>>(`${app(applicationId)}/end-users?${query.toString()}`);
}

export function openCases(applicationId: string): Promise<Page<SupportCaseDto> | null> {
  return orNull<Page<SupportCaseDto>>(`${app(applicationId)}/support-cases?status=open&limit=20`);
}

/** The customer, or the API's 404 as `notFound()` when they are not in this Application. */
export function getCustomer(applicationId: string, euid: string): Promise<CustomerDetail> {
  return apiGet<CustomerDetail>(customer(applicationId, euid), { interruptOnAccessError: true });
}

export function getSessions(applicationId: string, euid: string): Promise<Page<SessionRow> | null> {
  return orNull<Page<SessionRow>>(`${customer(applicationId, euid)}/sessions?limit=50`);
}

export function getDevices(applicationId: string, euid: string): Promise<Page<DeviceRow> | null> {
  return orNull<Page<DeviceRow>>(`${customer(applicationId, euid)}/devices?limit=50`);
}

export function getSupport(applicationId: string, euid: string): Promise<SupportRead | null> {
  return orNull<SupportRead>(`${customer(applicationId, euid)}/support`);
}

export function getCapabilities(applicationId: string): Promise<SupportCapabilityDto[] | null> {
  return orNull<SupportCapabilityDto[]>(`${app(applicationId)}/support-capabilities`);
}

export function getBilling(applicationId: string, euid: string): Promise<BillingRead | null> {
  return orNull<BillingRead>(`${customer(applicationId, euid)}/billing`);
}

export function getCredits(applicationId: string, euid: string): Promise<CreditsRead | null> {
  return orNull<CreditsRead>(`${customer(applicationId, euid)}/credits`);
}

/** The customer's licences, each with the machines holding its seats. */
export async function getLicences(
  applicationId: string,
  euid: string,
): Promise<Array<LicenseRow & { activations: ActivationRow[] | null }> | null> {
  const query = new URLSearchParams({ endUserId: euid, limit: '20' });
  const licences = await orNull<Page<LicenseRow>>(`${app(applicationId)}/licenses?${query.toString()}`);
  if (licences === null) return null;
  return Promise.all(
    licences.items.map(async (licence) => {
      const page = await orNull<Page<ActivationRow>>(
        `${app(applicationId)}/licenses/${encodeURIComponent(licence.id)}/activations?limit=50`,
      );
      return { ...licence, activations: page?.items ?? null };
    }),
  );
}
