/**
 * A bucket for the release storage tests. By default a small in-process S3
 * lookalike that stores objects in memory. It checks a presigned request as a
 * real store does (the signature over the signed headers, and the expiry),
 * and of a header-signed request only that it is signed. Set `RELEASE_TEST_S3_ENDPOINT`
 * (with `RELEASE_TEST_S3_ACCESS_KEY_ID` and `RELEASE_TEST_S3_SECRET_ACCESS_KEY`)
 * to run the same tests against a real S3-compatible server.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { AwsClient, AwsV4Signer } from 'aws4fetch';
import type { ManagedReleaseStorage } from '../src/modules/releases/managed-release-storage.js';

export interface TestBucket {
  storage: ManagedReleaseStorage;
  /** True when a real server is behind it, where failures cannot be injected. */
  real: boolean;
  read: (objectUrl: string) => Promise<string | null>;
  write: (objectUrl: string, body: string) => Promise<void>;
  /** Fake only: answer every request whose path contains `fragment` with `status`, and `location` for a redirect. Null stops it. `method` narrows it to one method. */
  refuse: (fragment: string | null, status?: number, location?: string, method?: string) => void;
  /** Fake only: keep every `method` request whose path contains `fragment` waiting until the returned function is called. */
  hold: (fragment: string, method?: string) => () => void;
  remove: (objectUrl: string) => Promise<void>;
  /** The response headers the store sends for the object. */
  head: (objectUrl: string) => Promise<Headers>;
  /** Fake only: accept presigned requests made with this key too, as an Application's own bucket would. */
  trust: (accessKeyId: string, secretAccessKey: string) => void;
  /** Fake only: the host an Application names to use this server as its own bucket. */
  host: string;
  /** Fake only: every `METHOD /path` received. */
  requests: string[];
  close: () => Promise<void>;
}

const MIB = 1024 * 1024;

/** Headers an uploader may send with a presigned PUT without their being signed. A store keeps and serves them. */
const SERVING_HEADERS = ['cache-control', 'content-disposition', 'content-encoding'];

interface Fake {
  endpoint: string;
  server: Server;
  requests: string[];
  refuse: TestBucket['refuse'];
  hold: TestBucket['hold'];
  secrets: Map<string, string>;
}

/** A presigned request is held to what a real store holds it to: the signature, over the signed headers as sent, and the expiry. */
async function presignedIsValid(req: IncomingMessage, url: URL, secrets: Map<string, string>): Promise<boolean> {
  const [accessKeyId = '', , region = ''] = (url.searchParams.get('X-Amz-Credential') ?? '').split('/');
  const secretAccessKey = secrets.get(accessKeyId);
  const datetime = url.searchParams.get('X-Amz-Date') ?? '';
  if (!secretAccessKey || datetime.length !== 16) return false;
  const at = (from: number, to: number) => Number(datetime.slice(from, to));
  const issued = Date.UTC(at(0, 4), at(4, 6) - 1, at(6, 8), at(9, 11), at(11, 13), at(13, 15));
  if (Date.now() > issued + Number(url.searchParams.get('X-Amz-Expires')) * 1000) return false;
  const unsigned = new URL(url);
  unsigned.searchParams.delete('X-Amz-Signature');
  const signedHeaders = (url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';').filter((name) => name !== 'host');
  const again = await new AwsV4Signer({
    method: req.method!,
    url: `http://${req.headers.host}${unsigned.pathname}${unsigned.search}`,
    headers: Object.fromEntries(signedHeaders.map((name) => [name, String(req.headers[name] ?? '')])),
    accessKeyId,
    secretAccessKey,
    service: 's3',
    region,
    signQuery: true,
    datetime,
    allHeaders: true,
  }).sign();
  return again.url.searchParams.get('X-Amz-Signature') === url.searchParams.get('X-Amz-Signature');
}

