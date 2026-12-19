import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RowLink } from '@/components/Table';

describe('the link in a row first cell', () => {
  it('links the cell text to the row page', () => {
    const html = renderToStaticMarkup(createElement(RowLink, { href: '/applications/a/end-users/eu_1' }, 'noah@example.com'));
    expect(html).toMatch(/^<a [^>]*href="\/applications\/a\/end-users\/eu_1"[^>]*>noah@example.com<\/a>$/);
    expect(html).not.toContain('after:absolute');
  });

  it('can cover the whole row', () => {
    const html = renderToStaticMarkup(createElement(RowLink, { href: '/p/1', wholeRow: true }, 'Today'));
    expect(html).toContain('after:absolute');
    expect(html).toContain('after:inset-0');
  });
});
