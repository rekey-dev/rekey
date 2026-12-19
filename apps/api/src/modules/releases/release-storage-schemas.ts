/** The operator's own bucket for release files: what is sent to store its credentials and what is shown back. */

import { z } from 'zod';

const HOST = /^[a-z0-9.-]+(?::\d{1,5})?$/;

export const ReleaseStorageInput = z.object({
  host: z.string().min(1).max(253).transform((h) => h.toLowerCase()).pipe(z.string().regex(HOST)),
  region: z.string().min(1).max(64),
  accessKeyId: z.string().min(1).max(256),
  secretAccessKey: z.string().min(1).max(256),
});
export type ReleaseStorageInput = z.infer<typeof ReleaseStorageInput>;

export const RELEASE_STORAGE_BODY_JSON_SCHEMA = {
  type: 'object',
  required: ['host', 'region', 'accessKeyId', 'secretAccessKey'],
  properties: {
    host: {
      type: 'string',
      maxLength: 253,
      description: 'Bucket host. Only artefact URLs on this host are presigned, e.g. `my-bucket.s3.eu-west-1.amazonaws.com`.',
    },
    region: { type: 'string', maxLength: 64, description: 'SigV4 region, e.g. `eu-west-1`, or `auto` for R2.' },
    accessKeyId: { type: 'string', maxLength: 256, description: 'Stored encrypted. Never returned.' },
    secretAccessKey: { type: 'string', maxLength: 256, description: 'Stored encrypted. Never returned.' },
  },
} as const;

export const RELEASE_STORAGE_JSON_SCHEMA = {
  type: 'object',
  nullable: true,
  required: ['host', 'region', 'updatedAt'],
  properties: {
    host: { type: 'string' },
    region: { type: 'string' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;
