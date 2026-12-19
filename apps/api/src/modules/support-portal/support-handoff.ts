/**
 * Signing in to the support portal from a panel session.
 *
 * The panel and the portal are separate hosts with separate cookies, so an
 * agent signed in to the panel would otherwise sign in a second time. Instead:
 *
 *   1. The portal starts the flow (`GET /<slug>/session/start`): it puts a
 *      random state in a cookie of its own (`__Host-`, httpOnly, holding the
 *      slug and where to go next as well) and sends the browser to the panel
 *      with only the state's SHA-256 (the "binding").
 *   2. The panel (`GET /support-agent/handoff`), with its session, asks for a
 *      code (`POST /tenant/support-portal/handoff`), bound to the operator,
 *      the panel session it came from, the Application and its slug, and the
 *      binding.
 *   3. The panel answers with a page that POSTs the code to
 *      `<portal>/<slug>/session/handoff` (a form that submits itself, with a
 *      button for a browser that runs no script). The portal spends it
 *      (`POST /tenant/auth/support-handoff`) with the state from its cookie
 *      and sets its own session.
 *
 * The code: 256 random bits, stored only as its SHA-256, in Redis under a
 * 60-second expiry, taken with GETDEL so it is spent exactly once. It is
 * never logged, never put in a security event, and never in a URL.
 *
 * ## Threat model
 *
 * Who can have a code minted: a browser session of the operator, for a portal
 * they may use (`portal-access.ts`), bound to a binding the caller names.
 * Personal access tokens and MCP clients cannot. Any web page can make a
 * signed-in operator's browser open the panel's handoff URL with a binding of
 * its choosing, so "the operator's own browser, for a binding an attacker
 * picked" is a case to design for (a forced mint).
 *
 * Who can spend one: whoever presents it, within 60 seconds, once, for the
 * slug it was minted for, together with a state whose SHA-256 is its binding.
 * Every presentation spends it, refused or not, so a code is tried once.
 *
 * What a forced mint gains the attacker: nothing. They know the state S whose
 * hash they bound the code to, but never see the code. It exists on the
 * panel's server and in the body of the page the panel serves to the
 * operator's own browser, which posts it to this deployment's portal
 * (`SUPPORT_PORTAL_URL`, not a parameter). It is never in a URL, so no access
 * log, log drain, history entry or Referer carries it; and another site
 * cannot read a panel response. The portal spends every well-formed code it
 * is handed, with the browser's own state, or with a state that cannot match
 * when the browser has none: the operator's browser does not hold S (below),
 * so the code is refused and gone in the same step.
 *
 * What an attacker who plants or lacks the cookie gains: nothing. Without
 * the cookie the code is spent and refused, as above. The cookie is
 * `__Host-`: only the portal's own origin, over HTTPS, can set it, not a
 * sibling subdomain and not a network attacker on plain HTTP. The portal sets
 * it only in `session/start`, to a fresh random state it never shows anyone,
 * and reads the slug back out of it, so a cookie for one portal does not
 * spend a code for another. The most a page can do is make a browser start a
 * fresh sign-in, which ends with that browser signed in as its own operator.
 *
 * Login CSRF (signing a victim in as the attacker): the attacker can mint a
 * code for their own account, bound to their own state, and make the victim's
 * browser post it to the portal. The victim's browser holds a different state
 * or none, so it is refused. Doing better needs the attacker's state in the
 * victim's cookie, which `__Host-` rules out.
 *
 * Plain-HTTP development on loopback is the one exception: there the cookie
 * cannot be `__Host-` or `Secure`, carries a plain name and is `SameSite=Lax`
 * (the panel and the portal are both on `localhost`, one site), and the
 * planting protection above does not hold. See `apps/support/src/lib/handoff.ts`.
 *
 * What spending a code respects: the operator still exists; nothing ended
 * every session since the code was issued (`sessionsInvalidBefore`, held
 * under the same lock as any sign-in); the panel session it came from is
 * still live; the operator is still a member of the workspace and may still
 * use this portal (`portal-access.ts`). The new session is an ordinary
 * operator session (`typ: to_access`). No session claims a second factor:
 * the portal's two-factor rule asks whether the account has one, on every
 * request, so a session made this way is held to it exactly like one made by
 * signing in on the portal's own page.
 *
 * ## Where codes live
 *
 * Redis, like every other short-lived credential (`lib/redis.ts`). The
 * in-process map below is the test suite's, which runs without Redis; in
 * production a missing or failing Redis refuses the step with 503
 * `DEPENDENCY_UNAVAILABLE` rather than holding codes in one replica's memory,
 * the same posture as `modules/auth/emailed-code.ts`.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { dependencyUnavailablePayload, RekeyError } from '../../lib/error.js';
import { getRedis } from '../../lib/redis.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { tenantAuthService, type AuthSessionResult, type TenantDeviceContext } from '../tenant-auth/tenant-auth.service.js';
import { portalAccessFor, portalLook, type PortalAccess } from './portal-access.js';

/** How long a code lives. Long enough for a redirect and a form post, short enough to be useless once seen. */
export const HANDOFF_TTL_SECONDS = 60;

