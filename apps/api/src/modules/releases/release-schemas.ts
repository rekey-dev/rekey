import { z } from 'zod';
import { ROLLOUT_PERCENTAGE_PROPERTY } from './release-rollout.js';
import { compareVersions, isPrerelease } from './release-version-order.js';

export const RELEASE_PLATFORMS = ['windows', 'mac', 'linux', 'android'] as const;
export const RELEASE_ARCHES = ['x64', 'arm64', 'ia32', 'armv7l', 'universal'] as const;
export const RELEASE_FORMATS = ['exe', 'msi', 'dmg', 'zip', 'pkg', 'appimage', 'deb', 'rpm', 'apk', 'aab', 'tar.gz', 'other'] as const;
export const RELEASE_STATUSES = ['DRAFT', 'PUBLISHED', 'WITHDRAWN'] as const;
export const RELEASE_DOWNLOAD_ACCESS = ['LICENSE', 'PUBLIC'] as const;
export type ReleaseFormat = (typeof RELEASE_FORMATS)[number];

/**
 * The installer kind an artefact's file name says it is.
 *
 * @example
 * formatOfArtifact('https://downloads.example.com/App-1.4.0.AppImage'); // 'appimage'
 */
export function formatOfArtifact(artifactUrl: string): ReleaseFormat {
  const name = new URL(artifactUrl).pathname.toLowerCase();
  if (name.endsWith('.tar.gz')) return 'tar.gz';
  const extension = name.slice(name.lastIndexOf('.') + 1);
  return RELEASE_FORMATS.find((format) => format === extension) ?? 'other';
}

/** The last path segment of the artefact URL, as the URL spells it. */
export function artifactFileName(release: { artifactUrl: string }): string {
  return new URL(release.artifactUrl).pathname.split('/').pop()!;
}

/** The artefact's file name as a person reads it, which is also how a path param arrives back at a download route. */
export function decodedFileName(release: { artifactUrl: string }): string {
  const name = artifactFileName(release);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
// Lowercase letters and digits only, so `beta-mac.yml` always parses as channel `beta`.
export const CHANNEL = /^[a-z0-9]+$/;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

function isHttpsFileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    // S3, and the presigner with it, reads a literal `+` in a path as a space, so a plus in a key must arrive as %2B.
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      !url.pathname.endsWith('/') &&
      !url.pathname.includes('+')
    );
  } catch {
    return false;
  }
}

const ArtifactUrl = z
  .string()
  .max(2048)
  .refine(isHttpsFileUrl, 'Must be an https URL to a file, with no credentials in it and any + in the path written as %2B.');

const Sha512 = z.string().regex(SHA512_BASE64, 'Must be the base64 SHA-512 electron-builder writes.');
const FileSize = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const MAX_SIGNATURE_CHARS = 4096;
export const Signature = z
  .string()
  .min(1)
  .max(MAX_SIGNATURE_CHARS)
  .regex(/^[\x20-\x7E\t\r\n]+$/, 'Must be the text of a signature file, such as a .sig or .asc, in printable ASCII.');

export const Version = z.string().max(64).regex(SEMVER, 'Must be a semantic version such as 1.4.0.');
export const Channel = z.string().min(1).max(32).regex(CHANNEL);
const RolloutPercentage = z.number().int().min(1).max(100);

export const ReleaseUploadInput = z.object({
  fileName: z.string().min(1).max(255),
  size: FileSize,
  sha512: Sha512,
  version: Version,
  channel: Channel.default('latest'),
  platform: z.enum(RELEASE_PLATFORMS),
  arch: z.enum(RELEASE_ARCHES),
  format: z.enum(RELEASE_FORMATS).optional(),
});

export const CreateReleaseInput = z.object({
  version: Version,
  channel: Channel.default('latest'),
  platform: z.enum(RELEASE_PLATFORMS),
  arch: z.enum(RELEASE_ARCHES),
  format: z.enum(RELEASE_FORMATS).optional(),
  status: z.enum(['DRAFT', 'PUBLISHED']).default('DRAFT'),
  minimumVersion: Version.optional(),
  rolloutPercentage: RolloutPercentage.optional(),
  uploadId: z.string().min(1).max(64).optional(),
  artifactUrl: ArtifactUrl.optional(),
  sha512: Sha512.optional(),
  size: FileSize.optional(),
  releaseDate: z.string().datetime().optional(),
  notes: z.string().max(20_000).optional(),
  entitlementKey: z.string().min(1).max(64).optional(),
  signature: Signature.optional(),
}).refine(
  (release) =>
    release.uploadId !== undefined
      ? release.artifactUrl === undefined && release.sha512 === undefined && release.size === undefined
      : release.artifactUrl !== undefined && release.sha512 !== undefined && release.size !== undefined,
  {
    path: ['artifactUrl'],
    message: 'Send either uploadId alone, or artifactUrl, sha512 and size together.',
  },
).refine((release) => release.channel !== 'latest' || !isPrerelease(release.version), {
  path: ['version'],
  message: 'A pre-release version cannot go on the `latest` channel. Register it on a channel such as `beta`.',
});
export type CreateReleaseInput = z.infer<typeof CreateReleaseInput>;
export type ReleaseUploadInput = z.infer<typeof ReleaseUploadInput>;

