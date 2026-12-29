// @vitest-environment jsdom
/**
 * Adding files to a version by dropping them: each installer's platform is
 * guessed from its name, it is hashed in the browser, sent straight to the
 * address the API issued, then added as a draft with any signature dropped
 * beside it.
 */

import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateReleaseBody } from '@/lib/release-form';
import type { UploadCheck } from '@/lib/release-upload-check';
import { AddFiles, type StartedUpload, type UploadRequest } from '../src/app/(authed)/applications/[id]/releases/v/[version]/AddFiles';

const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let container: HTMLDivElement;
let root: Root;
/** The storage gives the browser nothing: a blocked address and a lost connection look the same. */
let noAnswer = false;
let sent: Array<{ method: string; url: string; body: unknown }>;

/** Stands in for the storage: records the request and answers 200. */
class StorageRequest {
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  private request = { method: '', url: '', body: null as unknown };
  open(method: string, url: string): void {
    this.request = { method, url, body: null };
  }
  setRequestHeader(): void {}
  abort(): void {
    this.onabort?.();
  }
  send(body: unknown): void {
    this.request.body = body;
    sent.push(this.request);
    queueMicrotask(() => {
      if (noAnswer) return this.onerror?.();
      this.status = 200;
      this.onload?.();
    });
  }
}

beforeEach(() => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  sent = [];
  noAnswer = false;
  vi.stubGlobal('XMLHttpRequest', StorageRequest);
  // The files table measures itself to show its scroll shadow; jsdom has no ResizeObserver.
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
});

const BYTES = 'installer bytes';
const SHA512 = createHash('sha512').update(BYTES).digest('base64');
const ISSUED: StartedUpload = { ok: true, uploadId: 'up_1', url: 'https://storage.example.com/up_1?X-Amz-Signature=abc', headers: {} };
const SIGNATURE = 'untrusted comment: signature from minisign\nRWQf6LRCGA9i5\n';

