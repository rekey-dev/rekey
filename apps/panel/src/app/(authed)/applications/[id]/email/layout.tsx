/**
 * Email shell. Its five tabs (Settings, Templates, Custom templates, Delivery,
 * Suppressions) are AppNav's second row, defined in `lib/app-sections.ts`.
 *
 * The per-event editor stays at `email/[eventKey]`. A static segment wins over
 * a dynamic sibling in the App Router, so `templates` and `suppressions` are
 * not swallowed by it.
 */

import * as React from 'react';
import { EmailHeader } from './header';

export default function EmailLayout({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="space-y-5">
      <EmailHeader />
      <div>{children}</div>
    </div>
  );
}