function startFake(): Promise<Fake> {
  const objects = new Map<string, { body: Buffer; headers: Record<string, string> }>();
  const requests: string[] = [];
  const secrets = new Map<string, string>();
  let refusing: { fragment: string; status: number; location?: string; method?: string } | null = null;
  let held: { fragment: string; method: string; released: Promise<void> } | null = null;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://fake');
    // A bucket's CORS rules are kept beside its objects, under a key no object has.
    const key = decodeURIComponent(url.pathname) + (url.searchParams.has('cors') ? '?cors' : '');
    requests.push(`${req.method} ${key}`);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const answer = (status: number, body: string | Buffer = '', headers: Record<string, string> = {}) => {
        res.writeHead(status, headers);
        res.end(req.method === 'HEAD' ? undefined : body);
      };
      if (req.method === 'OPTIONS') {
        if (held?.method === 'OPTIONS') await held.released;
        if (refusing?.method === 'OPTIONS') return answer(refusing.status);
        const rules = [...objects].filter(([k]) => k.endsWith('?cors') && key.startsWith(k.slice(0, -5))).map(([, o]) => o.body.toString());
        const allowed = rules.join('').includes(`<AllowedOrigin>${req.headers.origin}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod>`);
        if (!allowed || req.headers['access-control-request-method'] !== 'PUT') return answer(403);
        return answer(200, '', {
          'access-control-allow-origin': String(req.headers.origin),
          'access-control-allow-methods': 'PUT',
          'access-control-allow-headers': String(req.headers['access-control-request-headers']),
        });
      }
      const denied = '<Error><Code>AccessDenied</Code><Message>internal-detail-of-the-store</Message></Error>';
      const presigned = url.searchParams.has('X-Amz-Signature');
      if (presigned ? !(await presignedIsValid(req, url, secrets)) : !req.headers.authorization) return answer(403, denied);
      if (held && req.method === held.method && key.includes(held.fragment)) await held.released;
      if (refusing && key.includes(refusing.fragment) && (refusing.method === undefined || refusing.method === req.method)) {
        return answer(refusing.status, denied, refusing.location ? { location: refusing.location } : {});
      }
      const stored = objects.get(key);
      if (req.method === 'PUT') {
        const source = req.headers['x-amz-copy-source'];
        if (typeof source === 'string') {
          const copied = objects.get(decodeURIComponent(source));
          if (!copied) return answer(404, '<Error><Code>NoSuchKey</Code></Error>');
          objects.set(key, { body: copied.body, headers: req.headers['x-amz-metadata-directive'] === 'REPLACE' ? {} : copied.headers });
          return answer(200, '<CopyObjectResult></CopyObjectResult>');
        }
        const kept = SERVING_HEADERS.filter((name) => typeof req.headers[name] === 'string').map((name) => [name, String(req.headers[name])]);
        objects.set(key, { body: Buffer.concat(chunks), headers: Object.fromEntries(kept) });
        return answer(200);
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        return answer(204);
      }
      if (!stored) return answer(404, '<Error><Code>NoSuchKey</Code></Error>');
      // A stored Content-Encoding is not sent back here: the client would try to decode bytes that are not encoded.
      const { 'content-encoding': encoding, ...sent } = stored.headers;
      return answer(200, stored.body, {
        ...sent,
        ...(req.method === 'HEAD' && encoding !== undefined && { 'content-encoding': encoding }),
        'content-length': String(stored.body.length),
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        endpoint: `http://127.0.0.1:${port}`,
        server,
        requests,
        secrets,
        refuse: (fragment, status = 403, location, method) => {
          refusing = fragment === null ? null : { fragment, status, ...(location !== undefined && { location }), ...(method !== undefined && { method }) };
        },
        hold: (fragment, method = 'GET') => {
          let release!: () => void;
          held = { fragment, method, released: new Promise<void>((done) => (release = done)) };
          return () => {
            held = null;
            release();
          };
        },
      });
    });
  });
}

/** `name` keeps test files apart on a real server, where buckets outlive the run. */
export async function startTestBucket(name: string, limits: { maxFileBytes?: number; maxApplicationBytes?: number } = {}): Promise<TestBucket> {
  const realEndpoint = process.env.RELEASE_TEST_S3_ENDPOINT;
  const fake = realEndpoint ? null : await startFake();
  const storage: ManagedReleaseStorage = {
    endpoint: realEndpoint ?? fake!.endpoint,
    bucket: `rekey-test-${name}-installers`,
    region: 'auto',
    accessKeyId: process.env.RELEASE_TEST_S3_ACCESS_KEY_ID ?? 'test-access-key-id',
    secretAccessKey: process.env.RELEASE_TEST_S3_SECRET_ACCESS_KEY ?? 'test-secret-access-key-never-shown',
    manifests: { bucket: `rekey-test-${name}-manifests`, publicUrl: 'https://updates.example.com' },
    maxFileBytes: limits.maxFileBytes ?? 4 * MIB,
    maxApplicationBytes: limits.maxApplicationBytes ?? 8 * MIB,
  };
  const client = new AwsClient({
    accessKeyId: storage.accessKeyId,
    secretAccessKey: storage.secretAccessKey,
    region: storage.region,
    service: 's3',
  });
  fake?.secrets.set(storage.accessKeyId, storage.secretAccessKey);
  if (realEndpoint) {
    for (const bucket of [storage.bucket, storage.manifests!.bucket]) await client.fetch(`${storage.endpoint}/${bucket}`, { method: 'PUT' });
  }
  return {
    storage,
    real: realEndpoint !== undefined,
    read: async (objectUrl) => {
      const res = await client.fetch(objectUrl);
      return res.ok ? res.text() : null;
    },
    write: async (objectUrl, body) => {
      await client.fetch(objectUrl, { method: 'PUT', body });
    },
    remove: async (objectUrl) => {
      await client.fetch(objectUrl, { method: 'DELETE' });
    },
    head: async (objectUrl) => (await client.fetch(objectUrl, { method: 'HEAD' })).headers,
    refuse: fake?.refuse ?? (() => undefined),
    hold: fake?.hold ?? (() => () => undefined),
    trust: (accessKeyId, secretAccessKey) => void fake?.secrets.set(accessKeyId, secretAccessKey),
    host: new URL(realEndpoint ?? fake!.endpoint).host,
    requests: fake?.requests ?? [],
    close: () => (fake ? new Promise((done) => fake.server.close(() => done())) : Promise.resolve()),
  };
}
