/**
 * Release tools of one Application: read the releases, register one by its
 * address, publish, withdraw and stage a rollout.
 *
 * These call the operator routes (`/api/v1/tenant/applications/:id/…`) with
 * the scoped operator token, never the super-admin key. The release storage
 * credentials, the download access setting, uploads and deleting a release
 * have no tool.
 */

import { z } from 'zod';
import type { AdminClient, OperatorNeed } from './client.js';
import { PagingArgs, defineTool, query, type ToolDefinition } from './tool-types.js';

const READ: OperatorNeed = { kind: 'read', scope: 'read' };
const WRITE: OperatorNeed = { kind: 'write', scope: 'applications:write' };

const WRITE_NOTE =
  'Authenticates as a SCOPED operator via REKEY_OPERATOR_TOKEN (never the admin key); the token must carry the `applications:write` scope and belong to the workspace that owns the Application. ';

const RELEASE_SHAPE =
  'A release is one installer file, identified by `version`, `channel`, `platform`, `arch` and `format`. `status` is DRAFT, PUBLISHED or WITHDRAWN, and only a PUBLISHED release is offered or downloadable. ' +
  '`rolloutPercentage` is the share of installs offered its version, 100 meaning everyone; installs outside it are offered the newest version that is at 100. ';

// Copied from the API's release schemas (apps/api/src/modules/releases/release-schemas.ts); test/release-tools.test.ts fails when they drift.
export const RELEASE_PLATFORMS = ['windows', 'mac', 'linux', 'android'] as const;
export const RELEASE_ARCHES = ['x64', 'arm64', 'ia32', 'armv7l', 'universal'] as const;
export const RELEASE_FORMATS = ['exe', 'msi', 'dmg', 'zip', 'pkg', 'appimage', 'deb', 'rpm', 'apk', 'aab', 'tar.gz', 'other'] as const;

const applicationId = z.string().describe("Application id. Must belong to the operator token's workspace.");
const releaseId = z.string().describe('The release id, from list_releases.');
const rolloutPercentage = z.number().int().min(1).max(100);
const ReleaseArgs = z.object({ applicationId, releaseId });

const CreateReleaseArgs = z.object({
  applicationId,
  version: z.string().describe('Semantic version such as 1.4.0. A pre-release needs a channel other than `latest`.'),
  channel: z.string().optional().describe('Lowercase letters and digits. Default `latest`.'),
  platform: z.enum(RELEASE_PLATFORMS),
  arch: z.enum(RELEASE_ARCHES),
  format: z.enum(RELEASE_FORMATS).optional().describe('The installer kind. Default: read from the file extension of `artifactUrl`, `other` when it is none of these.'),
  artifactUrl: z.string().describe('https URL of the file in storage the operator controls. Rekey does not fetch or check it.'),
  sha512: z.string().describe('Base64 SHA-512 of the file, as electron-builder writes it. Apps check their download against it.'),
  size: z.number().int().positive().describe('Size of the file in bytes.'),
  status: z.enum(['DRAFT', 'PUBLISHED']).optional().describe('Default DRAFT, which offers it to nobody until publish_release.'),
  rolloutPercentage: rolloutPercentage
    .optional()
    .describe("1 to 100. Default: the percentage the version already has on this channel and platform, or 100 for the version's first file. Naming one sets it on every file of the version there."),
  minimumVersion: z.string().optional().describe("Installs below this version must update. Not above the release's own version."),
  releaseDate: z.string().optional().describe('ISO 8601 with its zone. Default: now.'),
  notes: z.string().optional().describe('Release notes. Public in the changelog once published, unless `entitlementKey` is set.'),
  entitlementKey: z.string().optional().describe('Only licences issued for the plan LICENSE entitlement with this key receive the build.'),
});

