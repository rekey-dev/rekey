/** `rekey releases …`, through the compiled binary against the stub server and a stand-in bucket. */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OPERATOR_TOKEN, paged, runCli, startStubServer, type StubServer } from './helpers.js';

const APP = '/api/v1/tenant/applications/app_1';
const BYTES = 'installer bytes '.repeat(5000);
const SHA512 = createHash('sha512').update(BYTES).digest('base64');

const release = (over: Record<string, unknown> = {}) => ({
  id: 'rel_1',
  version: '1.4.0',
  channel: 'latest',
  platform: 'windows',
  arch: 'x64',
  format: 'exe',
  status: 'DRAFT',
  size: BYTES.length,
  rolloutPercentage: 100,
  artifactUrl: 'https://storage.example.com/installers/app_1/files/up_1/App-Setup-1.4.0.exe',
  upload: { storage: 'MANAGED', status: 'PENDING', failure: null, publishWhenVerified: true },
  ...over,
});

describe('rekey releases', () => {
  let stub: StubServer;
  let bucket: Server;
  let bucketUrl: string;
  let bucketStatus = 200;
  const received: Array<{ method: string | undefined; url: string | undefined; headers: Record<string, unknown>; body: string }> = [];
  let dir: string;
  let file: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    stub = await startStubServer();
    env = { REKEY_URL: stub.url, REKEY_OPERATOR_TOKEN: OPERATOR_TOKEN };
    bucket = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.statusCode = bucketStatus;
        res.end(bucketStatus === 200 ? '' : '<Error><Code>SignatureDoesNotMatch</Code></Error>');
      });
    });
    await new Promise<void>((done) => bucket.listen(0, '127.0.0.1', done));
    const address = bucket.address();
    bucketUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    dir = await mkdtemp(path.join(os.tmpdir(), 'rekey-cli-releases-'));
    file = path.join(dir, 'App Setup 1.4.0.exe');
    await writeFile(file, BYTES);
    await writeFile(path.join(dir, 'notes.md'), 'From a file.');
  });

  afterAll(async () => {
    await stub.close();
    await new Promise((done) => bucket.close(done));
    await rm(dir, { recursive: true });
  });

  function start(status = 200) {
    stub.reset();
    received.length = 0;
    bucketStatus = status;
    stub.ok(`POST ${APP}/release-uploads`, {
      uploadId: 'up_1',
      method: 'PUT',
      url: `${bucketUrl}/installers/app_1/incoming/up_1/App-Setup-1.4.0.exe?X-Amz-Signature=abc`,
      headers: { 'content-type': 'application/octet-stream' },
      expiresAt: '2026-12-13T10:15:00.000Z',
    }, 201);
  }

  const upload = (...more: string[]) =>
    runCli(['releases', 'upload', file, '--app', 'app_1', '--release-version', '1.4.0', '--json', ...more], env);
  const VERIFIED = { storage: 'MANAGED', status: 'VERIFIED', failure: null, publishWhenVerified: false };

  it('upload hashes the file, sends it to the bucket with its length, and registers a draft named from the file', async () => {
    start();
    stub.ok(`POST ${APP}/releases`, release(), 201);
    stub.ok(`GET ${APP}/releases/rel_1`, release({ upload: VERIFIED }));
    const r = await upload('--channel', 'beta', '--notes-file', path.join(dir, 'notes.md'), '--minimum-version', '1.2.0');
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ releases: [{ id: 'rel_1', status: 'DRAFT', upload: { status: 'VERIFIED' } }] });

    expect(stub.requests.map((each) => each.key)).toEqual([`POST ${APP}/release-uploads`, `POST ${APP}/releases`, `GET ${APP}/releases/rel_1`]);
    // The release is named with the upload, so one that already exists is refused before the file is sent.
    expect(stub.requests[0]!.body).toEqual({ fileName: 'App Setup 1.4.0.exe', size: BYTES.length, sha512: SHA512, version: '1.4.0', platform: 'windows', arch: 'x64', format: 'exe', channel: 'beta' });
    expect(stub.requests[1]!.body).toEqual({
      version: '1.4.0',
      platform: 'windows',
      arch: 'x64',
      format: 'exe',
      channel: 'beta',
      uploadId: 'up_1',
      status: 'DRAFT',
      notes: 'From a file.',
      minimumVersion: '1.2.0',
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'PUT', url: '/installers/app_1/incoming/up_1/App-Setup-1.4.0.exe?X-Amz-Signature=abc', body: BYTES });
    expect(received[0]!.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-length': String(BYTES.length) });
    // The operator token belongs to Rekey, never to the bucket.
    expect(received[0]!.headers.authorization).toBeUndefined();
  });

  it('upload --publish attaches the .sig and publishes the whole version only after the check passes', async () => {
    start();
    await writeFile(`${file}.sig`, 'untrusted comment: tauri\r\nRUQ=\r\n');
    stub.ok(`POST ${APP}/releases`, release(), 201);
    stub.ok(`GET ${APP}/releases/rel_1`, release({ upload: VERIFIED }));
    stub.ok(`PATCH ${APP}/release-versions/1.4.0`, { version: '1.4.0', channel: 'latest', status: 'PUBLISHED', rolloutPercentage: 10, files: [release({ status: 'PUBLISHED', upload: VERIFIED, rolloutPercentage: 10 })] });
    const r = await runCli(['releases', 'upload', file, `${file}.sig`, '--app', 'app_1', '--release-version', '1.4.0', '--publish', '--rollout-percentage', '10', '--json'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests[1]!.body).toMatchObject({ status: 'DRAFT', signature: 'untrusted comment: tauri\nRUQ=' });
    expect(stub.requests.map((each) => each.key).at(-1)).toBe(`PATCH ${APP}/release-versions/1.4.0`);
    expect(stub.requests.at(-1)!.body).toEqual({ status: 'PUBLISHED', rolloutPercentage: 10 });
  });

  it('upload refuses a signature without its installer, and a file whose platform the name does not say', async () => {
    stub.reset();
    const orphan = await runCli(['releases', 'upload', file, path.join(dir, 'Other.exe.sig'), '--app', 'app_1', '--release-version', '1.4.0', '--json'], env);
    expect((JSON.parse(orphan.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_FILE_UNREADABLE');
    await writeFile(path.join(dir, 'Other.exe.sig'), 'sig');
    const unmatched = await runCli(['releases', 'upload', file, path.join(dir, 'Other.exe.sig'), '--app', 'app_1', '--release-version', '1.4.0', '--json'], env);
    expect((JSON.parse(unmatched.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_SIGNATURE_UNMATCHED');
    const zip = path.join(dir, 'App-1.4.0.zip');
    await writeFile(zip, BYTES);
    const unknown = await runCli(['releases', 'upload', zip, '--app', 'app_1', '--release-version', '1.4.0', '--json'], env);
    expect((JSON.parse(unknown.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_PLATFORM_UNKNOWN');
    expect(stub.requests).toEqual([]);
  });

  it('upload skips the build-tool files and folders electron-builder writes beside installers', async () => {
    start();
    stub.ok(`POST ${APP}/releases`, release(), 201);
    const dist = await mkdtemp(path.join(os.tmpdir(), 'rekey-cli-dist-'));
    const installer = path.join(dist, 'App Setup 1.4.0.exe');
    await writeFile(installer, BYTES);
    const others = ['latest.yml', 'builder-debug.yml', 'App Setup 1.4.0.exe.blockmap'].map((name) => path.join(dist, name));
    for (const other of others) await writeFile(other, 'x');
    await mkdir(path.join(dist, 'win-unpacked'));
    const r = await runCli(['releases', 'upload', installer, ...others, path.join(dist, 'win-unpacked'), '--app', 'app_1', '--release-version', '1.4.0', '--wait-seconds', '0', '--json'], env);
    await rm(dist, { recursive: true });
    expect(r.code, r.stderr).toBe(0);
    expect(received).toHaveLength(1);
    expect((JSON.parse(r.stdout) as { skipped: string[] }).skipped).toEqual([...others, path.join(dist, 'win-unpacked')]);
  });

  it('upload refuses a signature that is not text before sending any file', async () => {
    start();
    await writeFile(`${file}.sig`, '\u0089PNG\u0000binary');
    const r = await runCli(['releases', 'upload', file, `${file}.sig`, '--app', 'app_1', '--release-version', '1.4.0', '--json'], env);
    expect(r.code).toBe(1);
    expect((JSON.parse(r.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_SIGNATURE_INVALID');
    expect(stub.requests).toEqual([]);
    expect(received).toHaveLength(0);
  });

  it('upload --publish without the releases:publish scope leaves the files staged and says how to publish', async () => {
    start();
    stub.ok(`POST ${APP}/releases`, release(), 201);
    stub.ok(`GET ${APP}/releases/rel_1`, release({ upload: VERIFIED }));
    stub.error(`PATCH ${APP}/release-versions/1.4.0`, 403, { code: 'OPERATOR_SCOPE_INSUFFICIENT', message: 'Needs releases:publish.', fix: 'Add the scope.' });
    const r = await upload('--publish');
    expect(r.code).toBe(1);
    const { error } = JSON.parse(r.stderr) as { error: { code: string; message: string; fix: string } };
    expect(error.code).toBe('CLI_RELEASES_PUBLISH_SCOPE_MISSING');
    expect(error.message).toContain('staged as a draft');
    expect(error.fix).toContain('rekey releases publish 1.4.0 --app app_1');
  });

  it('names the releases:publish scope when a publishing command has no token', async () => {
    stub.reset();
    for (const args of [['publish', '1.4.0'], ['rollout', 'rel_1', '--percentage', '10']]) {
      const r = await runCli(['releases', ...args, '--app', 'app_1', '--json'], { REKEY_URL: stub.url });
      expect((JSON.parse(r.stderr) as { error: { fix: string } }).error.fix).toContain('releases:publish');
    }
  });

  it('upload asks for --platform on its own file when several files are given', async () => {
    stub.reset();
    const zip = path.join(dir, 'App-1.4.0.zip');
    await writeFile(zip, BYTES);
    const r = await runCli(['releases', 'upload', file, zip, '--app', 'app_1', '--release-version', '1.4.0', '--json'], env);
    const { error } = JSON.parse(r.stderr) as { error: { code: string; fix: string } };
    expect(error.code).toBe('CLI_RELEASES_PLATFORM_UNKNOWN');
    expect(error.fix).toMatch(/^Upload that file on its own with --platform/);
  });

  it('upload --wait-seconds 0 does not wait, and publishes nothing', async () => {
    start();
    stub.ok(`POST ${APP}/releases`, release(), 201);
    const r = await upload('--wait-seconds', '0', '--notes', 'Inline.');
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests[1]!.body).toMatchObject({ status: 'DRAFT', notes: 'Inline.' });
    expect(stub.requests).toHaveLength(2);
  });

  it('upload stops when the bucket refuses the file, and registers nothing', async () => {
    start(403);
    const r = await upload();
    expect(r.code).toBe(1);
    const { error } = JSON.parse(r.stderr) as { error: { code: string; message: string } };
    expect(error.code).toBe('CLI_RELEASES_UPLOAD_REFUSED');
    expect(error.message).toContain('HTTP 403');
    expect(error.message).toContain('SignatureDoesNotMatch');
    expect(stub.requests.map((each) => each.key)).toEqual([`POST ${APP}/release-uploads`]);
  });

  it('upload --publish exits non-zero and publishes nothing when a stored file fails its check', async () => {
    start();
    stub.ok(`POST ${APP}/releases`, release(), 201);
    stub.ok(`GET ${APP}/releases/rel_1`, release({ upload: { storage: 'MANAGED', status: 'FAILED', failure: 'The stored file has another SHA-512.', publishWhenVerified: false } }));
    const r = await upload('--publish');
    expect(r.code).toBe(1);
    const { error } = JSON.parse(r.stderr) as { error: { code: string; message: string } };
    expect(error.code).toBe('CLI_RELEASES_FILE_CHECK_FAILED');
    expect(error.message).toContain('another SHA-512');
    expect(stub.requests.some((each) => each.key.startsWith('PATCH'))).toBe(false);
  });

  it('upload passes the API refusal through, and refuses bad input before any request', async () => {
    start();
    stub.error(`POST ${APP}/release-uploads`, 409, { code: 'RELEASE_STORAGE_QUOTA_EXCEEDED', message: 'Over the limit.', fix: 'Delete releases.' });
    const refused = await upload();
    expect(refused.code).toBe(1);
    expect((JSON.parse(refused.stderr) as { error: { code: string } }).error.code).toBe('RELEASE_STORAGE_QUOTA_EXCEEDED');
    expect(received).toHaveLength(0);

    stub.reset();
    const missing = await runCli(['releases', 'upload', path.join(dir, 'absent.exe'), '--app', 'app_1', '--release-version', '1.4.0', '--json'], env);
    expect((JSON.parse(missing.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_FILE_UNREADABLE');
    const platform = await upload('--platform', 'beos');
    expect((JSON.parse(platform.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_PLATFORM_INVALID');
    const both = await upload('--notes', 'a', '--notes-file', path.join(dir, 'notes.md'));
    expect((JSON.parse(both.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_NOTES_TWICE');
    const rollout = await upload('--rollout-percentage', '10');
    expect((JSON.parse(rollout.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_ROLLOUT_WITHOUT_PUBLISH');
    expect(stub.requests).toEqual([]);
  });

  it('publish puts every file of a version live at once', async () => {
    stub.reset();
    stub.ok(`PATCH ${APP}/release-versions/1.4.0?channel=beta`, { version: '1.4.0', channel: 'beta', status: 'PUBLISHED', rolloutPercentage: 100, files: [release({ status: 'PUBLISHED', upload: null })] });
    const r = await runCli(['releases', 'publish', '1.4.0', '--app', 'app_1', '--channel', 'beta'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests[0]!.body).toEqual({ status: 'PUBLISHED' });
    expect(r.stdout).toContain('PUBLISHED');
  });

  it('list prints each release with its status and file state', async () => {
    stub.reset();
    stub.ok(`GET ${APP}/releases?limit=2`, paged([release({ status: 'PUBLISHED', upload: null }), release({ id: 'rel_2', version: '1.5.0' })], 2, 0, 3));
    const r = await runCli(['releases', 'list', '--app', 'app_1', '--limit', '2'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`rel_1  1.4.0  latest  windows/x64  exe  PUBLISHED  ${BYTES.length} bytes  hosted elsewhere`);
    expect(r.stdout).toContain('rel_2  1.5.0  latest  windows/x64  exe  DRAFT');
    expect(r.stdout).toContain('file pending');
    expect(r.stdout).toContain('Showing 2 of 3. Pass --offset 2');
    expect(stub.requests[0]!.auth).toBe(`Bearer ${OPERATOR_TOKEN}`);
  });

  it('withdraw sets the release to WITHDRAWN', async () => {
    stub.reset();
    stub.ok(`PATCH ${APP}/releases/rel_1`, release({ status: 'WITHDRAWN', upload: null }));
    const r = await runCli(['releases', 'withdraw', 'rel_1', '--app', 'app_1', '--json'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests[0]!.body).toEqual({ status: 'WITHDRAWN' });
    expect(JSON.parse(r.stdout)).toMatchObject({ release: { status: 'WITHDRAWN' } });
  });

  it('rollout sets the percentage on the release, and shows a staged version in the list line', async () => {
    stub.reset();
    stub.ok(`PATCH ${APP}/releases/rel_1`, release({ status: 'PUBLISHED', upload: null, rolloutPercentage: 25 }));
    const r = await runCli(['releases', 'rollout', 'rel_1', '--app', 'app_1', '--percentage', '25'], env);
    expect(r.code, r.stderr).toBe(0);
    expect(stub.requests[0]!.body).toEqual({ rolloutPercentage: 25 });
    expect(r.stdout).toContain('rollout 25%');
  });

  it('rollout refuses a percentage outside 1 to 100 before calling the API', async () => {
    for (const percentage of ['0', '101', 'half']) {
      stub.reset();
      const r = await runCli(['releases', 'rollout', 'rel_1', '--app', 'app_1', '--percentage', percentage, '--json'], env);
      expect(r.code).toBe(1);
      expect((JSON.parse(r.stderr) as { error: { code: string } }).error.code).toBe('CLI_RELEASES_ROLLOUT_PERCENTAGE_INVALID');
      expect(stub.requests).toHaveLength(0);
    }
  });

  it('releases need an operator token', async () => {
    stub.reset();
    const r = await runCli(['releases', 'list', '--app', 'app_1', '--json'], { REKEY_URL: stub.url });
    expect(r.code).toBe(1);
    expect((JSON.parse(r.stderr) as { error: { code: string } }).error.code).toBe('CLI_OPERATOR_TOKEN_MISSING');
  });
});
