import { describe, expect, it } from 'vitest';
import { portalBrandingRefusal } from '@/lib/portal-branding';

describe('portal branding save refusal', () => {
  it('refuses a new unsafe logo or unreadable accent', () => {
    expect(portalBrandingRefusal({ logoUrl: 'https://x.test/a.svg', primaryColor: '' }, {})).toBe('LOGO_SVG');
    expect(portalBrandingRefusal({ logoUrl: 'http://x.test/a.png', primaryColor: '' }, {})).toBe('INVALID_LOGO_URL');
    expect(portalBrandingRefusal({ logoUrl: '', primaryColor: '#fde047' }, {})).toBe('ACCENT_CONTRAST');
    expect(portalBrandingRefusal({ logoUrl: '', primaryColor: 'teal' }, {})).toBe('ACCENT_FORMAT');
  });

  it('lets a logo and accent stored before these rules be saved back unchanged, or cleared', () => {
    const stored = { logoUrl: 'http://x.test/a.svg', primaryColor: 'teal' };
    expect(portalBrandingRefusal(stored, stored)).toBeNull();
    expect(portalBrandingRefusal({ logoUrl: '', primaryColor: '' }, stored)).toBeNull();
    expect(portalBrandingRefusal({ ...stored, logoUrl: 'http://x.test/b.png' }, stored)).toBe('INVALID_LOGO_URL');
  });
});
