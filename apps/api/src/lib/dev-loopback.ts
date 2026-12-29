/**
 * A developer's own machine, on a server that is not in production.
 *
 * A builder trying Rekey runs it and their app side by side, so the first
 * webhook endpoint they register is `http://localhost:4000/...`. Refusing
 * that sent them to a tunnel or to a setting named only in the docs. Loopback
 * on a development server reaches nothing the person running it does not
 * already own; private network ranges stay behind
 * `WEBHOOK_ALLOW_PRIVATE_TARGETS`, and production allows neither.
 *
 * Reads `process.env.NODE_ENV`, as `plainHttpRefused` does, so a test can put
 * one call in development.
 *
 * @example
 * isDevLoopback('localhost');   // true under NODE_ENV=development
 * isDevLoopback('10.0.0.5');    // false, always
 */
export function isDevLoopback(host: string): boolean {
  if (process.env.NODE_ENV !== 'development') return false;
  const bare = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return bare === 'localhost' || bare.endsWith('.localhost') || bare === '127.0.0.1' || bare === '::1';
}
