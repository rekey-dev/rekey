/**
 * The tables every test suite truncates between tests, and the module-level
 * state no TRUNCATE can reach.
 *
 * Its own module because there are now TWO setups that need it, `test/setup.ts`
 * for the default suite and `test-providers/setup.ts` for the sandbox harness,
 * and they cannot import each other: `test/setup.ts` registers the fake-provider
 * `vi.mock` in its module scope, so importing anything from it would install the
 * fakes into the sandbox harness and quietly turn every real-provider test into
 * a test of the fakes. That is the exact failure the harness exists to make
 * impossible, so the shared parts live here, where nothing is mocked.
 *
 * A table missing from this list is state that survives into the next test.
 * Add new domain tables here, child-before-parent (CASCADE follows the FKs
 * anyway, but the order documents the shape).
 */

export const DOMAIN_TABLES = [
  'application_activity_days',
  'application_population_snapshots',
  'idempotency_keys',
  'api_request_logs',
  'email_logs',
  'email_templates',
  'custom_email_template_versions',
  'custom_email_templates',
  'contact_submissions',
  'contact_list_members',
  'contact_list_consent_versions',
  'contacts',
  'contact_lists',
  'app_data_documents',
  'app_data_collections',
  'webhook_events',
  'coupon_redemptions',
  'coupons',
  'organization_free_tier_claims',
  'usage_records',
  'usage_meters',
  'lemon_squeezy_import_items',
  'lemon_squeezy_import_runs',
  'license_activations',
  'license_trials',
  'licenses',
  'releases',
  'release_storage',
  'release_uploads',
  'release_manifest_mirrors',
  // Listed BEFORE refresh_tokens and end_users: sessions and activations point
  // at devices (SET NULL), and devices point at end_users (CASCADE).
  'devices',
  'dunning_cases',
  // Listed BEFORE payments: it FKs to payments, and while CASCADE would
  // reach it anyway, an explicit entry keeps the list a readable inventory of
  // what a test starts with rather than something to be derived.
  'unapplied_payments',
  'checkout_sessions',
  'guest_checkouts',
  'payments',
  'subscriptions',
  'plans',
  'mfa_credentials',
  'oauth_identities',
  'password_reset_tokens',
  'refresh_tokens',
  'webauthn_credentials',
  'magic_link_tokens',
  'impersonation_audits',
  'support_cases',
  'support_case_notes',
  'support_capabilities',
  'organization_invitations',
  'organization_memberships',
  'organizations',
  'api_keys',
  'end_users',
  'tenant_webauthn_credentials',
  'tenant_mfa_credentials',
  'tenant_invitations',
  'tenant_password_reset_tokens',
  'tenant_magic_link_tokens',
  'tenant_email_verification_tokens',
  'tenant_refresh_tokens',
  'application_grants',
  'operator_invites',
  'tenant_memberships',
  'tenant_users',
  'applications',
  'tenants',
] as const;

/**
 * Modules that keep state the TRUNCATE cannot reach, each exporting a
 * `__resetForTests`. What each one holds, and why it has to be dropped:
 *
 *   brute-force        failure counters + lockouts, keyed
 *                      `bf:lock:<scope>:<appId>:<email>`, so a lock outlives
 *                      the end-user it refers to and hits the next test that
 *                      recycles the address. In test this is an in-MEMORY
 *                      store, never Redis (`getRedis()` returns null).
 *   mfa-replay         accepted TOTP steps and spent MFA challenge tokens.
 *   cors-origins       the union of every Application's registered origins,
 *                      on a 30s TTL.
 *   signing-keys       active JWT signing key + JWKS snapshot, on a 60s TTL,
 *                      against `signing_keys` rows the TRUNCATE removes.
 *   license-file-keys  the licence file key sets, on a 60s TTL.
 *   request-log        buffered api_request_logs rows, flushed by a TIMER,
 *                      the in-flight INSERT the TRUNCATE deadlock retry exists
 *                      to survive.
 *   dependency-outage  the 5-minute per-(subsystem, tenant) suppression window
 *                      on outage security events.
 *   oauth/oidc         cached OIDC discovery documents, on a 24h TTL.
 *   oauth/apple        Apple's signing keys, on a 1h TTL.
 *   operator-auth      operator session / membership / grant snapshots and
 *                      the application-to-workspace map, keyed on ids the
 *                      TRUNCATE removes.
 *   send-caps          custom email send counters per Application and
 *                      recipient, which would carry one test's sends into
 *                      the next test's cap.
 */
const RESET_MODULES = [
  '../src/lib/brute-force.js',
  '../src/lib/mfa-replay.js',
  '../src/lib/cors-origins.js',
  '../src/lib/signing-keys.js',
  '../src/lib/license-file-keys.js',
  '../src/lib/request-log.js',
  '../src/lib/dependency-outage.js',
  '../src/modules/oauth/providers/oidc.js',
  '../src/modules/oauth/providers/apple.js',
  '../src/lib/operator-auth-cache.js',
  '../src/modules/webhooks/endpoint-gate.js',
  '../src/modules/email/custom/send-caps.js',
  '../src/modules/email/auth-email-caps.js',
  '../src/modules/contacts/capture-limits.js',
  '../src/modules/billing/checkout/creation-limit.js',
  '../src/modules/billing/checkout/portal-probe.js',
  '../src/modules/billing/checkout/readiness.js',
  '../src/modules/billing-log/diagnostic-bound.js',
] as const;

let resetFns: Array<() => void> | null = null;

