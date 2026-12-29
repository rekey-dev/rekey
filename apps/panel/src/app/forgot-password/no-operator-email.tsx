import * as React from 'react';
import Link from '@/components/Link';
import { AuthCard } from '@/components/AuthCard';
import { Banner } from '@/components/Banner';

const RESET_LINK_COMMAND = 'npx @rekey.dev/cli operators reset-link --email you@example.com';

/** Shown in place of the form when this server has no way to mail a reset link. */
export function NoOperatorEmail(): React.JSX.Element {
  return (
    <AuthCard title="Reset password" spacing="sm">
      <Banner tone="warning">
        This server cannot send email, so it cannot send you a reset link.
      </Banner>
      <p className="text-sm">
        The person who runs this server can create a link for you with this command. It needs the
        server&rsquo;s <code>REKEY_URL</code> and <code>SUPER_ADMIN_KEY</code>.
      </p>
      <pre
        tabIndex={0}
        aria-label="Command that creates a reset link"
        className="overflow-x-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-xs"
      >
        {RESET_LINK_COMMAND}
      </pre>
      <p className="text-sm">
        To have links sent by email, set <code>SMTP_DEFAULT_HOST</code> and <code>SMTP_DEFAULT_FROM</code>{' '}
        on the API, with <code>SMTP_DEFAULT_USER</code> and <code>SMTP_DEFAULT_PASSWORD</code> if the mail
        server asks for them, then restart it. If they are set already, set <code>PANEL_URL</code> too.
      </p>
      <p className="text-sm text-[var(--color-muted-fg)] text-center pt-2 border-t border-[var(--color-border)]">
        <Link href="/login" className="underline">Back to sign in</Link>
      </p>
    </AuthCard>
  );
}
