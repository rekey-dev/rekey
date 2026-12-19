/**
 * Operator routes for a version as a whole, `/api/v1/tenant/applications/:id/release-versions`.
 * A version is every file registered under one version number on one channel.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { ok, okPage, errs } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import {
  Channel,
  RELEASE_VERSION_JSON_SCHEMA,
  UPDATE_RELEASE_VERSION_BODY_JSON_SCHEMA,
  UpdateReleaseVersionInput,
  Version,
} from './release-schemas.js';
import { releaseVersionsService, type ReleaseVersionWire } from './release-versions.js';
import { changesWhoGetsIt, recordReleaseChange, recordReleaseFile, releaseActorOf, refuseTokenPublishing } from './release-publish-guard.js';
import { PUBLISH_403, WRITE_403 } from './releases.tenant.routes.js';

const AppParam = z.object({ id: z.string().min(1) });
const VersionParams = AppParam.extend({ version: Version });
const ChannelQuery = z.object({ channel: Channel.default('latest') });
const ListQuery = PaginationQuery.extend({ channel: Channel.optional() });

const VERSION_PARAMS = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'The Application id.' },
    version: { type: 'string', description: 'Semantic version, e.g. `1.4.0`.' },
  },
  required: ['id', 'version'],
} as const;
const CHANNEL_QUERY = {
  type: 'object',
  properties: { channel: { type: 'string', maxLength: 32, description: 'Default `latest`.' } },
} as const;

const AUTH_401 = 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID: no valid session or personal access token.';
const READ_403 = 'TENANT_MEMBERSHIP_REVOKED, or SCOPE_INSUFFICIENT: the membership does not hold `billing:read`.';
const VERSION_404 =
  'APPLICATION_NOT_FOUND: no application with that id in this workspace; or RELEASE_VERSION_NOT_FOUND: ' +
  'no file is registered under that version on that channel.';

type FileField = 'rolloutPercentage' | 'minimumVersion' | 'entitlementKey';

/** Compared file by file, so a change to one file of several is on the record; each side lists its distinct values. */
function fileFieldChange(before: ReleaseVersionWire, after: ReleaseVersionWire, field: FileField) {
  const was = new Map(before.files.map((f) => [f.id, f[field]]));
  if (!after.files.some((f) => was.has(f.id) && was.get(f.id) !== f[field])) return undefined;
  const distinct = (values: unknown[]) => {
    const unique = [...new Set(values)];
    return unique.length === 1 ? unique[0] : unique;
  };
  return { from: distinct(before.files.map((f) => f[field])), to: distinct(after.files.filter((f) => was.has(f.id)).map((f) => f[field])) };
}

function anyFileMoved(before: ReleaseVersionWire, after: ReleaseVersionWire): boolean {
  const was = new Map(before.files.map((f) => [f.id, f.status]));
  return after.files.some((f) => was.get(f.id) !== f.status);
}

