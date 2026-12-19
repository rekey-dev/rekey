'use client';

import { keepSelectDefault } from '@/lib/select-default';
import * as React from 'react';
import { Field, fieldInputCls } from '@/components/Field';

export interface PickerCandidate {
  membershipId: string;
  email: string;
  /** What they hold on this product now and would lose, e.g. "Full access". Null when nothing. */
  replaces: string | null;
}

/**
 * The "Someone already in the workspace" picker. Picking a person who already
 * has access to this app asks for an explicit tick before the support level
 * replaces it; the server action checks the tick again, so the confirmation
 * holds without this script.
 */
export function ExistingMemberPicker({ candidates }: { candidates: PickerCandidate[] }): React.JSX.Element {
  const [picked, setPicked] = React.useState(candidates[0]?.membershipId ?? '');
  const replaces = candidates.find((c) => c.membershipId === picked)?.replaces ?? null;
  return (
    <>
      <Field label="Someone already in the workspace">
        <select ref={keepSelectDefault(picked)}
          name="membershipId"
          required
          value={picked}
          onChange={(e) => setPicked(e.target.value)}
          className={fieldInputCls}
        >
          {candidates.map((c) => (
            <option key={c.membershipId} value={c.membershipId}>
              {c.email}: {c.replaces ? `has ${c.replaces} on this product now` : 'no access to this product yet'}
            </option>
          ))}
        </select>
      </Field>
      {replaces && (
        <label className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          <input key={picked} type="checkbox" name="confirmReplace" required className="mt-0.5 accent-[var(--color-primary)]" />
          <span>
            Replace their {replaces} on this product with the support level. They lose what {replaces} lets them
            do here in this panel. Their access to other products stays as it is.
          </span>
        </label>
      )}
    </>
  );
}
