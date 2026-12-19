/**
 * Liveness for whatever runs this app: 200 as soon as the server answers. It
 * touches neither the API nor a session, so it says the process is up and
 * nothing more.
 */
export function GET(): Response {
  return new Response('ok', { headers: { 'Cache-Control': 'no-store' } });
}
