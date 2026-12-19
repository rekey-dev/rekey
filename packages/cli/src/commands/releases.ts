/**
 * `rekey releases …`, the installers an Application offers. Made for CI.
 *
 *   rekey releases upload dist/* --app <id> --release-version 1.4.0
 *       [--platform windows] [--arch x64] [--channel latest] [--format exe]
 *       [--notes text | --notes-file path] [--minimum-version 1.2.0]
 *       [--publish [--rollout-percentage 10]] [--wait-seconds 600]
 *   rekey releases publish 1.4.0 --app <id> [--channel latest] [--rollout-percentage 10]
 *   rekey releases list --app <id>
 *   rekey releases withdraw <releaseId> --app <id>
 *   rekey releases rollout <releaseId> --app <id> --percentage 50
 *
 * `upload` hashes each file, sends it straight to the bucket (the
 * Application's own, or the deployment's managed storage) and registers it as
 * a draft. Rekey then checks each stored file against its hash. `--publish`,
 * or a later `publish`, puts every file of the version live at once. The version flag is `--release-version`
 * because `--version` prints the CLI version wherever it appears. These call
 * the operator routes, so they need REKEY_OPERATOR_TOKEN; publishing and
 * rollout and withdrawing also need its `releases:publish` scope.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Command } from 'commander';
import { guessInstaller, isBuildToolFile, readSignatureText, signedFileName, type Paged } from '@rekey.dev/node';
import { ok, fail, readGlobalOpts, type OutputContext } from '../lib/output.js';
import { listQuery, operatorCall, operatorRequest, readListOpts, withListOptions, type OperatorScope } from '../lib/api.js';
import { appPath, readChoice, readInteger } from '../lib/input.js';

const PLATFORMS = ['windows', 'mac', 'linux', 'android'] as const;
const ARCHES = ['x64', 'arm64', 'ia32', 'armv7l', 'universal'] as const;
const FORMATS = ['exe', 'msi', 'dmg', 'zip', 'pkg', 'appimage', 'deb', 'rpm', 'apk', 'aab', 'tar.gz', 'other'] as const;
const POLL_MS = 2000;
const PUBLISH_SCOPES: readonly OperatorScope[] = ['applications:write', 'releases:publish'];

/** A release as the operator routes return it. */
export interface ReleaseRow {
  id: string;
  version: string;
  channel: string;
  platform: string;
  arch: string;
  format: string;
  status: 'DRAFT' | 'PUBLISHED' | 'WITHDRAWN';
  size: number;
  /** Below 100 the version is on a staged rollout. */
  rolloutPercentage: number;
  artifactUrl: string;
  upload: null | { storage: 'MANAGED' | 'OWN'; status: 'PENDING' | 'VERIFIED' | 'FAILED'; failure: string | null; publishWhenVerified: boolean };
}

interface IssuedUpload {
  uploadId: string;
  method: 'PUT';
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

/**
 * One release as a line.
 *
 * @example
 * releaseLine(release); // 'rel_1  1.4.0  latest  windows/x64  exe  PUBLISHED  81234567 bytes  file verified'
 */
export function releaseLine(release: ReleaseRow): string {
  const file = release.upload === null ? 'hosted elsewhere' : `file ${release.upload.status.toLowerCase()}`;
  return [
    release.id,
    release.version,
    release.channel,
    `${release.platform}/${release.arch}`,
    release.format,
    release.status,
    `${release.size} bytes`,
    file,
    ...(release.rolloutPercentage < 100 ? [`rollout ${release.rolloutPercentage}%`] : []),
  ].join('  ');
}

/** Size and base64 SHA-512 of a file, read as a stream so its size does not matter. */
async function fingerprint(ctx: OutputContext, file: string): Promise<{ size: number; sha512: string }> {
  try {
    const { size } = await stat(file);
    const hash = createHash('sha512');
    await pipeline(createReadStream(file), hash);
    return { size, sha512: hash.digest('base64') };
  } catch (err) {
    fail(ctx, {
      code: 'CLI_RELEASES_FILE_UNREADABLE',
      message: `Cannot read "${file}": ${err instanceof Error ? err.message : String(err)}`,
      fix: 'Pass the path of the built installer, as a file this process may read.',
    });
  }
}

/**
 * PUT the file to the presigned address. `fetch` would send a stream chunked,
 * and a bucket needs the length it signed for, so this is a plain request.
 */
function sendFile(file: string, size: number, upload: IssuedUpload): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(upload.url);
    const req = (target.protocol === 'http:' ? httpRequest : httpsRequest)(
      target,
      { method: 'PUT', headers: { ...upload.headers, 'content-length': String(size) } },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          if (body.length < 2000) body += chunk.toString();
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    pipeline(createReadStream(file), req).catch(reject);
  });
}

