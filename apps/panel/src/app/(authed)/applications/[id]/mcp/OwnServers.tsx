import * as React from 'react';
import { api } from '@/lib/api';
import { ActionForm } from '@/components/ActionForm';
import { Card, SectionHeader } from '@/components/Card';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import { addOwnServer, removeOwnServer } from './own-server-actions';
import type { OwnMcpServer } from './own-server-fields';

const MAX_SERVERS = 10;

/** The MCP servers the developer runs themselves and protects with this product's sign-in. */
export async function OwnServers({ applicationId }: { applicationId: string }): Promise<React.JSX.Element> {
  const { resources: servers } = await api<{ resources: OwnMcpServer[] }>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/mcp-resources`,
  });

  return (
    <section className="space-y-3">
      <SectionHeader
        title="Your own MCP servers"
        description="List an MCP server you run to let customers sign in to it with their account here. A sign-in for one server is refused by every other, including the hosted one above."
      />
      <Card padded={false} className="divide-y divide-[var(--color-border)]">
        {servers.map((server) => (
          <div key={server.uri} className="flex items-start justify-between gap-4 p-5">
            <div className="min-w-0 space-y-1">
              <div className="break-words text-sm font-medium text-[var(--color-fg)]">{server.name}</div>
              <code className="block break-all text-xs font-mono text-[var(--color-muted-fg)]">{server.uri}</code>
              {server.description && (
                <p className="break-words text-xs text-[var(--color-muted-fg)]">{server.description}</p>
              )}
              {server.scopes && server.scopes.length > 0 && (
                <ul className="space-y-0.5 text-xs text-[var(--color-muted-fg)]">
                  {server.scopes.map((scope) => (
                    <li key={scope.name} className="break-words">
                      <code>{scope.name}</code>: {scope.description}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <ActionForm action={removeOwnServer.bind(null, applicationId, server.uri)} className="shrink-0">
              <ConfirmButton
                title={`Remove ${server.name}?`}
                confirm="Customers connected to it are signed out of it on their next call, and nobody can sign in to it until you list it again."
                pendingLabel="Removing…"
              >
                Remove
              </ConfirmButton>
            </ActionForm>
          </div>
        ))}
        {servers.length >= MAX_SERVERS ? (
          <p className="p-5 text-sm text-[var(--color-muted-fg)]">
            {MAX_SERVERS} servers is the most a product can list. Remove one to add another.
          </p>
        ) : (
          <ActionForm action={addOwnServer.bind(null, applicationId)} className="space-y-3 p-5">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Server URL" hint="Exactly as clients connect to it. https, or http on localhost." required>
                <input
                  type="url"
                  name="uri"
                  required
                  maxLength={500}
                  placeholder="https://mcp.example.com/mcp"
                  className={`${fieldInputCls} font-mono`}
                />
              </Field>
              <Field label="Name" hint="Customers see this when they are asked to allow access." required>
                <input name="name" required maxLength={60} placeholder="Acme Notes" className={fieldInputCls} />
              </Field>
            </div>
            <Field label="Description" hint="Optional. One line, shown to customers with the name.">
              <input name="description" maxLength={200} className={fieldInputCls} />
            </Field>
            <Field
              label="Permissions"
              hint="Optional. One per line: the scope, a space, then what it allows in your customers' words."
            >
              <textarea
                name="permissions"
                rows={3}
                placeholder={'notes:read Read your notes\nnotes:write Add and change notes'}
                className={`${fieldInputCls} font-mono`}
              />
            </Field>
            <SubmitButton pendingLabel="Adding…">Add server</SubmitButton>
          </ActionForm>
        )}
      </Card>
    </section>
  );
}
