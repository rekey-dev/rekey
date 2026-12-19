import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The same headers the operator panel sends. `frame-ancestors 'none'` plus
// `X-Frame-Options` closes clickjacking on a console whose buttons end
// sessions and ban accounts; `Referrer-Policy: no-referrer` keeps a customer's
// id out of the Referer of an Application's logo host.
//
// Not a full resource CSP: Next's own inline scripts need a nonce to pass one,
// and that needs checking in a browser. It is its own change.
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // A self-contained server (server.js plus only the traced node_modules), so
  // the runtime image needs no install.
  output: 'standalone',
  // In a monorepo, trace deps from the workspace root so the standalone
  // bundle resolves hoisted and workspace packages.
  outputFileTracingRoot: path.join(__dirname, '../../'),
  transpilePackages: ['@rekey.dev/shared-types'],
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};
export default nextConfig;
