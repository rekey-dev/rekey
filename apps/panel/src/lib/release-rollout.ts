/** How the panel words a staged rollout: the share of installs offered a version. */

export const FULL_ROLLOUT = 100;

/** The shares a publish or a rollout change offers, everyone first. */
export const ROLLOUT_PRESETS = [100, 50, 25, 10] as const;

/**
 * Who is offered a version, in words. Null when everyone is.
 *
 * @example
 * rolloutLabel(25); // '25% of installs'
 */
export function rolloutLabel(rolloutPercentage: number): string | null {
  return rolloutPercentage >= FULL_ROLLOUT ? null : `${rolloutPercentage}% of installs`;
}

/**
 * The banner after a publish. A staged version is offered to its share of installs, not to every customer.
 *
 * @example
 * publishedMessage('1.1.0', 10); // 'Release 1.1.0 published. It is offered to 10% of installs from now on.'
 */
export function publishedMessage(version: string, rolloutPercentage: number): string {
  const share = rolloutLabel(rolloutPercentage);
  return `Release ${version} published. ${share === null ? 'Customers are offered it from now on.' : `It is offered to ${share} from now on.`}`;
}

/**
 * A staged newest version on the overview: who gets it, and what the rest get.
 * Null when it is offered to everyone.
 *
 * @example
 * stagedRolloutLabel({ rolloutPercentage: 20, fullRolloutVersion: '1.0.0' }); // '20% of installs, the rest get 1.0.0'
 */
export function stagedRolloutLabel(newest: { rolloutPercentage: number; fullRolloutVersion: string | null }): string | null {
  const share = rolloutLabel(newest.rolloutPercentage);
  if (share === null) return null;
  return `${share}, the rest get ${newest.fullRolloutVersion ?? 'nothing yet'}`;
}

type NewestOnTarget = { version: string; rolloutPercentage: number; fullRolloutVersion: string | null; publishedVersions: number };

/**
 * Who one release's version is offered to now, as the rollout dialog says
 * it, and a warning when lowering it would leave installs offered nothing.
 * `newest` is the overview entry for the release's channel and platform,
 * absent when nothing is published there.
 *
 * @example
 * rolloutStanding({ version: '1.5.0', status: 'PUBLISHED', rolloutPercentage: 50 }, newest);
 * // { offered: 'Offered to nobody: 1.6.0 is newer on this channel and platform.', warning: null }
 */
export function rolloutStanding(
  release: { version: string; status: string; rolloutPercentage: number },
  newest: NewestOnTarget | undefined,
): { offered: string; warning: string | null } {
  const share = rolloutLabel(release.rolloutPercentage) ?? 'every install';
  if (release.status !== 'PUBLISHED' || newest === undefined) return { offered: `Offered to ${share} once it is published.`, warning: null };
  if (newest.version !== release.version) {
    if (release.version === newest.fullRolloutVersion) {
      return { offered: `Offered to every install outside the ${newest.version} rollout.`, warning: null };
    }
    return { offered: `Offered to nobody: ${newest.version} is newer on this channel and platform.`, warning: null };
  }
  const offered = `Offered to ${share}.`;
  if (newest.publishedVersions === 1) {
    return { offered, warning: 'This is the only published version here, so below 100% every install outside the rollout is offered nothing.' };
  }
  if (newest.fullRolloutVersion === null) {
    return { offered, warning: 'No version here is at 100%, so every install outside the rollout is offered nothing.' };
  }
  if (newest.fullRolloutVersion === release.version) {
    return { offered, warning: 'Below 100%, installs outside the rollout are offered the newest older version at 100%, and nothing if there is none.' };
  }
  return { offered, warning: null };
}
