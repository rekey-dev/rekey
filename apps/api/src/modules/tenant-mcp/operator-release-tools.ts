/**
 * Operator MCP tools for releases: read them, register one by its address,
 * publish, withdraw and stage a rollout.
 *
 * Each calls `releasesService`, the service the REST routes call, after the
 * REST route's own parser, so a release is held to the same rules on either
 * surface. Bucket credentials, the download access setting, uploads and
 * deleting a release are not here: they stay with a signed-in operator.
 */

import { z } from 'zod';
import type { Release } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';
import { prisma } from '../../lib/prisma.js';
import {
  CreateReleaseInput,
  RELEASE_ARCHES,
  RELEASE_FORMATS,
  RELEASE_PLATFORMS,
  type UpdateReleaseInput,
} from '../releases/release-schemas.js';
import { releasesService, serializeRelease } from '../releases/releases.service.js';
import {
  addingChangesWhoGetsIt,
  changesWhoGetsIt,
  recordReleaseChange,
  recordReleaseFile,
  refuseTokenPublishing,
  type ReleaseActor,
} from '../releases/release-publish-guard.js';
import type { OperatorTool, OperatorToolContext } from './operator-tools.js';
import { loadAppInTenant } from './operator-write-tools.js';
import { ApplicationIdArg, defineTool } from './tool-definition.js';

const LIST_MAX = 100;

const RELEASE_SHAPE =
  'A release is one installer file: `version`, `channel`, `platform`, `arch` and `format` identify it. `status` is ' +
  'DRAFT, PUBLISHED or WITHDRAWN, and only a PUBLISHED release is offered or downloadable. `rolloutPercentage` ' +
  'is the share of installs offered its version, 100 meaning everyone; installs outside it are offered the newest ' +
  'version that is at 100. `upload` is set when the file was uploaded through Rekey, with the state of its check.';

const ReleaseIdArg = z.string().min(1).max(200).describe('The release id, from list_releases.');
const RolloutArg = z.number().int().min(1).max(100);
const ReleaseArgs = z.object({ applicationId: ApplicationIdArg, releaseId: ReleaseIdArg }).strict();

const CreateReleaseArgs = z
  .object({
    applicationId: ApplicationIdArg,
    version: z.string().max(64).describe('Semantic version such as 1.4.0. A pre-release needs a channel other than `latest`.'),
    channel: z.string().max(32).optional().describe('Lowercase letters and digits. Default `latest`.'),
    platform: z.enum(RELEASE_PLATFORMS),
    arch: z.enum(RELEASE_ARCHES),
    format: z.enum(RELEASE_FORMATS).optional().describe('The installer kind. Default: read from the file extension of `artifactUrl`.'),
    artifactUrl: z.string().max(2048).describe('https URL of the file in storage the operator controls. Rekey does not fetch or check it.'),
    sha512: z.string().describe('Base64 SHA-512 of the file, as electron-builder writes it. Apps check their download against it.'),
    size: z.number().int().positive().describe('Size of the file in bytes.'),
    status: z.enum(['DRAFT', 'PUBLISHED']).default('DRAFT').describe('Default DRAFT, which offers it to nobody until publish_release.'),
    rolloutPercentage: RolloutArg.optional().describe(
      "1 to 100. Default: the percentage the version already has on this channel and platform, or 100 for the version's first file. Naming one sets it on every file of the version there.",
    ),
    minimumVersion: z.string().max(64).optional().describe("Installs below this version must update. Not above the release's own version."),
    releaseDate: z.string().datetime().optional().describe('ISO 8601. Default: now.'),
    notes: z.string().max(20_000).optional().describe('Release notes. Public in the changelog once published, unless `entitlementKey` is set.'),
    entitlementKey: z.string().min(1).max(64).optional().describe('Only licences issued for the plan LICENSE entitlement with this key receive the build.'),
  })
  .strict();

