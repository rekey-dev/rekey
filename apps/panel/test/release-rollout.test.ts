/** How the panel words a staged rollout on a release row and on the overview. */

import { describe, expect, it } from 'vitest';
import { publishedMessage, rolloutLabel, rolloutStanding, stagedRolloutLabel } from '@/lib/release-rollout';

describe('staged rollout wording', () => {
  it('names the share of installs, and says nothing when everyone is offered the version', () => {
    expect(rolloutLabel(25)).toBe('25% of installs');
    expect(rolloutLabel(1)).toBe('1% of installs');
    expect(rolloutLabel(100)).toBeNull();
  });

  it('names the share on the publish banner of a staged version, and promises every customer only at 100%', () => {
    expect(publishedMessage('1.1.0', 10)).toBe('Release 1.1.0 published. It is offered to 10% of installs from now on.');
    expect(publishedMessage('1.1.0', 100)).toBe('Release 1.1.0 published. Customers are offered it from now on.');
  });

  it('says what the rest are offered during a staged rollout', () => {
    expect(stagedRolloutLabel({ rolloutPercentage: 20, fullRolloutVersion: '1.0.0' })).toBe('20% of installs, the rest get 1.0.0');
    expect(stagedRolloutLabel({ rolloutPercentage: 20, fullRolloutVersion: null })).toBe('20% of installs, the rest get nothing yet');
    expect(stagedRolloutLabel({ rolloutPercentage: 100, fullRolloutVersion: '2.0.0' })).toBeNull();
  });

  describe('the rollout dialog', () => {
    const newest = (over: Partial<Parameters<typeof rolloutStanding>[1] & object> = {}) => ({
      version: '1.6.0',
      rolloutPercentage: 100,
      fullRolloutVersion: '1.6.0',
      publishedVersions: 2,
      ...over,
    });
    const published = (version: string, rolloutPercentage: number) => ({ version, status: 'PUBLISHED', rolloutPercentage });

    it('says a partial version that is not the newest is offered to nobody', () => {
      expect(rolloutStanding(published('1.5.0', 50), newest()).offered).toBe('Offered to nobody: 1.6.0 is newer on this channel and platform.');
      expect(rolloutStanding(published('1.5.0', 50), newest({ rolloutPercentage: 10, fullRolloutVersion: '1.4.0' })).offered).toMatch(/^Offered to nobody/);
    });

    it('says who the newest version and the one behind a rollout reach', () => {
      expect(rolloutStanding(published('1.6.0', 25), newest({ rolloutPercentage: 25, fullRolloutVersion: '1.4.0' }))).toEqual({
        offered: 'Offered to 25% of installs.',
        warning: null,
      });
      expect(rolloutStanding(published('1.4.0', 100), newest({ rolloutPercentage: 25, fullRolloutVersion: '1.4.0' })).offered).toBe(
        'Offered to every install outside the 1.6.0 rollout.',
      );
      expect(rolloutStanding({ version: '1.7.0', status: 'DRAFT', rolloutPercentage: 5 }, newest()).offered).toBe('Offered to 5% of installs once it is published.');
    });

    it('warns when lowering the version would leave installs offered nothing', () => {
      expect(rolloutStanding(published('1.6.0', 100), newest({ publishedVersions: 1 })).warning).toMatch(/only published version/);
      expect(rolloutStanding(published('1.6.0', 20), newest({ rolloutPercentage: 20, fullRolloutVersion: null })).warning).toMatch(/offered nothing/);
      expect(rolloutStanding(published('1.6.0', 100), newest()).warning).toMatch(/nothing if there is none/);
    });
  });
});
