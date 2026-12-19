/**
 * Every screen says one word per concept (docs/ui-glossary.md). The panel's
 * own product words are held by owner-copy-words.test.ts; this file holds the
 * rest: two-factor, sign in, cancelled, member, turn on and off, and device or
 * computer in the panel, and the same words plus team, licence and sign-in link
 * in the customer portal, the support portal and the React components.
 */

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ownerFacingText } from './owner-facing-text';
import { statusLabel } from '../src/components/StatusPill';
import { DUNNING_STATUS_LABEL } from '../src/lib/dunning-status';
import { statusWords } from '../../support/src/lib/status-words';

const EVERYWHERE = /\b(MFA|2FA|log ?in|machines?|teammates?)\b(?![:/.])|\b[Cc]anceled\b/;
/** Not followed by a colon, so Tailwind's `disabled:` variant in a class string is not text. */
const SWITCH_WORDS = /\b(en|dis)abl(e|ed|ing)\b(?!:)/i;
const CUSTOMER_SIDE = /\b(organi[sz]ations?|licenses?|magic link|end[- ]?users?)\b(?![:/])/i;

const surfaces: { name: string; root: string; words: RegExp[] }[] = [
  { name: 'panel', root: '..', words: [EVERYWHERE, SWITCH_WORDS] },
  { name: 'customer portal', root: '../../portal', words: [EVERYWHERE, CUSTOMER_SIDE] },
  { name: 'support portal', root: '../../support', words: [EVERYWHERE, CUSTOMER_SIDE, /\bapplications?\b(?![:/])/i] },
  { name: 'React components', root: '../../../packages/sdk-react', words: [EVERYWHERE, CUSTOMER_SIDE] },
];

/** Each entry is a value the syntax walk reads as text, or words quoted from somewhere else. */
const KEPT: { file: string; starts: string; whole?: true; reason: string }[] = [
  { file: 'src/app/(portal)/[slug]/licenses/page.tsx', starts: 'licenses', whole: true, reason: 'a route segment passed as returnTo' },
  { file: 'src/app/(portal)/[slug]/login/page.tsx', starts: 'login', whole: true, reason: 'the resend form says which page it came from' },
  { file: 'src/app/(authed)/applications/[id]/lemon-squeezy-import/page.tsx', starts: 'Billing is off for this product', reason: 'quotes the API refusal "Billing is not enabled" the software receives' },
  { file: 'src/app/(authed)/applications/[id]/lemon-squeezy-import/page.tsx', starts: 'Turn billing on under Billing setup', reason: 'quotes the same API refusal' },
  { file: 'src/lib/lemon-squeezy-import.ts', starts: 'disabled in Lemon Squeezy, stays revoked', whole: true, reason: "Lemon Squeezy's own name for the key's state" },
];
const kept = (t: { file: string; text: string }) => KEPT.some((k) => k.file === t.file && (k.whole ? t.text === k.starts : t.text.startsWith(k.starts)));

describe('glossary words on every screen', () => {
  for (const { name, root, words } of surfaces) {
    it(`the ${name} uses the glossary words`, () => {
      const texts = ownerFacingText(fileURLToPath(new URL(root, import.meta.url)));
      expect(texts.length).toBeGreaterThan(100);
      const offenders = texts.filter((t) => words.some((w) => w.test(t.text)) && !kept(t));
      expect(offenders.map((t) => `${t.file}:${t.line} ${t.text}`)).toEqual([]);
    });
  }

  it('flags the old words', () => {
    for (const word of ['Set up MFA', 'Passwords & 2FA', 'log in again', 'Remove machine', 'Invite a teammate', 'Checkout canceled']) {
      expect(EVERYWHERE.test(word), word).toBe(true);
    }
    for (const word of ['Leave organization', 'Your licenses', 'or use a magic link']) {
      expect(CUSTOMER_SIDE.test(word), word).toBe(true);
    }
    expect(EVERYWHERE.test('status: CANCELED')).toBe(false);
    for (const word of ['Disable billing', 'Enabling…', 'This product is disabled']) expect(SWITCH_WORDS.test(word), word).toBe(true);
    expect(SWITCH_WORDS.test('disabled:opacity-50')).toBe(false);
  });

  it('shows a cancelled status with the interface spelling', () => {
    expect(statusLabel('CANCELED')).toBe('Cancelled');
    expect(statusLabel('PAST_DUE')).toBe('Past due');
    expect(DUNNING_STATUS_LABEL.CANCELED).toBe('Cancelled');
    expect(statusWords('CANCELED')).toBe('cancelled');
    expect(statusWords('PAST_DUE')).toBe('past due');
  });
});
