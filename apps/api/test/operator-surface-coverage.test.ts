/**
 * Every operator route says where else it is offered: which MCP tool does its
 * work, and whether the panel reaches it, or why not. Read from the live route
 * table, like `route-access-completeness.test.ts`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { accessDeclarationRequired } from '../src/lib/route-access.js';
import { allOperatorTools } from '../src/modules/tenant-mcp/tenant-mcp-server.js';
import {
  IN_THE_PANEL_AT,
  NOT_AN_MCP_TOOL,
  NOT_IN_THE_PANEL,
  PACKAGE_TOOL_ROUTES,
  ROUTES_WITHOUT_A_TOOL,
  TOOLS_WITHOUT_A_ROUTE,
  TOOL_ROUTES,
} from '../src/modules/tenant-mcp/surface-coverage.js';

const PANEL_SRC = join(__dirname, '../../panel/src');

function sourceUnder(dir: string): string {
  let text = '';
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) text += sourceUnder(path);
    else if (/\.tsx?$/.test(name)) text += `${readFileSync(path, 'utf8')}\n`;
  }
  return text;
}

/** The fixed end of a route's path, which a caller has to spell out: `/mfa/remove`, or `api-keys` for `/api-keys/:keyId`. */
function pathTail(route: string): string {
  const tail: string[] = [];
  for (const segment of route.split(' ')[1]!.split('/').reverse()) {
    if (segment.startsWith(':')) {
      if (tail.length > 0) break;
      continue;
    }
    tail.unshift(segment);
  }
  return tail.join('/');
}

describe('operator routes, MCP tools and the panel', () => {
  let app: FastifyInstance;
  let routes: string[];

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
    routes = app.routeAccess
      .filter((r) => accessDeclarationRequired(r.url))
      .flatMap((r) => (Array.isArray(r.method) ? r.method : [r.method]).filter((m) => m !== 'HEAD').map((m) => `${m} ${r.url}`));
  });
  afterAll(async () => {
    await app.close();
  });

  const toolRoutes = (): Set<string> => new Set([...Object.values(TOOL_ROUTES), ...Object.values(PACKAGE_TOOL_ROUTES)].flat());

  it('every route has an MCP tool, or a reason it has none', () => {
    expect(routes.length).toBeGreaterThan(200);
    const covered = toolRoutes();
    const unaccounted = routes.filter((r) => !covered.has(r) && !(r in NOT_AN_MCP_TOOL));
    expect(
      unaccounted,
      'name the tool in TOOL_ROUTES, or say why there is none in WITHOUT_A_TOOL (modules/tenant-mcp/surface-coverage.ts)',
    ).toEqual([]);
  });

  it('every route is reachable from the panel, or has a reason it is not', () => {
    const panel = sourceUnder(PANEL_SRC) + sourceUnder(join(__dirname, '../../support/src'));
    const unreached = routes.filter((r) => !panel.includes(pathTail(r)) && !(r in NOT_IN_THE_PANEL) && !(r in IN_THE_PANEL_AT));
    expect(
      unreached,
      'no panel or support-portal source mentions this path: add the screen, name the file in IN_THE_PANEL_AT, or say why not in NOT_IN_THE_PANEL',
    ).toEqual([]);
    for (const [route, file] of Object.entries(IN_THE_PANEL_AT)) {
      const lastSegment = pathTail(route).split('/').pop()!;
      expect(readFileSync(join(PANEL_SRC, file), 'utf8'), `${file} no longer calls ${route}`).toContain(`/${lastSegment}`);
    }
  });

  it('every tool names the routes it stands for, or says why it stands alone', () => {
    const names = allOperatorTools.map((t) => t.name);
    const unexplained = names.filter((n) => !(n in TOOL_ROUTES) && !(n in TOOLS_WITHOUT_A_ROUTE));
    expect(unexplained, 'add the tool to TOOL_ROUTES or TOOLS_WITHOUT_A_ROUTE').toEqual([]);
    const gone = [...Object.keys(TOOL_ROUTES), ...Object.keys(TOOLS_WITHOUT_A_ROUTE)].filter((n) => !names.includes(n));
    expect(gone, 'this file names a tool that no longer exists').toEqual([]);
    const packageSource = sourceUnder(join(__dirname, '../../../packages/mcp/src'));
    const notInThePackage = Object.keys(PACKAGE_TOOL_ROUTES).filter((n) => !packageSource.includes(`name: '${n}'`));
    expect(notInThePackage, '@rekey.dev/mcp no longer has this tool').toEqual([]);
  });

  it('names only routes that exist, and decides each route once', () => {
    const live = new Set(routes);
    const named = [...toolRoutes(), ...ROUTES_WITHOUT_A_TOOL, ...Object.keys(NOT_IN_THE_PANEL), ...Object.keys(IN_THE_PANEL_AT)];
    expect(named.filter((r) => !live.has(r)), 'a route named here is no longer registered').toEqual([]);
    const covered = toolRoutes();
    const twice = ROUTES_WITHOUT_A_TOOL.filter((r, i) => covered.has(r) || ROUTES_WITHOUT_A_TOOL.indexOf(r) !== i);
    expect(twice, 'decided twice').toEqual([]);
    for (const reason of [...Object.values(NOT_AN_MCP_TOOL), ...Object.values(NOT_IN_THE_PANEL), ...Object.values(TOOLS_WITHOUT_A_ROUTE)]) {
      expect(reason.trim().length).toBeGreaterThan(20);
    }
  });
});
