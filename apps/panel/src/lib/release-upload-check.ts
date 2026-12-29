/** `POST /tenant/applications/:id/release-storage/check-uploads`, and how the panel words it. */

export interface UploadCheck {
  storage: 'OWN' | 'MANAGED';
  uploadCors: 'allowed' | 'set' | 'refused' | 'unreachable' | 'skipped';
  bucketStatus: number | null;
  /** The address the deployment's settings give the panel. Null when they give none. */
  panelOrigin?: string | null;
}

const MANAGED_REMEDY =
  "The storage this Rekey deployment provides does not accept uploads from this page. Whoever runs the deployment has to allow this address on it. Until then, use Link a hosted file.";

/** What an operator is told after asking for the check. */
export function uploadCheckNotice(check: UploadCheck): { tone: 'success' | 'warning' | 'error'; text: string } {
  const status = check.bucketStatus === null ? '' : ` (HTTP ${check.bucketStatus})`;
  switch (check.uploadCors) {
    case 'allowed':
      return { tone: 'success', text: 'The storage accepts uploads from this panel.' };
    case 'set':
      return {
        tone: 'success',
        text: 'The storage was missing the CORS rule for this panel, and Rekey added it. It can take a minute to apply. Run the check again to confirm.',
      };
    case 'refused':
      return {
        tone: 'error',
        text:
          check.storage === 'MANAGED'
            ? MANAGED_REMEDY
            : `Your bucket does not accept uploads from this panel, and it did not let the saved key change its CORS rules${status}. Add the rule below to the bucket yourself, or save a key that may change bucket settings.`,
      };
    case 'unreachable':
      return {
        tone: 'error',
        text:
          check.storage === 'MANAGED'
            ? 'The storage this Rekey deployment provides did not answer. Try again, or ask whoever runs the deployment to check it.'
            : "Your bucket did not answer. Check that the bucket address is the bucket's own https address.",
      };
    case 'skipped':
      return { tone: 'warning', text: 'This Rekey deployment has no panel address set, so the storage could not be checked.' };
  }
}

/**
 * Why the browser got no answer to an upload. A blocked address, a dropped
 * connection and a wrong host all look the same to the page, so the storage is
 * asked. `check` is null when it could not be. `pageOrigin` is where this page
 * is open: the rule covers the configured address, so another one is blocked.
 */
export function noAnswerReason(check: UploadCheck | null, pageOrigin: string): { message: string; showRule: boolean } {
  if (check === null || check.uploadCors === 'skipped') {
    return { message: 'The storage gave no answer. Check your connection and try again, or use Link a hosted file.', showRule: false };
  }
  const covered = check.uploadCors === 'allowed' || check.uploadCors === 'set';
  if (covered && check.panelOrigin && check.panelOrigin !== pageOrigin) {
    return {
      message:
        `The storage accepts uploads from ${check.panelOrigin}, the address this Rekey deployment gives its panel, and this page is open on ${pageOrigin}. ` +
        'Open the panel on that address, or ask whoever runs the deployment to correct it.',
      showRule: check.storage === 'OWN',
    };
  }
  if (check.uploadCors === 'allowed') {
    return { message: 'The connection to the storage was lost. Check your connection and try again.', showRule: false };
  }
  if (check.uploadCors === 'set') {
    return { message: 'The storage was missing the rule that lets this page upload. Rekey added it. Wait a minute, then try again.', showRule: false };
  }
  return { message: uploadCheckNotice(check).text, showRule: check.uploadCors === 'refused' && check.storage === 'OWN' };
}

/** The check as the page address carries it, so only known results are worded. */
export function readUploadCheck(value: string | undefined): UploadCheck | null {
  const match = /^(OWN|MANAGED)-(allowed|set|refused|unreachable|skipped)(?:-(\d{3}))?$/.exec(value ?? '');
  if (!match) return null;
  return {
    storage: match[1] as UploadCheck['storage'],
    uploadCors: match[2] as UploadCheck['uploadCors'],
    bucketStatus: match[3] ? Number(match[3]) : null,
  };
}

export function writeUploadCheck(check: UploadCheck): string {
  return [check.storage, check.uploadCors, check.bucketStatus].filter((part) => part !== null).join('-');
}
