'use client';

import * as React from 'react';
import { invitationMakesSupportAccount } from '@rekey.dev/shared-types';

/**
 * Says, while the invite form is filled in, when the role and apps chosen
 * would make a support-portal-only account. It reads the form it sits in
 * (`role`, the ticked `appId` boxes and their `appRole.<id>` selects) and
 * asks the same function the API uses to store the invitation's kind, so the
 * dialog cannot promise one thing and the API do another.
 */
export function SupportAccountNotice(): React.JSX.Element | null {
  const ref = React.useRef<HTMLSpanElement>(null);
  const [portalOnly, setPortalOnly] = React.useState(false);

  React.useEffect(() => {
    const form = ref.current?.closest('form');
    if (!form) return;
    const update = (): void => {
      const data = new FormData(form);
      const role = String(data.get('role') ?? '');
      const grants = data.getAll('appId').map((id) => ({ role: String(data.get(`appRole.${String(id)}`) ?? '') }));
      setPortalOnly(invitationMakesSupportAccount(role, grants));
    };
    update();
    form.addEventListener('change', update);
    return () => form.removeEventListener('change', update);
  }, []);

  return (
    <span ref={ref} className="block" aria-live="polite">
      {portalOnly && (
        <span className="block rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          This makes them a support agent: support portal only, no admin panel. To let them use this panel
          too, give them other access on at least one product, or invite them without products and add the support
          level afterwards.
        </span>
      )}
    </span>
  );
}
