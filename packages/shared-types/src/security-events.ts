/**
 * Security-event types and their human labels, the single definition, next to
 * the package every consumer already depends on.
 *
 * ## Why this is here rather than in the panel
 *
 * The API emits these as bare string literals at ~62 call sites, typed as
 * `type: string` in `SecurityEventInput`, in the DTO, and in the Prisma column.
 * The operator panel therefore carried a hand-written mirror of the map so it
 * could render "End-user signed in" instead of `user.signed_in`. A mirror of a
 * list nobody owns drifts by construction: the panel's first version covered 10
 * of them, so 44 rendered the raw key twice, once as the value and once as its
 * own label, and the Event-type filter could not select any of the 44 either.
 * Three types a later revision guessed at turned out not to exist API-side.
 *
 * So the map lives with the shared types both sides already import. `EVENT_TYPE`
 * gives the emit sites a constant to reference instead of a literal, and
 * `SecurityEventType` makes the map exhaustive, a new event added to the union
 * without a label is a compile error, which is the whole point.
 *
 * Two pairs differ only by REST-vs-MCP provenance and read like typos. They are
 * not:
 *   - `app.plan_entitlement_updated` (REST) / `app.plan_entitlements_updated` (MCP)
 *   - `app.billing_credentials_updated` (REST) / `app.billing_credentials_configured` (MCP)
 */

/**
 * Every event type the API can emit, grouped as the emitters group them.
 *
 * The values ARE the contract, they are persisted in `security_events.type`
 * and appear in `?type=` filters, so renaming one is a breaking change to
 * stored data, not a refactor.
 */
