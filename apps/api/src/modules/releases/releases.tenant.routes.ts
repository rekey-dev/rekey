/**
 * Operator release routes, `/api/v1/tenant/applications/:id/releases` and
 * `/api/v1/tenant/applications/:id/release-storage`.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { ok, okFlag, okPage, errs } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import {
  CREATE_RELEASE_BODY_JSON_SCHEMA,
  CreateReleaseInput,
  RELEASE_JSON_SCHEMA,
  RELEASE_UPLOAD_BODY_JSON_SCHEMA,
  RELEASE_UPLOAD_JSON_SCHEMA,
  ReleaseUploadInput,
  UPDATE_RELEASE_BODY_JSON_SCHEMA,
  UpdateReleaseInput,
} from './release-schemas.js';
import { RELEASE_SETTINGS_JSON_SCHEMA, RELEASE_SETTINGS_PATCH_JSON_SCHEMA, ReleaseSettingsInput } from './release-download-schemas.js';
import { RELEASE_STORAGE_BODY_JSON_SCHEMA, RELEASE_STORAGE_JSON_SCHEMA, ReleaseStorageInput } from './release-storage-schemas.js';
import { globalRateLimitMax } from '../../lib/rate-limit.js';
import { issueReleaseUpload, uploadsOfReleases } from './release-uploads.js';
import { releasesService, serializeRelease, type ReleaseStorageSummary } from './releases.service.js';
import { addingChangesWhoGetsIt, changesWhoGetsIt, recordReleaseChange, recordReleaseFile, releaseActorOf, refuseTokenPublishing } from './release-publish-guard.js';
import { prisma } from '../../lib/prisma.js';
import type { Release } from '@prisma/client';

async function withUpload(release: Release) {
  return serializeRelease(release, (await uploadsOfReleases([release.id])).get(release.id));
}

function fileSubject(release: Release) {
  return {
    version: release.version,
    channel: release.channel,
    file: { id: release.id, platform: release.platform, arch: release.arch, format: release.format },
  };
}

function fileChange(before: Release, after: Release) {
  return {
    status: { from: before.status, to: after.status },
    rollout: { from: before.rolloutPercentage, to: after.rolloutPercentage },
    minimumVersion: { from: before.minimumVersion, to: after.minimumVersion },
    entitlementKey: { from: before.entitlementKey, to: after.entitlementKey },
  };
}

const AppParam = z.object({ id: z.string().min(1) });
const ReleaseParams = AppParam.extend({ releaseId: z.string().min(1) });

const APP_PARAMS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'The Application id.' } },
  required: ['id'],
} as const;
const RELEASE_PARAMS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'The Application id.' }, releaseId: { type: 'string' } },
  required: ['id', 'releaseId'],
} as const;

const SESSION_401 =
  'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
  'the token is invalid, expired, or the operator account no longer exists.';
const READ_403 =
  'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
  'SCOPE_INSUFFICIENT: the membership does not hold the `billing:read` scope.';
export const WRITE_403 =
  'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
  "TENANT_ROLE_INSUFFICIENT / APP_ACCESS_DENIED: the operator's grant on this Application (needs " +
  'APP_BILLING or APP_ADMIN) does not permit this; or SCOPE_INSUFFICIENT: the membership does not ' +
  'hold the `billing:write` scope.';
export const PUBLISH_403 =
  `${WRITE_403} Or OPERATOR_SCOPE_INSUFFICIENT: a personal access token moves a release between states, ` +
  'changes a rollout, or changes `minimumVersion` or `entitlementKey` of a published one only with the ' +
  '`releases:publish` scope.';
const APP_404 = 'APPLICATION_NOT_FOUND: no application with that id in this workspace';
const RELEASE_404 = `${APP_404}; or RELEASE_NOT_FOUND: no release with that id on this Application.`;

const READ_ACCESS = 'Requires **read** access to this Application.';
const WRITE_ACCESS = 'Requires **billing-write** access to this Application: OWNER, ADMIN, or an APP_ADMIN or APP_BILLING grant.';

function serializeStorage(storage: ReleaseStorageSummary | null) {
  return storage && { host: storage.host, region: storage.region, updatedAt: storage.updatedAt.toISOString() };
}

export async function tenantReleaseRoutes(app: FastifyInstance): Promise<void> {
  // A personal access token reaches only the routes CI needs to publish, list and withdraw.
  // Download settings, the bucket credentials and deleting a release stay with a signed-in operator.
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.get(
    '/:id/releases',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List releases',
        description: `${READ_ACCESS} Newest release date first.`,
        params: APP_PARAMS,
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(RELEASE_JSON_SCHEMA, 'A page of releases.'),
          ...errs({ 400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.', 401: SESSION_401, 403: READ_403, 404: `${APP_404}.` }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await releasesService.list(id, { take, skip });
      const uploads = await uploadsOfReleases(items.map((release) => release.id));
      return { success: true, data: paged(items.map((release) => serializeRelease(release, uploads.get(release.id))), total, take, skip) };
    },
  );

  app.post(
    '/:id/releases',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Register a release',
        description:
          `${WRITE_ACCESS}\n\nOne artefact for one platform, architecture and format. Either name a file you ` +
          'host (`artifactUrl`, which must be https, with its `sha512` and `size`), or name a file uploaded ' +
          'through Rekey (`uploadId`). Every release starts as a `DRAFT` unless `status` is `PUBLISHED`. A ' +
          'release from an upload stays a `DRAFT` with `upload.status` `PENDING` while Rekey reads the stored ' +
          'file once to check its size and SHA-512; with `status` `PUBLISHED` it is published when that ' +
          'passes, unless a later PATCH set `status`. To ship every platform of a version together, register ' +
          'each file as a draft and publish with `PATCH /release-versions/{version}`.',
        params: APP_PARAMS,
        body: CREATE_RELEASE_BODY_JSON_SCHEMA,
        response: {
          201: ok(RELEASE_JSON_SCHEMA, 'The release.'),
          ...errs({
            400:
              'VALIDATION_ERROR: a field is invalid, for example a URL that is not https or a version that is ' +
              'not semver; or RELEASE_MINIMUM_VERSION_ABOVE_VERSION: `minimumVersion` is above `version`; or ' +
              'RELEASE_ARTIFACT_URL_MANAGED: `artifactUrl` is inside the managed release storage, which takes ' +
              'files only through an upload; or SSRF_BLOCKED: the host of the Application\'s own bucket ' +
              'resolves to a private or loopback address.',
            401: SESSION_401,
            403: PUBLISH_403,
            404: `${APP_404}; or RELEASE_UPLOAD_NOT_FOUND: \`uploadId\` is not an upload of this Application, was already used, or is more than a day old.`,
            409:
              'RELEASE_EXISTS: this version, channel, platform, architecture and format is already registered; ' +
              'or RELEASE_UPLOAD_NOT_RECEIVED / RELEASE_UPLOAD_SIZE_MISMATCH: the bucket holds no file for the ' +
              'upload, or one of another size; or RELEASE_STORAGE_QUOTA_EXCEEDED / ' +
              'RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED: a storage limit came down below what is held after the ' +
              'upload was issued.',
            413: 'RELEASE_UPLOAD_TOO_LARGE: the upload is above the largest file, which came down after it was issued.',
            502:
              'RELEASE_STORAGE_REFUSED: the bucket refused to show the uploaded file; or ' +
              'RELEASE_STORAGE_UNREACHABLE: the bucket gave no answer.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = CreateReleaseInput.parse(req.body);
      const actor = releaseActorOf(req);
      // A rollout named here moves every file of the version, published ones included.
      refuseTokenPublishing(actor, addingChangesWhoGetsIt(input));
      const sibling = await prisma.release.findFirst({
        where: { applicationId: id, channel: input.channel, platform: input.platform, version: input.version },
        select: { rolloutPercentage: true },
      });
      const release = await releasesService.create(id, input);
      recordReleaseFile(actor, id, 'release.created', { ...fileSubject(release), status: input.status });
      if (sibling) recordReleaseChange(actor, id, fileSubject(release), { rollout: { from: sibling.rolloutPercentage, to: release.rolloutPercentage } });
      return reply.code(201).send({ success: true, data: await withUpload(release) });
    },
  );

  app.get(
    '/:id/releases/:releaseId',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Get a release',
        description: READ_ACCESS,
        params: RELEASE_PARAMS,
        response: { 200: ok(RELEASE_JSON_SCHEMA, 'The release.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: RELEASE_404 }) },
      },
    },
    async (req) => {
      const { id, releaseId } = ReleaseParams.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await withUpload(await releasesService.get(id, releaseId)) };
    },
  );

  app.patch(
    '/:id/releases/:releaseId',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Update a release',
        description:
          `${WRITE_ACCESS}\n\nVersion, channel, platform, architecture and format identify a release and do ` +
          'not change; register a new release instead. `null` clears `notes`, `entitlementKey` or ' +
          '`minimumVersion`. `status` moves the release between `DRAFT`, `PUBLISHED` and `WITHDRAWN` in any ' +
          'direction, except that a release whose file was uploaded through Rekey is published only once ' +
          '`upload.status` is `VERIFIED`. `rolloutPercentage` can be raised or lowered at any time and is ' +
          'written to every file of the version on the same channel and platform. Setting `status` on such a release also stops it publishing itself ' +
          'when the check passes. Its `artifactUrl`, `sha512` and `size` do not change. Once a release has ' +
          'been published, its `artifactUrl`, `sha512`, `size` and `signature` are fixed. Only a `PUBLISHED` ' +
          'release is offered or downloadable.',
        params: RELEASE_PARAMS,
        body: UPDATE_RELEASE_BODY_JSON_SCHEMA,
        response: {
          200: ok(RELEASE_JSON_SCHEMA, 'The release.'),
          ...errs({
            400:
              'VALIDATION_ERROR: a field is invalid; or RELEASE_MINIMUM_VERSION_ABOVE_VERSION: `minimumVersion` ' +
              "is above the release's version; or RELEASE_ARTIFACT_URL_MANAGED: `artifactUrl` is inside the " +
              'managed release storage.',
            401: SESSION_401,
            403: PUBLISH_403,
            404: RELEASE_404,
            409:
              'RELEASE_FILE_PUBLISHED: the release has been published, so its file and signature are fixed; or ' +
              'RELEASE_ARTIFACT_FORMAT_CHANGED: the new `artifactUrl` names a file of another format; or ' +
              'RELEASE_UPLOAD_FILE_FIXED: the file was uploaded through Rekey, so `artifactUrl`, `sha512` and ' +
              '`size` cannot change; or RELEASE_UPLOAD_NOT_VERIFIED: publishing while the uploaded file is ' +
              'still being checked; or RELEASE_UPLOAD_FAILED_CHECK: publishing a release whose uploaded file ' +
              'failed its check.',
          }),
        },
      },
    },
    async (req) => {
      const { id, releaseId } = ReleaseParams.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = UpdateReleaseInput.parse(req.body);
      const actor = releaseActorOf(req);
      let before: Release | undefined;
      const release = await releasesService.update(id, releaseId, input, (locked) => {
        refuseTokenPublishing(actor, changesWhoGetsIt(input, locked.status === 'PUBLISHED'));
        before = locked;
      });
      if (before) recordReleaseChange(actor, id, fileSubject(release), fileChange(before, release));
      return { success: true, data: await withUpload(release) };
    },
  );

  app.delete(
    '/:id/releases/:releaseId',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Delete a release',
        description:
          `${WRITE_ACCESS} Every offer of it stops at once. A file uploaded through Rekey is deleted with ` +
          'it; a file registered by `artifactUrl` is untouched. To stop offering a release and keep its ' +
          'record, PATCH `status` to `WITHDRAWN` instead.',
        params: RELEASE_PARAMS,
        response: { 200: okFlag('Deleted.'), ...errs({ 401: SESSION_401, 403: WRITE_403, 404: RELEASE_404 }) },
      },
    },
    async (req) => {
      const { id, releaseId } = ReleaseParams.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const release = await releasesService.get(id, releaseId);
      await releasesService.remove(id, releaseId);
      recordReleaseFile(releaseActorOf(req), id, 'release.deleted', { ...fileSubject(release), status: release.status });
      return { success: true, data: { ok: true } };
    },
  );

  app.get(
    '/:id/release-settings',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Get the release settings',
        description: `${READ_ACCESS} Who besides licence holders may check for updates and download releases.`,
        params: APP_PARAMS,
        response: { 200: ok(RELEASE_SETTINGS_JSON_SCHEMA, 'The settings.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: `${APP_404}.` }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await releasesService.getAccessSettings(id) };
    },
  );

  app.patch(
    '/:id/release-settings',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Set the release settings',
        description:
          `${WRITE_ACCESS}\n\nLicence holders are always served. Two settings add other callers to the update ` +
          'feed, the Tauri endpoint and `POST /api/v1/releases/downloads`, and each can be set on its own.\n\n' +
          '- `releaseDownloadAccess`: `LICENSE` (the default) serves licence holders only. `PUBLIC` also serves ' +
          'anyone holding the publishable key, which ships inside your app, for every release with no entitlement key.\n' +
          '- `releaseAccountAccess`: `true` also serves a signed-in end-user by their account token. A release with ' +
          "an entitlement key is offered when the account's plan grants an entitlement of that key.",
        params: APP_PARAMS,
        body: RELEASE_SETTINGS_PATCH_JSON_SCHEMA,
        response: {
          200: ok(RELEASE_SETTINGS_JSON_SCHEMA, 'The settings after the change.'),
          ...errs({
            400:
              'VALIDATION_ERROR: neither setting was sent, `releaseDownloadAccess` is not `LICENSE` or `PUBLIC`, or ' +
              '`releaseAccountAccess` is not a boolean.',
            401: SESSION_401,
            403: WRITE_403,
            404: `${APP_404}.`,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = ReleaseSettingsInput.parse(req.body);
      const change = {
        ...(input.releaseDownloadAccess !== undefined && { releaseDownloadAccess: input.releaseDownloadAccess }),
        ...(input.releaseAccountAccess !== undefined && { releaseAccountAccess: input.releaseAccountAccess }),
      };
      const { before, after } = await releasesService.setAccessSettings(id, change);
      const changed = Object.fromEntries(
        (['releaseDownloadAccess', 'releaseAccountAccess'] as const)
          .filter((key) => before[key] !== after[key])
          .map((key) => [key, { from: before[key], to: after[key] }]),
      );
      if (Object.keys(changed).length > 0) {
        void recordSecurityEvent({
          type: 'app.settings_updated',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: id,
          ...requestContext(req),
          metadata: changed,
        });
      }
      return { success: true, data: after };
    },
  );

  app.post(
    '/:id/release-uploads',
    {
      config: {
        access: { scope: 'billing:write' },
        operatorToken: true,
        // Each call can reserve storage. Counted per caller as well as per Application: the limiter runs before
        // the access check, so an Application-only key would let any signed-in operator use up another's allowance.
        rateLimit: {
          max: globalRateLimitMax(30),
          timeWindow: '1 minute',
          keyGenerator: (req: FastifyRequest) => `release-upload:${req.tenantUser?.id ?? req.ip}:${(req.params as { id: string }).id}`,
        },
      },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Start uploading a release file',
        description:
          `${WRITE_ACCESS}\n\nReturns an address that accepts a PUT of exactly \`size\` bytes for fifteen ` +
          'minutes. The file goes straight to the bucket, never through Rekey: the Application\'s own bucket ' +
          'when it has set one, else the deployment\'s managed storage. Name the release the file is for: one ' +
          'that already exists is refused here, before any bytes move. Then register the release with the ' +
          '`uploadId`, once. The address takes the file again until it expires; in managed storage a file ' +
          'sent after the release was registered changes nothing that is served. An upload no release ' +
          'names within a day is deleted, and counts towards the managed storage limit until then. At most ' +
          '30 a minute per operator and Application.',
        params: APP_PARAMS,
        body: RELEASE_UPLOAD_BODY_JSON_SCHEMA,
        response: {
          201: ok(RELEASE_UPLOAD_JSON_SCHEMA, 'Where to PUT the file.'),
          ...errs({
            400: 'VALIDATION_ERROR: a field is invalid.',
            401: SESSION_401,
            403: WRITE_403,
            404: `${APP_404}.`,
            409:
              'RELEASE_STORAGE_NOT_CONFIGURED: there is no managed storage and the Application has no bucket; ' +
              'or RELEASE_STORAGE_QUOTA_EXCEEDED: the Application would exceed its managed storage limit; or ' +
              'RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED: the workspace would exceed its limit across all its ' +
              'Applications (`error.details.binding` names which limit refused); or ' +
              'RELEASE_EXISTS: this version, channel, platform, architecture and format is already registered.',
            413: 'RELEASE_UPLOAD_TOO_LARGE: `size` is above the largest upload.',
            429: 'RATE_LIMITED: more than 30 uploads a minute by this operator for this Application.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const upload = await issueReleaseUpload(id, ReleaseUploadInput.parse(req.body));
      return reply.code(201).send({ success: true, data: { ...upload, expiresAt: upload.expiresAt.toISOString() } });
    },
  );

  app.get(
    '/:id/release-storage',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Get the release storage settings',
        description: `${READ_ACCESS} The bucket host and region, or \`null\` when none are set. Credentials are never returned.`,
        params: APP_PARAMS,
        response: { 200: ok(RELEASE_STORAGE_JSON_SCHEMA, 'The settings, or null.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: `${APP_404}.` }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: serializeStorage(await releasesService.getStorage(id)) };
    },
  );

  app.put(
    '/:id/release-storage',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Set the release storage credentials',
        description:
          `${WRITE_ACCESS}\n\nAn S3-compatible key that can read your release bucket. With it, downloads of ` +
          'artefacts on `host` redirect to a presigned URL valid for five minutes, so the bucket can stay ' +
          'private. A key that can also write and delete lets operators upload installers to the bucket ' +
          'through Rekey, which then calls `host` itself: a host that resolves to a private or loopback ' +
          'address is refused when it is used. The key is stored encrypted and never returned. Replaces ' +
          'any previous key.',
        params: APP_PARAMS,
        body: RELEASE_STORAGE_BODY_JSON_SCHEMA,
        response: {
          200: ok(RELEASE_STORAGE_JSON_SCHEMA, 'The settings, without credentials.'),
          ...errs({ 400: 'VALIDATION_ERROR: a field is invalid.', 401: SESSION_401, 403: WRITE_403, 404: `${APP_404}.` }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      return { success: true, data: serializeStorage(await releasesService.putStorage(id, ReleaseStorageInput.parse(req.body))) };
    },
  );

  app.delete(
    '/:id/release-storage',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Remove the release storage credentials',
        description: `${WRITE_ACCESS} Downloads redirect to the stored artefact URLs from then on. Idempotent.`,
        params: APP_PARAMS,
        response: { 200: okFlag('Removed.'), ...errs({ 401: SESSION_401, 403: WRITE_403, 404: `${APP_404}.` }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      await releasesService.deleteStorage(id);
      return { success: true, data: { ok: true } };
    },
  );
}
