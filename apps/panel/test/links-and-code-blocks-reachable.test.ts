/**
 * Two things every page gets right by construction: a link in a sentence is
 * underlined, so it does not rely on colour alone, and a code block that
 * scrolls sideways can be focused, so a keyboard can scroll it.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function sources(dir: string): Array<{ path: string; text: string }> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.tsx') ? [{ path, text: readFileSync(path, 'utf8') }] : [];
  });
}

const files = sources(join(__dirname, '../src'));
const offenders = (pattern: RegExp): string[] => files.filter((f) => pattern.test(f.text)).map((f) => f.path);

describe('panel markup', () => {
  it('underlines brand-coloured text links instead of showing the underline only on hover', () => {
    expect(offenders(/text-\[var\(--color-primary\)\] hover:underline/)).toEqual([]);
  });

  it('makes sideways-scrolling code blocks focusable', () => {
    expect(offenders(/<pre(?![^>]*tabIndex)[^>]*overflow-x-auto/)).toEqual([]);
  });
});
