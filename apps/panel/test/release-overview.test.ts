/** How the panel words the release overview: storage used, the public manifest copies, and who a version is for. */

import { describe, expect, it } from 'vitest';
import { PLATFORM_LABEL } from '@/lib/release-form';
import {
  mirroredAddresses,
  newestLabel,
  overviewFailure,
  readStorageLimit,
  storageLimitGib,
  storageNotice,
  storageState,
  storageUsage,
  type ReleaseOverview,
} from '@/lib/release-overview';

/** Managed storage with room: 10.0 KiB for the product, no limit on the workspace. */
function storage(over: Partial<ReleaseOverview['storage']> = {}): ReleaseOverview['storage'] {
  return {
    uploads: 'MANAGED',
    uploadProven: true,
    usedBytes: 0,
    maxApplicationBytes: 10240,
    maxFileBytes: 2048,
    applicationLimitBytes: 10240,
    applicationLimitSource: 'DEPLOYMENT',
    ownLimitBytes: null,
    workspaceLimitBytes: null,
    workspaceRemainingBytes: null,
    remainingBytes: 10240,
    binding: 'APPLICATION',
    ...over,
  };
}

const NO_MANAGED_STORAGE = { maxApplicationBytes: null, applicationLimitBytes: null, applicationLimitSource: null, remainingBytes: null, binding: null };

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

