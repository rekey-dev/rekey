/**
 * Transactional email event registry.
 *
 * Each event maps to a stable string key (used as `EmailTemplate.eventKey`
 * column) and a *fixed* list of variable names it expects. The renderer
 * trusts only these variables, anything else passed at send-time is
 * dropped. This keeps the substitution surface small and predictable: no
 * arbitrary expressions, no helper functions, just `{{var}}` lookups.
 *
 * Adding a new event means: (1) add the entry below, (2) write its default
 * copy in `defaults/index.ts`, (3) call `emailService.dispatch(...)` (or
 * `dispatchSystem(...)` for mail with no Application) from the relevant flow.
 *
 * Variable values are always HTML-escaped at render time (see `render.ts`),
 * never interpolate raw HTML from user-supplied strings.
 *
 * An event with an `xAtIso` variable also registers `xAt`, the same instant as
 * "27 Sep 2026, 14:50 UTC". Call sites pass only the ISO value; the renderer
 * derives the readable one.
 */

import { formatUtcDateTime } from './format-date.js';

export type EmailEventKey =
  | 'password_reset'
  | 'email_verification'
  | 'magic_link_signin'
  | 'signin_code'
  | 'workspace_invitation'
  | 'organization_invitation'
  | 'welcome'
  | 'mfa_enabled'
  | 'password_changed'
  | 'account_claimed'
  | 'operator_account_claimed'
  | 'operator_email_verification'
  | 'operator_email_confirmed'
  | 'signup_existing_account'
  | 'signup_finish_setup'
  | 'account_code'
  | 'email_change_confirm'
  | 'email_change_requested'
  | 'email_change_address_taken'
  | 'billing_payment_failed_reminder'
  | 'license_ready'
  | 'billing_trial_ending'
  | 'billing_subscription_canceled'
  | 'billing_refund_issued'
  | 'billing_renewal_reminder'
  | 'billing_unapplied_payment'
  | 'billing_payment_disputed'
  | 'webhook_endpoint_failing';

export interface EmailEventDef {
  key: EmailEventKey;
  /** Short human label shown in the panel. */
  label: string;
  /** Variable names the renderer will substitute. */
  variables: readonly string[];
  /** Sample values used by the preview / test-send paths. */
  sampleValues: Record<string, string>;
}

/**
 * A sample instant `ms` from now, as the ISO value and the readable value the
 * renderer derives from it (see `pickEventVariables`).
 */
function sampleAt(ms: number): { iso: string; plain: string } {
  const iso = new Date(Date.now() + ms).toISOString();
  return { iso, plain: formatUtcDateTime(iso) };
}

const HOUR = 60 * 60 * 1000;
const reset = sampleAt(HOUR);
const verify = sampleAt(24 * HOUR);
const magic = sampleAt(15 * 60 * 1000);
const code = sampleAt(10 * 60 * 1000);
const invite = sampleAt(7 * 24 * HOUR);
const now = sampleAt(0);
const grace = sampleAt(14 * 24 * HOUR);

