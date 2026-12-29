/**
 * Rekey on Railway: the API, operator panel and customer portal from this
 * repository's Dockerfile, with Railway Postgres and Redis.
 *
 *   cd .railway && npm install && cd ..
 *   railway link
 *   railway config plan     # shows what would change
 *   railway config apply
 *
 * See docs/deploy-railway.md. A value between `${{` and `}}` is filled in by
 * Railway when a service starts.
 */

import { defineRailway, github, postgres, project, redis, service } from 'railway/iac';

const REPOSITORY = 'rekey-dev/rekey';
const source = github(REPOSITORY, { branch: 'main' });
const dockerfile = { builder: 'DOCKERFILE' as const, dockerfilePath: 'Dockerfile' };

const API_PUBLIC = 'https://${{api.RAILWAY_PUBLIC_DOMAIN}}';
const PANEL_PUBLIC = 'https://${{panel.RAILWAY_PUBLIC_DOMAIN}}';
const PORTAL_PUBLIC = 'https://${{portal.RAILWAY_PUBLIC_DOMAIN}}';
const API_PRIVATE = 'http://${{api.RAILWAY_PRIVATE_DOMAIN}}:3030';

const generated = (length: number, alphabet?: string) => ({
  generator: alphabet ? `\${{secret(${length}, "${alphabet}")}}` : `\${{secret(${length})}}`,
  isSealed: true,
});
const HEX = 'abcdef0123456789';

export default defineRailway(() => {
  const db = postgres('postgres', { volume: { backupSchedules: ['DAILY'] } });
  const cache = redis('redis');

  const api = service('api', {
    source,
    build: dockerfile,
    preDeploy: 'pnpm --filter @rekey.dev/api exec prisma migrate deploy --schema ../../prisma/schema.prisma',
    start: 'node apps/api/dist/index.js',
    healthcheck: '/health/live',
    healthcheckTimeout: 120,
    env: {
      // Picks the image stage the Dockerfile builds.
      REKEY_SERVICE: 'api',
      PORT: '3030',
      // Railway's private network is IPv6.
      HOST: '::',
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
      JWT_SECRET: generated(64),
      SUPER_ADMIN_KEY: generated(64),
      INTERNAL_CALLER_SECRET: generated(64),
      // 64 hex characters. Copy it somewhere safe after the first deploy:
      // provider credentials and signing keys cannot be read back without it.
      ENCRYPTION_KEY: generated(64, HEX),
      API_URL: API_PUBLIC,
      PUBLIC_WEBHOOK_BASE_URL: API_PUBLIC,
      PANEL_URL: PANEL_PUBLIC,
      PUBLIC_PORTAL_URL: PORTAL_PUBLIC,
      CORS_ALLOWED_ORIGINS: `${PANEL_PUBLIC},${PORTAL_PUBLIC}`,
      // No open sign-up page: the first account is made with the admin key.
      OPERATOR_SIGNUP_MODE: 'invite',
      WORKSPACE_CREATION: 'disabled',
      OPERATOR_MCP_ENABLED: 'true',
    },
  });

  const panel = service('panel', {
    source,
    build: dockerfile,
    start: 'node apps/panel/server.js',
    healthcheck: '/login',
    healthcheckTimeout: 120,
    env: {
      REKEY_SERVICE: 'panel',
      PORT: '3031',
      HOSTNAME: '::',
      REKEY_URL: API_PRIVATE,
      INTERNAL_CALLER_SECRET: api.env.INTERNAL_CALLER_SECRET,
      PANEL_URL: PANEL_PUBLIC,
      NEXT_PUBLIC_API_URL: API_PUBLIC,
      NEXT_PUBLIC_APP_URL: PANEL_PUBLIC,
    },
  });

  const portal = service('portal', {
    source,
    build: dockerfile,
    start: 'node apps/portal/server.js',
    healthcheck: '/healthz',
    healthcheckTimeout: 120,
    env: {
      REKEY_SERVICE: 'portal',
      PORT: '3050',
      HOSTNAME: '::',
      REKEY_URL: API_PRIVATE,
      INTERNAL_CALLER_SECRET: api.env.INTERNAL_CALLER_SECRET,
      PORTAL_BASE_URL: PORTAL_PUBLIC,
    },
  });

  return project('rekey', { resources: [db, cache, api, panel, portal] });
});
