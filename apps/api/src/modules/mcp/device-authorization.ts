/**
 * Sign-in for a device that cannot open a browser (RFC 8628): a CLI, a TV, a
 * desktop app without a redirect. The device asks for a code, its user types
 * it on another device and answers there, and the device collects its tokens
 * from the token endpoint. Routes in device.routes.ts, codes in
 * device-codes.ts.
 *
 * Exactly what the authorization code flow issues for the same scope and
 * resource: the same `resolveGrant` decides it and the same `redeemApproval`
 * issues it.
 */

import type { Application } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { hostedPortalUrl } from '../../lib/portal-origins.js';
import {
  assertNamesBoundResource,
  assertResourceStillListed,
  deviceAuthorizationEnabled,
  mcpIssuer,
  mcpOAuthService,
  OAuthError,
  resolveAuthServerApp,
  resolveGrant,
  type ResolvedGrant,
} from './oauth.service.js';
import {
  answerDeviceRequest,
  DEVICE_CODE_TTL_SECONDS,
  DEVICE_POLL_INTERVAL_SECONDS,
  findDeviceRequest,
  formatUserCode,
  issueDeviceCode,
  normalizeUserCode,
  peekDeviceCode,
  pollDeviceCode,
} from './device-codes.js';
import { countingWrongCodes } from './device-code-attempts.js';

export async function resolveDeviceApp(slug: string): Promise<Application> {
  const application = await resolveAuthServerApp(slug);
  if (!deviceAuthorizationEnabled(application)) {
    throw new RekeyError({
      statusCode: 404,
      code: 'DEVICE_AUTHORIZATION_DISABLED',
      message: 'This Application does not offer sign-in with a code from another device.',
      fix: 'Turn it on under Panel → your product → Developers → OAuth clients (authConfig.deviceAuthorizationEnabled = true).',
    });
  }
  return application;
}

export function deviceUserCodeInvalid(): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'DEVICE_USER_CODE_INVALID',
    message: 'That code is wrong, has expired, or was already answered.',
    fix: 'Check the code on the device. A code lasts 10 minutes and works once; start again on the device for a new one.',
  });
}

/**
 * Where the user types the code: the hosted portal when the Application has
 * one, which signs them in every way the portal does, else the page this API
 * renders. An Application's own `hostedAuthorizeUrl` knows nothing of codes.
 */
export function deviceVerificationUri(application: Application): string {
  const portal = hostedPortalUrl(application);
  return portal ? `${portal}/activate` : `${mcpIssuer(application.slug)}/oauth/device`;
}

