/**
 * Sign-ins started on a device with no browser of its own (RFC 8628), from the
 * moment it asks for a code until it collects its tokens.
 *
 * Two entries per request, both keyed by a hash, so a dump of the store yields
 * no code that works: the request under the device code (256 random bits), and
 * a pointer to it under the user code. The user code is short enough to try
 * every value of, so its key is an HMAC under a server secret. Redis in
 * production; an in-process map when there is no Redis client (tests).
 */

import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { redisOrUnavailable, requiredRedis } from '../../lib/redis-fail-closed.js';

export const DEVICE_CODE_TTL_SECONDS = 10 * 60;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;

/** Kept this long past expiry, so a late poll hears `expired_token` rather than that its code never existed. */
const EXPIRED_REMEMBERED_SECONDS = 5 * 60;

/** A client that waits the full interval can still arrive early by the difference between two trips. */
const POLL_JITTER_MS = 500;

/** No vowels, so no words, and no digits, so nothing that reads as a letter (RFC 8628 §6.1). */
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE = new RegExp(`^[${USER_CODE_ALPHABET}]{8}$`);

const PREFIX = 'oauth:device:';
const USER_PREFIX = 'oauth:device-user:';

export interface DeviceRequest {
  applicationId: string;
  clientId: string;
  /** The scope the client asked for, re-granted when the user is asked so a setting changed in between still applies. */
  scope?: string | undefined;
  /** Canonical URI of the MCP server the client named. Absent means the hosted account tools. */
  resource?: string | undefined;
}

export interface DeviceApproval {
  endUserId: string;
  scope: string;
  resource: string | null;
  organizationId: string | null;
  /** Milliseconds: when the user signed in, for `auth_time`. */
  authTime: number;
  /** `EndUser.sessionsInvalidBefore` that sign-in stood on, in milliseconds. A later stamp ends the approval. */
  sessionsInvalidBefore: number | null;
}

export type DevicePoll =
  | { state: 'unknown' | 'expired' | 'slow_down' | 'pending' | 'denied' }
  | { state: 'approved'; approval: DeviceApproval };

interface StoredDevice {
  request: string;
  status: 'pending' | 'approved' | 'denied';
  expiresAt: number;
  nextPollAt: number;
  approval: string;
}

const devices = new Map<string, StoredDevice>();
const userCodes = new Map<string, { deviceKey: string; expiresAt: number }>();

/** Answers a pending request once: 1 recorded, 0 already answered or gone. The user code stops working either way it is answered. */
const DECIDE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'status') ~= 'pending' then return 0 end
redis.call('HSET', KEYS[1], 'status', ARGV[1], 'approval', ARGV[2])
redis.call('DEL', KEYS[2])
return 1
`;

/** One poll. An approved request is deleted as it is read, so two polls cannot both collect it. */
const POLL_SCRIPT = `
local r = redis.call('HMGET', KEYS[1], 'status', 'expiresAt', 'nextPollAt', 'approval')
if not r[1] then return {'unknown', ''} end
if tonumber(r[2]) <= tonumber(ARGV[1]) then return {'expired', ''} end
if tonumber(r[3]) > tonumber(ARGV[1]) then return {'slow_down', ''} end
if r[1] == 'approved' then
  redis.call('DEL', KEYS[1])
  return {'approved', r[4]}
