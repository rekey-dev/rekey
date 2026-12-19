import { describe, expect, it } from 'vitest';
import { accentColorProblem, contrastRatio, logoUrlProblem } from '../src/portal-branding.js';

describe('contrastRatio', () => {
  it('matches the WCAG reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it('does not depend on the order of its arguments', () => {
    expect(contrastRatio('#0f766e', '#ffffff')).toBe(contrastRatio('#ffffff', '#0f766e'));
  });
});

describe('accentColorProblem', () => {
  it('accepts a six-digit hex that keeps white text at AA, in either case', () => {
    expect(accentColorProblem('#767676')).toBeNull();
    expect(accentColorProblem('#0F766E')).toBeNull();
  });

  it('refuses an accent white text cannot be read on', () => {
    expect(accentColorProblem('#777777')).toBe('contrast');
    expect(accentColorProblem('#fde047')).toBe('contrast');
  });

  it('refuses anything that is not a six-digit hex', () => {
    for (const value of ['#000', '#0f766eff', 'teal', 'rgb(0,0,0)', '0f766e', '#0f766e;color:red', '']) {
      expect(accentColorProblem(value), value).toBe('format');
    }
  });
});

describe('logoUrlProblem', () => {
  it('accepts an https raster image', () => {
    expect(logoUrlProblem('https://cdn.example.com/logo.png')).toBeNull();
    expect(logoUrlProblem('https://cdn.example.com/logo.svg.png?v=2')).toBeNull();
  });

  it('refuses anything but https', () => {
    for (const value of ['http://cdn.example.com/logo.png', 'javascript:alert(1)', 'data:image/png;base64,AA', '/logo.png', '']) {
      expect(logoUrlProblem(value), value).toBe('https');
    }
  });

  it('refuses SVG, whatever the case or a query after it', () => {
    expect(logoUrlProblem('https://cdn.example.com/logo.svg')).toBe('svg');
    expect(logoUrlProblem('https://cdn.example.com/LOGO.SVGZ?x=1')).toBe('svg');
  });
});