async function withUpload(applicationId: string, releaseId: string) {
  const [release, upload] = await Promise.all([
    releasesService.get(applicationId, releaseId),
    prisma.releaseUpload.findUnique({ where: { releaseId } }),
  ]);
  return serializeRelease(release, upload);
}

function actorOf(ctx: OperatorToolContext): ReleaseActor {
  return {
    tenantUserId: ctx.tenantUserId,
    tenantId: ctx.tenantId,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    viaToken: true,
    canPublish: ctx.canPublishReleases === true,
  };
}

async function change(ctx: OperatorToolContext, input: z.infer<typeof ReleaseArgs>, patch: UpdateReleaseInput) {
  const app = await loadAppInTenant(ctx, input.applicationId, 'billing-write');
  const actor = actorOf(ctx);
  let before: Release | undefined;
  const after = await releasesService.update(app.id, input.releaseId, patch, (locked) => {
    refuseTokenPublishing(actor, changesWhoGetsIt(patch, locked.status === 'PUBLISHED'));
    before = locked;
  });
  if (before) {
    recordReleaseChange(actor, app.id, { version: after.version, channel: after.channel, file: fileOf(after) }, {
      status: { from: before.status, to: after.status },
      rollout: { from: before.rolloutPercentage, to: after.rolloutPercentage },
    });
  }
  return withUpload(app.id, input.releaseId);
}

function fileOf(release: { id: string; platform: string; arch: string; format: string }) {
  return { id: release.id, platform: release.platform, arch: release.arch, format: release.format };
}