export const UpdateReleaseInput = z
  .object({
    artifactUrl: ArtifactUrl,
    sha512: z.string().regex(SHA512_BASE64),
    size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    releaseDate: z.string().datetime(),
    notes: z.string().max(20_000).nullable(),
    entitlementKey: z.string().min(1).max(64).nullable(),
    status: z.enum(RELEASE_STATUSES),
    minimumVersion: Version.nullable(),
    rolloutPercentage: RolloutPercentage,
    signature: Signature.nullable(),
  })
  .partial();
export type UpdateReleaseInput = z.infer<typeof UpdateReleaseInput>;

/** What changes for every file of one version on one channel at once. */
export const UpdateReleaseVersionInput = z
  .object({
    status: z.enum(RELEASE_STATUSES),
    notes: z.string().max(20_000).nullable(),
    releaseDate: z.string().datetime(),
    rolloutPercentage: RolloutPercentage,
    minimumVersion: Version.nullable(),
    entitlementKey: z.string().min(1).max(64).nullable(),
    includeWithdrawn: z.boolean(),
  })
  .partial();
export type UpdateReleaseVersionInput = z.infer<typeof UpdateReleaseVersionInput>;

/** A floor above the build itself would tell every install, this one included, that it must update. */
export function minimumVersionIsAbove(version: string, minimumVersion: string): boolean {
  return compareVersions(minimumVersion, version) > 0;
}

const RELEASE_PROPERTIES = {
  artifactUrl: { type: 'string', maxLength: 2048, description: 'https URL of the artefact in your own storage.' },
  sha512: { type: 'string', description: 'Base64 SHA-512 of the artefact, as electron-builder writes it.' },
  size: { type: 'integer', minimum: 1, description: 'Artefact size in bytes.' },
  releaseDate: { type: 'string', format: 'date-time' },
  notes: { type: 'string', maxLength: 20000 },
  entitlementKey: {
    type: 'string',
    minLength: 1,
    maxLength: 64,
    description:
      "When set, only licences issued for the plan LICENSE entitlement with this key receive the build. " +
      'Absent: every active licence of the Application does.',
  },
  minimumVersion: {
    type: 'string',
    maxLength: 64,
    description:
      'Semantic version. An installed app below it must update; the public manifest reports the highest ' +
      'one set by a published release at or below the version on offer. Not above the release\'s own version.',
  },
  rolloutPercentage: ROLLOUT_PERCENTAGE_PROPERTY,
  signature: {
    type: 'string',
    maxLength: MAX_SIGNATURE_CHARS,
    description:
      'Your own detached signature over the file, as the text of its signature file: a minisign `.sig` ' +
      '(the Tauri updater), a Sparkle EdDSA value or an armoured GPG `.asc`. Served next to the file in the ' +
      'signed manifest and the download answer, so your app can check the file with a key Rekey never ' +
      'holds. With a release signing key set on the Application, a minisign signature must verify against ' +
      'it before the file is published. Fixed once the file has been published.',
  },
} as const;

export const FORMAT_PROPERTY = {
  type: 'string',
  enum: [...RELEASE_FORMATS],
  description:
    'The installer kind, so one version can carry several files for the same platform and architecture. ' +
    'Default: read from the file extension of `artifactUrl`, `other` when it is none of these.',
} as const;

