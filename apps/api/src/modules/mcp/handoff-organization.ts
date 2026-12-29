import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { RekeyError } from '../../lib/error.js';
import { organizationsService } from '../organizations/organizations.service.js';
import { canActForOrganization, type ResolvedGrant } from './oauth.service.js';

/**
 * The organization a session handoff binds its MCP grant to. Only an explicit
 * `organization_id` binds one, checked out loud (the same 403s the organization
 * routes give). Omitted or `null` is personal, as every handoff was before the
 * binding existed: the session's active organization is NOT inherited, so an
 * integration written before this cannot silently start acting for a team.
 */
export async function handoffOrganization(args: {
  application: { id: string; authConfig: unknown };
  endUserId: string;
  grant: ResolvedGrant;
  requested: string | null | undefined;
}): Promise<string | null> {
  if (args.requested === null || args.requested === undefined) return null;
  const bindable =
    canActForOrganization(args.grant.scope, args.grant.resource?.uri ?? null) &&
    AuthConfigSchema.parse(args.application.authConfig).organizationsEnabled;
  if (!bindable) {
    throw new RekeyError({
      statusCode: 400,
      code: 'INVALID_GRANT_REQUEST',
      message:
        'organization_id applies only to a grant that includes mcp:account or names one of your own MCP servers, on an Application with organizations enabled.',
      fix: 'Omit organization_id, or request the mcp:account scope on an Application with authConfig.organizationsEnabled.',
    });
  }
  await organizationsService.requireMembership({
    application: args.application,
    actorEndUserId: args.endUserId,
    organizationId: args.requested,
  });
  return args.requested;
}
