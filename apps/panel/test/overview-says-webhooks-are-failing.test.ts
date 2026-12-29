/** The product Overview says when a webhook endpoint gave up on deliveries. */

import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  FailingWebhooksAlert,
  type WebhookEndpointHealth,
} from '@/app/(authed)/applications/[id]/failing-webhooks-alert';

vi.mock('@/components/Link', () => ({
  default: ({ href, children }: { href: string; children: unknown }) => createElement('a', { href }, children as never),
}));

const render = (endpoints: WebhookEndpointHealth[]): string =>
  renderToStaticMarkup(createElement(FailingWebhooksAlert, { applicationId: 'app_1', endpoints }));
const text = (html: string): string => html.replace(/<[^>]+>/g, '');
const endpoint = (id: string, failedLast24h?: number, enabled = true): WebhookEndpointHealth => ({
  id,
  url: `https://shop.example.com/${id}?token=hush`,
  enabled,
  ...(failedLast24h !== undefined && { failedLast24h }),
});

describe('failing webhooks on the Overview', () => {
  it('names the endpoint and the count, and links to its failed deliveries', () => {
    const html = render([endpoint('a', 3), endpoint('b', 0)]);
    expect(text(html)).toContain('3 events were not delivered to https://shop.example.com/a in the last 24 hours');
    expect(html).toContain('href="/applications/app_1/webhooks/a?status=FAILED"');
    expect(html).not.toContain('hush');
  });

  it('adds up several endpoints and links to the list', () => {
    const html = render([endpoint('a', 3), endpoint('b', 1)]);
    expect(text(html)).toContain('4 events were not delivered to 2 endpoints');
    expect(html).toContain('href="/applications/app_1/webhooks"');
  });

  it('shows nothing when none failed, the endpoint is off, or the API does not say', () => {
    expect(render([])).toBe('');
    expect(render([endpoint('a', 0), endpoint('b', 5, false), endpoint('c')])).toBe('');
  });
});
