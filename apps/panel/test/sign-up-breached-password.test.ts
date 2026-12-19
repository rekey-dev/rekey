import { describe, expect, it } from 'vitest';
import { SIGN_UP_ERROR_MESSAGES, signUpErrorCode } from '@/app/sign-up/error-messages';

/**
 * The API refuses a password found in a known breach before it does anything
 * else. Without copy for that code the form said the workspace could not be
 * created, and the same password failed the same way on every retry.
 */
describe('sign-up with a password from a known breach', () => {
  it('keeps the code, and says the password is the problem', () => {
    const code = signUpErrorCode('PASSWORD_BREACHED');
    expect(code).toBe('PASSWORD_BREACHED');
    expect(SIGN_UP_ERROR_MESSAGES[code]).toMatch(/password/i);
    expect(SIGN_UP_ERROR_MESSAGES[code]).toMatch(/breach/i);
  });
});