async function readNotes(ctx: OutputContext, opts: { notes?: string; notesFile?: string }): Promise<string | undefined> {
  if (opts.notes !== undefined && opts.notesFile !== undefined) {
    fail(ctx, {
      code: 'CLI_RELEASES_NOTES_TWICE',
      message: '--notes and --notes-file were both given.',
      fix: 'Pass one of them.',
    });
  }
  if (opts.notesFile === undefined) return opts.notes;
  return readFile(opts.notesFile, 'utf8').catch((err: unknown) =>
    fail(ctx, {
      code: 'CLI_RELEASES_FILE_UNREADABLE',
      message: `Cannot read "${opts.notesFile}": ${err instanceof Error ? err.message : String(err)}`,
      fix: 'Pass --notes-file the path of a text file this process may read.',
    }),
  );
}

const ROLLOUT_PERCENTAGE = { code: 'CLI_RELEASES_ROLLOUT_PERCENTAGE_INVALID', what: 'The rollout percentage' };

interface UploadOpts {
  app: string;
  releaseVersion: string;
  platform?: string;
  arch?: string;
  channel?: string;
  format?: string;
  notes?: string;
  notesFile?: string;
  minimumVersion?: string;
  rolloutPercentage?: string;
  publish?: boolean;
  waitSeconds: string;
}

interface Installer {
  file: string;
  platform: (typeof PLATFORMS)[number];
  arch: (typeof ARCHES)[number];
  format: (typeof FORMATS)[number] | undefined;
  signature: string | undefined;
}

/** A version as `PATCH /release-versions/{version}` answers it. */
interface ReleaseVersionRow {
  version: string;
  channel: string;
  status: string;
  rolloutPercentage: number;
  files: ReleaseRow[];
}

/** Installers to upload, and what was left out as not one: build-tool output and directories. */
interface InstallerList {
  installers: Installer[];
  skipped: string[];
}

async function isDirectory(ctx: OutputContext, file: string): Promise<boolean> {
  try {
    return (await stat(file)).isDirectory();
  } catch (err) {
    fail(ctx, {
      code: 'CLI_RELEASES_FILE_UNREADABLE',
      message: `Cannot read "${file}": ${err instanceof Error ? err.message : String(err)}`,
      fix: 'Pass the path of the built installer, as a file this process may read.',
    });
  }
}

async function readSignature(ctx: OutputContext, file: string): Promise<string> {
  const text = readSignatureText(await readText(ctx, file));
  if (text !== null) return text;
  fail(ctx, {
    code: 'CLI_RELEASES_SIGNATURE_INVALID',
    message: `"${path.basename(file)}" is not a signature Rekey can keep: printable text of up to 4096 characters. Nothing was uploaded.`,
    fix: 'Pass a text signature such as a minisign .sig or an armoured .asc, or leave it out.',
  });
}

/**
 * Sort the arguments into installers and their detached signatures, and say
 * what each installer is: the flags when given, otherwise its file name.
 * Build-tool output such as `latest.yml` or `.blockmap`, and directories such
 * as `win-unpacked/`, are skipped, so `dist/*` works as it is. Every
 * signature is read and checked here, before any file is sent.
 */
async function readInstallers(ctx: OutputContext, files: string[], opts: UploadOpts): Promise<InstallerList> {
  const signatures = new Map<string, string>();
  const installers: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const name = path.basename(file);
    if ((await isDirectory(ctx, file)) || isBuildToolFile(name)) skipped.push(file);
    else if (signedFileName(name) === null) installers.push(file);
    else signatures.set(signedFileName(name)!, await readSignature(ctx, file));
  }
  for (const signed of signatures.keys()) {
    if (!installers.some((file) => path.basename(file) === signed)) {
      fail(ctx, {
        code: 'CLI_RELEASES_SIGNATURE_UNMATCHED',
        message: `A signature for "${signed}" was given, and that installer was not.`,
        fix: `Pass the installer too, named exactly "${signed}", or leave its .sig out.`,
      });
    }
  }
  if (installers.length === 0) {
    fail(ctx, {
      code: 'CLI_RELEASES_NO_INSTALLER',
      message: `No installer was given${skipped.length > 0 ? `; skipped as not installers: ${skipped.join(', ')}` : ', only signatures'}.`,
      fix: 'Pass the installer files, such as dist/*.',
    });
  }
  const several = installers.length > 1;
  return {
    skipped,
    installers: installers.map((file) => {
      const guess = guessInstaller(path.basename(file));
      const platformName = opts.platform ?? guess.platform;
      if (platformName === null) {
        fail(ctx, {
          code: 'CLI_RELEASES_PLATFORM_UNKNOWN',
          message: `"${path.basename(file)}" does not say which platform it is for.`,
          fix: several
            ? 'Upload that file on its own with --platform, or rename it so the name says the platform, such as -mac or -win.'
            : 'Pass --platform, or rename the file so the name says the platform, such as -mac or -win.',
        });
      }
      return {
        file,
        platform: readChoice(ctx, platformName, PLATFORMS, { code: 'CLI_RELEASES_PLATFORM_INVALID', what: '--platform' }),
        arch: readChoice(ctx, opts.arch ?? guess.arch, ARCHES, { code: 'CLI_RELEASES_ARCH_INVALID', what: '--arch' }),
        format:
          opts.format !== undefined
            ? readChoice(ctx, opts.format, FORMATS, { code: 'CLI_RELEASES_FORMAT_INVALID', what: '--format' })
            : guess.format === 'other'
              ? undefined
              : guess.format,
        signature: signatures.get(path.basename(file)),
      };
    }),
  };
}

