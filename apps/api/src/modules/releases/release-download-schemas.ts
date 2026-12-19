/** What an app sends to ask for a download link, and the Application setting that decides who may ask. */

import { z } from 'zod';
import { INSTALL_ID_PROPERTY } from './release-rollout.js';
import {
  Channel,
  FORMAT_PROPERTY,
  RELEASE_ARCHES,
  RELEASE_DOWNLOAD_ACCESS,
  RELEASE_FORMATS,
  RELEASE_PLATFORMS,
  Version,
} from './release-schemas.js';

export const ReleaseSettingsInput = z.object({ releaseDownloadAccess: z.enum(RELEASE_DOWNLOAD_ACCESS) });

export const DownloadRequestInput = z.object({
  channel: Channel.default('latest'),
  platform: z.enum(RELEASE_PLATFORMS),
  arch: z.enum(RELEASE_ARCHES),
  format: z.enum(RELEASE_FORMATS).optional(),
  version: Version.optional(),
  installId: z.string().min(1).max(256).optional(),
});
export type DownloadRequestInput = z.infer<typeof DownloadRequestInput>;

export const RELEASE_SETTINGS_JSON_SCHEMA = {
  type: 'object',
  required: ['releaseDownloadAccess'],
  properties: {
    releaseDownloadAccess: {
      type: 'string',
      enum: [...RELEASE_DOWNLOAD_ACCESS],
      description:
        '`LICENSE`: `POST /api/v1/releases/downloads` needs a licence activated on the calling machine. ' +
        '`PUBLIC`: the publishable key alone is enough, and that key ships inside the app, so anyone can ' +
        'download a release that has no entitlement key.',
    },
  },
} as const;

export const DOWNLOAD_REQUEST_BODY_JSON_SCHEMA = {
  type: 'object',
  required: ['platform', 'arch'],
  properties: {
    channel: { type: 'string', maxLength: 32, description: 'Default `latest`.' },
    platform: { type: 'string', enum: [...RELEASE_PLATFORMS] },
    arch: { type: 'string', enum: [...RELEASE_ARCHES] },
    format: { ...FORMAT_PROPERTY, description: 'Needed only when the version has several files for this architecture.' },
    version: { type: 'string', maxLength: 64, description: 'Default: the version this install is offered. A named version is served whatever its rollout.' },
    installId: INSTALL_ID_PROPERTY,
  },
} as const;

export const DOWNLOAD_GRANT_JSON_SCHEMA = {
  type: 'object',
  required: ['url', 'expiresAt', 'fileName', 'size', 'sha512', 'version'],
  properties: {
    url: { type: 'string', description: 'Where to GET the file. Send no Rekey header to it.' },
    expiresAt: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description: 'When `url` stops working. Null when it is the stored artefact URL, which Rekey does not presign.',
    },
    fileName: { type: 'string', description: "The artefact's file name, decoded." },
    size: { type: 'integer', description: 'Bytes.' },
    sha512: { type: 'string', description: 'Base64 SHA-512 to check the downloaded file against.' },
    signature: {
      type: 'string',
      nullable: true,
      description: "The operator's own signature over the file, as its `.sig` or `.asc` text, for the app to check with a key it embeds. Null when none was registered.",
    },
    version: { type: 'string' },
  },
} as const;
