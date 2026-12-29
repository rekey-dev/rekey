/**
 * The few S3 calls release storage makes, SigV4-signed with `aws4fetch` like
 * the log archive. They work against any S3-compatible store.
 */

import { createHash } from 'node:crypto';
import { AwsClient, AwsV4Signer } from 'aws4fetch';
import { assertSafeUrlResolved, pinnedFetchInit } from '../../lib/ssrf-guard.js';
import type { S3Credentials } from './s3-presign.js';

/**
 * The store answered, and refused. Only the status is kept: the answer's body
 * can hold whatever the address leads to, and a tenant chooses the address of
 * its own bucket.
 */
export class ObjectStoreRefusal extends Error {
  constructor(
    action: string,
    readonly status: number,
  ) {
    super(`The bucket refused to ${action}: HTTP ${status}.`);
  }
}

/** No answer: the host did not resolve or connect, the request timed out, or the answer was a redirect. */
export class ObjectStoreUnreachable extends Error {
  constructor(action: string) {
    super(`The bucket gave no answer when asked to ${action}: it could not be reached, took too long, or answered with a redirect.`);
  }
}

/** A bucket to call. `tenantChosen` marks a host an operator typed in, as opposed to the deployment's own setting. */
export type ObjectStore = S3Credentials & { tenantChosen?: boolean };

/** How long a store may take to answer, and how long a read may go without a byte arriving. */
let requestTimeoutMs = 30_000;

/** Tests shorten the wait; `undefined` puts it back. */
export function __setStoreRequestTimeoutForTests(ms: number | undefined): void {
  requestTimeoutMs = ms ?? 30_000;
}

/** Security: a tenant's host could name this deployment's own network, so its request goes only to a
 * public address the name resolved to. The managed endpoint is the owner's setting and is often a
 * private-network store, so it is not held to that. */
async function reach(action: string, url: string, request: Request, store: ObjectStore, signal?: AbortSignal): Promise<Response> {
  const pinned = store.tenantChosen ? pinnedFetchInit(await assertSafeUrlResolved(url)) : {};
  try {
    // A redirect could lead anywhere, and no S3 call needs one.
    return await fetch(request, { ...pinned, redirect: 'error', signal: signal ?? AbortSignal.timeout(requestTimeoutMs) });
  } catch {
    throw new ObjectStoreUnreachable(action);
  }
}

async function send(action: string, objectUrl: string, store: ObjectStore, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
  const { accessKeyId, secretAccessKey, region } = store;
  const request = await new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3' }).sign(objectUrl, init);
  return reach(action, objectUrl, request, store, signal);
}

async function refusal(action: string, res: Response): Promise<ObjectStoreRefusal> {
  await res.body?.cancel().catch(() => undefined);
  return new ObjectStoreRefusal(action, res.status);
}

export const UPLOAD_CONTENT_TYPE = 'application/octet-stream';

/**
 * A presigned PUT for exactly one object and exactly `size` bytes: the length
 * and the content type are signed, so a store rejects a body of another size.
 * The caller sends `headers` with the PUT.
 *
 * @example
 * const { url, headers } = await presignS3Put('https://bucket.example.com/app_1/abc/App.exe', creds, 900, 81234567);
 */
export async function presignS3Put(
  objectUrl: string,
  credentials: S3Credentials,
  expiresInSeconds: number,
  size: number,
): Promise<{ url: string; headers: Record<string, string> }> {
  const target = new URL(objectUrl);
  target.searchParams.set('X-Amz-Expires', String(expiresInSeconds));
  const signed = await new AwsV4Signer({
    method: 'PUT',
    url: target.toString(),
    headers: { 'content-type': UPLOAD_CONTENT_TYPE, 'content-length': String(size) },
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    service: 's3',
    region: credentials.region,
    signQuery: true,
    // Without it aws4fetch leaves the length and the type out of the signature.
    allHeaders: true,
  }).sign();
  // The client sets Content-Length itself; a browser does not let a page set it.
  return { url: signed.url.toString(), headers: { 'content-type': UPLOAD_CONTENT_TYPE } };
}

/** Response headers an uploader can set on a presigned PUT that change how the file is served. */
const SERVING_HEADERS = ['cache-control', 'content-disposition', 'content-encoding'] as const;

