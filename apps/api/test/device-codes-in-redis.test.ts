/** The Redis side of the device code store and its wrong-code limit: the API suites run on the in-process fallback. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import {
  answerDeviceRequest,
  findDeviceRequest,
  issueDeviceCode,
  peekDeviceCode,
  pollDeviceCode,
  type DeviceApproval,
} from '../src/modules/mcp/device-codes.js';
import { countingWrongCodes, WRONG_CODES_PER_ACCOUNT } from '../src/modules/mcp/device-code-attempts.js';

const APPROVAL: DeviceApproval = {
  endUserId: 'eu_1',
  scope: 'openid',
  resource: null,
  organizationId: null,
  authTime: 1,
  sessionsInvalidBefore: null,
};

describe('device codes in Redis', () => {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/4', { lazyConnect: true, maxRetriesPerRequest: 1 });
  let reachable = false;
  beforeAll(async () => {
    reachable = await redis.connect().then(() => true, () => false);
  });
  afterAll(() => redis.disconnect());

  const applicationId = `redis-${Math.random().toString(36).slice(2)}`;
  const request = { applicationId, clientId: 'c1', scope: 'openid' };
  const mine = async () => (await redis.keys('oauth:device*')).sort();

  it('keeps neither code, expires both entries, and hands an approval over once', async (ctx) => {
    if (!reachable) ctx.skip();
    const before = new Set(await mine());
    const { deviceCode, userCode } = await issueDeviceCode(request, redis);
    const added = (await mine()).filter((k) => !before.has(k));
    expect(added).toHaveLength(2);
    const dump = JSON.stringify([added, await redis.hgetall(added.find((k) => k.startsWith('oauth:device:'))!)]);
    expect(dump).not.toContain(deviceCode);
    expect(dump).not.toContain(userCode);
    for (const key of added) expect(await redis.ttl(key)).toBeGreaterThan(590);

    expect(await findDeviceRequest(applicationId, userCode, redis)).toEqual(request);
    expect(await findDeviceRequest('another', userCode, redis)).toBeNull();
    expect(await peekDeviceCode(deviceCode, redis)).toEqual(request);
    expect(await pollDeviceCode(deviceCode, redis)).toEqual({ state: 'pending' });
    expect(await pollDeviceCode(deviceCode, redis)).toEqual({ state: 'slow_down' });

    const answers = await Promise.all([
      answerDeviceRequest(applicationId, userCode, APPROVAL, redis),
      answerDeviceRequest(applicationId, userCode, APPROVAL, redis),
    ]);
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(await findDeviceRequest(applicationId, userCode, redis)).toBeNull();

    await redis.hset(added.find((k) => k.startsWith('oauth:device:'))!, 'nextPollAt', '0');
    const polls = await Promise.all([pollDeviceCode(deviceCode, redis), pollDeviceCode(deviceCode, redis)]);
    expect(polls.map((p) => p.state).sort()).toEqual(['approved', 'unknown']);
    expect(polls.find((p) => p.state === 'approved')).toEqual({ state: 'approved', approval: APPROVAL });
  });

  it('remembers a refusal and an expired code', async (ctx) => {
    if (!reachable) ctx.skip();
    const denied = await issueDeviceCode(request, redis);
    expect(await answerDeviceRequest(applicationId, denied.userCode, 'denied', redis)).toBe(true);
    expect(await pollDeviceCode(denied.deviceCode, redis)).toEqual({ state: 'denied' });

    const before = new Set(await mine());
    const late = await issueDeviceCode(request, redis);
    const key = (await mine()).find((k) => !before.has(k) && k.startsWith('oauth:device:'))!;
    await redis.hset(key, 'expiresAt', String(Date.now() - 1));
    expect(await pollDeviceCode(late.deviceCode, redis)).toEqual({ state: 'expired' });
  });

  it('counts wrong codes sent at once, not right ones, and forgets them with the window', async (ctx) => {
    if (!reachable) ctx.skip();
    const who = { applicationId, endUserId: 'eu_1', address: '203.0.113.9' };
    for (let i = 0; i < WRONG_CODES_PER_ACCOUNT + 5; i++) {
      expect(await countingWrongCodes(who, async () => 'found', redis)).toBe('found');
    }
    const guesses = await Promise.allSettled(
      Array.from({ length: WRONG_CODES_PER_ACCOUNT + 5 }, () => countingWrongCodes(who, async () => null, redis)),
    );
    expect(guesses.filter((g) => g.status === 'fulfilled')).toHaveLength(WRONG_CODES_PER_ACCOUNT);
    const key = `oauth:device-wrong:${applicationId}:account:eu_1`;
    expect(await redis.pttl(key)).toBeGreaterThan(0);
    expect(await redis.get(key)).toBe(String(WRONG_CODES_PER_ACCOUNT));
  });
});
