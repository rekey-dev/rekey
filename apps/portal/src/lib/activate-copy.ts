/** What the device code page says when something stops it. Each line names what to do next. */

const CODE_REFUSED =
  'That code is wrong, has expired, or was already answered. Check the code on your device, or start again there for a new one.';

/** @example activateErrorCopy('RATE_LIMITED'); // 'Too many attempts. …' */
export function activateErrorCopy(code: string): string {
  switch (code) {
    case 'DEVICE_USER_CODE_INVALID':
      return CODE_REFUSED;
    case 'RATE_LIMITED':
      return 'Too many attempts. Wait 15 minutes, then start again on your device.';
    case 'ORGANIZATION_NOT_MEMBER':
    case 'ORGANIZATION_ROLE_DISABLED':
      return 'You can no longer act for that team. Choose another account and press Allow again.';
    case 'NETWORK_ERROR':
      return 'The sign-in service did not answer. Wait a moment, then try again.';
    default:
      return 'That did not work. Try again, or start again on your device.';
  }
}
