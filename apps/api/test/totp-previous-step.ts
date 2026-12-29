/**
 * The code from the 30-second step before the current one. A verifier accepts
 * it, and the current code stays unused for the test to spend later.
 *
 * Generated in the last moments of a step it would be two steps old by the
 * time the server reads it, and refused. So this waits for the next step to
 * start when fewer than three seconds are left in this one.
 *
 * @example
 *   payload: { code: await previousStepCode(totp) }
 */

import type * as OTPAuth from 'otpauth';

const STEP_MS = 30_000;
const SAFE_MARGIN_MS = 3_000;

export async function previousStepCode(totp: OTPAuth.TOTP): Promise<string> {
  const left = STEP_MS - (Date.now() % STEP_MS);
  if (left < SAFE_MARGIN_MS) await new Promise((resolve) => setTimeout(resolve, left + 50));
  return totp.generate({ timestamp: Date.now() - STEP_MS });
}
