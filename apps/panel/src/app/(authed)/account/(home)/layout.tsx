/**
 * Account shell: the pages about you rather than the workspace, under one
 * header and one tab strip. They follow you into every workspace you belong to.
 *
 * Confirm-email sits outside this route group: it is where an unconfirmed
 * operator lands, and the tabs would offer pages that operator cannot use yet.
 */

import * as React from 'react';
import { getMe } from '@/lib/api';
import { PageHeader } from '@/components/PageHeader';
import { SegmentedNav } from '@/components/SegmentedNav';
import { isSupportAgent } from '@/lib/workspace-member';

/** The pages about how you sign in. A support agent has these and no others. */
const SIGN_IN_TABS = [
  { href: '/account/security', label: 'Security' },
  { href: '/account/passkeys', label: 'Passkeys' },
];

/**
 * Personal keys and what was called with them. A support agent can hold
 * neither a token nor an MCP client, and each of these pages sends one away
 * from its own layout, so the tabs are not offered to one.
 */
const KEY_TABS = [
  { href: '/account/api-tokens', label: 'API tokens' },
  { href: '/account/mcp', label: 'AI assistants (MCP)' },
  { href: '/account/activity', label: 'My requests' },
];

export default async function AccountLayout({ children }: { children: React.ReactNode }): Promise<React.JSX.Element> {
  const supportAgent = isSupportAgent(await getMe());
  return (
    <section className="mx-auto max-w-7xl space-y-6 px-6 py-8 lg:px-8">
      <div className="space-y-4">
        <PageHeader
          title="Account"
          description={
            supportAgent
              ? 'How you sign in: your password, two-factor authentication, passkeys and sessions.'
              : 'Your sign-in, your personal keys, and what you have called with them.'
          }
        />
        <SegmentedNav
          label="Account sections"
          segments={supportAgent ? SIGN_IN_TABS : [...SIGN_IN_TABS, ...KEY_TABS]}
        />
      </div>

      <div>{children}</div>
    </section>
  );
}