export const CREATE_RELEASE_BODY_JSON_SCHEMA = {
  type: 'object',
  required: ['version', 'platform', 'arch'],
  properties: {
    uploadId: {
      type: 'string',
      maxLength: 64,
      description:
        'An upload from `POST /release-uploads` whose file has been PUT. Send it in place of `artifactUrl`, ' +
        '`sha512` and `size`. The release is a `DRAFT` while Rekey checks the stored file. With `status` ' +
        '`PUBLISHED` it is published when the check passes; otherwise it stays a draft.',
    },
    version: {
      type: 'string',
      maxLength: 64,
      description:
        'Semantic version, e.g. `1.4.0`. A pre-release such as `1.5.0-beta.1` needs a channel other than ' +
        '`latest`. Build metadata (`1.4.0+build.7`) is refused: it does not order versions.',
    },
    channel: { type: 'string', maxLength: 32, description: 'Lowercase letters and digits. Default `latest`.' },
    platform: { type: 'string', enum: [...RELEASE_PLATFORMS] },
    arch: {
      type: 'string',
      enum: [...RELEASE_ARCHES],
      description: 'For Android: `arm64` is arm64-v8a, `armv7l` is armeabi-v7a, `x64` is x86_64, `ia32` is x86.',
    },
    format: FORMAT_PROPERTY,
    status: {
      type: 'string',
      enum: ['DRAFT', 'PUBLISHED'],
      description:
        'Default `DRAFT`, offered to nobody until it is published. `PUBLISHED` from a personal access token ' +
        'needs the `releases:publish` scope.',
    },
    ...RELEASE_PROPERTIES,
    releaseDate: { type: 'string', format: 'date-time', description: 'Default: now.' },
  },
} as const;

export const UPDATE_RELEASE_BODY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    ...RELEASE_PROPERTIES,
    notes: { type: 'string', nullable: true, maxLength: 20000 },
    entitlementKey: { ...RELEASE_PROPERTIES.entitlementKey, nullable: true },
    minimumVersion: { ...RELEASE_PROPERTIES.minimumVersion, nullable: true },
    signature: { ...RELEASE_PROPERTIES.signature, nullable: true },
    status: {
      type: 'string',
      enum: [...RELEASE_STATUSES],
      description:
        '`WITHDRAWN` and `DRAFT` stop every offer of the release, and every new download link, at once. ' +
        'A presigned link already issued works until it expires, at most five minutes. A link to a file ' +
        'outside the configured release storage is the stored URL itself, which Rekey cannot revoke.',
    },
  },
} as const;

export const RELEASE_JSON_SCHEMA = {
  type: 'object',
  required: [
    'id',
    'applicationId',
    'version',
    'channel',
    'platform',
    'arch',
    'format',
    'status',
    'publishedAt',
    'minimumVersion',
    'rolloutPercentage',
    'artifactUrl',
    'sha512',
    'size',
    'releaseDate',
    'notes',
    'entitlementKey',
    'signature',
    'fileName',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    id: { type: 'string' },
    applicationId: { type: 'string' },
    version: { type: 'string' },
    channel: { type: 'string' },
    platform: { type: 'string', enum: [...RELEASE_PLATFORMS] },
    arch: { type: 'string', enum: [...RELEASE_ARCHES] },
    format: { type: 'string', enum: [...RELEASE_FORMATS] },
    status: { type: 'string', enum: [...RELEASE_STATUSES] },
    publishedAt: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description: 'When it last became `PUBLISHED`. Null for a draft that never was.',
    },
    ...RELEASE_PROPERTIES,
    notes: { type: 'string', nullable: true },
    entitlementKey: { ...RELEASE_PROPERTIES.entitlementKey, nullable: true },
    minimumVersion: { ...RELEASE_PROPERTIES.minimumVersion, nullable: true },
    signature: { ...RELEASE_PROPERTIES.signature, nullable: true },
    fileName: { type: 'string', description: 'The file name, read from `artifactUrl` and decoded.' },
    upload: {
      type: 'object',
      nullable: true,
      description: 'Set when the file was uploaded through Rekey. Null for a release registered with an `artifactUrl`.',
      required: ['storage', 'status', 'failure', 'publishWhenVerified'],
      properties: {
        storage: { type: 'string', enum: ['MANAGED', 'OWN'], description: "`MANAGED`: the deployment's bucket. `OWN`: the Application's." },
        status: {
          type: 'string',
          enum: ['PENDING', 'VERIFIED', 'FAILED'],
          description:
            '`PENDING`: the stored file is being checked. `VERIFIED`: it has the declared size and SHA-512. ' +
            '`FAILED`: it does not, it is gone, or it could not be read in five attempts; the release can ' +
            'never be published.',
        },
        failure: { type: 'string', nullable: true, description: 'Why the check failed, or why its last attempt could not finish.' },
        publishWhenVerified: {
          type: 'boolean',
          description: 'The release is published the moment the check passes. A PATCH that sets `status` turns it off.',
        },
      },
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

export const RELEASE_UPLOAD_BODY_JSON_SCHEMA = {
  type: 'object',
  required: ['fileName', 'size', 'sha512', 'version', 'platform', 'arch'],
  properties: {
    fileName: { type: 'string', maxLength: 255, description: 'The file name. Characters other than letters, digits, `.`, `-` and `_` become `-`.' },
    size: { type: 'integer', minimum: 1, description: 'The exact size in bytes. The upload address accepts a body of only this length.' },
    sha512: { type: 'string', description: 'Base64 SHA-512 of the file. Rekey checks the stored file against it.' },
    version: { type: 'string', maxLength: 64, description: 'The version the release will have. An upload for a release that already exists is refused before any bytes move.' },
    channel: { type: 'string', maxLength: 32, description: 'Default `latest`.' },
    platform: { type: 'string', enum: [...RELEASE_PLATFORMS] },
    arch: { type: 'string', enum: [...RELEASE_ARCHES] },
    format: { ...FORMAT_PROPERTY, description: 'Default: read from the extension of `fileName`.' },
  },
} as const;

export const RELEASE_UPLOAD_JSON_SCHEMA = {
  type: 'object',
  required: ['uploadId', 'method', 'url', 'headers', 'expiresAt'],
  properties: {
    uploadId: { type: 'string', description: 'Name it as `uploadId` when registering the release.' },
    method: { type: 'string', enum: ['PUT'] },
    url: { type: 'string', description: 'Send the file here, straight to the bucket. Send no Rekey header to it.' },
    headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Send exactly these with the PUT.' },
    expiresAt: {
      type: 'string',
      format: 'date-time',
      description: 'When `url` stops accepting the file. Until then it accepts the file again; a file sent after its release was registered changes nothing that is served.',
    },
  },
} as const;

export const UPDATE_RELEASE_VERSION_BODY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: [...RELEASE_STATUSES],
      description:
        'Moves every file of the version at once, so no platform goes live before another. Publishing is ' +
        'refused while any uploaded file is unchecked or failed its check. A withdrawn file stays withdrawn, ' +
        'whatever the new status, unless `includeWithdrawn` is true.',
    },
    includeWithdrawn: {
      type: 'boolean',
      description: 'Move the withdrawn files of the version to the new `status` too. Default false.',
    },
    notes: { type: 'string', nullable: true, maxLength: 20000 },
    releaseDate: { type: 'string', format: 'date-time' },
    rolloutPercentage: ROLLOUT_PERCENTAGE_PROPERTY,
    minimumVersion: { ...RELEASE_PROPERTIES.minimumVersion, nullable: true },
    entitlementKey: { ...RELEASE_PROPERTIES.entitlementKey, nullable: true },
  },
} as const;

