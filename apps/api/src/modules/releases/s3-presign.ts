import { AwsV4Signer } from 'aws4fetch';

export interface S3Credentials {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * A SigV4 query-presigned GET for one object in an S3-compatible bucket.
 *
 * @example
 * const url = await presignS3Get('https://bucket.s3.amazonaws.com/App-1.2.0.zip', creds, 300);
 */
export async function presignS3Get(
  objectUrl: string,
  credentials: S3Credentials,
  expiresInSeconds: number,
  datetime?: string,
): Promise<string> {
  const target = new URL(objectUrl);
  target.searchParams.set('X-Amz-Expires', String(expiresInSeconds));
  const signed = await new AwsV4Signer({
    method: 'GET',
    url: target.toString(),
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    service: 's3',
    region: credentials.region,
    signQuery: true,
    ...(datetime !== undefined && { datetime }),
  }).sign();
  return signed.url.toString();
}
