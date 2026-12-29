'use server';

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import { permissionsFromLines, type OwnMcpServer } from './own-server-fields';

const listPath = (applicationId: string): string =>
  `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/mcp-resources`;

async function saveChangedList(
  applicationId: string,
  change: (current: OwnMcpServer[]) => OwnMcpServer[],
): Promise<void> {
  try {
    const { resources } = await api<{ resources: OwnMcpServer[] }>({ method: 'GET', path: listPath(applicationId) });
    await api({ method: 'PUT', path: listPath(applicationId), body: { resources: change(resources) } });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/mcp?${await errorQuery(err)}`);
    }
    throw err;
  }
}

export async function addOwnServer(applicationId: string, formData: FormData): Promise<void> {
  const text = (name: string): string => String(formData.get(name) ?? '').trim();
  const description = text('description');
  const scopes = permissionsFromLines(text('permissions'));
  await saveChangedList(applicationId, (current) => [
    ...current,
    {
      uri: text('uri'),
      name: text('name'),
      ...(description && { description }),
      ...(scopes.length > 0 && { scopes }),
    },
  ]);
  redirect(`/applications/${applicationId}/mcp?saved=1`);
}

export async function removeOwnServer(applicationId: string, uri: string): Promise<void> {
  await saveChangedList(applicationId, (current) => current.filter((server) => server.uri !== uri));
  redirect(`/applications/${applicationId}/mcp?saved=1`);
}
