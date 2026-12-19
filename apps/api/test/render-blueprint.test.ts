/**
 * The Render Blueprint and the Dockerfile agree.
 *
 * Render builds a Dockerfile's last stage and cannot name another, so each
 * service in `render.yaml` picks its image with the `REKEY_SERVICE` build
 * argument and starts it with its own command. Neither file is checked against
 * the other by anything else: rename a runtime stage or move a server entry
 * point, and the compose deployments keep working while the Render one builds
 * the wrong image or fails to start.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8').replaceAll('\r\n', '\n');

const dockerfile = read('Dockerfile');
const blueprint = read('render.yaml');

/** The line that opens an app's runtime stage in the Dockerfile. */
const runtimeStage = (app: string): RegExp => new RegExp(`^FROM [^ ]+ AS ${app}-runtime$`, 'm');

/** One block of `render.yaml` per web service, keyed by the app it builds. */
const services = new Map(
  blueprint
    .split(/^ {2}- type: web$/m)
    .slice(1)
    .map((block) => [/key: REKEY_SERVICE\n\s+value: (\S+)/.exec(block)?.[1] ?? '', block] as const),
);

describe('Render Blueprint', () => {
  it('builds the api, the panel and the portal', () => {
    expect([...services.keys()].sort()).toEqual(['api', 'panel', 'portal']);
  });

  it('ends the Dockerfile on the stage REKEY_SERVICE names', () => {
    expect(dockerfile.trimEnd().split('\n').at(-1)).toBe('FROM ${REKEY_SERVICE}-runtime AS service');
    for (const app of services.keys()) expect(dockerfile).toMatch(runtimeStage(app));
  });

  it.each([
    ['api', 'apps/api/dist/index.js'],
    ['panel', 'apps/panel/server.js'],
    ['portal', 'apps/portal/server.js'],
  ])('starts the %s with the entry point its image runs', (app, entry) => {
    const stage = dockerfile.split(runtimeStage(app))[1]!.split(/^FROM /m)[0]!;
    expect(stage).toContain(entry);
    expect(services.get(app)).toMatch(new RegExp(`dockerCommand: .*exec node ${entry}`));
  });

  it('gives Render each start script bare, after /bin/sh -c', () => {
    // Render runs the rest of the line as the script. Quoted, the shell reads
    // it as one command name and the service exits 127 on start.
    for (const block of services.values()) {
      expect(/dockerCommand: '(.*)'$/m.exec(block)?.[1]).toMatch(/^\/bin\/sh -c [^'"]/);
    }
  });

  it('migrates before the api starts, not from its start command', () => {
    const api = services.get('api')!;
    expect(api).toMatch(/preDeployCommand: .*prisma migrate deploy/);
    expect(/dockerCommand: (.*)/.exec(api)![1]).not.toContain('migrate');
  });
});