export const SECURITY_EVENT_LABEL = {
  // ── Operator account lifecycle ──
  'operator.sign_in': 'Operator signed in',
  'operator.session_revoked': 'Operator session revoked',
  'operator.sign_out_everywhere': 'Operator signed out everywhere',
  'operator.api_token.created': 'Operator API token created',
  // Every MCP tool invocation, recorded at the dispatch layer rather than by
  // each tool. Tools that change something ALSO emit their own specific event;
  // this one exists so the record does not depend on an author remembering,
  // and so read tools, which change nothing but can read a lot, leave a
  // trail too. An agent acting on an operator's behalf should be as auditable
  // as the operator.
  'operator.mcp_tool_called': 'MCP tool called',
  'operator.api_token.revoked': 'Operator API token revoked',
  'admin.operator_reset_link.minted': 'Password reset link created by the server owner',
  'operator.invite_redeemed': 'Operator invite redeemed',
  'operator.email_confirmed': 'Operator confirmed their email address',
  // Refresh-token replay, the operator counterparts of the `user.refresh_token_*`
  // pair below (same semantics, see there).
  'operator.refresh_token_raced': 'Operator refresh token replayed within the reuse window',
  'operator.refresh_token_reused': 'Operator refresh token reused (all sessions revoked)',

  // ── Application configuration ──
  'app.created': 'Application created',
  'app.auth_config_updated': 'Auth settings updated',
  'app.profile_schema_updated': 'Profile fields updated',
  'app.access_updated': 'Access controls updated',
  'app.api_key.created': 'API key created',
  'app.api_key.revoked': 'API key revoked',
  'app.sessions_rotated': 'App sessions rotated (kill-switch)',
  'app.public_key.rotated': 'Publishable key rotated',
  'app.portal_config_updated': 'Hosted portal settings updated',
  'app.support_portal_updated': 'Support portal settings updated',
  'app.portal_domain_verified': 'Custom portal domain verified',
  'app.portal_domain_verification_failed': 'Custom portal domain verification failed',
  // The periodic DNS re-check stopped finding the record, so the domain is no
  // longer honoured: someone else may now control it.
  'app.portal_domain_lapsed': 'Custom portal domain verification lapsed',
  'app.settings_updated': 'Application settings updated',
  // Releases: who put a build in front of customers, and who took it away.
  // `metadata` names the version, channel and, for one file, its platform.
  'release.created': 'Release file added',
  'release.published': 'Release published',
  'release.withdrawn': 'Release withdrawn',
  'release.unpublished': 'Release moved back to draft',
  'release.rollout_changed': 'Release rollout changed',
  'release.offer_changed': 'Release minimum version or entitlement changed',
  'release.deleted': 'Release file deleted',
  // Lifecycle. All three are workspace-billing-relevant as well as
  // operationally significant: promotion consumes a production slot and cannot
  // be undone, and disable/enable release and re-take one.
  'app.promoted': 'Application promoted to production',
  'app.disabled': 'Application disabled',
  'app.enabled': 'Application re-enabled',
  // Organization-role catalog. Worth a trail on its own: a role's `baseRole` is
  // what every org gate compares, so re-tiering one silently changes what every
  // member holding it may do across every organization in the Application.
  'app.organization_role_created': 'Organization role created',
  'app.organization_role_updated': 'Organization role updated',
  'app.organization_role_deleted': 'Organization role deleted',
  // Membership writes by an operator. The organization's own hierarchy does
  // not apply to them, so the trail is the only record of who granted a tier.
  'app.organization_member_added': 'Organization member added by operator',
  'app.organization_member_role_changed': 'Organization member role changed by operator',
  'app.ip_blocked': 'Request blocked by IP allowlist',
  'app.origin_blocked': 'Request blocked by CORS origin allowlist',

  // ── Billing configuration ──
  'app.billing_toggled': 'Billing switched on or off',
  'app.billing_credentials_updated': 'Billing provider credentials updated',
  'app.billing_credentials_configured': 'Billing provider configured (via MCP)',
  'app.billing_credentials_deleted': 'Billing provider credentials deleted',
  // The free-tier default plan charges money, so it was not applied. Written at
  // most once an hour per plan price. Metadata carries the slug and the price.
  'app.default_plan_ignored': 'Free-tier plan ignored because it charges money',
  // A checkout whose successUrl or cancelUrl is on an origin the Application
  // has not registered. Allowed for now and refused from the next minor, so
  // this is the operator's notice to register the origin first. Metadata
  // carries `origins` and `fields`.
  'app.checkout_return_url_unregistered': 'Checkout return URL on an unregistered origin',
  // An EMBEDDED checkout that failed a readiness check and was served on the
  // provider's page instead. Metadata carries `check`, `paymentMode` and
  // `provider`.
  'app.checkout_embedded_fallback': 'Rekey checkout page unavailable, provider page used',
  // An operator changed the checkout page setting or the failure behaviour.
  // An EMBEDDED checkout refused (failure behaviour "refuse") because a
  // readiness check failed. Metadata carries the check, its message and fix.
  'app.checkout_embedded_refused': 'Rekey checkout page unavailable, checkout refused',
  'app.checkout_settings_updated': 'Checkout page setting changed',
  // A hosted checkout refused because its payment mode no longer matches the
  // provider's credentials (sandbox switched to live, or back).
  'app.checkout_mode_mismatch': 'Checkout refused after a test/live credential switch',
  // The checkout page reported a PayPal approval that PayPal did not confirm
  // for that checkout: a different subscription, plan or buyer, or not yet
  // approved. Metadata carries `reason` and the presented id.
  'app.checkout_confirmation_refused': 'Checkout approval refused after checking with the provider',
  // A one-time order's approval webhook was not captured because the
  // provider's record of the order (buyer, amount or currency) does not match
  // what the checkout charged. No money moved. Metadata carries `reason`.
  'app.checkout_capture_refused': 'One-time order not captured: it does not match its checkout',
  'app.plan_created': 'Plan created',
  'app.plan_updated': 'Plan updated',
  'app.plan_active_changed': 'Plan activated or deactivated',
  'app.plan_entitlement_updated': 'Plan entitlement updated',
  'app.plan_entitlement_removed': 'Plan entitlement removed',
  'app.plan_entitlements_updated': 'Plan entitlements replaced (via MCP)',
  'app.coupon_created': 'Coupon created',
  'app.coupon_updated': 'Coupon updated',
  'app.referral_program_created': 'Referral program created',
  'app.referral_program_updated': 'Referral program changed',
  'app.referral_partner_changed': 'Referral partner added or changed',
  'app.referral_attribution_reviewed': 'Referral approved or rejected after review',
  // Money owed to a partner, recorded or corrected by an operator. Rekey moves
  // no money; these say who wrote what into the partner's ledger.
  'app.referral_payout_recorded': 'Referral payout recorded',
  'app.referral_payout_voided': 'Referral payout voided',
  'app.referral_adjustment_recorded': 'Referral balance adjusted',
  'app.subscription_canceled': 'Subscription canceled by operator',
  // A bespoke deal being written or withdrawn: an operator changed what ONE
  // subscription grants, deviating it from its plan. Worth its own trail entry
  // because it changes commercial terms for a single customer without touching
  // any plan, so nothing in the plan history records that it happened.
  'app.subscription_entitlements_overridden': 'Subscription entitlements overridden',
  // A subscription activated with no payment provider behind it, an invoice,
  // a bank transfer, a comped account. It is the one billing write that
  // CREATES entitlement on somebody's say-so rather than following money the
  // deployment can see, which is exactly why it is in the trail.
  'app.subscription_granted': 'Subscription granted without a payment provider',
  // A bulk write against somebody else's data. Worth its own entry so the
  // trail says which run produced a batch of subscriptions.
  'app.subscriptions_imported': 'Subscriptions imported from a billing provider',
  'app.licenses_imported': 'Licence keys imported from Lemon Squeezy',
  // Credits minted by the Application's own server through
  // `POST /api/v1/credits/grant`, under the elevated `credits:grant` scope.
  // The actor is the key (`actorId` + `metadata.apiKeyId`/`apiKeyName`), so a
  // leaked or misused key can be traced to exactly what it minted.
  'app.credits_granted_by_api_key': 'Credits granted with an API key',
  'app.webhook_endpoint_created': 'Webhook endpoint created',
  'app.webhook_endpoint_updated': 'Webhook endpoint updated',

  // ── Lists and contacts ──
  // Settings changes are in the trail because `publicCapture` decides whether
  // a browser can write to the list at all. Metadata carries `listId`, `key`
  // and `changed` (field names, never values).
  'app.contact_list.created': 'List created',
  'app.contact_list.updated': 'List settings updated',
  'app.contact_list.archived': 'List archived',
  'app.contact_list.restored': 'List restored from the archive',
  // A browser subscribe that would have added a contact past `maxContacts`.
  // The browser still got its constant answer, so this is how the operator
  // finds out. At most one per workspace per hour; metadata carries `listKey`.
  'app.contact_quota_reached': 'Subscribe dropped at the contact limit',
  // Every address on a list left the building as a CSV. Metadata carries
  // `listId`, `key` and `count`.
  'app.contacts_exported': 'List members exported',
  // Every customer of a product left as a CSV. Metadata carries `count`.
  'app.customers_exported': 'Customers exported',
  // A product's payments left as a CSV. Metadata carries `count`.
  'app.payments_exported': 'Payments exported',
  // A product's subscriptions left as a CSV. Metadata carries `count`.
  'app.subscriptions_exported': 'Subscriptions exported',
  // An operator changed a licence's end date or its number of computers.
  // Metadata carries `licenseId` and `changed`.
  'app.license_updated': 'Licence changed',

  // ── App data ──
  // The preset on a collection decides what an end-user token can read, so
  // every change to one is in the trail. Metadata carries `collection` and
  // the changed field names, never the schema itself.
  'app.app_data.toggled': 'App data turned on or off',
  'app.app_data_collection.created': 'Data collection created',
  'app.app_data_collection.updated': 'Data collection updated',
  'app.app_data_collection.deleted': 'Data collection deleted',

  // ── End-user actions (the end-user is the actor) ──
  'user.signed_up': 'End-user signed up',
  'user.signed_in': 'End-user signed in',
  // The two failure counterparts of `user.signed_in`. Without them, "why can't
  // this user sign in?" had no answer in the panel at all: the only record of a
  // failed attempt was a Redis counter with a TTL.
  'user.sign_in_failed': 'End-user sign-in failed',
  'user.locked_out': 'End-user locked out (too many failed attempts)',
  'user.email_verified': 'End-user verified their email',
  'user.email_change_requested': 'End-user asked to change their email address',
  'user.email_changed': 'End-user changed their email address',
  'user.password_reset': 'End-user reset their password',
  'user.password_changed': 'End-user changed their password',
  'user.password_set': 'End-user set a first password',
  'user.passkey_added': 'End-user added a passkey',
  'user.passkey_removed': 'End-user removed a passkey',
  'user.backup_codes_replaced': 'End-user replaced their two-factor backup codes',
  'user.sessions_revoked': 'End-user revoked their sessions',
  // Refresh-token replay. `raced`: a rotated token came back within
  // REFRESH_TOKEN_REUSE_WINDOW_SECONDS while its successor was unused, and was
  // refused WITHOUT revoking anything (two tabs refreshing at once, a retry
  // after a lost response). It is recorded because the same shape is also a
  // thief replaying a token moments after the victim used it, and the IP and
  // user agent here are what tell the two apart afterwards. `reused`: a replay
  // outside that allowance, and every session the user had was revoked.
  'user.refresh_token_raced': 'End-user refresh token replayed within the reuse window',
  'user.refresh_token_reused': 'End-user refresh token reused (all sessions revoked)',
  // App-authorised session handoff, the Application's own server exchanged a
  // live end-user session for an OIDC authorization code (see
  // POST /api/v1/mcp/:slug/oauth/authorize/grant). The end-user is the actor
  // because it is their session being handed on; the Application that did it
  // is named in `applicationId`, and the client it was handed to is in
  // `metadata.clientId`. This is the audit trail that makes a stolen secret
  // key investigable rather than invisible, without it, the handoff would be
  // indistinguishable from an ordinary interactive sign-in.
  'user.session_handoff_granted': 'End-user session handed off by the application server',
  // An end-user typed the code a CLI or TV showed and pressed Allow. The
  // address is the browser's, not the device's; the client is in
  // `metadata.clientId`.
  'user.device_code_approved': 'End-user approved a sign-in on another device',
  // Devices. `registered` covers both a brand-new fingerprint and a released
  // device coming back (metadata.reactivated); `limit_reached` is the refusal,
  // recorded so "why can't this user sign in from their new PC?" has an answer.
  'user.device_registered': 'End-user registered a device',
  'user.device_released': 'End-user released a device',
  'user.device_limit_reached': 'End-user hit their device limit',

  // ── Operator actions ON an end-user ──
  // An account that exists because a billing system reported a sale for an
  // address Rekey did not know. Nobody signed up: the row was created so the
  // subscription had somewhere to land, and the person claims it at their
  // first sign-in. In the trail so "where did this user come from" has an
  // answer. The actor is the system; `metadata.provider` names the module.
  'end_user.created_by_billing_webhook': 'End-user created by a billing webhook',
  'end_user.erased': 'End-user erased (GDPR)',
  // A contact (someone on a list, not an account) erased by an operator.
  // Erasing an end user also erases their contact; that is counted in the
  // `end_user.erased` metadata, not recorded twice.
  'contact.erased': 'Contact erased (GDPR)',
  'end_user.delete_blocked': 'End-user deletion blocked',
  'end_user.deleted': 'End-user deleted',
  'end_user.data_exported': 'End-user data exported',
  'end_user.device_released': 'Device released by an operator, the application server, or Rekey over a lowered limit',
  'end_user.device_blocked': 'Device blocked',
  'end_user.device_unblocked': 'Device unblocked',
  // Whole-account ban. `metadata.reason` on `banned` is operator-only and is
  // removed by erasure; `via` says whether a panel session or an API token acted.
  'end_user.banned': 'End-user banned',
  'end_user.unbanned': 'End-user ban lifted',
  // Metadata carries `reason` (removed by erasure), `emailVerified`,
  // and `sessionsRevoked`, never either address.
  'end_user.email_changed_by_operator': 'End-user email address changed by an operator',
  'end_user.devices_released_by_operator': 'All devices released by an operator',
  'end_user.created_by_import': 'End-user created by an import',

  // ── Operator support actions on one end-user ──
  // An operator acting ON somebody, rather than the person acting for
  // themselves, hence `end_user.*` with an operator actor and the subject in
  // `metadata.endUserId`. Two of these put mail in a real person's inbox that
  // they did not ask for, so both carry an audited reason: at the recipient's
  // end, support-initiated mail and an attacker who reached the panel look
  // identical, and the trail is the only thing that tells them apart.
  'end_user.unlocked_by_operator': 'Sign-in lockout cleared by an operator',
  'end_user.verification_resent': 'Verification email re-sent by an operator',
  'end_user.password_reset_sent': 'Password reset email sent by an operator',
  'end_user.sessions_revoked_by_operator': 'Sessions revoked by an operator',
  // For a customer locked out behind an authenticator they no longer have.
  'end_user.mfa_removed_by_operator': 'Two-factor removed by an operator',
  // An operator signed in as the end-user for support. The impersonation_audits
  // row holds the session; these put its start and end in the security log
  // with every other operator action on the account.
  'end_user.impersonation_started': 'End-user impersonation started by an operator',
  'end_user.impersonation_ended': 'End-user impersonation ended by an operator',
  // Support mode. The reason stays on the case row and is never in metadata,
  // so neither the data export nor erasure has to strip it from events.
  'end_user.support_opened': 'Support case opened',
  'end_user.support_updated': 'Support case changed',
  'end_user.support_closed': 'Support case closed',
  'operator.support_action': 'Support action',
  'operator.support_action_denied': 'Support action refused',
  // A support-kind membership refused outside the support portal: a workspace
  // route, a personal access token or an MCP client. Names the workspace and
  // no Application.
  'operator.support_membership_denied': 'Support agent refused outside the support portal',
  // Signing in to the support portal from a panel session: the one-time code
  // issued, and the code spent for a portal session. Never the code itself.
  'operator.support_handoff_issued': 'Support portal sign-in code issued',
  'operator.support_handoff_redeemed': 'Signed in to the support portal from the panel',

  // ── Workspace / team ──
  'workspace.member_invited': 'Teammate invited',
  'workspace.invitation_revoked': 'Invitation revoked',
  'workspace.member_role_changed': 'Teammate role changed',
  'workspace.member_removed': 'Teammate removed',
  // A membership converted between a workspace member and a support agent.
  'workspace.member_kind_changed': 'Teammate panel access changed',
  // An owner or admin turning agent access for the whole workspace off or on.
  'workspace.operator_mcp_switched': 'Operator MCP switched',
  'member.app_grant_set': 'Application access granted to member',
  'member.app_grant_removed': 'Application access removed from member',
  // A membership written by deployment automation through the super-admin
  // surface rather than by an invitation someone accepted. Distinct from
  // `workspace.member_invited` on purpose: a member appearing with no
  // invitation behind them should be explicable from the log alone.
  'workspace.member_added_by_admin': 'Teammate added by deployment automation',
  // A workspace's ceilings replaced through the super-admin surface, with the
  // limits before and after, so a changed quota can be traced to when it moved.
  'workspace.limits_set_by_admin': 'Workspace limits set by deployment automation',

  // ── Deployment administration ──
  'admin.operator_invite.minted': 'Operator invite minted',
  'admin.operator_invite.revoked': 'Operator invite revoked',
  'license.org_key_rotated': 'Organization licence key rotated',
  // The holder got a new key from their account; the old one and its machines stopped working.
  'license.key_replaced_by_holder': 'Licence key replaced by its holder',
  // The holder read their key back from their account. Nothing changed.
  'license.key_read_by_holder': 'Licence key shown to its holder',
  'auth.email_delivery_failed': 'Outbound email failed to send',
  // An account whose address nobody had confirmed was signed in to by someone
  // who proved the mailbox. Every credential set before that was removed.
  // Recorded for end-users and operators alike; `actorType` says which.
  'auth.unverified_account_claimed': 'Unconfirmed account claimed by the mailbox owner',
  // One mailbox reached AUTH_EMAIL_RECIPIENT_HOURLY_CAP or _DAILY_CAP for auth
  // email. At most one per recipient per hour; the recipient is a hash.
  'auth.email_recipient_capped': 'Auth email to one address reached its limit',
  // Failed sign-in / MFA attempts with no visitor address (a backend that
  // does not send X-Rekey-Client-Ip) reached RATE_LIMIT_AUTH_UNATTRIBUTED_FAILURE_MAX
  // for one Application. At most one per Application per rate-limit window.
  'auth.unattributed_failure_cap_reached': 'Failed sign-ins without a visitor address reached the cap',
  'system.dependency_unavailable': 'A dependency was unavailable',
} as const satisfies Record<string, string>;

