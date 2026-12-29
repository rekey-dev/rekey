/**
 * What an installed app says about itself when it checks its licence.
 *
 * Display only, and sent by software already in customers' hands, so a value
 * that is odd or too long is tidied rather than refused: a bad version string
 * must never stop a paid licence from verifying.
 */

const MAX_LENGTH = 64;
const NOT_ALLOWED = /[^A-Za-z0-9 ._+()/-]/g;

export interface AppDetails {
  appVersion?: string | undefined;
  os?: string | undefined;
}

function tidy(value: string | undefined): string | undefined {
  return value?.replace(NOT_ALLOWED, '').trim().slice(0, MAX_LENGTH).trim() || undefined;
}

/**
 * The columns to write for what the app sent. A detail it left out is not
 * written, so an older build does not erase what a newer one reported.
 *
 * @example
 * reportedAppDetails({ appVersion: ' 2.4.1 ', os: 'windows' }); // { appVersion: '2.4.1', os: 'windows' }
 */
export function reportedAppDetails(sent: AppDetails): { appVersion?: string; os?: string } {
  const appVersion = tidy(sent.appVersion);
  const os = tidy(sent.os);
  return { ...(appVersion && { appVersion }), ...(os && { os }) };
}
