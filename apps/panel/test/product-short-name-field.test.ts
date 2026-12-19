/**
 * The short name in the create product dialog starts folded: the value comes
 * from the product name, and the input is still in the form so it is sent.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SlugAvailabilityField, slugFieldFolded, slugify } from '../src/components/SlugAvailabilityField';

describe('short name field', () => {
  it('folds to a Change control and keeps its input in the form', () => {
    const html = renderToStaticMarkup(createElement(SlugAvailabilityField, { collapsed: true, inputClassName: 'field' }));
    expect(html).toContain('Filled in from the name.');
    expect(html).toMatch(/<button type="button"[^>]*>Change<\/button>/);
    expect(html).toMatch(/<input[^>]*class="hidden"[^>]*name="slug"/);
  });

  it('shows the input when it is not folded', () => {
    const html = renderToStaticMarkup(createElement(SlugAvailabilityField, { inputClassName: 'field' }));
    expect(html).not.toContain('Change');
    expect(html).toMatch(/<input[^>]*class="field"/);
    expect(html).toContain('Part of your publishable key and webhook addresses.');
  });

  it('opens for a refused value, a blocked submit, and a name that gives no short name', () => {
    const derived = { collapsed: true, editing: false, status: 'available', blocked: false, nameTyped: true, value: 'acme' } as const;
    expect(slugFieldFolded(derived)).toBe(true);
    expect(slugFieldFolded({ ...derived, status: 'taken' })).toBe(false);
    expect(slugFieldFolded({ ...derived, status: 'invalid' })).toBe(false);
    expect(slugFieldFolded({ ...derived, blocked: true })).toBe(false);
    expect(slugFieldFolded({ ...derived, editing: true })).toBe(false);
    expect(slugify('日本語')).toBe('');
    expect(slugFieldFolded({ ...derived, status: 'idle', value: '' })).toBe(false);
    // Nothing typed yet: still folded, with the hint that the name fills it in.
    expect(slugFieldFolded({ ...derived, status: 'idle', value: '', nameTyped: false })).toBe(true);
    expect(slugFieldFolded({ ...derived, collapsed: false })).toBe(false);
  });

  it('derives a short name the API accepts from a product name', () => {
    expect(slugify('Lumen Notes 2!')).toBe('lumen-notes-2');
  });
});
