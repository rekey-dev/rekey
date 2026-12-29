/** The version-wide forms and the checks shown before a version is published. */

import { describe, expect, it } from 'vitest';
import type { ReleaseRow } from '@/lib/release-form';
import { nextPatchVersion, publishGaps, publishPlan, readRollout, readVersionAdvanced, readVersionNotes, rolloutChoices, takesNewFiles, versionHref } from '@/lib/release-versions';

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

type GapFile = Pick<ReleaseRow, 'platform' | 'format' | 'signature' | 'upload' | 'signatureCheck'>;
const file = (over: Partial<GapFile> = {}): GapFile => ({ platform: 'windows', format: 'exe', signature: null, upload: null, ...over });
const upload = (status: 'PENDING' | 'VERIFIED' | 'FAILED'): ReleaseRow['upload'] => ({ storage: 'MANAGED', status, failure: null, publishWhenVerified: false });

describe('publishing a version', () => {
  it('is held back while a file is being checked or failed its check', () => {
    expect(publishGaps([file({ upload: upload('PENDING') })]).blocking).toHaveLength(1);
    expect(publishGaps([file({ upload: upload('FAILED') })]).blocking).toHaveLength(1);
    expect(publishGaps([file({ upload: upload('VERIFIED') }), file()]).blocking).toEqual([]);
    expect(publishGaps([]).blocking).toEqual(['Add a file first.']);
  });

  it('is held back while a file has no signature that verifies against the signing key', () => {
    const check = (status: 'verified' | 'invalid' | 'unsigned') => ({ status, reason: '' });
    expect(publishGaps([file({ upload: upload('VERIFIED'), signatureCheck: check('invalid') })]).blocking[0]).toContain('signing key');
    expect(publishGaps([file({ upload: upload('VERIFIED'), signatureCheck: check('unsigned') })]).blocking).toHaveLength(1);
    expect(publishGaps([file({ upload: upload('VERIFIED'), signatureCheck: check('verified') })]).blocking).toEqual([]);
    expect(publishGaps([file({ upload: upload('PENDING'), signatureCheck: check('unsigned') })]).blocking).toHaveLength(1);
  });

  it('lets a hosted file signed with the signing key through, since Rekey never reads it', () => {
    const unverifiable = { status: 'unverifiable' as const, reason: '' };
    expect(publishGaps([file({ upload: null, signatureCheck: unverifiable })]).blocking).toEqual([]);
    expect(publishGaps([file({ upload: upload('VERIFIED'), signatureCheck: unverifiable })]).blocking).toHaveLength(1);
  });

  it('warns of a Mac .dmg without the .zip electron-updater installs from', () => {
    expect(publishGaps([file({ platform: 'mac', format: 'dmg' })]).warnings[0]).toContain('no .zip');
    expect(publishGaps([file({ platform: 'mac', format: 'dmg' }), file({ platform: 'mac', format: 'zip' })]).warnings).toEqual([]);
  });

  it('warns when only some files are signed', () => {
    expect(publishGaps([file({ signature: 'sig' }), file()]).warnings[0]).toContain('Some files have a signature');
    expect(publishGaps([file({ signature: 'sig' }), file({ signature: 'sig' })]).warnings).toEqual([]);
  });

  it('reads the chosen share, and refuses a missing or bad one rather than sending to everyone', () => {
    expect(readRollout(form({ rolloutPercentage: '25' }))).toBe(25);
    expect(readRollout(form({ rolloutPercentage: '100' }))).toBe(100);
    expect(readRollout(form({}))).toBeNull();
    expect(readRollout(form({ rolloutPercentage: '' }))).toBeNull();
    expect(readRollout(form({ rolloutPercentage: '0' }))).toBeNull();
    expect(readRollout(form({ rolloutPercentage: 'lots' }))).toBeNull();
    expect(rolloutChoices(100)).toEqual([100, 50, 25, 10]);
    expect(rolloutChoices(5)).toEqual([100, 50, 25, 10, 5]);
  });
});

describe('what a publish moves', () => {
  const row = (id: string, platform: ReleaseRow['platform'], status: ReleaseRow['status']) => ({ id, platform, status }) as ReleaseRow;
  const files = [row('d', 'windows', 'DRAFT'), row('w', 'mac', 'WITHDRAWN'), row('p', 'linux', 'PUBLISHED')];

  it('leaves withdrawn files out unless asked to bring them back', () => {
    const drafts = publishPlan(files, false);
    expect(drafts.included.map((f) => f.id)).toEqual(['d']);
    expect(drafts.withdrawn.map((f) => f.id)).toEqual(['w']);
    expect(drafts.missingPlatforms).toEqual(['Mac', 'Android']);
    const again = publishPlan(files, true);
    expect(again.included.map((f) => f.id)).toEqual(['d', 'w']);
    expect(again.withdrawn).toEqual([]);
    expect(again.missingPlatforms).toEqual(['Android']);
  });

  it('takes new files until one file is published', () => {
    expect(takesNewFiles(null)).toBe(true);
    expect(takesNewFiles({ files: [row('d', 'windows', 'DRAFT'), row('w', 'mac', 'WITHDRAWN')] })).toBe(true);
    expect(takesNewFiles({ files: [row('w', 'mac', 'WITHDRAWN')] })).toBe(true);
    expect(takesNewFiles({ files })).toBe(false);
  });

  it('starts the next version by raising the last number', () => {
    expect(nextPatchVersion('1.4.0')).toBe('1.4.1');
    expect(nextPatchVersion('1.4.9')).toBe('1.4.10');
    expect(nextPatchVersion('1.5.0-beta.1')).toBe('1.5.0-beta.2');
  });
});

describe('the version-wide forms', () => {
  it('sends the date only when it changed, and clears emptied notes', () => {
    expect(readVersionNotes(form({ notes: '', releaseDate: '2026-12-01' }), '2026-12-01T14:30:00.000Z')).toEqual({ ok: true, body: { notes: null } });
    expect(readVersionNotes(form({ notes: 'Fixes', releaseDate: '2026-12-05' }), '2026-12-01T14:30:00.000Z')).toEqual({
      ok: true,
      body: { notes: 'Fixes', releaseDate: '2026-12-05T00:00:00.000Z' },
    });
  });

  it('refuses a required-update version above the version itself', () => {
    expect(readVersionAdvanced(form({ minimumVersion: 'v1.3.0', entitlementKey: '' }), '1.4.0')).toEqual({
      ok: true,
      body: { minimumVersion: '1.3.0', entitlementKey: null },
    });
    expect(readVersionAdvanced(form({ minimumVersion: '1.4.1' }), '1.4.0')).toEqual({ ok: false, code: 'minimumVersion' });
    expect(readVersionAdvanced(form({ minimumVersion: '1.10' }), '1.4.0')).toEqual({ ok: false, code: 'minimumVersion' });
    expect(readVersionAdvanced(form({ minimumVersion: '1.9.0' }), '1.10.0').ok).toBe(true);
  });

  it('links to a version page that keeps a test build on its channel', () => {
    expect(versionHref('app_1', '1.5.0-beta.1', 'beta')).toBe('/applications/app_1/releases/v/1.5.0-beta.1?channel=beta');
  });
});
