import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { presignS3Get } from '../src/modules/releases/s3-presign.js';

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

/** SigV4 query signing written out from AWS's documentation, independent of the signer under test. */
function expectedSignature(url: URL, secretAccessKey: string, region: string): string {
  const params = [...url.searchParams].filter(([k]) => k !== 'X-Amz-Signature');
  const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = params.map(([k, v]) => [encode(k), encode(v)] as const).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const path = decodeURIComponent(url.pathname).split('/').map(encode).join('/');
  const date = url.searchParams.get('X-Amz-Date')!;
  const canonical = ['GET', path, query, `host:${url.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  let key: Buffer = hmac(`AWS4${secretAccessKey}`, date.slice(0, 8));
  for (const part of [region, 's3', 'aws4_request']) key = hmac(key, part);
  return createHmac('sha256', key).update(toSign).digest('hex');
}

describe('release download presigning', () => {
  // AWS's published example for query-string authentication:
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  it('reproduces the signature AWS documents for a presigned GET', async () => {
    const url = await presignS3Get(
      'https://examplebucket.s3.amazonaws.com/test.txt',
      {
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
      86400,
      '20130524T000000Z',
    );
    const params = new URL(url).searchParams;
    expect(params.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(params.get('X-Amz-Credential')).toBe('AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
    expect(params.get('X-Amz-Date')).toBe('20130524T000000Z');
    expect(params.get('X-Amz-Expires')).toBe('86400');
    expect(params.get('X-Amz-SignedHeaders')).toBe('host');
    expect(params.get('X-Amz-Signature')).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  });

  it.each([
    ['a virtual-hosted S3 key with a space, a plus and accents', 'https://my-bucket.s3.eu-west-1.amazonaws.com/builds/App%20Setup%2B%C3%A9t%C3%A9-1.0.0.exe', 'eu-west-1'],
    ['a path-style MinIO key on a non-default port', 'https://minio.example.com:9000/releases/v1/App-1.0.0.AppImage', 'us-east-1'],
    ['an R2 key with reserved characters', "https://acct.r2.cloudflarestorage.com/bucket/App(1)!'*.zip", 'auto'],
  ])('signs %s with the canonical path S3 computes', async (_case, objectUrl, region) => {
    const secretAccessKey = 'release-secret-value';
    const signed = new URL(await presignS3Get(objectUrl, { region, accessKeyId: 'AKIDRELEASE', secretAccessKey }, 300, '20261211T120000Z'));
    expect(signed.origin + signed.pathname).toBe(new URL(objectUrl).origin + new URL(objectUrl).pathname);
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(signed.searchParams.get('X-Amz-Signature')).toBe(expectedSignature(signed, secretAccessKey, region));
  });
});