describe('release overview wording', () => {
  it('tells a product this person may not read from one whose overview failed to load', () => {
    expect(overviewFailure({ statusCode: 403 })).toBe('denied');
    expect(overviewFailure({ statusCode: 404 })).toBe('denied');
    expect(overviewFailure({ statusCode: 500 })).toBe('failed');
    expect(overviewFailure(new TypeError('fetch failed'))).toBe('failed');
  });

  it('reports managed storage against the limit in force for the product', () => {
    expect(storageUsage(storage({ usedBytes: 1536 }))).toBe('1.5 KiB of 10.0 KiB used');
    expect(storageUsage(storage())).toBe('0 B of 10.0 KiB used');
    // The product's own limit, where an owner set one below the deployment's.
    expect(storageUsage(storage({ usedBytes: 1024, applicationLimitBytes: 4096, applicationLimitSource: 'APPLICATION', ownLimitBytes: 4096 }))).toBe(
      '1.0 KiB of 4.0 KiB used',
    );
  });

  it('still reports what is left in managed storage after the product moved to its own bucket', () => {
    expect(storageUsage(storage({ uploads: 'OWN', uploadProven: false, usedBytes: 2048 }))).toBe('2.0 KiB of 10.0 KiB used');
  });

  it('reports nothing where no managed storage is involved', () => {
    expect(storageUsage(storage({ uploads: 'OWN', uploadProven: false }))).toBeNull();
    expect(storageUsage(storage({ uploads: null, uploadProven: false, ...NO_MANAGED_STORAGE }))).toBeNull();
  });

  it('calls storage full when nothing more fits and nearly full in the last tenth of the limit in the way', () => {
    expect(storageState(storage({ usedBytes: 1024, remainingBytes: 9216 }))).toBe('ok');
    expect(storageState(storage({ usedBytes: 9300, remainingBytes: 940 }))).toBe('near');
    expect(storageState(storage({ usedBytes: 10240, remainingBytes: 0 }))).toBe('full');
    // The workspace runs out first: its limit is the measure, not the product's.
    expect(storageState(storage({ binding: 'WORKSPACE', workspaceLimitBytes: 100_000, workspaceRemainingBytes: 9000, remainingBytes: 9000 }))).toBe('near');
    expect(storageState(storage({ binding: 'WORKSPACE', workspaceLimitBytes: 20_000, workspaceRemainingBytes: 9000, remainingBytes: 9000 }))).toBe('ok');
    // An own bucket, or no storage at all, is not limited here.
    expect(storageState(storage({ uploads: 'OWN', remainingBytes: 0 }))).toBeNull();
    expect(storageState(storage({ uploads: null, ...NO_MANAGED_STORAGE }))).toBeNull();
  });

  it('names the remedy that fits the limit in the way', () => {
    expect(storageNotice(storage({ remainingBytes: 5000 }))).toBeNull();

    const deployment = storageNotice(storage({ usedBytes: 10240, remainingBytes: 0 }))!;
    expect(deployment.tone).toBe('error');
    expect(deployment.text).toContain('set by whoever runs this Rekey deployment');
    expect(deployment.text).not.toContain('raise');

    const own = storageNotice(storage({ applicationLimitBytes: 4096, applicationLimitSource: 'APPLICATION', ownLimitBytes: 4096, usedBytes: 3900, remainingBytes: 196 }))!;
    expect(own.tone).toBe('warning');
    expect(own.text).toContain('196 B of its storage left');
    expect(own.text).toContain("raise this product's limit in Settings, Downloads and updates");

    const workspace = storageNotice(storage({ binding: 'WORKSPACE', workspaceLimitBytes: 5000, workspaceRemainingBytes: 0, remainingBytes: 0 }))!;
    expect(workspace.tone).toBe('error');
    expect(workspace.text).toContain('in any product');
    expect(workspace.text).toContain('get in touch to buy more storage');
    expect(workspace.text).toContain('Nothing already stored is removed');
  });

  it('reads a limit typed in GiB as bytes, and an empty one as no limit', () => {
    expect(readStorageLimit(form({ limitGib: '2.5' }))).toEqual({ ok: true, maxBytes: 2_684_354_560 });
    expect(readStorageLimit(form({ limitGib: '0' }))).toEqual({ ok: true, maxBytes: 0 });
    expect(readStorageLimit(form({ limitGib: '  ' }))).toEqual({ ok: true, maxBytes: null });
    expect(readStorageLimit(form({}))).toEqual({ ok: true, maxBytes: null });
    expect(readStorageLimit(form({ limitGib: '-1' }))).toEqual({ ok: false });
    expect(readStorageLimit(form({ limitGib: 'lots' }))).toEqual({ ok: false });
  });

  it('shows a stored limit so that saving it unchanged stores the same bytes, and refuses a positive limit under a byte', () => {
    for (const bytes of [500_000, 1, 2_684_354_560, 123_456_789]) {
      const shown = storageLimitGib(bytes);
      expect(Number(shown)).toBeGreaterThan(0);
      expect(readStorageLimit(form({ limitGib: shown }))).toEqual({ ok: true, maxBytes: bytes });
    }
    expect(readStorageLimit(form({ limitGib: '0.0000000001' }))).toEqual({ ok: false });
  });

  it('lists the public copies with whether each is out of date', () => {
    expect(
      mirroredAddresses({
        refreshMinutes: 15,
        targets: [
          {
            channel: 'latest',
            platform: 'mac',
            manifestUrl: 'https://updates.example.com/app_1/latest/mac/latest.yml',
            changelogUrl: 'https://updates.example.com/app_1/latest/mac/changelog.yml',
            writtenAt: null,
            outOfDate: true,
            error: 'HTTP 403',
          },
        ],
      }),
    ).toEqual([
      {
        channel: 'latest',
        platform: 'mac',
        manifest: 'https://updates.example.com/app_1/latest/mac/latest.yml',
        changelog: 'https://updates.example.com/app_1/latest/mac/changelog.yml',
        outOfDate: true,
      },
    ]);
  });

  it('names the channel only when it is not the one everyone is on', () => {
    expect(newestLabel({ channel: 'latest', platform: 'mac' }, PLATFORM_LABEL, 'latest')).toBe(PLATFORM_LABEL.mac);
    expect(newestLabel({ channel: 'beta', platform: 'mac' }, PLATFORM_LABEL, 'latest')).toBe(`${PLATFORM_LABEL.mac}, beta channel`);
  });
});
