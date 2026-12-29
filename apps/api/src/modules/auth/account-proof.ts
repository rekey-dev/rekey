/**
 * The second proof a browser session gives before an account change a session
 * alone must not make: deleting the account, moving it to another address.
 *
 * An access token is a bearer credential, so someone holding a stolen one must
 * not be able to end or take over the account with it. An account with a
 * password or an authenticator proves itself with that. One with neither (it
 * signs in by emailed link or a social provider) proves it can read its
 * mailbox with an emailed code for the purpose.
 */

import { RekeyError } from '../../lib/error.js';
import { assertStepUp } from '../../lib/step-up.js';
import { mfaService } from '../mfa/mfa.service.js';
import { assertEmailedCode, hasPasswordOrAuthenticator, type EmailedCodePurpose } from './emailed-code.js';

/** Whatever the request body carried; each field is read only when it is a string. */
export interface AccountProofFields {
  password?: unknown;
  code?: unknown;
  emailCode?: unknown;
}

/**
 * Throw unless `proof` shows the caller owns the account.
 *
 * @example
 *   await assertAccountProof({
 *     endUserId: req.endUser.id,
 *     action: 'delete your account',
 *     emailCodePurpose: 'delete_account',
 *     proof: req.body,
 *   });
 */
export async function assertAccountProof(args: {
  endUserId: string;
  /** What is being protected, as the refusal says it: "delete your account". */
  action: string;
  emailCodePurpose: EmailedCodePurpose;
  proof: AccountProofFields;
}): Promise<void> {
  const { endUserId, action, emailCodePurpose, proof } = args;
  if (await hasPasswordOrAuthenticator(endUserId)) {
    await assertStepUp({
      endUserId,
      action,
      proof: {
        ...(typeof proof.password === 'string' && { password: proof.password }),
        ...(typeof proof.code === 'string' && { code: proof.code }),
      },
      verifyMfaCode: (a) => mfaService.check(a),
    });
    return;
  }
  if (typeof proof.emailCode !== 'string' || proof.emailCode === '') {
    throw new RekeyError({
      statusCode: 401,
      code: 'EMAIL_CODE_REQUIRED',
      message: `This account has no password and no two-factor, so it needs a code emailed to its address before you ${action}.`,
      fix: `Ask for one with POST /api/v1/auth/email-code { "purpose": "${emailCodePurpose}" }, then send it here as \`emailCode\`.`,
    });
  }
  await assertEmailedCode(endUserId, emailCodePurpose, proof.emailCode);
}