/** Union of every event type the API emits. */
export type SecurityEventType = keyof typeof SECURITY_EVENT_LABEL;

/**
 * The event types as named constants, for emit sites that would otherwise
 * write a bare literal. `EVENT_TYPE['user.locked_out']` is checked; the literal
 * is not.
 */
export const SECURITY_EVENT_TYPES = Object.keys(SECURITY_EVENT_LABEL) as SecurityEventType[];

/**
 * Label for one event type.
 *
 * Takes `string`, not `SecurityEventType`, on purpose: the value comes back
 * from the database as a bare string, and a row written by a NEWER API than the
 * client reading it is exactly the case that has to degrade well. An unknown
 * key is humanised, `app.plan_archived` → "Plan archived", rather than
 * printed raw and shown twice.
 */
export function humanizeSecurityEventType(type: string): string {
  const known = (SECURITY_EVENT_LABEL as Record<string, string>)[type];
  if (known !== undefined) return known;
  // Drop the namespace, underscores (and any `.` inside the tail, as in
  // `api_key.created`) to spaces, sentence-case.
  const tail = type.includes('.') ? type.slice(type.indexOf('.') + 1) : type;
  const words = tail.replace(/[._]+/g, ' ').trim();
  if (words === '') return type;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Options for an Event-type `<select>`, sorted by label. */
export function securityEventTypeOptions(): Array<{ value: string; label: string }> {
  return Object.entries(SECURITY_EVENT_LABEL)
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
