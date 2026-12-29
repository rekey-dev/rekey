import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { dependencyUnavailablePayload, RekeyError } from './error.js';
import { getRedis } from './redis.js';

/**
 * Redis for state that must not be served from one process's memory in
 * production. Null only outside production, where callers fall back to memory.
 *
 * @example
 *   const redis = requiredRedis();
 */
export function requiredRedis(): Redis | null {
  const redis = getRedis();
  if (!redis && env.NODE_ENV === 'production') throw new RekeyError(dependencyUnavailablePayload('redis'));
  return redis;
}

/**
 * Run a Redis call, answering 503 when Redis fails instead of going without it.
 *
 * @example
 *   const n = await redisOrUnavailable(() => redis.incr(key));
 */
export async function redisOrUnavailable<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(dependencyUnavailablePayload('redis'));
  }
}
