/**
 * The home page of a customer who holds a licence for a product that ships
 * installers leads with the download for their computer, their licence and
 * its machines. Everyone else sees home as before.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EndUserLicenseActivationDto, EndUserLicenseDto } from '@rekey.dev/shared-types';
import { downloadLabel, type AccountDownload } from '@/lib/account-downloads';

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

const item = (platform: AccountDownload['platform'], arch: string, fileName: string): AccountDownload => ({
  platform,
  arch,
  format: fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase(),
  version: '1.2.0',
  fileName,
  size: 52_428_800,
  releaseDate: '2026-12-01T00:00:00.000Z',
  downloadToken: `tok-${platform}-${arch}`,
});
const DOWNLOADS = [
  item('windows', 'x64', 'App Setup 1.2.0.exe'),
  item('mac', 'universal', 'App-1.2.0.dmg'),
  item('linux', 'x64', 'App-1.2.0.AppImage'),
  item('linux', 'arm64', 'App-1.2.0-arm64.AppImage'),
];
const LICENSE = {
  id: 'lic_1',
  keyPrefix: 'RK-AB12',
  status: 'ACTIVE',
  kind: 'SEATS',
  seatsAllowed: 3,
  expiresAt: null,
  organizationId: null,
  planId: null,
  createdAt: '2026-11-01T00:00:00.000Z',
} as unknown as EndUserLicenseDto;
const MACHINE = {
  id: 'act_1',
  label: 'Studio PC',
  fingerprintHint: 'ab12c3…',
  status: 'ACTIVE',
  firstSeenAt: '2026-11-02T00:00:00.000Z',
  lastSeenAt: '2026-12-02T00:00:00.000Z',
} as EndUserLicenseActivationDto;

const state: { downloads: AccountDownload[]; licenses: EndUserLicenseDto[]; ua: string } = {
  downloads: DOWNLOADS,
  licenses: [LICENSE],
  ua: WINDOWS_UA,
};

const client = {
  getSubscription: vi.fn(async () => null),
  listSubscriptions: vi.fn(async () => ({ items: [] })),
  getPlans: vi.fn(async () => ({ items: [] })),
  listPayments: vi.fn(async () => ({ items: [] })),
};

vi.mock('@/lib/session', () => ({ getPortalUser: async () => ({ accessToken: 'at', user: {} }), portalClientFor: async () => client }));
vi.mock('@/lib/config', () => ({
  getPortalConfig: async () => ({ name: 'Acme', billingSubject: 'user', billingEnabled: true, branding: {}, auth: { devices: false } }),
  supportLink: () => undefined,
}));
vi.mock('@/lib/actions', () => ({ cancelSubscriptionAction: async () => undefined, resumeSubscriptionAction: async () => '/' }));
vi.mock('@/lib/license-actions', () => ({ removeLicenseMachineAction: async () => undefined }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'accept-language': 'en-US', 'user-agent': state.ua }),
}));
vi.mock('@/lib/two-factor', () => ({ redirectWhileTwoFactorOutstanding: async () => undefined }));
vi.mock('@/lib/profile-completion', () => ({ redirectWhileProfileOutstanding: async () => undefined }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock('@/lib/account-usage', () => ({
  entitlements: async () => null,
  usageRemaining: async () => null,
  recentCredits: async () => null,
  trialEligibility: async () => new Map(),
  licenses: async () => state.licenses,
}));
vi.mock('@/lib/account-downloads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/account-downloads')>()),
  accountDownloads: async () => state.downloads,
}));
vi.mock('@/lib/license-machines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/license-machines')>()),
  machinesOfLiveLicenses: async (_c: unknown, _t: string, live: EndUserLicenseDto[]) => ({
    machines: new Map(live.map((l) => [l.id, [MACHINE]])),
    canRemove: () => true,
  }),
}));

const { default: DashboardPage } = await import('@/app/(portal)/[slug]/(overview)/page');
const { visitorPlatform } = await import('@/lib/account-downloads');

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  return renderToStaticMarkup(
    await DashboardPage({ params: Promise.resolve({ slug: 'acme' }), searchParams: Promise.resolve(searchParams) }),
  );
}

/** The markup before the `<details>` of other systems: what leads the card. */
const leading = (html: string): string => html.slice(html.indexOf('Download Acme'), html.indexOf('<details'));

