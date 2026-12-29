/**
 * Emails a workspace's owners when one of its webhook endpoints gave up on
 * deliveries in the past 24 hours: one email per endpoint per day.
 */

import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { panelBaseUrl } from '../../lib/panel-url.js';
import { prisma } from '../../lib/prisma.js';
import { operatorRecipients } from '../billing/unapplied-payments.service.js';
import { emailService } from '../email/email.service.js';
import { recentlyGivenUpOn } from './failed-deliveries.js';

export const FAILING_ENDPOINT_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const ONE_ALERT_PER_SECONDS = 24 * 60 * 60;
const RETRY_REFUSED_EMAIL_AFTER_SECONDS = 60 * 60;

type ClaimRedis = Pick<Redis, 'set' | 'expire'>;

/** Stands in for Redis where there is none, which is only the test suite. */
const processClaims = new Map<string, number>();

async function claimAlert(redis: ClaimRedis | null, key: string): Promise<boolean> {
  if (redis) return (await redis.set(key, '1', 'EX', ONE_ALERT_PER_SECONDS, 'NX')) === 'OK';
  if ((processClaims.get(key) ?? 0) > Date.now()) return false;
  processClaims.set(key, Date.now() + ONE_ALERT_PER_SECONDS * 1000);
  return true;
}

async function shortenClaim(redis: ClaimRedis | null, key: string): Promise<void> {
  if (redis) await redis.expire(key, RETRY_REFUSED_EMAIL_AFTER_SECONDS);
  else processClaims.set(key, Date.now() + RETRY_REFUSED_EMAIL_AFTER_SECONDS * 1000);
}

/** An endpoint URL can carry a token in its query, which does not belong in email. */
function withoutQuery(url: string): string {
  return url.split(/[?#]/, 1)[0]!;
}

function endpointPage(applicationId: string, endpointId: string): string {
  const panel = (env.PANEL_URL ?? panelBaseUrl())?.replace(/\/$/, '');
  return panel ? `${panel}/applications/${applicationId}/webhooks/${endpointId}?status=FAILED` : '';
}

function lastAnswer(delivery: { responseStatus: number | null } | null): string {
  if (!delivery) return 'unknown';
  return delivery.responseStatus === null ? 'no answer' : `HTTP ${delivery.responseStatus}`;
}

async function alertOwners(
  endpoint: { id: string; url: string; applicationId: string; application: { name: string; tenantId: string } },
  failedCount: number,
  now: Date,
  log: FastifyBaseLogger,
): Promise<'sent' | 'not_sent' | 'refused'> {
  const latest = await prisma.webhookDelivery.findFirst({
    where: { endpointId: endpoint.id, ...recentlyGivenUpOn(now) },
    orderBy: { updatedAt: 'desc' },
    select: { responseStatus: true },
  });
  let result: 'sent' | 'not_sent' | 'refused' = 'not_sent';
  for (const to of await operatorRecipients(endpoint.applicationId)) {
    const outcome = await emailService.dispatchSystem({
      eventKey: 'webhook_endpoint_failing',
      to,
      tenantId: endpoint.application.tenantId,
      variables: {
        productName: endpoint.application.name,
        endpointUrl: withoutQuery(endpoint.url),
        failedCount: String(failedCount),
        lastAnswer: lastAnswer(latest),
        webhooksUrl: endpointPage(endpoint.applicationId, endpoint.id),
      },
    });
    if (outcome.kind === 'sent') {
      result = 'sent';
      continue;
    }
    if (outcome.kind === 'error' && result === 'not_sent') result = 'refused';
    log.warn({ endpointId: endpoint.id, outcome: outcome.kind }, 'failing webhook endpoint: owner not told');
  }
  return result;
}

/**
 * Tell owners about every endpoint that gave up on deliveries in the past 24
 * hours and has not been reported in that time. Returns how many endpoints
 * were reported. Safe on several replicas: the claim is atomic, and with Redis
 * unreachable the sweep throws before sending anything.
 *
 * @example
 *   await alertFailingWebhookEndpoints(getRedis(), app.log);
 */
export async function alertFailingWebhookEndpoints(
  redis: ClaimRedis | null,
  log: FastifyBaseLogger,
  now = new Date(),
): Promise<number> {
  const failing = await prisma.webhookDelivery.groupBy({
    by: ['endpointId'],
    where: { ...recentlyGivenUpOn(now), endpoint: { enabled: true, application: { disabledAt: null } } },
    _count: { _all: true },
  });
  let reported = 0;
  for (const { endpointId, _count } of failing) {
    const claim = `webhook:failing-alert:${endpointId}`;
    if (!(await claimAlert(redis, claim))) continue;
    try {
      const endpoint = await prisma.webhookEndpoint.findUnique({
        where: { id: endpointId },
        select: { id: true, url: true, applicationId: true, application: { select: { name: true, tenantId: true } } },
      });
      if (!endpoint) continue;
      const result = await alertOwners(endpoint, _count._all, now, log);
      if (result === 'sent') reported += 1;
      if (result === 'refused') await shortenClaim(redis, claim);
    } catch (err) {
      log.warn({ err, endpointId }, 'failing webhook endpoint: alert failed');
      await shortenClaim(redis, claim);
    }
  }
  return reported;
}
