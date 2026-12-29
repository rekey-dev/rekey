import type { FastifyRequest } from 'fastify';
import type { CheckoutReturnUrlWarning } from '@rekey.dev/shared-types';
import { recordSecurityEvent, requestContext } from '../../../lib/security-events.js';

/**
 * Log an unregistered checkout return URL and leave a security event the
 * panel's Billing page reads, so the operator hears about it before the
 * release that refuses it. A guest checkout has no signed-in buyer to name.
 *
 * @example
 * if (warnings.length > 0) reportUnregisteredReturnUrls(req, warnings);
 */
export function reportUnregisteredReturnUrls(req: FastifyRequest, warnings: CheckoutReturnUrlWarning[]): void {
  const app = req.application!;
  const origins = [...new Set(warnings.map((w) => w.origin))];
  const fields = warnings.map((w) => w.field);
  req.log.warn(
    { applicationId: app.id, origins, fields, code: 'CHECKOUT_RETURN_URL_UNREGISTERED' },
    'checkout return URL on an unregistered origin (allowed for now, refused from the next minor)',
  );
  void recordSecurityEvent({
    type: 'app.checkout_return_url_unregistered',
    ...(req.endUser ? { actorType: 'end_user' as const, actorId: req.endUser.id } : { actorType: 'system' as const }),
    tenantId: app.tenantId,
    applicationId: app.id,
    ...requestContext(req),
    metadata: { origins, fields },
  });
}