/** The object's size and the serving headers stored with it, or null when there is no such object. */
export async function headObject(objectUrl: string, store: ObjectStore): Promise<{ size: number; servingHeaders: string[] } | null> {
  const res = await send('show the object', objectUrl, store, { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw await refusal('show the object', res);
  return { size: Number(res.headers.get('content-length')), servingHeaders: SERVING_HEADERS.filter((name) => res.headers.has(name)) };
}

/**
 * Server-side copy inside one bucket; both URLs are path-style, `/{bucket}/{key}`.
 * The copy takes none of the source's headers: whoever uploaded it chose those.
 */
export async function copyObject(sourceUrl: string, targetUrl: string, store: ObjectStore): Promise<void> {
  const res = await send('copy the object', targetUrl, store, {
    method: 'PUT',
    headers: {
      'x-amz-copy-source': new URL(sourceUrl).pathname,
      'x-amz-metadata-directive': 'REPLACE',
      'content-type': UPLOAD_CONTENT_TYPE,
    },
  });
  if (!res.ok) throw await refusal('copy the object', res);
  // S3 can answer a failed copy with 200 and an error document.
  if ((await res.text()).includes('<Error>')) throw new ObjectStoreRefusal('copy the object', 500);
}

/** Deleting an object that is not there is a success. */
export async function deleteObject(objectUrl: string, store: ObjectStore): Promise<void> {
  const res = await send('delete the object', objectUrl, store, { method: 'DELETE' });
  await res.body?.cancel().catch(() => undefined);
  if (!res.ok && res.status !== 404) throw new ObjectStoreRefusal('delete the object', res.status);
}

export async function putObject(objectUrl: string, body: string, headers: Record<string, string>, store: ObjectStore): Promise<void> {
  const res = await send('store the object', objectUrl, store, { method: 'PUT', body, headers });
  if (!res.ok) throw await refusal('store the object', res);
  await res.body?.cancel().catch(() => undefined);
}

const listed = (header: string | null, value: string): boolean =>
  (header ?? '').split(',').some((item) => item.trim() === '*' || item.trim().toLowerCase() === value.toLowerCase());

/**
 * Ask the bucket what a browser on `origin` asks before it uploads there.
 *
 * @example
 * await allowsUploadsFrom('https://bucket.s3.eu-west-1.amazonaws.com', 'https://panel.example.com', store); // false
 */
export async function allowsUploadsFrom(bucketUrl: string, origin: string, store: ObjectStore): Promise<boolean> {
  const url = `${bucketUrl}/upload-check`;
  const request = new Request(url, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' },
  });
  const res = await reach('say who may upload to it', url, request, store);
  await res.body?.cancel().catch(() => undefined);
  return (
    res.ok &&
    listed(res.headers.get('access-control-allow-origin'), origin) &&
    listed(res.headers.get('access-control-allow-methods'), 'PUT') &&
    listed(res.headers.get('access-control-allow-headers'), 'content-type')
  );
}

/** S3 keeps at most 64 KB of CORS rules; more than this is not a CORS configuration. */
const CORS_CONFIGURATION_MAX_BYTES = 128 * 1024;

/** The bucket's CORS configuration, or null when it has none. */
async function readBucketCors(corsUrl: string, store: ObjectStore): Promise<string | null> {
  const action = 'show its CORS rules';
  const res = await send(action, corsUrl, store);
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.ok || !res.body) throw await refusal(action, res);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      throw new ObjectStoreUnreachable(action);
    });
    if (done) break;
    size += value.byteLength;
    if (size > CORS_CONFIGURATION_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ObjectStoreRefusal(action, res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Let browsers on `origin` PUT objects into the bucket. Rules already there are
 * kept: a bucket whose rules cannot be read is refused, never overwritten.
 *
 * @example
 * await addBucketCorsRule('https://bucket.s3.eu-west-1.amazonaws.com', 'https://panel.example.com', store);
 */
export async function addBucketCorsRule(bucketUrl: string, origin: string, store: ObjectStore): Promise<void> {
  const action = 'set the bucket CORS rule';
  const corsUrl = `${bucketUrl}/?cors`;
  const current = (await readBucketCors(corsUrl, store)) ?? '';
  const kept = /<CORSRule>[\s\S]*<\/CORSRule>/.exec(current)?.[0] ?? '';
  // Rules written in a form this does not read would be lost by the PUT below.
  if (kept === '' && current.includes('CORSRule')) throw new ObjectStoreRefusal(action, 200);
  // A new rule takes a while to apply, and the bucket keeps refusing until then. Adding it again would pile up copies.
  const wanted = [`<AllowedOrigin>${origin}</AllowedOrigin>`, '<AllowedMethod>PUT</AllowedMethod>', '<AllowedHeader>*</AllowedHeader>'];
  if (kept.split('</CORSRule>').some((rule) => wanted.every((part) => rule.includes(part)))) return;
  const body =
    `<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${kept}<CORSRule>` +
    wanted.join('') +
    '<MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>';
  const headers = { 'Content-Type': 'application/xml', 'Content-MD5': createHash('md5').update(body).digest('base64') };
  const res = await send(action, corsUrl, store, { method: 'PUT', body, headers });
  if (!res.ok) throw await refusal(action, res);
  await res.body?.cancel().catch(() => undefined);
}

/**
 * The size, base64 SHA-512 and base64 BLAKE2b-512 of a stored object, read
 * once as a stream. Nothing is buffered unless `keepBytes`, which holds the
 * bytes for a legacy signature check, and the read stops one chunk past
 * `maxBytes`. The read is given up when no bytes arrive for the request
 * timeout. `progress` is called as bytes arrive, at most once a minute.
 */
export async function objectDigests(
  objectUrl: string,
  store: ObjectStore,
  maxBytes: number,
  progress: () => Promise<void> = async () => undefined,
  keepBytes = false,
): Promise<{ size: number; sha512: string; blake2b512: string; bytes: Buffer | null }> {
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(), requestTimeoutMs);
  try {
    const res = await send('read the object', objectUrl, store, {}, stalled.signal);
    if (!res.ok || !res.body) throw await refusal('read the object', res);
    const hash = createHash('sha512');
    const blake = createHash('blake2b512');
    // One buffer of the declared size, so a kept file is never held twice while it is joined.
    const kept = keepBytes ? Buffer.allocUnsafe(maxBytes) : null;
    let size = 0;
    let reported = Date.now();
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw new ObjectStoreUnreachable('read the object');
      });
      if (done) break;
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), requestTimeoutMs);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        break;
      }
      hash.update(value);
      blake.update(value);
      kept?.set(value, size - value.byteLength);
      if (Date.now() - reported > 60_000) {
        reported = Date.now();
        await progress();
      }
    }
    return { size, sha512: hash.digest('base64'), blake2b512: blake.digest('base64'), bytes: kept ? kept.subarray(0, size) : null };
  } finally {
    clearTimeout(timer);
  }
}
