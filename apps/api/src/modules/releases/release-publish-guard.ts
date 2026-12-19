/**
 * Who may put a build in front of customers, and the record of who did.
 */

import type { FastifyRequest } from 'fastify';
import type { ReleaseStatus } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';
import { recordSecurityEvent, requestContext, type EmittableSecurityEventType } from '../../lib/security-events.js';

export const RELEASE_PUBLISH_SCOPE = 'releases:publish';

/** The operator behind a release change, from a REST request or an MCP call. */
export interface ReleaseActor {
  tenantUserId: string;
  tenantId: string;
  ip: string | null;
  userAgent: string | null;
  viaToken: boolean;
  /** False only for a personal access token without `releases:publish`. */
  canPublish: boolean;
  /** The token's scopes, named in the refusal. */
  tokenScopes?: readonly string[] | undefined;
}

/**
 * @example
 * refuseTokenPublishing(releaseActorOf(req), changesWhoGetsIt(input, true));
 */
export function releaseActorOf(req: FastifyRequest): ReleaseActor {
  const scopes = req.operatorTokenScopes;
  return {
    tenantUserId: req.tenantUser!.id,
    tenantId: req.tenantId!,
    ...requestContext(req),
    viaToken: scopes !== undefined,
    canPublish: scopes === undefined || scopes.includes(RELEASE_PUBLISH_SCOPE),
    tokenScopes: scopes,
  };
}

export interface OfferFields {
  status?: ReleaseStatus | undefined;
  rolloutPercentage?: number | undefined;
  minimumVersion?: string | null | undefined;
  entitlementKey?: string | null | undefined;
}

/**
 * Whether a change alters which installs are offered a build: any move
 * between states, its rollout, or, once it is live, who is forced onto it
 * (`minimumVersion`) and who may have it (`entitlementKey`). Withdrawing
 * counts: it offers the version before it again, which some updaters install
 * as a downgrade, and a withdrawn file moved back to draft would rejoin the
 * next publish.
 *
 * @example
 * changesWhoGetsIt({ entitlementKey: null }, true); // true: a gated build opens to everyone
 */
export function changesWhoGetsIt(input: OfferFields, live: boolean): boolean {
  if (input.status !== undefined || input.rolloutPercentage !== undefined) return true;
  return live && (input.minimumVersion !== undefined || input.entitlementKey !== undefined);
}

/**
 * A personal access token uploads and drafts with `applications:write`, but
 * changing who is offered a build needs `releases:publish` as well. A CI
 * secret that leaks can then stage a build and never ship it. A signed-in
 * operator is governed by their role alone.
 *
 * @example
 * refuseTokenPublishing(actor, body.status === 'PUBLISHED');
 */
/**
 * A new file is offered only when it is registered as PUBLISHED, or when the
 * rollout it names moves the files of its version already out.
 *
 * @example
 * refuseTokenPublishing(actor, addingChangesWhoGetsIt(input));
 */
export function addingChangesWhoGetsIt(input: { status: ReleaseStatus; rolloutPercentage?: number | undefined }): boolean {
  return input.status === 'PUBLISHED' || input.rolloutPercentage !== undefined;
}

export function refuseTokenPublishing(actor: ReleaseActor, publishing: boolean): void {
  if (!publishing || actor.canPublish) return;
  const held = actor.tokenScopes ? ` Its scopes: ${actor.tokenScopes.join(', ') || '(none)'}.` : '';
  throw new RekeyError({
    statusCode: 403,
    code: 'OPERATOR_SCOPE_INSUFFICIENT',
    message: `Moving a release between draft, published and withdrawn, changing its rollout, or changing the minimum version or entitlement of a published one needs the '${RELEASE_PUBLISH_SCOPE}' scope, which this personal access token does not grant.${held}`,
    fix: `Register the release as a DRAFT with this token and publish it from the panel, or mint a token with '${RELEASE_PUBLISH_SCOPE}' for the job that publishes.`,
    details: { needed: RELEASE_PUBLISH_SCOPE },
  });
}

const STATUS_EVENT: Record<ReleaseStatus, EmittableSecurityEventType> = {
  PUBLISHED: 'release.published',
  WITHDRAWN: 'release.withdrawn',
  DRAFT: 'release.unpublished',
};

export interface ReleaseEventSubject {
  version: string;
  channel: string;
  /** Set when one file moved rather than the whole version. */
  file?: { id: string; platform: string; arch: string; format: string };
}

interface Change<T> {
  from: T;
  to: T;
}

function record(actor: ReleaseActor, applicationId: string, type: EmittableSecurityEventType, metadata: Record<string, unknown>): void {
  void recordSecurityEvent({
    type,
    actorType: 'operator',
    actorId: actor.tenantUserId,
    tenantId: actor.tenantId,
    applicationId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    metadata: { ...metadata, viaToken: actor.viaToken },
  });
}

const moved = <T>(change: Change<T> | undefined): change is Change<T> => change !== undefined && change.from !== change.to;

/** One event per kind of change, so the log reads "published 1.4.0" rather than a diff. */
export function recordReleaseChange(
  actor: ReleaseActor,
  applicationId: string,
  subject: ReleaseEventSubject,
  change: {
    status?: Change<string> & { to: ReleaseStatus };
    rollout?: Change<unknown> | undefined;
    minimumVersion?: Change<unknown> | undefined;
    entitlementKey?: Change<unknown> | undefined;
  },
): void {
  if (moved(change.status)) record(actor, applicationId, STATUS_EVENT[change.status.to], { ...subject, status: change.status });
  if (moved(change.rollout)) record(actor, applicationId, 'release.rollout_changed', { ...subject, rolloutPercentage: change.rollout });
  const offer = {
    ...(moved(change.minimumVersion) && { minimumVersion: change.minimumVersion }),
    ...(moved(change.entitlementKey) && { entitlementKey: change.entitlementKey }),
  };
  if (Object.keys(offer).length > 0) record(actor, applicationId, 'release.offer_changed', { ...subject, ...offer });
}

export function recordReleaseFile(
  actor: ReleaseActor,
  applicationId: string,
  type: 'release.created' | 'release.deleted',
  subject: ReleaseEventSubject & { status: ReleaseStatus },
): void {
  record(actor, applicationId, type, { ...subject });
}