/**
 * Reset every module-level singleton that outlives a single test.
 *
 * The imports are DYNAMIC, and that is load-bearing: a static import loads
 * these modules, and their dependencies, into this file's module graph before
 * a test file's hoisted `vi.mock` can register. `brute-force-fail-closed.test.ts`
 * mocks `lib/redis.js`, and a static import of brute-force from here would bind
 * it to the REAL one, silently turning six fail-closed assertions
 * green-by-accident. Resolving at hook time gets the mocked module like any
 * other consumer.
 */
export async function resetProcessGlobalState(): Promise<void> {
  resetFns ??= await Promise.all(
    RESET_MODULES.map(async (spec) => {
      const mod = (await import(spec)) as { __resetForTests: () => void };
      return mod.__resetForTests;
    }),
  );
  for (const reset of resetFns) reset();
  // Delivery attempts the in-process test scheduler still holds. App close
  // stops them too, but a retry timer from an EARLIER TEST in the same file
  // would otherwise fire inside this one: the suite has files well past the
  // 30s first-retry delay, and the claim it runs is one more statement in
  // whatever query-count window is open. The rows those attempts would touch
  // are about to be truncated, so nothing a test can observe is lost.
  const webhooks = await import('../src/modules/webhooks/webhook.service.js');
  await webhooks.stopScheduledDeliveries();
}

// Quoted identifiers, single statement, so the truncate is atomic.
const TRUNCATE = `TRUNCATE TABLE ${DOMAIN_TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`;

const REACHED_TABLES = `
      WITH RECURSIVE reach(oid) AS (
        SELECT c.oid FROM pg_class c
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
          AND c.relname = ANY (ARRAY[${DOMAIN_TABLES.map((t) => `'${t}'`).join(', ')}])
        UNION
        SELECT con.conrelid FROM pg_constraint con JOIN reach ON con.confrelid = reach.oid
        WHERE con.contype = 'f'
      )
      SELECT oid::regclass FROM reach ORDER BY (oid = 'tenants'::regclass) DESC`;

/**
 * The truncate, skipped when there is nothing to remove.
 *
 * A TRUNCATE over this many tables costs about 50ms whether or not any of them
 * holds a row, and roughly a fifth of the suite never writes to the database.
 * So look first: the domain tables and everything a CASCADE from them reaches,
 * `tenants` before the rest because nearly every test that writes anything
 * writes one. Finding all of them empty takes about 3ms.
 *
 * A write still in flight from the previous test is invisible to that look, so
 * any other backend that is not idle means truncate as before. The TRUNCATE
 * then waits on that write's lock and removes its row.
 */
const TRUNCATE_UNLESS_EMPTY = `
DO $truncate$
DECLARE
  reached regclass;
  dirty boolean;
BEGIN
  dirty := EXISTS (
    SELECT 1 FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'
  );
  IF NOT dirty THEN
    FOR reached IN ${REACHED_TABLES}
    LOOP
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', reached) INTO dirty;
      EXIT WHEN dirty;
    END LOOP;
  END IF;
  IF dirty THEN
    ${TRUNCATE};
  END IF;
END $truncate$`;

/**
 * The same tables emptied with DELETE, for the tests after the first in a file.
 *
 * A test leaves a few dozen rows behind, and deleting them takes a few
 * milliseconds where the TRUNCATE takes about 50 however little there is. The
 * rows go from exactly the tables the TRUNCATE would empty, and each sequence
 * those tables own restarts, so a test starts from the same state either way.
 *
 * Foreign keys and the billing log's append-only trigger are switched off for
 * the one transaction: every table on both ends of every key is emptied, so
 * there is nothing for them to protect. That needs a superuser, which the
 * disposable test database's role is; any other role, and any other backend
 * still at work, gets the TRUNCATE instead.
 *
 * DELETE leaves dead rows where TRUNCATE leaves none, which is why the first
 * test of every file still truncates.
 */
const DELETE_ROWS = `
DO $delete$
DECLARE
  reached regclass;
  owned regclass;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR EXISTS (
    SELECT 1 FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'
  ) THEN
    ${TRUNCATE};
    RETURN;
  END IF;
  PERFORM set_config('session_replication_role', 'replica', true);
  FOR reached IN ${REACHED_TABLES}
  LOOP
    EXECUTE format('DELETE FROM %s', reached);
    FOR owned IN
      SELECT seq.oid::regclass FROM pg_class seq
        JOIN pg_depend dep ON dep.objid = seq.oid AND dep.deptype IN ('a', 'i')
       WHERE seq.relkind = 'S' AND dep.refobjid = reached
    LOOP
      PERFORM setval(owned, 1, false);
    END LOOP;
  END LOOP;
END $delete$`;

/**
 * `TRUNCATE ... RESTART IDENTITY CASCADE` over every domain table, retrying on
 * deadlock.
 *
 * TRUNCATE needs an AccessExclusiveLock, which can deadlock (40P01) against a
 * still-in-flight best-effort INSERT from the previous test, e.g. the
 * fire-and-forget api_request_logs / security_events writers, whose writes
 * intentionally outlive the request. The blocking write settles within
 * milliseconds.
 */
export async function truncateDomainTables(
  execute: (sql: string) => Promise<unknown>,
  how: 'truncate' | 'delete' = 'truncate',
): Promise<void> {
  const stmt = how === 'delete' ? DELETE_ROWS : TRUNCATE_UNLESS_EMPTY;
  for (let attempt = 1; ; attempt++) {
    try {
      await execute(stmt);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'P2034' || /40P01|deadlock/i.test(String((err as Error).message))) {
        if (attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 50 * attempt));
        continue;
      }
      throw err;
    }
  }
}
