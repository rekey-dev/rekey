import { accentColorProblem, logoUrlProblem } from '@rekey.dev/shared-types';

type BrandLook = { logoUrl?: string | undefined; primaryColor?: string | undefined };

/**
 * The error a branding save shows for its logo or accent colour, or null. A
 * value equal to the stored one is not judged, as the API does, so a logo or
 * colour saved before these rules does not block saving another field.
 *
 * @example
 * portalBrandingRefusal({ logoUrl: 'https://x.test/a.svg', primaryColor: '' }, {}); // 'LOGO_SVG'
 */
export function portalBrandingRefusal(next: Required<BrandLook>, stored: BrandLook): string | null {
  const logo = next.logoUrl && next.logoUrl !== stored.logoUrl ? logoUrlProblem(next.logoUrl) : null;
  if (logo) return logo === 'svg' ? 'LOGO_SVG' : 'INVALID_LOGO_URL';
  const accent = next.primaryColor && next.primaryColor !== stored.primaryColor ? accentColorProblem(next.primaryColor) : null;
  if (accent) return accent === 'contrast' ? 'ACCENT_CONTRAST' : 'ACCENT_FORMAT';
  return null;
}
