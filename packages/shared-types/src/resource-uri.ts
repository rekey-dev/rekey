/** Comparing OAuth resource indicators (RFC 8707). Imports nothing, so the server SDK can use it without zod. */

// This package builds with neither DOM nor Node types; every runtime it serves has a global URL.
declare const URL: new (value: string) => {
  href: string;
  origin: string;
  pathname: string;
  search: string;
  username: string;
  password: string;
};

/**
 * The one form Rekey compares and stores a resource URI in, or null when
 * `value` is not an absolute http(s) URI without a fragment or credentials.
 *
 * Scheme and host ignore case and a default port is dropped. A bare host is
 * the same with or without its slash. Everything after the host is compared
 * exactly, so `/mcp` and `/mcp/` are two resources.
 *
 * @example
 * canonicalResourceUri('HTTPS://MCP.Example.com:443/mcp'); // 'https://mcp.example.com/mcp'
 * canonicalResourceUri('https://mcp.example.com/'); // 'https://mcp.example.com'
 * canonicalResourceUri('https://mcp.example.com/mcp#x'); // null
 */
export function canonicalResourceUri(value: string): string | null {
  // The URL parser trims whitespace and mends slashes, which would accept a string that is not a URI.
  if (!/^https?:\/\/[^/\\\s#][^\\\s#]*$/i.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  return url.pathname === '/' && url.search === '' ? url.origin : url.href;
}