end
redis.call('HSET', KEYS[1], 'nextPollAt', ARGV[2])
return {r[1], ''}
`;

/** Redis, or null for the in-process fallback. Production without Redis is refused: each replica would hold its own codes. */
function deviceKeyOf(deviceCode: string): string {
  return PREFIX + createHash('sha256').update(deviceCode).digest('hex');
}

function userKeyOf(applicationId: string, userCode: string): string {
  return USER_PREFIX + createHmac('sha256', env.JWT_SECRET).update(`device-code:${applicationId}:${userCode}`).digest('hex');
}

/**
 * The eight letters of a user code however it was typed, or null when it
 * cannot be one.
 *
 * @example
 * normalizeUserCode(' wdjb mjht'); // 'WDJBMJHT'
 * normalizeUserCode('hello'); // null
 */
export function normalizeUserCode(typed: unknown): string | null {
  if (typeof typed !== 'string' || typed.length > 64) return null;
  const code = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return USER_CODE.test(code) ? code : null;
}

/** @example formatUserCode('WDJBMJHT'); // 'WDJB-MJHT' */
export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function randomUserCode(): string {
  return Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join('');
}

function sweepMemory(now: number): void {
  for (const [k, v] of devices) if (v.expiresAt + EXPIRED_REMEMBERED_SECONDS * 1000 <= now) devices.delete(k);
  for (const [k, v] of userCodes) if (v.expiresAt <= now) userCodes.delete(k);
}

/** Store a validated request. The two codes are returned once and kept nowhere. */
export async function issueDeviceCode(
  request: DeviceRequest,
  redis: Redis | null = requiredRedis(),
): Promise<{ deviceCode: string; userCode: string }> {
  const deviceCode = randomBytes(32).toString('base64url');
  const deviceKey = deviceKeyOf(deviceCode);
  const now = Date.now();
  const expiresAt = now + DEVICE_CODE_TTL_SECONDS * 1000;
  if (!redis) sweepMemory(now);

  let userCode: string;
  for (;;) {
    userCode = randomUserCode();
    const key = userKeyOf(request.applicationId, userCode);
    if (redis) {
      const reserved = await redisOrUnavailable(() => redis.set(key, deviceKey, 'EX', DEVICE_CODE_TTL_SECONDS, 'NX'));
      if (reserved === 'OK') break;
    } else if (!userCodes.has(key)) {
      userCodes.set(key, { deviceKey, expiresAt });
      break;
    }
  }

  const stored: StoredDevice = { request: JSON.stringify(request), status: 'pending', expiresAt, nextPollAt: 0, approval: '' };
  if (redis) {
    await redisOrUnavailable(() =>
      redis
        .multi()
        .hset(deviceKey, { ...stored })
        .expire(deviceKey, DEVICE_CODE_TTL_SECONDS + EXPIRED_REMEMBERED_SECONDS)
        .exec(),
    );
  } else {
    devices.set(deviceKey, stored);
  }
  return { deviceCode, userCode };
}

async function readRequest(deviceKey: string, redis: Redis | null): Promise<DeviceRequest | null> {
  const raw = redis
    ? await redisOrUnavailable(() => redis.hget(deviceKey, 'request'))
    : (devices.get(deviceKey)?.request ?? null);
  return raw ? (JSON.parse(raw) as DeviceRequest) : null;
}

/** The unanswered request a user code belongs to, or null when it is wrong, expired or already answered. */
export async function findDeviceRequest(
  applicationId: string,
  userCode: string,
  redis: Redis | null = requiredRedis(),
): Promise<DeviceRequest | null> {
  const key = userKeyOf(applicationId, userCode);
  if (!redis) sweepMemory(Date.now());
  const deviceKey = redis ? await redisOrUnavailable(() => redis.get(key)) : (userCodes.get(key)?.deviceKey ?? null);
  return deviceKey ? readRequest(deviceKey, redis) : null;
}

/** Record the user's answer. False when there was nothing left to answer, so of two answers only one counts. */
export async function answerDeviceRequest(
  applicationId: string,
  userCode: string,
  answer: DeviceApproval | 'denied',
  redis: Redis | null = requiredRedis(),
): Promise<boolean> {
  const userKey = userKeyOf(applicationId, userCode);
  const status = answer === 'denied' ? 'denied' : 'approved';
  const approval = answer === 'denied' ? '' : JSON.stringify(answer);
  if (redis) {
    const deviceKey = await redisOrUnavailable(() => redis.get(userKey));
    if (!deviceKey) return false;
    return (await redisOrUnavailable(() => redis.eval(DECIDE_SCRIPT, 2, deviceKey, userKey, status, approval))) === 1;
  }
  sweepMemory(Date.now());
  const device = devices.get(userCodes.get(userKey)?.deviceKey ?? '');
  if (device?.status !== 'pending') return false;
  Object.assign(device, { status, approval });
  userCodes.delete(userKey);
  return true;
}

/** What a device code was issued for, without counting as a poll. */
export async function peekDeviceCode(deviceCode: string, redis: Redis | null = requiredRedis()): Promise<DeviceRequest | null> {
  return readRequest(deviceKeyOf(deviceCode), redis);
}

/** One poll with a device code. `approved` is answered once: the request is gone afterwards. */
export async function pollDeviceCode(deviceCode: string, redis: Redis | null = requiredRedis()): Promise<DevicePoll> {
  const key = deviceKeyOf(deviceCode);
  const now = Date.now();
  const nextPollAt = now + DEVICE_POLL_INTERVAL_SECONDS * 1000 - POLL_JITTER_MS;
  if (redis) {
    const [state, approval] = (await redisOrUnavailable(() =>
      redis.eval(POLL_SCRIPT, 1, key, String(now), String(nextPollAt)),
    )) as [DevicePoll['state'], string];
    return state === 'approved' ? { state, approval: JSON.parse(approval) as DeviceApproval } : { state };
  }
  const device = devices.get(key);
  if (!device) return { state: 'unknown' };
  if (device.expiresAt <= now) return { state: 'expired' };
  if (device.nextPollAt > now) return { state: 'slow_down' };
  if (device.status === 'approved') {
    devices.delete(key);
    return { state: 'approved', approval: JSON.parse(device.approval) as DeviceApproval };
  }
  device.nextPollAt = nextPollAt;
  return { state: device.status };
}

export function __resetForTests(): void {
  devices.clear();
  userCodes.clear();
}
