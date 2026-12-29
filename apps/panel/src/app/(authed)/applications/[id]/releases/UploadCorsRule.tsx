'use client';

import * as React from 'react';
import { CopyButton } from '@/components/CopyButton';

/**
 * The CORS rule a bucket needs so this page can upload to it, for this panel's own address.
 * Cloudflare R2 and Amazon S3 both take this JSON in the bucket's CORS settings.
 */
export function UploadCorsRule({ open = false }: { open?: boolean }): React.JSX.Element {
  const [origin, setOrigin] = React.useState('https://your-panel-address');
  React.useEffect(() => setOrigin(window.location.origin), []);
  const rule = JSON.stringify(
    [{ AllowedOrigins: [origin], AllowedMethods: ['PUT'], AllowedHeaders: ['*'], MaxAgeSeconds: 3600 }],
    null,
    2,
  );
  return (
    <details open={open} className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">The CORS rule your bucket needs</summary>
      <p className="mt-2 text-[var(--color-muted-fg)]">
        Uploads go from this page straight to your bucket, so the bucket must allow this address. In Cloudflare R2:
        the bucket, Settings, CORS policy. In Amazon S3: the bucket, Permissions, Cross-origin resource sharing.
        Paste this, then try the upload again.
      </p>
      <pre tabIndex={0} className="mt-2 overflow-x-auto rounded bg-[var(--color-surface-muted)] p-2 font-mono text-xs">{rule}</pre>
      <div className="mt-2">
        <CopyButton value={rule} label="Copy rule" />
      </div>
    </details>
  );
}