describe('desktop home', () => {
  beforeEach(() => {
    state.downloads = DOWNLOADS;
    state.licenses = [LICENSE];
    state.ua = WINDOWS_UA;
  });

  it('leads with the Windows installer, then the licence and its machines, then billing', async () => {
    const html = await render();
    expect(html.indexOf('Download Acme')).toBeLessThan(html.indexOf('>Your licence<'));
    expect(html.indexOf('>Your licence<')).toBeLessThan(html.indexOf('>Subscription<'));
    expect(leading(html)).toContain('href="/acme/download/tok-windows-x64/App%20Setup%201.2.0.exe"');
    expect(leading(html)).toContain('Download for Windows');
    expect(leading(html)).not.toContain('macOS');
    expect(html).toContain('Other systems: macOS, Linux');
    expect(html).toContain('Download for Linux (arm64)');
    expect(html).toContain('RK-AB12');
    expect(html).toContain('Studio PC');
    expect(html).toContain('1 of 3 computers in use');
    expect(html).not.toContain('View licenses');
  });

  it('picks the installer from the visitor computer', async () => {
    state.ua = MAC_UA;
    expect(leading(await render())).toContain('Download for macOS');
    state.ua = LINUX_UA;
    const linux = leading(await render());
    expect(linux).toContain('Download for Linux (x64)');
    expect(linux).toContain('Download for Linux (arm64)');
  });

  it('lists every system openly when the visitor is on a phone', async () => {
    state.ua = ANDROID_UA;
    const html = await render();
    expect(html).not.toContain('<details');
    expect(html).toContain('Choose the installer');
    expect(html).toContain('Download for Windows');
  });

  it('keeps home as it was without an installer, or without a live licence', async () => {
    state.downloads = [];
    expect(await render()).not.toContain('Download Acme');
    state.downloads = DOWNLOADS;
    state.licenses = [{ ...LICENSE, status: 'REVOKED' } as EndUserLicenseDto];
    expect(await render()).not.toContain('Download Acme');
  });

  it('says so when a download link could not be followed', async () => {
    expect(await render({ error: 'download_unavailable' })).toContain('That download link has expired');
    expect(await render({ done: 'machine_removed' })).toContain('its seat is free for another');
  });
});

describe('visitorPlatform', () => {
  it('tells apart installers that share a system by architecture, by kind, or by both', () => {
    const msi = item('windows', 'x64', 'App-1.2.0.msi');
    const zip = item('windows', 'x64', 'App-1.2.0.zip');
    const arm = item('windows', 'arm64', 'App-1.2.0-arm64.msi');
    const apk = item('android', 'arm64', 'app-release.apk');
    expect(downloadLabel(msi, [msi])).toBe('Download for Windows');
    expect([msi, zip].map((i) => downloadLabel(i, [msi, zip]))).toEqual(['Download for Windows (msi)', 'Download for Windows (zip)']);
    expect([msi, arm].map((i) => downloadLabel(i, [msi, arm]))).toEqual(['Download for Windows (x64)', 'Download for Windows (arm64)']);
    expect([msi, zip, arm].map((i) => downloadLabel(i, [msi, zip, arm]))).toEqual([
      'Download for Windows (x64, msi)',
      'Download for Windows (x64, zip)',
      'Download for Windows (arm64)',
    ]);
    expect(downloadLabel(apk, [apk])).toBe('Download for Android');
  });

  it('reads the desktop system, and nothing for a phone', () => {
    expect(visitorPlatform(WINDOWS_UA)).toBe('windows');
    expect(visitorPlatform(MAC_UA)).toBe('mac');
    expect(visitorPlatform(LINUX_UA)).toBe('linux');
    expect(visitorPlatform(ANDROID_UA)).toBeNull();
    expect(visitorPlatform(null)).toBeNull();
  });
});
