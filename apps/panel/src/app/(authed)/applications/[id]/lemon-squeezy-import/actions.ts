'use server';

/**
 * Server actions for the Lemon Squeezy import. The API key is read from the
 * form, sent to the API in the request body and dropped: it never reaches a
 * URL, a cookie, a log line or the rendered page.
 */

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import { parseStoreId } from '@/lib/lemon-squeezy-import';

function importsPath(applicationId: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/lemon-squeezy-imports`;
}

export async function previewLemonSqueezyImport(applicationId: string, formData: FormData): Promise<void> {
  const page = `/applications/${applicationId}/lemon-squeezy-import`;
  const storeId = parseStoreId(String(formData.get('storeId') ?? ''));
  let runId: string;
  try {
    const res = await api<{ runId: string }>({
      method: 'POST',
      path: importsPath(applicationId),
      body: { apiKey: String(formData.get('apiKey') ?? ''), ...(storeId !== undefined && { storeId }) },
    });
    runId = res.runId;
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${page}?${await errorQuery(err)}`);
    throw err;
  }
  redirect(`${page}?run=${encodeURIComponent(runId)}`);
}

export async function applyLemonSqueezyImport(
  applicationId: string,
  runId: string,
  formData: FormData,
): Promise<void> {
  const page = `/applications/${applicationId}/lemon-squeezy-import?run=${encodeURIComponent(runId)}`;
  try {
    await api({
      method: 'POST',
      path: `${importsPath(applicationId)}/${encodeURIComponent(runId)}/apply`,
      body: { apiKey: String(formData.get('apiKey') ?? ''), confirm: String(formData.get('confirm') ?? '') },
    });
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${page}&${await errorQuery(err)}`);
    throw err;
  }
  redirect(page);
}
