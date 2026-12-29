/**
 * The mail a buyer gets when a purchase gives them a licence key.
 *
 * It carries the whole key, as a receipt from any software shop does: a buyer
 * with no portal account open, or of a product with no hosted portal, has no
 * other way to learn it. The email log stores no body, so the key is kept
 * nowhere new.
 */

import type { Application } from '@prisma/client';
import { hostedPortalUrl } from '../../lib/portal-origins.js';
import { applicationEmailScope, mayMailUnattended } from '../email/auth-email-caps.js';
import { emailService } from '../email/email.service.js';

/**
 * Fire and forget: a delivery failure never fails the purchase that issued the key.
 *
 * @example
 *   sendLicenceReadyEmail(application, endUser.email, { planName: plan.name, licenseKey: rawKey });
 */
export function sendLicenceReadyEmail(
  application: Application,
  to: string,
  licence: { planName: string; licenseKey: string },
): void {
  void emailLicenceKey(application, to, licence).catch(() => undefined);
}

/** What became of an email an operator asked for. */
export type LicenceKeyEmail = 'sent' | 'no_email_delivery' | 'not_sent';

/**
 * Send the key and say what happened, for an operator who asked for it and
 * needs to know whether to pass the key on themselves.
 *
 * @example
 *   const emailed = await emailLicenceKey(application, endUser.email, { planName: 'Pro', licenseKey: rawKey });
 */
export async function emailLicenceKey(
  application: Application,
  to: string,
  licence: { planName: string; licenseKey: string },
): Promise<LicenceKeyEmail> {
  if (!(await mayMailUnattended(applicationEmailScope(application), to))) return 'not_sent';
  const portal = hostedPortalUrl(application);
  const outcome = await emailService.dispatch({
    application,
    eventKey: 'license_ready',
    to,
    variables: {
      userEmail: to,
      planName: licence.planName,
      licenseKey: licence.licenseKey,
      portalUrl: portal ? `${portal}/licenses` : '',
    },
  });
  if (outcome.kind === 'sent') return 'sent';
  return outcome.kind === 'no_transport' ? 'no_email_delivery' : 'not_sent';
}
