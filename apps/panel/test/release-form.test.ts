/**
 * The release forms: what a hosted file needs and defaults, the bucket host
 * cut out of a pasted URL, and the installer picker that reads a file without
 * sending it.
 */

import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  formatFileSize,
  manifestAddresses,
  plainValidationMessage,
  readHostedFile,
  readStorage,
  readVersionTarget,
} from '@/lib/release-form';
import { Sha512, sha512Base64 } from '@/lib/sha512';
import { InstallerPicker } from '../src/app/(authed)/applications/[id]/releases/v/[version]/HostedFileForm';
import { ReleaseStorageForm } from '../src/app/(authed)/applications/[id]/releases/ReleaseStorageForm';

const SHA = `${'a'.repeat(86)}==`;

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

const firstRelease = { version: '1.4.0', system: 'mac/universal', artifactUrl: 'https://cdn.example.com/App-1.4.0.dmg', sha512: SHA, size: '1024' };

describe('a hosted file', () => {
  it('needs only version, platform and file, and defaults the channel', () => {
    expect(readHostedFile(form(firstRelease))).toEqual({
      ok: true,
      body: { version: '1.4.0', channel: 'latest', platform: 'mac', arch: 'universal', artifactUrl: firstRelease.artifactUrl, sha512: SHA, size: 1024 },
    });
  });

  it('accepts a version typed with a leading v', () => {
    expect(readVersionTarget('v1.4.0', '')).toEqual({ ok: true, body: { version: '1.4.0', channel: 'latest' } });
  });

  it('refuses a test build on the channel everyone is on', () => {
    expect(readVersionTarget('1.5.0-beta.1', 'latest')).toEqual({ ok: false, code: 'prerelease' });
    expect(readVersionTarget('1.4.0+7', '')).toEqual({ ok: false, code: 'version' });
    expect(readVersionTarget('1.5.0-beta.1', 'beta').ok).toBe(true);
    expect(readVersionTarget('1.5.0', 'Beta 2')).toEqual({ ok: false, code: 'channel' });
  });

  it('writes a + in the file path the way the API reads it', () => {
    const read = readHostedFile(form({ ...firstRelease, artifactUrl: 'https://cdn.example.com/App+1.4.0.dmg' }));
    expect(read.ok && read.body.artifactUrl).toBe('https://cdn.example.com/App%2B1.4.0.dmg');
  });

  it('asks for the file when no checksum was filled in', () => {
    expect(readHostedFile(form({ ...firstRelease, sha512: '' }))).toEqual({ ok: false, code: 'sha512' });
  });

  it('sends the installer type and the version notes only when they are set', () => {
    const read = readHostedFile(form({ ...firstRelease, system: 'android/arm64', format: 'apk', notes: 'Faster sync.' }));
    expect(read.ok && read.body).toMatchObject({ platform: 'android', arch: 'arm64', format: 'apk', notes: 'Faster sync.' });
    expect(readHostedFile(form({ ...firstRelease, format: 'installer' }))).toEqual({ ok: false, code: 'format' });
  });
});

describe('the public manifest addresses', () => {
  const row = (over: Record<string, unknown>) =>
    ({ channel: 'latest', platform: 'windows', status: 'PUBLISHED', entitlementKey: null, ...over }) as unknown as Parameters<typeof manifestAddresses>[2][number];

  it('lists each channel and system once, and only where a published release is open to everyone', () => {
    const addresses = manifestAddresses('https://api.example.com', 'app_1', [
      row({}),
      row({}),
      row({ channel: 'beta', platform: 'android' }),
      row({ platform: 'mac', status: 'DRAFT' }),
      row({ platform: 'linux', status: 'WITHDRAWN' }),
      row({ channel: 'pro', entitlementKey: 'pro' }),
    ]);
    expect(addresses).toEqual([
      {
        channel: 'latest',
        platform: 'windows',
        manifest: 'https://api.example.com/api/v1/releases/manifest/app_1/latest/windows/latest.yml',
        changelog: 'https://api.example.com/api/v1/releases/manifest/app_1/latest/windows/changelog.yml',
      },
      {
        channel: 'beta',
        platform: 'android',
        manifest: 'https://api.example.com/api/v1/releases/manifest/app_1/beta/android/latest.yml',
        changelog: 'https://api.example.com/api/v1/releases/manifest/app_1/beta/android/changelog.yml',
      },
    ]);
  });
});

describe('file sizes', () => {
  it('labels sizes in the binary units it counts in', () => {
    expect(formatFileSize(10 * 1024 ** 3)).toBe('10.0 GiB');
    expect(formatFileSize(1536)).toBe('1.5 KiB');
  });
});

describe('download storage', () => {
  it('takes the host out of a pasted address', () => {
    const read = readStorage(form({ host: 'https://My-Bucket.s3.eu-west-1.amazonaws.com/releases/', region: 'eu-west-1', accessKeyId: 'AK', secretAccessKey: 'SK' }));
    expect(read.ok && read.body.host).toBe('my-bucket.s3.eu-west-1.amazonaws.com');
  });
});

describe('the installer picker', () => {
  it('has no name, so the file itself is never posted with the form', () => {
    const html = renderToStaticMarkup(createElement(InstallerPicker, { onRead: () => undefined }));
    expect(html).toContain('type="file"');
    expect(html).not.toMatch(/<input[^>]*type="file"[^>]*name=|<input[^>]*name=[^>]*type="file"/);
  });

  it('computes the check electron-builder writes', async () => {
    const bytes = new TextEncoder().encode('installer bytes');
    expect(await sha512Base64(new Blob([bytes]))).toBe(createHash('sha512').update(bytes).digest('base64'));
  });

  it('computes the same check a slice at a time, at every padding edge and across slices', () => {
    const bytes = new Uint8Array(3 * 1024 * 1024 + 129);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 2654435761) >>> 24;
    for (const length of [0, 1, 111, 112, 127, 128, 129, 1000, bytes.length]) {
      const part = bytes.subarray(0, length);
      const hash = new Sha512();
      for (let at = 0; at < length; at += 1_000_003) hash.update(part.subarray(at, at + 1_000_003));
      expect(Buffer.from(hash.digest()).toString('base64')).toBe(createHash('sha512').update(part).digest('base64'));
    }
  });

  it('stops when asked, without finishing the file', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sha512Base64(new Blob([new Uint8Array(10)]), { signal: controller.signal })).rejects.toThrow();
  });
});

describe('the storage form', () => {
  it('never writes a secret back into the page, even after a refused save', () => {
    const html = renderToStaticMarkup(
      createElement(ReleaseStorageForm, { action: () => undefined, stored: { host: 'b.example.com', region: 'auto' }, error: 'secretAccessKey' }),
    );
    expect(html).toMatch(/name="host"[^>]*value="b.example.com"|value="b.example.com"[^>]*name="host"/);
    expect(html).not.toMatch(/<input[^>]*name="(secretAccessKey|accessKeyId)"[^>]*value=|<input[^>]*value=[^>]*name="(secretAccessKey|accessKeyId)"/);
  });
});

describe('API validation messages', () => {
  it('name the field as the form does', () => {
    expect(plainValidationMessage('artifactUrl: Must be an https URL to a file.')).toBe('Download address: Must be an https URL to a file.');
  });
});