export async function startDeviceAuthorization(
  application: Application,
  request: { clientId: string; scope?: string | undefined; resource?: unknown },
): Promise<Record<string, unknown>> {
  const client = await mcpOAuthService.getClient(application.id, request.clientId);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client_id.', 401);
  const grant = resolveGrant(application, request);
  if ('error' in grant) {
    throw new OAuthError(
      grant.error,
      grant.error === 'invalid_target'
        ? 'The requested resource is not an MCP server this application accepts.'
        : 'None of the requested scopes can be granted by this application.',
    );
  }
  const { deviceCode, userCode } = await issueDeviceCode({
    applicationId: application.id,
    clientId: client.id,
    scope: request.scope,
    resource: grant.resource?.uri,
  });
  const verificationUri = deviceVerificationUri(application);
  const shown = formatUserCode(userCode);
  return {
    device_code: deviceCode,
    user_code: shown,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?user_code=${shown}`,
    expires_in: DEVICE_CODE_TTL_SECONDS,
    interval: DEVICE_POLL_INTERVAL_SECONDS,
  };
}

/** A request waiting for an answer, as the person answering it must see it. */
export interface OpenDeviceRequest {
  /** The eight letters, without the dash. */
  code: string;
  client: { id: string; clientName: string | null };
  grant: ResolvedGrant;
}

/** Look a typed code up for a signed-in user. Throws DEVICE_USER_CODE_INVALID, or RATE_LIMITED after too many wrong ones. */
export async function openDeviceRequest(args: {
  application: Application;
  endUserId: string;
  /** The user's address, or null when nothing vouches for one. */
  address: string | null;
  typed: unknown;
}): Promise<OpenDeviceRequest> {
  const { application, endUserId, address } = args;
  const code = normalizeUserCode(args.typed);
  if (code === null) throw deviceUserCodeInvalid();
  const request = await countingWrongCodes({ applicationId: application.id, endUserId, address }, () =>
    findDeviceRequest(application.id, code),
  );
  const client = request && (await mcpOAuthService.getClient(application.id, request.clientId));
  const grant = request && resolveGrant(application, request);
  if (!client || !grant || 'error' in grant) throw deviceUserCodeInvalid();
  return { code, client, grant };
}

export async function denyDeviceRequest(application: Application, open: OpenDeviceRequest): Promise<void> {
  if (!(await answerDeviceRequest(application.id, open.code, 'denied'))) throw deviceUserCodeInvalid();
}

export async function approveDeviceRequest(
  application: Application,
  open: OpenDeviceRequest,
  by: {
    endUserId: string;
    organizationId: string | null;
    signedInAt: Date;
    /** The stamp that sign-in stood on. The device gets nothing if it has moved by the time it collects. */
    sessionsInvalidBefore: Date | null;
  },
): Promise<void> {
  const recorded = await answerDeviceRequest(application.id, open.code, {
    endUserId: by.endUserId,
    scope: open.grant.scope,
    resource: open.grant.resource?.uri ?? null,
    organizationId: by.organizationId,
    authTime: by.signedInAt.getTime(),
    sessionsInvalidBefore: by.sessionsInvalidBefore?.getTime() ?? null,
  });
  if (!recorded) throw deviceUserCodeInvalid();
}

const POLL_REFUSALS = {
  unknown: ['invalid_grant', 'The device code is unknown or was already used.'],
  expired: ['expired_token', 'The device code has expired. Ask for a new one.'],
  slow_down: ['slow_down', `Wait at least ${DEVICE_POLL_INTERVAL_SECONDS} seconds between requests.`],
  pending: ['authorization_pending', 'The user has not answered yet.'],
  denied: ['access_denied', 'The user refused.'],
} as const;

/** The device_code grant: one poll, and the tokens on the first one after the user allowed it. */
export async function redeemDeviceCode(args: {
  application: Application;
  clientId: string;
  deviceCode: string;
  /** The token request's own `resource`, as sent. */
  resource?: unknown;
}): Promise<Record<string, unknown>> {
  const { application, clientId, deviceCode } = args;
  const refuse = (state: keyof typeof POLL_REFUSALS): never => {
    const [error, description] = POLL_REFUSALS[state];
    throw new OAuthError(error, description);
  };
  const request = await peekDeviceCode(deviceCode);
  if (!request || request.applicationId !== application.id || request.clientId !== clientId) return refuse('unknown');
  assertNamesBoundResource(application, request.resource ?? null, args.resource);

  const poll = await pollDeviceCode(deviceCode);
  if (poll.state !== 'approved') return refuse(poll.state);
  const { approval } = poll;
  assertResourceStillListed(application, approval.resource);
  const user = await prisma.endUser.findUnique({
    where: { id: approval.endUserId },
    select: { sessionsInvalidBefore: true },
  });
  // A password change, sign-out everywhere or a claim of the account since the
  // sign-in behind the approval ends it, as it ends the sessions it was like.
  if (!user || (user.sessionsInvalidBefore?.getTime() ?? null) !== approval.sessionsInvalidBefore) {
    throw new OAuthError('invalid_grant', 'This approval is no longer valid. Ask for a new device code.');
  }
  return mcpOAuthService.redeemApproval(application, clientId, {
    endUserId: approval.endUserId,
    scope: approval.scope,
    resource: approval.resource,
    organizationId: approval.organizationId,
    authTime: new Date(approval.authTime),
    sessionsInvalidBefore: user.sessionsInvalidBefore,
  });
}
