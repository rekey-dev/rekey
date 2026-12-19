/**
 * The coupon list fits a 1280 px screen, so each row's Edit and Deactivate
 * buttons are in view without scrolling the table sideways.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** The table's room at 1280 px: the window less the sidebar and page padding, measured in the running panel. */
const CONTENT_WIDTH_AT_1280_PX = 974;
const REM_PX = 16;

describe('the coupon list at 1280 px', () => {
  it('asks for no more width than the page has', () => {
    const source = readFileSync(
      path.join(import.meta.dirname, '../src/app/(authed)/applications/[id]/coupons/CouponsTable.tsx'),
      'utf8',
    );
    const minWidth = /<Table minWidth="min-w-\[(\d+(?:\.\d+)?)rem\]"/.exec(source);
    expect(minWidth, 'CouponsTable sets its minimum width in rem').not.toBeNull();
    expect(Number(minWidth![1]) * REM_PX).toBeLessThanOrEqual(CONTENT_WIDTH_AT_1280_PX);
  });
});
