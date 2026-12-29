/** The operator's own bucket for release files: what is sent to store its credentials and what is shown back. */

import { z } from 'zod';
import { UPLOAD_CORS_RESULTS } from './release-upload-cors.js';

const UPLOAD_CORS_DESCRIPTION =
  '`allowed`: the bucket already accepts uploads from the panel. `set`: the CORS rule was missing and has been added. ' +
  '`refused`: the bucket did not let the key read or change its CORS rules, so add the rule yourself (docs/releases.md). ' +
  '`unreachable`: the bucket gave no answer. `skipped`: this deployment has no panel address.';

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
    uploadCors: {
      type: 'string',
      enum: UPLOAD_CORS_RESULTS,
      description: `Returned by a save only. ${UPLOAD_CORS_DESCRIPTION}`,
    },
  },
} as const;

export const RELEASE_UPLOAD_CHECK_JSON_SCHEMA = {
  type: 'object',
  required: ['storage', 'uploadCors', 'panelOrigin', 'bucketStatus'],
  properties: {
    storage: {
      type: 'string',
      enum: ['OWN', 'MANAGED'],
      description: "`OWN`: the Application's own bucket. `MANAGED`: the deployment's, which only whoever runs it can change.",
    },
    uploadCors: { type: 'string', enum: UPLOAD_CORS_RESULTS, description: UPLOAD_CORS_DESCRIPTION },
    panelOrigin: { type: 'string', nullable: true, description: 'The address the CORS rule has to allow.' },
    bucketStatus: { type: 'integer', nullable: true, description: 'With `refused`: the HTTP status the bucket answered.' },
  },
} as const;
