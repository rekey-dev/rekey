'use client';

/**
 * Last-resort boundary: the portal's root layout threw, so Next discarded the
 * whole tree, `<html>` and `<body>` included, which this file must supply.
 *
 * Inline-styled and import-free on purpose: this replaces the root layout, so
 * the stylesheet that layout imports is not applied.
 */

import type { ReactElement } from 'react';

export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }): ReactElement {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: '2rem 1.25rem',
          background: '#f6f6f8',
          color: '#16161b',
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
        }}
      >
        <div style={{ maxWidth: '28rem', textAlign: 'center' }}>
          <h1 style={{ fontSize: '1.25rem', fontWeight: 600, margin: 0 }}>The support portal could not be loaded</h1>
          <p style={{ marginTop: '0.75rem', fontSize: '0.875rem', color: '#62626e', lineHeight: 1.6 }}>
            Nothing was changed. Reload, and if it keeps failing, tell whoever runs this portal.
          </p>
          <button
            type="button"
            onClick={() => reset()}
            style={{
              marginTop: '1.25rem',
              border: 0,
              borderRadius: '0.375rem',
              padding: '0.5rem 1rem',
              fontSize: '0.875rem',
              fontWeight: 500,
              color: '#ffffff',
              background: '#c2410c',
              cursor: 'pointer',
            }}
          >
            Reload
          </button>
        </div>
      </body>
    </html>
  );
}