export const EMAIL_EVENTS: Record<EmailEventKey, EmailEventDef> = {
  password_reset: {
    key: 'password_reset',
    label: 'Password reset',
    variables: ['userEmail', 'resetUrl', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      resetUrl: 'https://your-app.example.com/reset?token=…',
      expiresAtIso: reset.iso,
      expiresAt: reset.plain,
    },
  },
  email_verification: {
    key: 'email_verification',
    label: 'Email verification',
    variables: ['userEmail', 'verifyUrl', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      verifyUrl: 'https://your-app.example.com/verify?token=…',
      expiresAtIso: verify.iso,
      expiresAt: verify.plain,
    },
  },
  magic_link_signin: {
    key: 'magic_link_signin',
    label: 'Magic-link sign-in',
    variables: ['userEmail', 'signInUrl', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      signInUrl: 'https://your-app.example.com/sign-in/magic?token=…',
      expiresAtIso: magic.iso,
      expiresAt: magic.plain,
    },
  },
  signin_code: {
    key: 'signin_code',
    label: 'Sign-in code',
    variables: ['userEmail', 'code', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      code: '048213',
      expiresAtIso: code.iso,
      expiresAt: code.plain,
    },
  },
  workspace_invitation: {
    key: 'workspace_invitation',
    label: 'Workspace invitation',
    // `invitationTitle`, `invitationSummary` and `nextStep` are worded by the
    // sender for what the invitation makes the person: a workspace member, or
    // a support agent for named apps. Plain sentences, escaped like any value.
    variables: [
      'inviteeEmail',
      'inviterName',
      'workspaceName',
      'invitationTitle',
      'invitationSummary',
      'nextStep',
      'inviteUrl',
      'expiresAtIso',
      'expiresAt',
    ] as const,
    sampleValues: {
      inviteeEmail: 'newteammate@example.com',
      inviterName: 'Alex',
      workspaceName: 'Acme Inc',
      invitationTitle: 'Acme Inc',
      invitationSummary: 'invited you to join the Acme Inc workspace.',
      nextStep: 'Accept the invitation to create your account or sign in. The workspace is then in your Rekey panel.',
      inviteUrl: 'https://your-app.example.com/accept-invite?token=…',
      expiresAtIso: invite.iso,
      expiresAt: invite.plain,
    },
  },
  organization_invitation: {
    key: 'organization_invitation',
    label: 'Team account invitation',
    variables: [
      'inviteeEmail',
      'inviterEmail',
      'organizationName',
      'roleName',
      'inviteUrl',
      'expiresAtIso',
      'expiresAt',
    ] as const,
    sampleValues: {
      inviteeEmail: 'newteammate@example.com',
      inviterEmail: 'alex@example.com',
      organizationName: 'Acme Inc',
      roleName: 'Member',
      inviteUrl: 'https://your-app.example.com/accept-invitation?token=…',
      expiresAtIso: invite.iso,
      expiresAt: invite.plain,
    },
  },
  welcome: {
    key: 'welcome',
    label: 'Welcome',
    variables: ['userEmail', 'appUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      appUrl: 'https://your-app.example.com',
    },
  },
  mfa_enabled: {
    key: 'mfa_enabled',
    label: 'MFA enabled',
    variables: ['userEmail', 'enabledAtIso', 'enabledAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      enabledAtIso: now.iso,
      enabledAt: now.plain,
    },
  },
  password_changed: {
    key: 'password_changed',
    label: 'Password changed',
    variables: ['userEmail', 'changedAtIso', 'changedAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      changedAtIso: now.iso,
      changedAt: now.plain,
    },
  },
  account_claimed: {
    key: 'account_claimed',
    label: 'Earlier sign-in details removed',
    variables: ['userEmail', 'claimedAtIso', 'claimedAt', 'appUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      claimedAtIso: now.iso,
      claimedAt: now.plain,
      appUrl: 'https://your-app.example.com',
    },
  },
  operator_account_claimed: {
    key: 'operator_account_claimed',
    label: 'Operator: earlier sign-in details removed',
    variables: ['userEmail', 'claimedAtIso', 'claimedAt', 'appUrl', 'reviewSummary'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      claimedAtIso: now.iso,
      claimedAt: now.plain,
      appUrl: 'https://panel.example.com',
      reviewSummary:
        'Workspace "Acme" (you are OWNER): 1 other member (Sam Lee, sam@example.com, OWNER); 2 Applications; 2 live API keys, of which 1 has no recorded creator and was not revoked; 1 webhook endpoint switched on; 1 billing provider configured.',
    },
  },
  operator_email_verification: {
    key: 'operator_email_verification',
    label: 'Operator: confirm your email',
    variables: ['userEmail', 'verifyUrl', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      verifyUrl: 'https://panel.example.com/verify-email?token=…',
      expiresAtIso: verify.iso,
      expiresAt: verify.plain,
    },
  },
  operator_email_confirmed: {
    key: 'operator_email_confirmed',
    label: 'Operator: email confirmed',
    variables: ['userEmail', 'confirmedAtIso', 'confirmedAt', 'appUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      confirmedAtIso: now.iso,
      confirmedAt: now.plain,
      appUrl: 'https://panel.example.com',
    },
  },
  signup_existing_account: {
    key: 'signup_existing_account',
    label: 'Sign-up with an address that already has an account',
    variables: ['userEmail', 'appUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      appUrl: 'https://your-app.example.com',
    },
  },
  signup_finish_setup: {
    key: 'signup_finish_setup',
    label: 'Sign-up with an address whose account was never confirmed',
    variables: ['userEmail', 'resetUrl', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      resetUrl: 'https://your-app.example.com/reset?token=…',
      expiresAtIso: reset.iso,
      expiresAt: reset.plain,
    },
  },
  account_code: {
    key: 'account_code',
    label: 'Emailed code to confirm an account change',
    variables: ['userEmail', 'code', 'action', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      code: '048213',
      action: 'set a password',
      expiresAtIso: code.iso,
      expiresAt: code.plain,
    },
  },
  email_change_confirm: {
    key: 'email_change_confirm',
    label: 'Confirm a new email address',
    variables: ['userEmail', 'previousEmail', 'confirmUrl', 'expiresAtIso', 'expiresAt'] as const,
    sampleValues: {
      userEmail: 'new@example.com',
      previousEmail: 'sample@example.com',
      confirmUrl: 'https://your-app.example.com/email-change?token=…',
      expiresAtIso: reset.iso,
      expiresAt: reset.plain,
    },
  },
  email_change_requested: {
    key: 'email_change_requested',
    label: 'Email address change requested (to the old address)',
    variables: ['userEmail', 'newEmail', 'requestedAtIso', 'requestedAt'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      newEmail: 'new@example.com',
      requestedAtIso: now.iso,
      requestedAt: now.plain,
    },
  },
  email_change_address_taken: {
    key: 'email_change_address_taken',
    label: 'Email change to an address that already has an account',
    variables: ['userEmail'] as const,
    sampleValues: { userEmail: 'new@example.com' },
  },
  billing_payment_failed_reminder: {
    key: 'billing_payment_failed_reminder',
    label: 'Payment failed (recovery reminder)',
    variables: [
      'userEmail',
      'planName',
      'amountDue',
      'attempt',
      'graceEndsAtIso',
      'graceEndsAt',
      'portalUrl',
    ] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      planName: 'Pro Monthly',
      amountDue: '9.99 USD',
      attempt: '1',
      graceEndsAtIso: grace.iso,
      graceEndsAt: grace.plain,
      portalUrl: 'https://portal.example.com/your-app',
    },
  },
  license_ready: {
    key: 'license_ready',
    label: 'Licence key after a purchase',
    variables: ['userEmail', 'planName', 'licenseKey', 'portalUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      planName: 'Pro',
      licenseKey: 'rl_lic_SAMPLEsampleSAMPLEsampleSAMPLEsample',
      portalUrl: 'https://portal.example.com/your-app/licenses',
    },
  },
  billing_trial_ending: {
    key: 'billing_trial_ending',
    label: 'Trial ending soon',
    variables: ['userEmail', 'planName', 'trialEndsOn', 'whatHappens', 'portalUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      planName: 'Pro Monthly',
      trialEndsOn: 'January 15, 2026',
      whatHappens: 'Your card will then be charged $9.99 and your plan continues. To stop that, cancel before then.',
      portalUrl: 'https://portal.example.com/your-app',
    },
  },
  billing_subscription_canceled: {
    key: 'billing_subscription_canceled',
    label: 'Plan cancelled',
    variables: ['userEmail', 'planName', 'accessEnds', 'portalUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      planName: 'Pro Monthly',
      accessEnds: 'You keep access until January 15, 2026, and you will not be charged again.',
      portalUrl: 'https://portal.example.com/your-app',
    },
  },
  billing_refund_issued: {
    key: 'billing_refund_issued',
    label: 'Refund issued',
    variables: ['userEmail', 'planName', 'amount', 'portalUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      planName: 'Pro Monthly',
      amount: '$9.99',
      portalUrl: 'https://portal.example.com/your-app',
    },
  },
  billing_renewal_reminder: {
    key: 'billing_renewal_reminder',
    label: 'Yearly renewal reminder',
    variables: ['userEmail', 'planName', 'renewsOn', 'amount', 'portalUrl'] as const,
    sampleValues: {
      userEmail: 'sample@example.com',
      planName: 'Pro Yearly',
      renewsOn: 'January 15, 2026',
      amount: '$99.00',
      portalUrl: 'https://portal.example.com/your-app',
    },
  },
  // Addressed to the OPERATOR, not to a buyer, the only event here that is.
  // It reports money the operator has received and Rekey could not attribute,
  // and asks them to decide what happens to it.
  billing_unapplied_payment: {
    key: 'billing_unapplied_payment',
    label: 'Unapplied payment received (operator)',
    variables: [
      'amount',
      'provider',
      'providerPaymentId',
      'endUserEmail',
      'receivedAtIso',
      'receivedAt',
    ] as const,
    sampleValues: {
      amount: '9.99 USD',
      provider: 'stripe',
      providerPaymentId: 'pi_3QSampleSample',
      endUserEmail: 'sample@example.com',
      receivedAtIso: now.iso,
      receivedAt: now.plain,
    },
  },
  billing_payment_disputed: {
    key: 'billing_payment_disputed',
    label: 'Payment disputed (operator)',
    variables: [
      'status',
      'amount',
      'provider',
      'providerDisputeId',
      'providerPaymentId',
      'endUserEmail',
      'disputeReason',
      'respondBy',
      'nextStep',
    ] as const,
    sampleValues: {
      status: 'opened',
      amount: '49.00 USD',
      provider: 'stripe',
      providerDisputeId: 'dp_1QSampleSample',
      providerPaymentId: 'in_1QSampleSample',
      endUserEmail: 'sample@example.com',
      disputeReason: 'fraudulent',
      respondBy: '2026-01-15',
      nextStep: 'Answer the dispute in your payment provider before the date above, or accept it there.',
    },
  },
  webhook_endpoint_failing: {
    key: 'webhook_endpoint_failing',
    label: 'Webhook endpoint failing (operator)',
    variables: ['productName', 'endpointUrl', 'failedCount', 'lastAnswer', 'webhooksUrl'] as const,
    sampleValues: {
      productName: 'Your Product',
      endpointUrl: 'https://example.com/rekey/webhook',
      failedCount: '12',
      lastAnswer: 'HTTP 500',
      webhooksUrl: 'https://panel.example.com/applications/app_1/webhooks',
    },
  },
};

export function isKnownEvent(key: string): key is EmailEventKey {
  return key in EMAIL_EVENTS;
}

/** Strongly-typed variable map for a given event. */
export type EventVariables<K extends EmailEventKey> = Record<
  (typeof EMAIL_EVENTS)[K]['variables'][number],
  string
>;