export const operatorReleaseTools: OperatorTool[] = [
  defineTool({
    name: 'list_releases',
    description:
      `An application's releases in every status, newest release date first. ${RELEASE_SHAPE} Each carries the ` +
      'stored `artifactUrl`, `sha512` and `size`; no download link is issued. Returns `{ releases, total }`.',
    args: z
      .object({
        applicationId: ApplicationIdArg,
        limit: z.number().int().min(1).max(LIST_MAX).default(25),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'read');
      const { items, total } = await releasesService.list(app.id, { take: input.limit, skip: input.offset });
      const uploads = await prisma.releaseUpload.findMany({ where: { releaseId: { in: items.map((r) => r.id) } } });
      const byRelease = new Map(uploads.map((upload) => [upload.releaseId, upload]));
      return { releases: items.map((release) => serializeRelease(release, byRelease.get(release.id))), total };
    },
  }),
  defineTool({
    name: 'get_release',
    description: `One release by id. ${RELEASE_SHAPE} Refused with RELEASE_NOT_FOUND for an id that is not in the application.`,
    args: ReleaseArgs,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'read');
      return withUpload(app.id, input.releaseId);
    },
  }),
  defineTool({
    name: 'get_release_overview',
    description:
      'What an application offers right now. `newest` has one entry per channel and platform that has a published ' +
      'release: `version` is the newest published version and `rolloutPercentage` its rollout; below 100 it is a ' +
      'staged rollout, and `fullRolloutVersion` is the version installs outside it are offered (null when no ' +
      'version is at 100: they are offered nothing). `publishedVersions` counts the versions published there. `drafts` counts releases waiting to be published. `manifestMirror` lists the public ' +
      'copies of the signed manifest and changelog with whether each is out of date, or is null when the ' +
      'deployment keeps none. Storage usage and limits are not returned.',
    args: z.object({ applicationId: ApplicationIdArg }).strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, input) => {
      const app = await loadAppInTenant(ctx, input.applicationId, 'read');
      const { newest, drafts, manifestMirror } = await releasesService.overview(app.id, { seesWorkspace: false });
      return { newest, drafts, manifestMirror };
    },
  }),
  defineTool({
    name: 'create_release',
    description:
      `Register a release for a file that is already hosted, by its https address. ${RELEASE_SHAPE} Rekey records ` +
      '`artifactUrl`, `sha512` and `size` as given and does not fetch the file, so a wrong hash reaches customers ' +
      'as a download that fails its check. It is a DRAFT unless `status` is PUBLISHED. To upload a file through ' +
      'Rekey use the CLI or the panel: this tool takes no upload. Refused with RELEASE_EXISTS when the same ' +
      'version, channel, platform, arch and format is registered, RELEASE_VERSION_BUILD_METADATA for a version ' +
      'with a `+` suffix, RELEASE_MINIMUM_VERSION_ABOVE_VERSION, and RELEASE_ARTIFACT_URL_MANAGED for an address ' +
      'inside the managed release storage. Returns the release.',
    write: true,
    args: CreateReleaseArgs,
    run: async (ctx, { applicationId, ...body }) => {
      const app = await loadAppInTenant(ctx, applicationId, 'billing-write');
      const parsed = CreateReleaseInput.safeParse(body);
      if (!parsed.success) {
        const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
        throw new RekeyError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `Invalid arguments for create_release: ${detail}.`,
          fix: "Check the arguments against create_release's inputSchema in tools/list.",
        });
      }
      const actor = actorOf(ctx);
      refuseTokenPublishing(actor, addingChangesWhoGetsIt(parsed.data));
      const release = await releasesService.create(app.id, parsed.data);
      recordReleaseFile(actor, app.id, 'release.created', {
        version: release.version,
        channel: release.channel,
        file: fileOf(release),
        status: release.status,
      });
      return serializeRelease(release, null);
    },
  }),
  defineTool({
    name: 'publish_release',
    description:
      'Publish a release: its version is offered on its channel and platform from now, to the share of installs ' +
      'its `rolloutPercentage` names, and appears in the public manifest and changelog unless it has an ' +
      '`entitlementKey`. A release that is already published stays as it is. A release whose file was uploaded ' +
      'through Rekey is refused with RELEASE_UPLOAD_NOT_VERIFIED while its file is being checked and ' +
      'RELEASE_UPLOAD_FAILED_CHECK when the check failed. To limit who gets it first, call set_release_rollout ' +
      'before publishing. Returns the release.',
    write: true,
    args: ReleaseArgs,
    annotations: { idempotentHint: true },
    run: (ctx, input) => change(ctx, input, { status: 'PUBLISHED' }),
  }),
  defineTool({
    name: 'withdraw_release',
    description:
      'Stop offering a release. Every offer of it and every new download link stops at once; its record and its ' +
      'file are kept, and publish_release brings it back. A presigned link already issued works until it expires, ' +
      'five minutes at most; a link to a file outside the configured release storage is the stored address and ' +
      'cannot be revoked; a copy of the manifest already fetched can be cached for five minutes. It withdraws this ' +
      'one file: a version with several files stays on offer through the others until each is withdrawn. ' +
      'Returns the release.',
    write: true,
    args: ReleaseArgs,
    annotations: { idempotentHint: true },
    run: (ctx, input) => change(ctx, input, { status: 'WITHDRAWN' }),
  }),
  defineTool({
    name: 'set_release_rollout',
    description:
      'Set the share of installs offered a version, 1 to 100. It applies to every file of that version on the ' +
      "release's channel and platform, published or not, and can be raised or lowered at any time. Installs outside " +
      'it are offered the newest version at 100, or nothing when none is. Lowering it stops offering the version to ' +
      'installs now outside it, which are then offered the older version at 100: an app that installs only a newer ' +
      'version keeps the one it has, but an electron-updater app that sets `channel` goes back unless it also sets ' +
      '`allowDowngrade = false`. 100 offers it to everyone. To offer it to nobody, call withdraw_release. Returns the release.',
    write: true,
    args: ReleaseArgs.extend({ rolloutPercentage: RolloutArg.describe('1 to 100. 100 is everyone.') }).strict(),
    annotations: { idempotentHint: true },
    run: (ctx, { rolloutPercentage, ...input }) => change(ctx, input, { rolloutPercentage }),
  }),
];
