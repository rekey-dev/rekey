/**
 * The passkey settings an operator may save for an Application: the domain
 * passkeys belong to and the pages that may use them.
 */

import { z } from 'zod';

function hostOf(origin: string): { host: string; protocol: string } | null {
  try {
    const url = new URL(origin);
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
    return { host: url.hostname, protocol: url.protocol };
  } catch {
    return null;
  }
}

const isLocal = (host: string): boolean => host === 'localhost' || host === '127.0.0.1';

/**
 * A browser refuses a passkey whose page is not on the passkey's domain, so an
 * origin off `rpId` is refused here, where the operator can read why, and not
 * at a customer's sign-in.
 *
 * @example
 *   PasskeySettingsSchema.parse({ rpId: 'example.com', rpOrigins: ['https://app.example.com'] });
 */
export const PasskeySettingsSchema = z
  .object({
    rpId: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(253)
      .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, 'A domain such as example.com, with no scheme, port or path'),
    rpOrigins: z.array(z.string().trim().max(300)).min(1).max(10),
    rpName: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    value.rpOrigins.forEach((origin, index) => {
      const parsed = hostOf(origin);
      const path = ['rpOrigins', index];
      if (parsed === null) {
        ctx.addIssue({ code: 'custom', path, message: 'An origin such as https://app.example.com, with no path' });
        return;
      }
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal(parsed.host))) {
        ctx.addIssue({ code: 'custom', path, message: 'Must be https, unless it is localhost' });
        return;
      }
      if (parsed.host !== value.rpId && !parsed.host.endsWith(`.${value.rpId}`)) {
        ctx.addIssue({ code: 'custom', path, message: `Must be ${value.rpId} or a subdomain of it` });
      }
    });
  })
  .transform((value) => ({ ...value, rpOrigins: value.rpOrigins.map((o) => new URL(o).origin) }));

export type PasskeySettings = z.infer<typeof PasskeySettingsSchema>;
