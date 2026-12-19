/**
 * The owner reads Product, Customer, What is included, Failed-payment
 * recovery, Team account and licence. The API keeps its own words; the panel
 * shows them only where the owner has to type or paste them.
 */

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ownerFacingText, REPLACED_WORDS } from './owner-facing-text';

const panelRoot = fileURLToPath(new URL('..', import.meta.url));

const KEPT: { file: string; text: string; reason: string }[] = [
  {
    file: 'src/app/(authed)/account/(home)/api-tokens/page.tsx',
    text: 'The scope name says applications',
    reason: 'applications:write is the scope name a developer types; the sentence explains it means products.',
  },
];

const texts = ownerFacingText(panelRoot);
const kept = (t: { file: string; text: string }) => KEPT.some((k) => k.file === t.file && t.text.includes(k.text));

describe('owner-facing panel copy', () => {
  it('finds the panel text it checks', () => {
    expect(texts.length).toBeGreaterThan(2000);
    expect(texts.some((t) => t.text === 'Failed-payment recovery')).toBe(true);
  });

  it('says Product, Customer, What is included, Failed-payment recovery, Team account and licence', () => {
    const offenders = texts.filter((t) => REPLACED_WORDS.test(t.text) && !kept(t));
    expect(offenders.map((t) => `${t.file}:${t.line} ${t.text}`)).toEqual([]);
  });

  it('keeps an old word only where an allowlist entry still matches it', () => {
    const stale = KEPT.filter((k) => !texts.some((t) => t.file === k.file && t.text.includes(k.text) && REPLACED_WORDS.test(t.text)));
    expect(stale).toEqual([]);
  });

  it('flags each replaced word', () => {
    for (const word of ['end-user', 'End users', 'entitlements', 'Dunning', 'organisation', 'Organizations', 'this Application', 'license']) {
      expect(REPLACED_WORDS.test(`Open the ${word} page`), word).toBe(true);
    }
    expect(REPLACED_WORDS.test('content-type: application/json')).toBe(false);
  });
});
