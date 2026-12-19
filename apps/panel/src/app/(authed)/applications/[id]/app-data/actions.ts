'use server';

/**
 * Server actions for app data. Each redirects; a refusal lands back on the
 * form it came from with the API's message, and the form keeps what was typed
 * because its fields are held in state.
 */

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import { parseIndexedFields } from '@/lib/app-data';

function appDataPath(applicationId: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/app-data`;
}

async function refuse(err: unknown, to: string): Promise<never> {
  if (err instanceof PanelApiError) redirect(`${to}?${await errorQuery(err)}`);
  throw err;
}

function readSchema(formData: FormData): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(String(formData.get('jsonSchema') ?? ''));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readSettings(formData: FormData): Record<string, unknown> | null {
  const jsonSchema = readSchema(formData);
  if (!jsonSchema) return null;
  const description = String(formData.get('description') ?? '').trim();
  return {
    jsonSchema,
    description: description || null,
    accessPreset: String(formData.get('accessPreset') ?? ''),
    indexedFields: parseIndexedFields(String(formData.get('indexedFields') ?? '')),
  };
}

export async function setAppDataEnabled(applicationId: string, enabled: boolean): Promise<void> {
  const page = `/applications/${applicationId}/app-data`;
  try {
    await api({ method: 'PUT', path: appDataPath(applicationId), body: { enabled } });
  } catch (err) {
    await refuse(err, page);
  }
  redirect(page);
}

export async function createCollection(applicationId: string, formData: FormData): Promise<void> {
  const page = `/applications/${applicationId}/app-data/create`;
  const settings = readSettings(formData);
  if (!settings) redirect(`${page}?error=schema_json`);
  const key = String(formData.get('key') ?? '').trim();
  try {
    await api({
      method: 'POST',
      path: `${appDataPath(applicationId)}/collections`,
      body: { key, ownerScope: String(formData.get('ownerScope') ?? ''), ...settings },
    });
  } catch (err) {
    await refuse(err, page);
  }
  redirect(`/applications/${applicationId}/app-data/collections/${key}?created=1`);
}

export async function updateCollection(applicationId: string, key: string, formData: FormData): Promise<void> {
  const page = `/applications/${applicationId}/app-data/collections/${key}`;
  const settings = readSettings(formData);
  if (!settings) redirect(`${page}?error=schema_json`);
  try {
    await api({ method: 'PATCH', path: `${appDataPath(applicationId)}/collections/${encodeURIComponent(key)}`, body: settings });
  } catch (err) {
    await refuse(err, page);
  }
  redirect(`${page}?saved=1`);
}

export async function deleteCollection(applicationId: string, key: string): Promise<void> {
  try {
    await api({ method: 'DELETE', path: `${appDataPath(applicationId)}/collections/${encodeURIComponent(key)}` });
  } catch (err) {
    await refuse(err, `/applications/${applicationId}/app-data/collections/${key}`);
  }
  redirect(`/applications/${applicationId}/app-data?deleted=1`);
}