const SIGNATURE_CHECK_JSON_SCHEMA = {
  type: 'object',
  nullable: true,
  required: ['status', 'reason'],
  description:
    "The file's `signature` checked against the Application's release signing key. Null when no key is set. " +
    'Publishing is refused unless every file being published is `verified`.',
  properties: {
    status: {
      type: 'string',
      enum: ['verified', 'invalid', 'unsigned', 'unverifiable'],
      description:
        '`verified`: the signature is by the key and matches the file. `invalid`: it is not by the key, or does ' +
        'not match the file. `unsigned`: the file has no signature. `unverifiable`: Rekey holds no digest of the ' +
        'file, because it is registered by address or its upload check has not passed.',
    },
    reason: { type: 'string' },
  },
} as const;

export const RELEASE_VERSION_JSON_SCHEMA = {
  type: 'object',
  required: [
    'version',
    'channel',
    'status',
    'notes',
    'releaseDate',
    'publishedAt',
    'rolloutPercentage',
    'minimumVersion',
    'entitlementKey',
    'platforms',
    'totalSize',
    'files',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    version: { type: 'string' },
    channel: { type: 'string' },
    status: {
      type: 'string',
      enum: [...RELEASE_STATUSES, 'MIXED'],
      description: '`MIXED` when the files are not all in one status, such as one file withdrawn from a published version.',
    },
    notes: { type: 'string', nullable: true, description: "The newest file's notes." },
    releaseDate: { type: 'string', format: 'date-time', description: 'The earliest among the files.' },
    publishedAt: { type: 'string', format: 'date-time', nullable: true, description: 'The latest among the files. Null if none was ever published.' },
    rolloutPercentage: { type: 'integer', description: 'The lowest among the files.' },
    minimumVersion: { type: 'string', nullable: true, description: "The newest file's." },
    entitlementKey: { type: 'string', nullable: true, description: "The newest file's." },
    platforms: { type: 'array', items: { type: 'string', enum: [...RELEASE_PLATFORMS] } },
    totalSize: { type: 'integer', description: 'Bytes, across every file.' },
    files: {
      type: 'array',
      items: { ...RELEASE_JSON_SCHEMA, required: [...RELEASE_JSON_SCHEMA.required, 'signatureCheck'], properties: { ...RELEASE_JSON_SCHEMA.properties, signatureCheck: SIGNATURE_CHECK_JSON_SCHEMA } },
      description: 'Ordered by platform, architecture, then format.',
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;