export async function tenantReleaseVersionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.get(
    '/:id/release-versions',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List release versions',
        description:
          'Requires **read** access to this Application. One entry per version and channel, with its files, ' +
          'highest version number first, then by channel.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: { ...paginationJsonSchema, channel: { type: 'string', maxLength: 32, description: 'Only this channel.' } },
        },
        response: {
          200: okPage(RELEASE_VERSION_JSON_SCHEMA, 'A page of versions.'),
          ...errs({ 400: 'VALIDATION_ERROR: a query value is out of range.', 401: AUTH_401, 403: READ_403, 404: 'APPLICATION_NOT_FOUND.' }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const query = ListQuery.parse(req.query);
      const { take, skip } = parsePagination(query);
      const { items, total } = await releaseVersionsService.list(id, { take, skip }, query.channel);
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.get(
    '/:id/release-versions/:version',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Get a release version',
        description: 'Requires **read** access to this Application. The version and every file of it on one channel.',
        params: VERSION_PARAMS,
        querystring: CHANNEL_QUERY,
        response: {
          200: ok(RELEASE_VERSION_JSON_SCHEMA, 'The version.'),
          ...errs({ 400: 'VALIDATION_ERROR.', 401: AUTH_401, 403: READ_403, 404: VERSION_404 }),
        },
      },
    },
    async (req) => {
      const { id, version } = VersionParams.parse(req.params);
      const { channel } = ChannelQuery.parse(req.query);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await releaseVersionsService.get(id, { version, channel }) };
    },
  );

  app.patch(
    '/:id/release-versions/:version',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Update a release version',
        description:
          'Requires **billing-write** access to this Application. Writes every file of the version on the ' +
          'channel in one transaction, so all platforms go live, or stop, together. `PUBLISHED` publishes ' +
          'its draft files, and its withdrawn ones too with `includeWithdrawn`. A personal access token needs ' +
          'the `releases:publish` scope to publish, to change `rolloutPercentage`, or to change ' +
          '`minimumVersion` or `entitlementKey` while a file of the version is published.',
        params: VERSION_PARAMS,
        querystring: CHANNEL_QUERY,
        body: UPDATE_RELEASE_VERSION_BODY_JSON_SCHEMA,
        response: {
          200: ok(RELEASE_VERSION_JSON_SCHEMA, 'The version.'),
          ...errs({
            400:
              'VALIDATION_ERROR: a field is invalid; or RELEASE_MINIMUM_VERSION_ABOVE_VERSION: `minimumVersion` is above the version.',
            401: AUTH_401,
            403: PUBLISH_403,
            404: VERSION_404,
            409:
              'RELEASE_UPLOAD_NOT_VERIFIED: a file uploaded through Rekey is still being checked; or ' +
              'RELEASE_UPLOAD_FAILED_CHECK: one failed its check. `details.releaseId` names the file. Nothing changed.',
          }),
        },
      },
    },
    async (req) => {
      const { id, version } = VersionParams.parse(req.params);
      const { channel } = ChannelQuery.parse(req.query);
      await ensureAppAccess(req, id, 'billing-write');
      const input = UpdateReleaseVersionInput.parse(req.body);
      const actor = releaseActorOf(req);
      const { before, after } = await releaseVersionsService.update(id, { version, channel }, input, (locked) =>
        refuseTokenPublishing(actor, changesWhoGetsIt(input, locked.some((f) => f.status === 'PUBLISHED'))),
      );
      recordReleaseChange(actor, id, { version, channel }, {
        // Named by the move asked for, so a version left MIXED by it is still on the record.
        ...(input.status !== undefined && anyFileMoved(before, after) && { status: { from: before.status, to: input.status } }),
        rollout: fileFieldChange(before, after, 'rolloutPercentage'),
        minimumVersion: fileFieldChange(before, after, 'minimumVersion'),
        entitlementKey: fileFieldChange(before, after, 'entitlementKey'),
      });
      return { success: true, data: after };
    },
  );

  app.delete(
    '/:id/release-versions/:version',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Delete a release version',
        description:
          'Requires **billing-write** access to this Application, from a signed-in operator. Deletes every file ' +
          'of the version on the channel, as deleting each release does: offers stop at once, files uploaded ' +
          'through Rekey are deleted, files registered by address are untouched. Answers the version as it was.',
        params: VERSION_PARAMS,
        querystring: CHANNEL_QUERY,
        response: {
          200: ok(RELEASE_VERSION_JSON_SCHEMA, 'The deleted version.'),
          ...errs({ 400: 'VALIDATION_ERROR.', 401: AUTH_401, 403: WRITE_403, 404: VERSION_404 }),
        },
      },
    },
    async (req) => {
      const { id, version } = VersionParams.parse(req.params);
      const { channel } = ChannelQuery.parse(req.query);
      await ensureAppAccess(req, id, 'billing-write');
      const removed = await releaseVersionsService.remove(id, { version, channel });
      for (const file of removed.files) {
        recordReleaseFile(releaseActorOf(req), id, 'release.deleted', {
          version,
          channel,
          status: file.status,
          file: { id: file.id, platform: file.platform, arch: file.arch, format: file.format },
        });
      }
      return { success: true, data: removed };
    },
  );
}
