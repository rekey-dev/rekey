/**
 * OAuth provider interface.
 *
 * Each provider (Google, GitHub, …) implements this. The OAuth surface in
 * `oauth.routes.ts` is provider-agnostic; the routes look up the right
 * implementation from `getOAuthProvider(name)` and dispatch.
 *
 * The interface is the *intersection* of what we'll support across providers:
 *   - Build an authorization URL we redirect the user to.
 *   - Exchange the callback `code` for the user's email + provider id.
 *
 * Provider-specific niceties (refresh tokens, profile photos, scope grants)
 * stay inside the implementation. Keep this surface minimal.
 */

export interface OAuthProviderConfig {
  /** Public client identifier from the provider's developer console. */
  clientId: string;
  /** Confidential. Stored encrypted on Application.oauthCredentialsCiphertext. For `apple`, the .p8 private key. */
  clientSecret: string;
  /** Where the provider redirects after consent. Must match what's registered upstream. */
  redirectUri: string;
  /**
   * Generic OIDC issuer URL (e.g. `https://login.example.com`). Required by
   * the `oidc` provider; ignored by static providers (google, github, …).
   * The `oidc` provider fetches `${issuerUrl}/.well-known/openid-configuration`
   * to discover authorization + token endpoints.
   */
  issuerUrl?: string;
  /** `apple` only: the developer team the key belongs to. */
  teamId?: string;
  /** `apple` only: which of the team's keys `clientSecret` is. */
  keyId?: string;
}

export interface BuildAuthUrlInput {
  config: OAuthProviderConfig;
  /** Opaque CSRF state, we round-trip it through the provider. */
  state: string;
  /** Optional scope override. Falls back to provider default. */
  scopes?: string[];
  /**
   * PKCE S256 challenge (RFC 7636). The CALLER owns the verifier behind it and
   * must present it at exchange, so the verifier has to survive the redirect;
   * storing it against `state` is what the operator OAuth service does.
   */
  codeChallenge?: string;
  /** Refuse to start, rather than carry on without PKCE, when the issuer does not support it. */
  requirePkce?: boolean;
}

export interface ExchangeInput {
  config: OAuthProviderConfig;
  /** The `code` query param returned to our callback URL. */
  code: string;
  /**
   * PKCE verifier, must be the same value whose challenge was sent on
   * authorize.
   */
  codeVerifier?: string;
}

export interface OAuthIdentityResult {
  /** Stable provider-side account id (Google `sub`, GitHub user id, …). */
  providerAccountId: string;
  /** Best-effort email from the provider. May be null if scopes don't include it. */
  email: string | null;
  /**
   * True iff the provider asserts the email is verified (e.g. id_token's
   * `email_verified === true`, GitHub `/user/emails` `verified: true`).
   *
   * **Load-bearing for auto-link.** The OAuth service refuses to link a
   * new provider account to an existing EndUser by email unless this is
   * true, an attacker who controls an unverified email at a provider
   * could otherwise hijack an existing password account by signing in
   * with OAuth and claiming the same email.
   *
   * Providers that cannot determine verification status MUST set this to
   * `false` (the safe default). Never default `true`.
   */
  emailVerified: boolean;
  /**
   * The provider said outright that the address is NOT verified
   * (`email_verified: false`), as opposed to saying nothing. An operator's
   * `trustIssuerEmails` covers silence, never a denial.
   */
  emailVerifiedDenied?: true;
}

export interface AccessTokenIdentityInput {
  config: OAuthProviderConfig;
  /** An access token the provider itself issued, presented by the caller. */
  accessToken: string;
  /**
   * Who the token must have been issued to. The provider's answer has to name
   * one of these (`azp`, `client_id` or `aud`), or the token is refused: an
   * issuer answers for every token it ever minted, for any client and any
   * purpose, and only this binds one to the Application presenting it.
   */
  audiences: string[];
}

export interface OAuthProvider {
  /** Stable name, `"google"`, `"github"`, … */
  readonly name: string;
  buildAuthUrl(input: BuildAuthUrlInput): string;
  exchange(input: ExchangeInput): Promise<OAuthIdentityResult>;
  /**
   * Resolve an access token the provider already issued to the identity it
   * belongs to. Optional: a provider without it cannot back the token
   * exchange route.
   */
  identityFromAccessToken?(input: AccessTokenIdentityInput): Promise<OAuthIdentityResult>;
}
