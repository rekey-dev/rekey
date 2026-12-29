/**
 * How many wrong user codes one account, and one address, may try.
 *
 * A user code is eight letters, so what keeps a stranger from landing on
 * someone else's sign-in is that guesses run out. Counted before the code is
 * looked up and handed back when it was right, so guesses sent at once cannot
 * slip past the limit together. Fails closed, like the rest of the auth tier.
 */

import type { Redis } from 'ioredis';
import { rateLimitedAfter } from '../../lib/rate-limit.js';
import { redisOrUnavailable, requiredRedis } from '../../lib/redis-fail-closed.js';

export const WRONG_CODES_PER_ACCOUNT = 10;
export const WRONG_CODES_PER_ADDRESS = 30;
const WINDOW_MS = 15 * 60 * 1000;
const PREFIX = 'oauth:device-wrong:';

/** The count, this attempt included, and the milliseconds left in the window. */
const COUNT_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}
`;
/** An expired window has nothing to hand back, and a bare DECR would leave a counter that never expires. */
const HAND_BACK_SCRIPT = `if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('DECR', KEYS[1]) end return 0`;

const memory = new Map<string, { count: number; expiresAt: number }>();

async function count(key: string, redis: Redis | null): Promise<{ count: number; ttlMs: number }> {
  if (redis) {
    const [n, ttlMs] = (await redisOrUnavailable(() => redis.eval(COUNT_SCRIPT, 1, key, String(WINDOW_MS)))) as [number, number];
    return { count: n, ttlMs };
  }
  const now = Date.now();
  for (const [k, v] of memory) if (v.expiresAt <= now) memory.delete(k);
  const entry = memory.get(key) ?? { count: 0, expiresAt: now + WINDOW_MS };
  entry.count += 1;
  memory.set(key, entry);
  return { count: entry.count, ttlMs: entry.expiresAt - now };
}

async function handBack(key: string, redis: Redis | null): Promise<void> {
  if (redis) {
    await redisOrUnavailable(() => redis.eval(HAND_BACK_SCRIPT, 1, key));
    return;
  }
  const entry = memory.get(key);
  if (entry) entry.count -= 1;
}

/**
 * Run `lookUp` as one attempt at a user code. A null answer is a wrong code
 * and stays counted. Throws RATE_LIMITED once the account or the address has
 * used up its wrong ones, without looking anything up.
 *
 * @example
 * const request = await countingWrongCodes({ applicationId, endUserId, address: req.ip }, () => findDeviceRequest(applicationId, code));
 */
export async function countingWrongCodes<T>(
  who: { applicationId: string; endUserId: string; address: string | null },
  lookUp: () => Promise<T | null>,
  redis: Redis | null = requiredRedis(),
): Promise<T | null> {
  const limits = [
    { key: `${PREFIX}${who.applicationId}:account:${who.endUserId}`, max: WRONG_CODES_PER_ACCOUNT },
    ...(who.address === null
      ? []
      : [{ key: `${PREFIX}${who.applicationId}:address:${who.address}`, max: WRONG_CODES_PER_ADDRESS }]),
  ];
  const counted = await Promise.all(limits.map(async (l) => ({ ...l, ...(await count(l.key, redis)) })));
  const giveBack = () => Promise.all(counted.map((c) => handBack(c.key, redis)));
  const over = counted.find((c) => c.count > c.max);
  if (over) {
    await giveBack();
    throw rateLimitedAfter(over.ttlMs, over.max);
  }
  const found = await lookUp();
  if (found !== null) await giveBack();
  return found;
}

export function __resetForTests(): void {
  memory.clear();
}
