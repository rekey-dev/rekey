/**
 * The HTTP methods the operator surface treats as reads: a request with one of
 * them changes nothing. Two decisions hang on it. A personal access token
 * needs `applications:write` for anything else on a route that declares no
 * scope (`middleware/operator-auth.ts`), and a support membership's refused
 * read on a session is not written to the security log
 * (`lib/support-membership.ts`).
 *
 * It says nothing about a single route: `POST .../email-templates/:eventKey/preview`
 * is a read by a write method, which is why a route's own `config.access`
 * comes first wherever one is declared.
 */
export const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