async function readText(ctx: OutputContext, file: string): Promise<string> {
  return readFile(file, 'utf8').catch((err: unknown) =>
    fail(ctx, {
      code: 'CLI_RELEASES_FILE_UNREADABLE',
      message: `Cannot read "${file}": ${err instanceof Error ? err.message : String(err)}`,
      fix: 'Pass the path of a file this process may read.',
    }),
  );
}

/** Send one installer to the bucket and register it as a draft. */
async function stage(ctx: OutputContext, installer: Installer, opts: UploadOpts, notes: string | undefined): Promise<ReleaseRow> {
  const { size, sha512 } = await fingerprint(ctx, installer.file);
  const named = {
    version: opts.releaseVersion,
    platform: installer.platform,
    arch: installer.arch,
    ...(opts.channel !== undefined && { channel: opts.channel }),
    ...(installer.format !== undefined && { format: installer.format }),
  };
  const upload = await operatorRequest<IssuedUpload>({
    ctx,
    method: 'POST',
    path: appPath(opts.app, '/release-uploads'),
    // The release is named here too, so one that already exists is refused before the file is sent.
    body: { fileName: path.basename(installer.file), size, sha512, ...named },
    scope: opts.publish === true ? PUBLISH_SCOPES : 'applications:write',
  });
  const sent = await sendFile(installer.file, size, upload).catch((err: unknown) => ({ status: 0, body: err instanceof Error ? err.message : String(err) }));
  if (sent.status < 200 || sent.status >= 300) {
    fail(ctx, {
      code: 'CLI_RELEASES_UPLOAD_REFUSED',
      message: `The bucket did not take "${path.basename(installer.file)}" (${sent.status === 0 ? 'no answer' : `HTTP ${sent.status}`}): ${sent.body.replace(/\s+/g, ' ').slice(0, 300)}`,
      fix: 'Run the command again: it asks for a new address. If the bucket is your own, check that its stored key may write objects.',
    });
  }
  return operatorRequest<ReleaseRow>({
    ctx,
    method: 'POST',
    path: appPath(opts.app, '/releases'),
    body: {
      ...named,
      uploadId: upload.uploadId,
      status: 'DRAFT',
      ...(notes !== undefined && { notes }),
      ...(opts.minimumVersion !== undefined && { minimumVersion: opts.minimumVersion }),
      ...(installer.signature !== undefined && { signature: installer.signature }),
    },
    scope: 'applications:write',
  });
}

async function settle(ctx: OutputContext, app: string, staged: ReleaseRow[], waitSeconds: number): Promise<ReleaseRow[]> {
  const giveUpAt = Date.now() + waitSeconds * 1000;
  let rows = staged;
  while (rows.some((r) => r.upload?.status === 'PENDING') && Date.now() < giveUpAt) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    rows = await Promise.all(
      rows.map((r) =>
        r.upload?.status === 'PENDING'
          ? operatorRequest<ReleaseRow>({ ctx, method: 'GET', path: appPath(app, `/releases/${r.id}`), scope: 'read' })
          : r,
      ),
    );
  }
  return rows;
}

/** The request that publishes a version. */
function publishRequest(ctx: OutputContext, app: string, version: string, channel: string | undefined, rolloutPercentage: number | undefined) {
  const query = channel === undefined ? '' : `?channel=${encodeURIComponent(channel)}`;
  return {
    ctx,
    method: 'PATCH' as const,
    path: appPath(app, `/release-versions/${encodeURIComponent(version)}${query}`),
    body: { status: 'PUBLISHED', ...(rolloutPercentage !== undefined && { rolloutPercentage }) },
    scope: PUBLISH_SCOPES,
  };
}

