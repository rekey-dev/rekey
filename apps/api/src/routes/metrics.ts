/**
 * GET /metrics: what a Prometheus scraper needs to alert on, across the whole
 * server. Counts only: no product, customer or payment is named.
 *
 * Off unless `METRICS_TOKEN` is set. The token is its own secret so that a
 * monitoring system is never handed `SUPER_ADMIN_KEY`.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { env } from '../config/env.js';
import { RekeyError } from '../lib/error.js';
import { errs } from '../lib/openapi.js';
import { prisma } from '../lib/prisma.js';
import { BUILD_INFO } from '../lib/build-info.js';
import { billingOutboxStatus } from '../modules/billing-log/outbox-status.js';
import { checkDependencies } from './health.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function sameSecret(expected: string, presented: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(expected), digest(presented));
}

interface Metric {
  name: string;
  help: string;
  value: number;
  labels?: Record<string, string>;
}

function render(metrics: Metric[]): string {
  return metrics
    .map(({ name, help, value, labels }) => {
      const set = labels
        ? `{${Object.entries(labels)
            .map(([key, label]) => `${key}="${label.replace(/[\\"\n]/g, '')}"`)
            .join(',')}}`
        : '';
      return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name}${set} ${value}\n`;
    })
    .join('');
}

async function counted(query: () => Promise<number>): Promise<number> {
  try {
    return await query();
  } catch {
    return Number.NaN;
  }
}

export async function metricsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/metrics',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags: ['Health'],
        security: [],
        summary: 'Server-wide counts in Prometheus text format',
        description:
          'Off (404) unless `METRICS_TOKEN` is set on the API. Send it as `Authorization: Bearer <token>`. ' +
          'Gauges: whether Postgres and Redis answer, billing events waiting and failing, webhook deliveries ' +
          'and emails that failed in the last 24 hours, and payments waiting for a decision. Counts only.',
        response: {
          200: { description: 'Prometheus text exposition format.', type: 'string' },
          ...errs({
            401: 'METRICS_TOKEN_INVALID: the `Authorization: Bearer` token is missing or is not `METRICS_TOKEN`.',
            404: 'METRICS_NOT_ENABLED: `METRICS_TOKEN` is not set on the API.',
            429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.',
          }),
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const token = env.METRICS_TOKEN;
      if (!token) {
        throw new RekeyError({
          statusCode: 404,
          code: 'METRICS_NOT_ENABLED',
          message: 'Metrics are not turned on for this server.',
          fix: 'Set METRICS_TOKEN on the API (32 characters or more) and restart it.',
        });
      }
      const header = req.headers.authorization ?? '';
      const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!presented || !sameSecret(token, presented)) {
        reply.header('WWW-Authenticate', 'Bearer');
        throw new RekeyError({
          statusCode: 401,
          code: 'METRICS_TOKEN_INVALID',
          message: 'The metrics token is missing or wrong.',
          fix: 'Send METRICS_TOKEN as `Authorization: Bearer <token>`. SUPER_ADMIN_KEY is not accepted here.',
        });
      }
      reply.type('text/plain; version=0.0.4; charset=utf-8');

      const since = new Date(Date.now() - DAY_MS);
      const dependencies = await checkDependencies(app);
      const outbox = await billingOutboxStatus().catch(() => null);
      const [webhooksFailed, emailsFailed, unapplied] = await Promise.all([
        counted(() => prisma.webhookDelivery.count({ where: { status: 'FAILED', updatedAt: { gte: since } } })),
        counted(() => prisma.emailLog.count({ where: { status: 'error', createdAt: { gte: since } } })),
        counted(() => prisma.unappliedPayment.count({ where: { status: 'OPEN' } })),
      ]);

      return render([
        { name: 'rekey_build_info', help: 'Always 1. The labels name the running build.', value: 1, labels: { version: BUILD_INFO.version, commit: BUILD_INFO.commit } },
        { name: 'rekey_database_up', help: '1 when Postgres answers.', value: dependencies.db === 'ok' ? 1 : 0 },
        { name: 'rekey_redis_up', help: '1 when Redis answers or none is configured.', value: dependencies.redis === 'unreachable' ? 0 : 1 },
        { name: 'rekey_billing_outbox_pending', help: 'Billing events waiting to reach the billing log.', value: outbox ? outbox.pending : Number.NaN },
        { name: 'rekey_billing_outbox_failing', help: 'Billing events that keep failing. Should be 0.', value: outbox ? outbox.failing : Number.NaN },
        { name: 'rekey_webhook_deliveries_failed_24h', help: 'Webhook deliveries to sellers that failed in the last 24 hours.', value: webhooksFailed },
        { name: 'rekey_emails_failed_24h', help: 'Emails a provider refused in the last 24 hours.', value: emailsFailed },
        { name: 'rekey_unapplied_payments_open', help: 'Payments waiting for a seller to refund or apply them.', value: unapplied },
      ]);
    },
  );
}