function releases(id: string, rest = ''): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(id)}/releases${rest}`;
}

function patch(client: AdminClient, args: z.infer<typeof ReleaseArgs>, body: Record<string, unknown>): Promise<unknown> {
  return client.requestAsOperator('PATCH', releases(args.applicationId, `/${encodeURIComponent(args.releaseId)}`), body, WRITE);
}

interface ReleaseOverview {
  newest: unknown;
  drafts: unknown;
  manifestMirror: unknown;
}

/** Erased to the base tool type so `tools.ts` can list them beside the others. */
export const releaseTools: Array<ToolDefinition<z.ZodRawShape>> = [
  defineTool({
    name: 'list_releases',
    description:
      `An Application's releases in every status, newest release date first. ${RELEASE_SHAPE}` +
      'Each carries the stored `artifactUrl`, `sha512` and `size`; no download link is issued. Returns `{items, total, limit, offset}`. Uses REKEY_OPERATOR_TOKEN (`read`).',
    inputSchema: z.object({ applicationId, ...PagingArgs }),
    execute: (c, args) => c.requestAsOperator('GET', releases(args.applicationId, query({ limit: args.limit, offset: args.offset })), undefined, READ),
  }),
  defineTool({
    name: 'get_release',
    description: `One release by id. ${RELEASE_SHAPE}Uses REKEY_OPERATOR_TOKEN (\`read\`).`,
    inputSchema: ReleaseArgs,
    execute: (c, args) => c.requestAsOperator('GET', releases(args.applicationId, `/${encodeURIComponent(args.releaseId)}`), undefined, READ),
  }),
  defineTool({
    name: 'get_release_overview',
    description:
      'What an Application offers right now. `newest` has one entry per channel and platform with a published release: `version` is the newest published version and `rolloutPercentage` its rollout; ' +
      'below 100 it is a staged rollout, and `fullRolloutVersion` is the version installs outside it are offered (null when no version is at 100: they are offered nothing). `publishedVersions` counts the versions published there. ' +
      '`drafts` counts releases waiting to be published. `manifestMirror` lists the public copies of the signed manifest and changelog with whether each is out of date, or is null when the deployment keeps none. ' +
      'Storage usage and limits are not returned. Uses REKEY_OPERATOR_TOKEN (`read`).',
    inputSchema: z.object({ applicationId }),
    execute: async (c, args) => {
      const path = `/api/v1/tenant/applications/${encodeURIComponent(args.applicationId)}/release-overview`;
      const { newest, drafts, manifestMirror } = await c.requestAsOperator<ReleaseOverview>('GET', path, undefined, READ);
      return { newest, drafts, manifestMirror };
    },
  }),
  defineTool({
    name: 'create_release',
    description:
      `WRITE: Register a release for a file that is already hosted, by its https address. ${RELEASE_SHAPE}` +
      'Rekey records `artifactUrl`, `sha512` and `size` as given and does not fetch the file, so a wrong hash reaches customers as a download that fails its check. ' +
      'It is a DRAFT unless `status` is PUBLISHED. This tool takes no upload: to upload a file through Rekey use the CLI or the panel. ' +
      WRITE_NOTE +
      'Use this only when the user explicitly asks to register a release.',
    inputSchema: CreateReleaseArgs,
    // The REST route defaults to PUBLISHED; this tool never publishes unless asked.
    execute: (c, { applicationId: id, status, ...body }) => c.requestAsOperator('POST', releases(id), { ...body, status: status ?? 'DRAFT' }, WRITE),
  }),
  defineTool({
    name: 'publish_release',
    description:
      'WRITE: Publish a release: its version is offered on its channel and platform from now, to the share of installs its `rolloutPercentage` names, ' +
      'and appears in the public manifest and changelog unless it has an `entitlementKey`. To limit who gets it first, call set_release_rollout before publishing. ' +
      WRITE_NOTE +
      'Use this only when the user explicitly asks to publish a release.',
    inputSchema: ReleaseArgs,
    execute: (c, args) => patch(c, args, { status: 'PUBLISHED' }),
  }),
  defineTool({
    name: 'withdraw_release',
    description:
      'WRITE: Stop offering a release. Every offer of it and every new download link stops at once; its record and its file are kept, and publish_release brings it back. ' +
      'A download link already issued can keep working, and a copy of the manifest already fetched can be cached for five minutes. ' +
      'It withdraws this one file: a version with several files stays on offer through the others until each is withdrawn. ' +
      WRITE_NOTE +
      'Use this only when the user explicitly asks to withdraw a release.',
    inputSchema: ReleaseArgs,
    execute: (c, args) => patch(c, args, { status: 'WITHDRAWN' }),
  }),
  defineTool({
    name: 'set_release_rollout',
    description:
      "WRITE: Set the share of installs offered a version, 1 to 100. It applies to every file of that version on the release's channel and platform, published or not, and can be raised or lowered at any time. " +
      'Installs outside it are offered the newest version at 100, or nothing when none is. Lowering it stops offering the version to installs now outside it, which are then offered the older version at 100: ' +
      'an app that installs only a newer version keeps the one it has, but an electron-updater app that sets `channel` goes back unless it also sets `allowDowngrade = false`. ' +
      'To offer it to nobody, call withdraw_release. ' +
      WRITE_NOTE +
      'Use this only when the user explicitly asks to change a rollout.',
    inputSchema: ReleaseArgs.extend({ rolloutPercentage: rolloutPercentage.describe('1 to 100. 100 is everyone.') }),
    execute: (c, { rolloutPercentage: percentage, ...args }) => patch(c, args, { rolloutPercentage: percentage }),
  }),
];