const KEY_PREFIX = 'support-portal:handoff:';

/** A binding is the base64url SHA-256 of the portal's own random value: 43 characters. */
const BINDING = /^[A-Za-z0-9_-]{43}$/;
/** A code is 32 random bytes, base64url: 43 characters. */
const CODE = /^[A-Za-z0-9_-]{43}$/;

interface HandoffRecord {
  tenantUserId: string;
  tenantId: string;
  applicationId: string;
  slug: string;
  binding: string;
  /** `sessionsInvalidBefore` when the code was issued, in milliseconds; 0 for none. */
  stamp: number;
  /** The panel session the code came from, when its token named one. */
  sessionId: string | null;
}

const memory = new Map<string, { value: string; expiresAt: number }>();

function sweep(now: number): void {
  for (const [k, v] of memory) if (v.expiresAt <= now) memory.delete(k);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The base64url SHA-256 of a value: what the portal sends as the binding, and checks the cookie against. */
export function handoffBinding(state: string): string {
  return createHash('sha256').update(state).digest('base64url');
}

/** Redis, or null for the in-process map. Production without Redis is refused: each replica would hold its own codes. */
function codeStore(): Redis | null {
  const redis = getRedis();
  if (!redis && env.NODE_ENV === 'production') throw new RekeyError(dependencyUnavailablePayload('redis'));
  return redis;
}

/** A Redis error refuses the step (503) instead of answering 500. */
async function failClosed<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(dependencyUnavailablePayload('redis'));
  }
}

async function store(code: string, record: HandoffRecord): Promise<void> {
  const key = KEY_PREFIX + digest(code);
  const value = JSON.stringify(record);
  const redis = codeStore();
  if (!redis) {
    sweep(Date.now());
    memory.set(key, { value, expiresAt: Date.now() + HANDOFF_TTL_SECONDS * 1000 });
    return;
  }
  await failClosed(() => redis.set(key, value, 'EX', HANDOFF_TTL_SECONDS));
}

/** Read and delete in one step: two requests with one code cannot both get it. */
async function take(code: string): Promise<HandoffRecord | null> {
  const key = KEY_PREFIX + digest(code);
  const redis = codeStore();
  let value: string | null;
  if (!redis) {
    sweep(Date.now());
    value = memory.get(key)?.value ?? null;
    memory.delete(key);
  } else {
    value = await failClosed(() => redis.getdel(key));
  }
  if (value === null) return null;
  try {
    return JSON.parse(value) as HandoffRecord;
  } catch {
    return null;
  }
}

/** Test seam: forget every code held in memory. */
export function __resetHandoffsForTests(): void {
  memory.clear();
}

function handoffInvalid(): RekeyError {
  return new RekeyError({
    statusCode: 401,
    code: 'SUPPORT_HANDOFF_INVALID',
    message: 'This sign-in code is unknown, expired, already used, or was not started in this browser.',
    fix: 'Start again from the support portal sign-in page, or open the portal from the Rekey panel.',
  });
}

export function supportPortalNotFound(): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'SUPPORT_PORTAL_NOT_FOUND',
    message: 'No support portal is available for this address.',
    fix: 'Check the URL. If you are the operator, switch the support portal on in the Application settings.',
  });
}

/**
 * Says nothing about the Application: not its name, and not whether its
 * portal is on. A member who may not use a portal learns only that.
 */
export function supportPortalNoLevel(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'SUPPORT_PORTAL_NO_LEVEL',
    message: 'You hold no support level on this Application.',
    fix: 'Ask a workspace owner or admin to add you to its support team.',
  });
}

/**
 * Answered only to someone who may use the portal, with its public title
 * (what its sign-in page shows anyone while it is on).
 */
export function supportPortalDisabled(application: { name: string; portalBranding: unknown; supportConfig: unknown }): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'SUPPORT_PORTAL_DISABLED',
    message: 'The support portal is switched off for this Application.',
    fix: 'Ask a workspace owner or admin to switch it on in the Application settings.',
    details: { portalName: portalLook(application).name },
  });
}

