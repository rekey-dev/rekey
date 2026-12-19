/**
 * Liveness for whatever runs this portal: 200 as soon as the server answers.
 *
 * A platform's health check arrives on a host of its own choosing, often an
 * internal one, and the middleware treats any host other than the portal's as
 * an Application's custom domain and answers an unknown one with 404. So this
 * path is let through before the host is read (see `middleware.ts`), and it
 * touches neither the API nor a session.
 */
export function GET(): Response {
  return new Response('ok', { headers: { 'Cache-Control': 'no-store' } });
}
