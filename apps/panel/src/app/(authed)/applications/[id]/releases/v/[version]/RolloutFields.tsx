'use client';

import * as React from 'react';
import { SubmitButton } from '@/components/SubmitButton';
import { FULL_ROLLOUT, rolloutLabel } from '@/lib/release-rollout';
import { rolloutChoices } from '@/lib/release-versions';

/**
 * Who gets a version, and the button that sends it. A publish button names
 * the share chosen, so the owner reads what they are about to do.
 */
export function RolloutFields({
  initial,
  publish,
  disabled = false,
}: {
  initial: number;
  /** A publish names the share on its button; a rollout change just saves. */
  publish: boolean;
  disabled?: boolean;
}): React.JSX.Element {
  const [share, setShare] = React.useState(initial);
  return (
    <>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Who gets it</legend>
        <div className="flex flex-wrap gap-2">
          {rolloutChoices(initial).map((choice) => (
            <label
              key={choice}
              className="flex cursor-pointer items-center gap-2 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm has-[:checked]:border-[var(--color-primary)]"
            >
              <input type="radio" name="rolloutPercentage" value={choice} checked={choice === share} onChange={() => setShare(choice)} />
              {choice === FULL_ROLLOUT ? 'Everyone' : rolloutLabel(choice)}
            </label>
          ))}
        </div>
        <p className="text-xs text-[var(--color-muted-fg)]">The rest stay on the version before this one.</p>
      </fieldset>
      <SubmitButton pendingLabel={publish ? 'Publishing…' : 'Saving…'} disabled={disabled}>
        {!publish ? 'Save rollout' : share === FULL_ROLLOUT ? 'Publish to everyone' : `Publish to ${share}% of installs`}
      </SubmitButton>
    </>
  );
}
