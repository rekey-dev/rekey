/**
 * Narrow an API error code to one the page has copy for.
 *
 * The unauthenticated pages round-trip failures through `?error=<code>` and
 * render only codes present in their own message map, deliberately, because
 * `?error=` sits in the URL and an unrecognised value would otherwise let
 * anyone paint a real-looking failure onto a healthy form by editing the link.
 *
 * Forwarding the API's raw code into that scheme turns any code the page hasn't
 * enumerated into **silence**. That is not hypothetical: the API answers
 * `BAD_REQUEST` (not `PASSWORD_TOO_SHORT`) for a password under 8 characters,
 * so "create workspace" and "reset password" both came back with the password
 * blanked, no banner, and nothing to act on.
 *
 * Calling this in the action keeps both properties: a real failure always lands
 * on a code with copy, and a hand-edited `?error=` still renders nothing,
 * because `unknown` is only ever produced here.
 */
export const UNKNOWN_ERROR_CODE = 'unknown';

/**
 * Copy for the API refusing a password it found in a known breach. Every form
 * that sets an operator password can get this answer, and the fix is the
 * person's to make, so each of those forms spreads this into its message map.
 */
export const PASSWORD_BREACHED_MESSAGES: Readonly<Record<'PASSWORD_BREACHED', string>> = {
  PASSWORD_BREACHED:
    'That password appears in a known data breach, so it cannot be used here. Choose one you have not used anywhere else.',
};

export function normalizeErrorCode(
  code: string,
  messages: Readonly<Record<string, string>>,
): string {
  return Object.prototype.hasOwnProperty.call(messages, code) ? code : UNKNOWN_ERROR_CODE;
}

/**
 * Copy for the one failure the panel raises before any request leaves it: no
 * REKEY_URL. Only whoever runs this panel can fix that, and they are the person
 * reading the unauthenticated forms, so naming the setting is the useful thing
 * to say. Spread into each of those forms' message maps.
 */
export const API_URL_MISSING_MESSAGES: Readonly<Record<'PANEL_API_URL_MISSING', string>> = {
  PANEL_API_URL_MISSING:
    'This panel cannot reach its API because REKEY_URL is not set. Set REKEY_URL in the panel environment to the address of your Rekey API, then restart the panel.',
};