/** jsdom's File cannot be read, so the methods the page uses are supplied. */
function file(name: string, text = BYTES): File {
  const f = new File([text], name);
  Object.defineProperty(f, 'arrayBuffer', { value: async () => new TextEncoder().encode(text).buffer });
  Object.defineProperty(f, 'text', { value: async () => text });
  return f;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

async function drop(...files: File[]): Promise<void> {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
}

async function upload(): Promise<void> {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Upload'))!;
  act(() => button.click());
  await settle();
}

function render(over: Partial<Parameters<typeof AddFiles>[0]> = {}) {
  const calls = {
    start: vi.fn(async (_: UploadRequest): Promise<StartedUpload> => ISSUED),
    add: vi.fn(async (_: CreateReleaseBody) => ({ ok: true as const })),
    attach: vi.fn(async (_id: string, _signature: string) => ({ ok: true as const })),
    explainNoAnswer: vi.fn(async (): Promise<UploadCheck | null> => null),
  };
  act(() =>
    root.render(
      createElement(AddFiles, {
        target: { version: '1.4.0', channel: 'latest' },
        notes: 'Faster sync.',
        uploads: { maxFileBytes: 1000 },
        existing: [],
        setupHref: '/applications/app_1/release-setup',
        ...calls,
        ...over,
      }),
    ),
  );
  return calls;
}

describe('adding files to a version', () => {
  it('asks the storage why an upload got no answer, and shows the rule only for a bucket the operator owns', async () => {
    noAnswer = true;
    const answers: Array<[UploadCheck | null | 'offline', string, boolean]> = [
      [{ storage: 'OWN', uploadCors: 'refused', bucketStatus: 403 }, 'Add the rule below', true],
      [{ storage: 'MANAGED', uploadCors: 'refused', bucketStatus: 403 }, 'Whoever runs the deployment', false],
      [{ storage: 'OWN', uploadCors: 'allowed', bucketStatus: null }, 'connection to the storage was lost', false],
      [{ storage: 'OWN', uploadCors: 'set', bucketStatus: null }, 'Rekey added it', false],
      [{ storage: 'OWN', uploadCors: 'allowed', bucketStatus: null, panelOrigin: 'https://panel.example.com' }, 'accepts uploads from https://panel.example.com', true],
      [null, 'gave no answer', false],
      ['offline', 'gave no answer', false],
    ];
    for (const [answer, text, rule] of answers) {
      act(() => root.unmount());
      root = createRoot(container);
      render({
        explainNoAnswer: async () => {
          if (answer === 'offline') throw new TypeError('Failed to fetch');
          return answer;
        },
      });
      await drop(file('MyApp-1.4.0-arm64.dmg'));
      await upload();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(text);
      expect(container.textContent?.includes('The CORS rule your bucket needs'), text).toBe(rule);
    }
  });

  it('uploads an installer as the platform its name says, with the signature dropped beside it', async () => {
    const calls = render();
    const installer = file('MyApp-1.4.0-arm64.dmg');
    await drop(installer, file('MyApp-1.4.0-arm64.dmg.sig', SIGNATURE));
    expect(container.querySelector<HTMLSelectElement>('select')!.value).toBe('mac/arm64');
    await upload();

    expect(calls.start).toHaveBeenCalledWith({
      fileName: 'MyApp-1.4.0-arm64.dmg',
      size: BYTES.length,
      sha512: SHA512,
      version: '1.4.0',
      platform: 'mac',
      arch: 'arm64',
      channel: 'latest',
      format: 'dmg',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'PUT', url: ISSUED.ok && ISSUED.url });
    expect(sent[0]!.body).toBe(installer);
    expect(calls.add).toHaveBeenCalledWith({
      version: '1.4.0',
      channel: 'latest',
      platform: 'mac',
      arch: 'arm64',
      format: 'dmg',
      uploadId: 'up_1',
      notes: 'Faster sync.',
      signature: SIGNATURE.trim(),
    });
    expect(container.textContent).toContain('Added');

    render({ ...calls, existing: [{ id: 'rel_1', fileName: 'MyApp-1.4.0-arm64.dmg' }] });
    await settle();
    expect(container.textContent).not.toContain('MyApp-1.4.0-arm64.dmg');
  });

  it('retries a failed upload from its row', async () => {
    const start = vi.fn(async (): Promise<StartedUpload> => ({ ok: false, message: 'Try later.' }));
    render({ start });
    await drop(file('App.AppImage'));
    await upload();
    start.mockResolvedValueOnce(ISSUED);
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!;
    act(() => retry.click());
    await settle();
    expect(start).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
  });

  it('uploads as the platform chosen when the guess is corrected', async () => {
    const calls = render();
    await drop(file('MyApp Setup 1.4.0.exe'));
    const select = container.querySelector<HTMLSelectElement>('select')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'windows/arm64');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await upload();
    expect(calls.start.mock.calls[0]![0]).toMatchObject({ platform: 'windows', arch: 'arm64', format: 'exe' });
  });

  it('shows a refusal on the file and adds nothing', async () => {
    const calls = render({ start: vi.fn(async () => ({ ok: false as const, message: 'This product has no room for this file.' })) });
    await drop(file('App.AppImage'), file('Huge.exe', 'x'.repeat(2000)));
    await upload();
    expect(container.textContent).toContain('This product has no room for this file.');
    expect(container.textContent).toContain('The largest upload is');
    expect(sent).toEqual([]);
    expect(calls.add).not.toHaveBeenCalled();
  });

  it('attaches a signature dropped on its own to the file of that name, and lists one that matches nothing', async () => {
    const calls = render({ existing: [{ id: 'rel_1', fileName: 'App-1.4.0.AppImage' }] });
    await drop(file('App-1.4.0.AppImage.sig', SIGNATURE), file('Other.exe.asc', SIGNATURE), file('latest.yml'));
    expect(container.textContent).toContain('No file named Other.exe in this version');
    expect(container.textContent).toContain('Not an installer');
    await upload();
    expect(calls.attach).toHaveBeenCalledWith('rel_1', SIGNATURE.trim());
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('matches a name with spaces to the name the API stores it under', async () => {
    const calls = render();
    await drop(file('MyApp Setup 1.4.0.exe'));
    await upload();
    expect(container.textContent).toContain('Added');

    const existing = [{ id: 'rel_1', fileName: 'MyApp-Setup-1.4.0.exe' }];
    render({ ...calls, existing });
    await settle();
    expect(container.textContent).not.toContain('MyApp Setup 1.4.0.exe');

    await drop(file('MyApp Setup 1.4.0.exe.sig', SIGNATURE));
    expect(container.textContent).not.toContain('No file named');
    await upload();
    expect(calls.attach).toHaveBeenCalledWith('rel_1', SIGNATURE.trim());
  });

  it('queues files dropped during an upload, and locks the rows being uploaded', async () => {
    let issue: (value: StartedUpload) => void = () => undefined;
    const start = vi.fn(() => new Promise<StartedUpload>((resolve) => (issue = resolve)));
    render({ start });
    await drop(file('App.AppImage'));
    await upload();
    expect(container.querySelector<HTMLSelectElement>('select')).toBeNull();

    await drop(file('MyApp-1.4.0-arm64.dmg'));
    expect(container.textContent).toContain('MyApp-1.4.0-arm64.dmg');
    expect(container.textContent).toContain('wait until this upload finishes');
    const queued = container.querySelector<HTMLSelectElement>('select')!;
    expect(queued.disabled).toBe(true);

    issue(ISSUED);
    await settle();
    expect(container.querySelector<HTMLSelectElement>('select')!.disabled).toBe(false);
    await upload();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('takes no files where there is nowhere to upload to, and points to Setup', () => {
    render({ uploads: null });
    expect(container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);
    expect(container.textContent).toContain('Uploads need storage.');
    expect(container.querySelector('a')!.getAttribute('href')).toBe('/applications/app_1/release-setup');
  });
});
