import * as React from 'react';
import Link from '@/components/Link';
import { Banner } from '@/components/Banner';

export interface WebhookEndpointHealth {
  id: string;
  url: string;
  enabled: boolean;
  /** Absent from an API older than the panel. */
  failedLast24h?: number;
}

/** Says that events were lost, how many, and where to retry them. Nothing when none were. */
export function FailingWebhooksAlert({
  applicationId,
  endpoints,
}: {
  applicationId: string;
  endpoints: WebhookEndpointHealth[];
}): React.JSX.Element | null {
  const failing = endpoints.filter((e) => e.enabled && (e.failedLast24h ?? 0) > 0);
  const [first] = failing;
  if (!first) return null;
  const lost = failing.reduce((sum, e) => sum + (e.failedLast24h ?? 0), 0);
  const webhooks = `/applications/${applicationId}/webhooks`;
  const events = lost === 1 ? '1 event was' : `${lost.toLocaleString()} events were`;
  return (
    <Banner tone="error">
      <p className="font-medium">Your server is not accepting webhooks.</p>
      <p className="mt-1">
        {events} not delivered to{' '}
        {failing.length === 1 ? (
          <span className="break-all font-mono text-xs">{first.url.split(/[?#]/, 1)[0]}</span>
        ) : (
          `${failing.length} endpoints`
        )}{' '}
        in the last 24 hours, and Rekey has stopped retrying. Fix your server, then{' '}
        <Link
          href={failing.length === 1 ? `${webhooks}/${first.id}?status=FAILED` : webhooks}
          className="underline"
        >
          retry the failed deliveries
        </Link>
        .
      </p>
    </Banner>
  );
}