function printSkipped(skipped: readonly string[]): void {
  for (const file of skipped) process.stdout.write(`Skipped, not an installer: ${file}\n`);
}

/**
 * Stage every installer of a version as a draft, wait for Rekey to check each
 * stored file, then publish them all at once when `--publish` is given. No
 * file goes live before its siblings are checked.
 */
async function upload(ctx: OutputContext, files: string[], opts: UploadOpts): Promise<void> {
  const waitSeconds = readInteger(ctx, opts.waitSeconds, { code: 'CLI_RELEASES_WAIT_INVALID', what: '--wait-seconds' }, 0, 3600);
  const rolloutPercentage =
    opts.rolloutPercentage === undefined ? undefined : readInteger(ctx, opts.rolloutPercentage, ROLLOUT_PERCENTAGE, 1, 100);
  if (rolloutPercentage !== undefined && opts.publish !== true) {
    fail(ctx, {
      code: 'CLI_RELEASES_ROLLOUT_WITHOUT_PUBLISH',
      message: '--rollout-percentage applies when the version is published, and --publish was not given.',
      fix: 'Add --publish, or set the rollout later with `rekey releases publish <version> --rollout-percentage n`.',
    });
  }
  const notes = await readNotes(ctx, opts);
  const { installers, skipped } = await readInstallers(ctx, files, opts);

  const staged: ReleaseRow[] = [];
  for (const installer of installers) staged.push(await stage(ctx, installer, opts, notes));
  const rows = await settle(ctx, opts.app, staged, opts.publish === true ? Math.max(waitSeconds, 1) : waitSeconds);

  const failed = rows.find((r) => r.upload?.status === 'FAILED');
  if (failed) {
    fail(ctx, {
      code: 'CLI_RELEASES_FILE_CHECK_FAILED',
      message: `Release ${failed.id} was registered but can never be published: ${failed.upload?.failure ?? 'the stored file is not the one that was hashed.'} Nothing was published.`,
      fix: 'Delete it in the panel, then upload again. The file must not change between hashing and upload.',
    });
  }
  const pending = rows.filter((r) => r.upload?.status === 'PENDING');
  if (pending.length > 0 && (opts.publish === true || waitSeconds > 0)) {
    fail(ctx, {
      code: 'CLI_RELEASES_FILE_CHECK_PENDING',
      message: `${pending.length} file(s) of ${opts.releaseVersion} were still being checked after ${waitSeconds} seconds.${opts.publish === true ? ' Nothing was published.' : ''}`,
      fix: `Run \`rekey releases publish ${opts.releaseVersion} --app ${opts.app}\` once \`rekey releases list\` shows them verified.`,
    });
  }
  if (opts.publish !== true) {
    ok(ctx, { releases: rows, skipped }, (d) => {
      printSkipped(d.skipped);
      for (const release of d.releases) process.stdout.write(`${releaseLine(release)}\n`);
      process.stdout.write(`\nStaged as a draft. Publish with: rekey releases publish ${opts.releaseVersion} --app ${opts.app}\n`);
    });
    return;
  }
  const published = await operatorCall<ReleaseVersionRow>(publishRequest(ctx, opts.app, opts.releaseVersion, opts.channel, rolloutPercentage));
  if (!published.ok && published.error.code === 'OPERATOR_SCOPE_INSUFFICIENT') {
    fail(ctx, {
      code: 'CLI_RELEASES_PUBLISH_SCOPE_MISSING',
      message: `Every file of ${opts.releaseVersion} is uploaded and staged as a draft, and nothing was published: this token lacks the releases:publish scope.`,
      fix: `Run \`rekey releases publish ${opts.releaseVersion} --app ${opts.app}\` with a token that has the releases:publish scope, or publish the version in the panel.`,
    });
  }
  if (!published.ok) fail(ctx, published.error);
  ok(ctx, { version: published.data, skipped }, (d) => {
    printSkipped(d.skipped);
    for (const release of d.version.files) process.stdout.write(`${releaseLine(release)}\n`);
  });
}

