import * as React from 'react';
import { describeScopes, type ConsentRequest } from '@/lib/authorize-request';

/** The rows of a consent screen that say what is allowed, and to whose account. Inside a `<dl>`. */
export function ConsentScope({ request, appName }: { request: ConsentRequest; appName: string }): React.JSX.Element {
  const resource = request.resource ?? null;
  const scopes = describeScopes(request.scope, resource?.scopes);
  return (
    <>
      {resource && (
        <div className="space-y-1">
          <dt className="font-medium text-[var(--color-fg)]">What it wants to use as you</dt>
          <dd className="break-words text-[var(--color-fg)]">
            {resource.name} (<span className="break-all font-mono">{new URL(resource.uri).host}</span>)
          </dd>
          {resource.description && <dd className="break-words text-[var(--color-muted-fg)]">{resource.description}</dd>}
          <dd className="text-[var(--color-muted-fg)]">
            What {resource.name} can do is decided by {appName}.
          </dd>
        </div>
      )}
      <div className="space-y-1">
        <dt className="font-medium text-[var(--color-fg)]">If you allow it, the app can</dt>
        <dd>
          <ul className="list-disc space-y-1 pl-5 text-[var(--color-fg)]">
            {resource && scopes.length === 0 && <li>Use {resource.name} as you</li>}
            {scopes.map((s) => (
              <li key={s.scope}>
                {s.words ?? (
                  <>
                    Use the permission <code className="font-mono">{s.scope}</code>
                  </>
                )}
              </li>
            ))}
          </ul>
        </dd>
      </div>
      <div className="space-y-1">
        <dt className="font-medium text-[var(--color-fg)]">Signed in as</dt>
        <dd className="break-all text-[var(--color-fg)]">{request.account.email}</dd>
      </div>
    </>
  );
}

/** Which account a grant acts for, or nothing when there is no choice. */
export function ActForChoice({ organizations }: Pick<ConsentRequest, 'organizations'>): React.JSX.Element | null {
  if (organizations.length === 0) return null;
  return (
    <fieldset className="space-y-2">
      <legend className="portal-label">Act for</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name="organization" value="personal" defaultChecked /> Your personal account
      </label>
      {organizations.map((o) => (
        <label key={o.id} className="flex items-center gap-2 text-sm">
          <input type="radio" name="organization" value={o.id} /> {o.name}
          <span className="text-[var(--color-muted-fg)]">({o.role})</span>
        </label>
      ))}
    </fieldset>
  );
}
