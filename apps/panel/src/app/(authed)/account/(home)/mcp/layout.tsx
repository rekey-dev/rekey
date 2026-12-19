import * as React from 'react';
import { requireWorkspaceMember } from '@/lib/workspace-member';

/**
 * Connected MCP clients: for workspace members, not for a support agent, who is sent to
 * its own page before anything here asks the API. See `lib/workspace-member.ts`.
 */
export default async function McpSectionLayout({ children }: { children: React.ReactNode }): Promise<React.JSX.Element> {
  await requireWorkspaceMember();
  return <>{children}</>;
}