export function registerReleasesCommand(program: Command): void {
  const releases = program.command('releases').description('Installers an Application offers: upload and publish from CI, list, withdraw, stage a rollout');

  releases
    .command('upload <files...>')
    .description('Upload the installers of one version, and their .sig or .asc signatures, as a draft. With --publish, publish them together once Rekey has checked every stored file')
    .requiredOption('--app <id>', 'Application id')
    .requiredOption('--release-version <version>', 'Semantic version of the release, e.g. 1.4.0')
    .option('--platform <platform>', `${PLATFORMS.join(', ')}. Default: read from each file name`)
    .option('--arch <arch>', `${ARCHES.join(', ')}. Default: read from each file name, x64 when it does not say`)
    .option('--channel <channel>', 'Release channel (the API default is latest)')
    .option('--format <format>', `Installer format, when the file name does not say: ${FORMATS.join(', ')}`)
    .option('--notes <text>', 'Release notes')
    .option('--notes-file <path>', 'Read the release notes from a file')
    .option('--minimum-version <version>', 'Installs below this version must update')
    .option('--publish', "Publish the version once every file is checked. A personal access token needs the 'releases:publish' scope")
    .option('--rollout-percentage <n>', 'With --publish: offer the version to this percentage of installs, 1 to 100')
    .option('--wait-seconds <n>', 'How long to wait for the file checks. 0 returns as soon as the files are registered', '600')
    .action(async function (this: Command, files: string[], opts: UploadOpts) {
      await upload(readGlobalOpts(this), files, opts);
    });

  releases
    .command('publish <version>')
    .description('Publish every file of a version at once')
    .requiredOption('--app <id>', 'Application id')
    .option('--channel <channel>', 'Release channel (default latest)')
    .option('--rollout-percentage <n>', 'Offer the version to this percentage of installs, 1 to 100')
    .action(async function (this: Command, version: string, opts: { app: string; channel?: string; rolloutPercentage?: string }) {
      const ctx = readGlobalOpts(this);
      const rolloutPercentage =
        opts.rolloutPercentage === undefined ? undefined : readInteger(ctx, opts.rolloutPercentage, ROLLOUT_PERCENTAGE, 1, 100);
      const published = await operatorRequest<ReleaseVersionRow>(publishRequest(ctx, opts.app, version, opts.channel, rolloutPercentage));
      ok(ctx, { version: published }, (d) => {
        for (const release of d.version.files) process.stdout.write(`${releaseLine(release)}\n`);
      });
    });

  withListOptions(
    releases.command('list').description('List releases, newest first').requiredOption('--app <id>', 'Application id'),
  ).action(async function (this: Command, opts: { app: string; limit?: string; offset?: string }) {
    const ctx = readGlobalOpts(this);
    const data = await operatorRequest<Paged<ReleaseRow>>({
      ctx,
      method: 'GET',
      path: appPath(opts.app, `/releases${listQuery(readListOpts(ctx, opts))}`),
      scope: 'read',
    });
    ok(ctx, { releases: data.items, page: data.page }, (d) => {
      if (d.releases.length === 0) {
        process.stdout.write('(no releases)\n');
        return;
      }
      for (const release of d.releases) process.stdout.write(`${releaseLine(release)}\n`);
      if (d.page.hasMore) {
        process.stdout.write(`\nShowing ${d.releases.length} of ${d.page.total}. Pass --offset ${d.page.offset + d.page.limit} for the next page.\n`);
      }
    });
  });

  releases
    .command('withdraw <releaseId>')
    .description('Stop offering a release. Its file is kept; delete the release in the panel to delete the file')
    .requiredOption('--app <id>', 'Application id')
    .action(async function (this: Command, releaseId: string, opts: { app: string }) {
      const ctx = readGlobalOpts(this);
      const release = await operatorRequest<ReleaseRow>({
        ctx,
        method: 'PATCH',
        path: appPath(opts.app, `/releases/${encodeURIComponent(releaseId)}`),
        body: { status: 'WITHDRAWN' },
        scope: PUBLISH_SCOPES,
      });
      ok(ctx, { release }, (d) => process.stdout.write(`${releaseLine(d.release)}\n`));
    });

  releases
    .command('rollout <releaseId>')
    .description('Set the percentage of installs offered a version. It applies to every file of that version on the channel and platform')
    .requiredOption('--app <id>', 'Application id')
    .requiredOption('--percentage <n>', '1 to 100. 100 offers the version to everyone')
    .action(async function (this: Command, releaseId: string, opts: { app: string; percentage: string }) {
      const ctx = readGlobalOpts(this);
      const release = await operatorRequest<ReleaseRow>({
        ctx,
        method: 'PATCH',
        path: appPath(opts.app, `/releases/${encodeURIComponent(releaseId)}`),
        body: { rolloutPercentage: readInteger(ctx, opts.percentage, ROLLOUT_PERCENTAGE, 1, 100) },
        scope: PUBLISH_SCOPES,
      });
      ok(ctx, { release }, (d) => process.stdout.write(`${releaseLine(d.release)}\n`));
    });
}
