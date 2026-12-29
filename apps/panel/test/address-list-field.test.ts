/**
 * The list of addresses on the sign-in pages: one named input per saved
 * address, a stated meaning when it is empty, and a label for each control.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AddressListField, addressProblem } from '@/components/AddressListField';

const render = (initial: string[]) =>
  renderToStaticMarkup(
    createElement(AddressListField, {
      kind: 'website',
      name: 'websiteOrigins',
      label: 'Websites',
      hint: 'Hint',
      initial,
      placeholder: 'https://example.com',
      addLabel: 'Add website',
      empty: 'No website is listed.',
    }),
  );

describe('the address list field', () => {
  it('posts one input per saved address, each removable', () => {
    const html = render(['https://a.example', 'https://b.example']);
    expect(html.match(/name="websiteOrigins"/g)).toHaveLength(2);
    expect(html).toContain('value="https://a.example"');
    expect(html).toContain('aria-label="Remove https://b.example"');
    expect(html).not.toContain('No website is listed.');
  });

  it('posts nothing and says what an empty list means', () => {
    const html = render([]);
    expect(html).not.toContain('name="websiteOrigins"');
    expect(html).toContain('No website is listed.');
    expect(html).toContain('Add website');
  });

  it('names the problem with an address the API would refuse, before it is sent', () => {
    expect(addressProblem('website', 'https://a.example')).toBe('');
    expect(addressProblem('website', 'https://a.example/path')).toContain('no path');
    expect(addressProblem('redirect', 'http://127.0.0.1:47613/oauth/callback')).toBe('');
    expect(addressProblem('redirect', 'http://a.example/callback')).toContain('https');
  });
});
