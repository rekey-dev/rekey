import { RekeyError } from '../../lib/error.js';

const LIST_PROGRAMS = 'GET /api/v1/tenant/applications/:id/referrals/programs';
const LIST_PARTNERS = 'GET /api/v1/tenant/applications/:id/referrals/partners';

export const referralErrors = {
  programNotFound: () =>
    new RekeyError({
      statusCode: 404,
      code: 'REFERRAL_PROGRAM_NOT_FOUND',
      message: 'No referral program with that id or key on this Application.',
      fix: `List this Application's programs with ${LIST_PROGRAMS} and use an \`id\` or \`key\` from it.`,
    }),
  programKeyTaken: (key: string) =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_PROGRAM_KEY_TAKEN',
      message: `Another referral program on this Application already uses the key "${key}".`,
      fix: 'Choose a different `key`, or change the existing program with PATCH .../referrals/programs/:programId.',
    }),
  termsInvalid: (detail: string) =>
    new RekeyError({
      statusCode: 400,
      code: 'REFERRAL_TERMS_INVALID',
      message: `The program's terms do not fit together: ${detail}`,
      fix: 'A PERCENT program needs `basisPoints` (1 to 10000) and no `amounts`; a FLAT program needs `amounts` and no `basisPoints`. Caps apply to RECURRING programs only.',
    }),
  partnerNotFound: () =>
    new RekeyError({
      statusCode: 404,
      code: 'REFERRAL_PARTNER_NOT_FOUND',
      message: 'No referral partner with that id on this Application.',
      fix: `List this Application's partners with ${LIST_PARTNERS} and use an \`id\` from it.`,
    }),
  partnerExists: () =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_PARTNER_EXISTS',
      message: 'That end user is already a partner in this program.',
      fix: `Find the existing partner with ${LIST_PARTNERS}?programId=… and change it instead.`,
    }),
  endUserNotFound: () =>
    new RekeyError({
      statusCode: 404,
      code: 'END_USER_NOT_FOUND',
      message: 'No end user with that id on this Application.',
      fix: 'Use an end user id from GET /api/v1/tenant/applications/:id/end-users.',
    }),
  codeTaken: (code: string) =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_CODE_TAKEN',
      message: `The code "${code}" is already in use on this Application.`,
      fix: 'Choose another code, or leave `code` out to get a random one.',
    }),
  codeLimit: (max: number) =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_CODE_LIMIT',
      message: `This partner already has ${max} active codes.`,
      fix: 'Disable a code the partner no longer uses with DELETE .../referrals/partners/:partnerId/codes/:codeId, then add the new one.',
    }),
  codeNotFound: () =>
    new RekeyError({
      statusCode: 404,
      code: 'REFERRAL_CODE_NOT_FOUND',
      message: 'No referral code with that id for this partner.',
      fix: 'Read the partner with GET .../referrals/partners/:partnerId and use a code `id` from it.',
    }),
  unknownCode: () =>
    new RekeyError({
      statusCode: 404,
      code: 'REFERRAL_CODE_UNKNOWN',
      message: 'That referral code does not exist or is not active.',
      fix: 'Check the link the visitor followed. A partner who was suspended, or a paused program, has no active codes.',
    }),
  attributionNotFound: () =>
    new RekeyError({
      statusCode: 404,
      code: 'REFERRAL_ATTRIBUTION_NOT_FOUND',
      message: 'No referral attribution with that id on this Application.',
      fix: 'List attributions with GET .../referrals/attributions?status=IN_REVIEW and use an `id` from it.',
    }),
  attributionNotInReview: () =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_ATTRIBUTION_NOT_IN_REVIEW',
      message: 'Only an attribution that is IN_REVIEW can be approved or rejected.',
      fix: 'Read the attribution again; another operator may already have decided it.',
    }),
  payoutExceedsPayable: (payable: number, currency: string) =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_PAYOUT_EXCEEDS_PAYABLE',
      message: `The partner has ${payable} ${currency} payable, in minor units, and the payout is larger.`,
      fix: 'Record no more than `payable` in `balances` from GET .../referrals/partners/:partnerId. Held commission becomes payable when its hold ends.',
      details: { payable, currency },
    }),
  payoutNotFound: () =>
    new RekeyError({
      statusCode: 404,
      code: 'REFERRAL_PAYOUT_NOT_FOUND',
      message: 'No recorded payout with that id on this Application.',
      fix: 'List the partner\'s payouts with GET .../referrals/partners/:partnerId/payouts and use an `id` from it.',
    }),
  payoutAlreadyVoided: () =>
    new RekeyError({
      statusCode: 409,
      code: 'REFERRAL_PAYOUT_ALREADY_VOIDED',
      message: 'That payout is already voided.',
      fix: 'Nothing to do. To correct a balance otherwise, record an adjustment.',
    }),
  tokenInvalid: () =>
    new RekeyError({
      statusCode: 400,
      code: 'REFERRAL_TOKEN_INVALID',
      message: 'The referral token was not issued for this Application or has been altered.',
      fix: 'Send the `token` returned by POST /api/v1/referrals/clicks unchanged. From your server, POST /api/v1/referrals/attribute also takes the `code` the buyer typed.',
    }),
  tokenRequired: () =>
    new RekeyError({
      statusCode: 400,
      code: 'REFERRAL_TOKEN_REQUIRED',
      message: 'A browser attribution takes only the `token` from a referral link. A typed code is accepted from your server only.',
      fix: 'Send `token` from POST /api/v1/referrals/clicks. For a code the buyer typed, call POST /api/v1/referrals/attribute from your server with a secret key and `endUserId`.',
    }),
  referenceRequired: () =>
    new RekeyError({
      statusCode: 400,
      code: 'REFERRAL_REFERENCE_REQUIRED',
      message: 'Send exactly one of `token` and `code`.',
      fix: 'Send `token` for a buyer who followed a link, or `code` for one who typed a code.',
    }),
  endUserRequired: () =>
    new RekeyError({
      statusCode: 400,
      code: 'REFERRAL_END_USER_REQUIRED',
      message: 'A secret-key call must name the buyer in `endUserId`; a browser call must carry the buyer\'s session.',
      fix: 'From your server, add `endUserId`. From a browser, send the end user\'s token in `x-rekey-user-token`.',
    }),
};
