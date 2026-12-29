/** The MCP servers of its own that an Application accepts Rekey sign-ins on. */

import { z } from 'zod';
import { isLoopbackHttpUrl } from './addresses.js';
import { canonicalResourceUri } from './resource-uri.js';

export const MCP_RESOURCES_MAX = 10;
export const MCP_RESOURCE_SCOPES_MAX = 10;

/** Scopes that mean something to Rekey itself, so no resource may declare them. */
export const RESERVED_MCP_SCOPES: readonly string[] = ['openid', 'profile', 'email', 'mcp:account'];

/** Shown to customers on the consent screen: one line, no control or direction-changing characters. */
function consentText(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^\P{C}*$/u, 'Use plain text on one line.');
}

export const McpResourceScopeSchema = z.object({
  name: z
    .string()
    .max(64)
    .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/, 'A scope is one word, such as orders:read.')
    .refine((name) => !RESERVED_MCP_SCOPES.includes(name), 'That scope belongs to Rekey. Choose another name.'),
  description: consentText(200),
});
export type McpResourceScope = z.infer<typeof McpResourceScopeSchema>;

export const McpResourceSchema = z.object({
  /** Stored in the form `canonicalResourceUri` gives, which is the `aud` of its tokens. */
  uri: z
    .string()
    .max(500)
    .transform((value, ctx) => {
      const uri = canonicalResourceUri(value.trim());
      if (uri !== null && (uri.startsWith('https:') || isLoopbackHttpUrl(uri))) return uri;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Use the https URL clients connect to, such as https://mcp.example.com/mcp, with no fragment. Plain http works on localhost only.',
      });
      return z.NEVER;
    }),
  /** What the consent screen calls it. */
  name: consentText(60),
  description: consentText(200).optional(),
  scopes: z
    .array(McpResourceScopeSchema)
    .max(MCP_RESOURCE_SCOPES_MAX)
    .refine((scopes) => new Set(scopes.map((s) => s.name)).size === scopes.length, 'Each scope can be listed once.')
    .optional(),
});
export type McpResource = z.infer<typeof McpResourceSchema>;

export const McpResourcesSchema = z
  .array(McpResourceSchema)
  .max(MCP_RESOURCES_MAX)
  .refine((list) => new Set(list.map((r) => r.uri)).size === list.length, 'Each URL can be listed once.');