/** The refusal for anything but `ok`. */
export function portalRefusal(access: Exclude<PortalAccess, { kind: 'ok' }>): RekeyError {
  if (access.kind === 'not-found') return supportPortalNotFound();
  if (access.kind === 'no-level') return supportPortalNoLevel();
  return supportPortalDisabled(access.application);
}

/**
 * Issue a code for the signed-in operator. The caller is a browser session:
 * the route sits behind `requireTenantSession`, which accepts no personal
 * access token and no MCP credential.
 *
 * @example
 *   const { code } = await issueHandoff({ tenantUserId, slug, binding, sessionStamp, sessionId, ip, userAgent });
 */
export async function issueHandoff(args: {
  tenantUserId: string;
  slug: string;
  binding: string;
  sessionStamp: Date | null;
  sessionId: string | null;
  ip: string | null;
  userAgent: string | null;
}): Promise<{ code: string; expiresAt: Date }> {
  if (!BINDING.test(args.binding)) {
    throw new RekeyError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: '`binding` must be the base64url SHA-256 of the value the portal holds: 43 characters.',
      fix: 'Start the sign-in from the support portal, which sends the binding.',
    });
  }
  const access = await portalAccessFor(args.tenantUserId, args.slug);
  if (access.kind !== 'ok') throw portalRefusal(access);

  const code = randomBytes(32).toString('base64url');
  await store(code, {
    tenantUserId: args.tenantUserId,
    tenantId: access.application.tenantId,
    applicationId: access.application.id,
    slug: access.application.slug,
    binding: args.binding,
    stamp: args.sessionStamp?.getTime() ?? 0,
    sessionId: args.sessionId,
  });
  void recordSecurityEvent({
    type: 'operator.support_handoff_issued',
    actorType: 'operator',
    actorId: args.tenantUserId,
    tenantId: access.application.tenantId,
    applicationId: access.application.id,
    ip: args.ip,
    userAgent: args.userAgent,
    metadata: { slug: access.application.slug },
  });
  return { code, expiresAt: new Date(Date.now() + HANDOFF_TTL_SECONDS * 1000) };
}

function sameBinding(state: string, binding: string): boolean {
  const presented = Buffer.from(handoffBinding(state));
  const expected = Buffer.from(binding);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Spend a code for a new portal session. A code shaped as one is spent by the
 * first attempt, whatever else is wrong with it (another slug, a state that
 * does not match or is not even well formed), so a refused attempt cannot be
 * retried with a better guess.
 *
 * @example
 *   const session = await redeemHandoff({ code, slug, state, device });
 */
export async function redeemHandoff(args: {
  code: string;
  slug: string;
  state: string;
  device?: TenantDeviceContext;
}): Promise<AuthSessionResult> {
  if (!CODE.test(args.code)) throw handoffInvalid();
  const record = await take(args.code);
  if (record === null || args.state.length < 16 || args.state.length > 256) throw handoffInvalid();
  if (record.slug !== args.slug || !sameBinding(args.state, record.binding)) throw handoffInvalid();

  // The panel session the code came from must still be live: signing out of
  // it in the minute since must not leave a way in.
  if (record.sessionId !== null) {
    const live = await prisma.tenantRefreshToken.findFirst({
      where: {
        sessionId: record.sessionId,
        tenantUserId: record.tenantUserId,
        replacedById: null,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    if (!live) throw handoffInvalid();
  }

  // Asked again: a level removed, a membership ended or the portal switched
  // off between issuing and spending wins.
  const access = await portalAccessFor(record.tenantUserId, record.slug);
  if (access.kind !== 'ok') throw portalRefusal(access);
  if (access.application.id !== record.applicationId) throw handoffInvalid();

  const session = await tenantAuthService.issueSessionIn({
    tenantUserId: record.tenantUserId,
    tenantId: access.application.tenantId,
    // Refused, under the account lock, when every session was ended after
    // the code was issued.
    basis: {
      sessionsInvalidBefore: record.stamp === 0 ? null : new Date(record.stamp),
      refusal: handoffInvalid,
    },
    ...(args.device !== undefined && { device: args.device }),
  });
  void recordSecurityEvent({
    type: 'operator.support_handoff_redeemed',
    actorType: 'operator',
    actorId: record.tenantUserId,
    tenantId: access.application.tenantId,
    applicationId: access.application.id,
    ip: args.device?.ip ?? null,
    userAgent: args.device?.userAgent ? args.device.userAgent.slice(0, 512) : null,
    metadata: { slug: record.slug },
  });
  return session;
}
