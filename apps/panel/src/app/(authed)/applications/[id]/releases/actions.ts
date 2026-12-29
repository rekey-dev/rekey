'use server';

/**
 * Server actions for releases and download storage. A form's action redirects
 * back to the page it came from, which is what re-renders it; a refusal
 * reopens the dialog it came from with the reason. The two the browser calls
 * while it uploads files answer instead, because the browser carries on.
 */

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import {
  RELEASE_FORM_ERR,
  plainValidationMessage,
  readHostedFile,
  readStorage,
  type CreateReleaseBody,
  type ReleaseDownloadAccess,
} from '@/lib/release-form';
import { readStorageLimit, UPLOAD_REFUSAL } from '@/lib/release-overview';
import { readRollout, readVersionAdvanced, readVersionNotes, versionApiPath, versionHref } from '@/lib/release-versions';
import { readSignatureText } from '@/lib/release-file-detect';
import { writeUploadCheck, type UploadCheck } from '@/lib/release-upload-check';
import type { StartedUpload, UploadRequest } from './v/[version]/AddFiles';

/** The version a detail page is about. */
export interface VersionTarget {
  version: string;
  channel: string;
}

/** What the browser is told after one step of an upload. */
export type StepResult = { ok: true } | { ok: false; message: string };

function appPath(applicationId: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}`;
}

function withFlags(path: string, flags: Record<string, string>): string {
  const query = new URLSearchParams(flags).toString();
  if (!query) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${query}`;
}

const listPage = (applicationId: string): string => `/applications/${applicationId}/releases`;
const setupPage = (applicationId: string): string => `/applications/${applicationId}/release-setup`;
const detailPage = (applicationId: string, t: VersionTarget): string => versionHref(applicationId, t.version, t.channel);

/**
 * The API's generic validation fix points at an `issues` array the owner never
 * sees, so a validation refusal keeps only its message, with the field named
 * as the form names it.
 */
function shown(err: PanelApiError): PanelApiError {
  return err.code === 'VALIDATION_ERROR'
    ? new PanelApiError({ code: err.code, message: plainValidationMessage(err.message), statusCode: err.statusCode })
    : err;
}

async function send(back: string, call: () => Promise<unknown>, onRefusal: Record<string, string>): Promise<void> {
  try {
    await call();
  } catch (err) {
    if (err instanceof PanelApiError) {
      const query = await errorQuery(shown(err), onRefusal);
      redirect(`${back}${back.includes('?') ? '&' : '?'}${query}`);
    }
    throw err;
  }
}

async function step(call: () => Promise<unknown>): Promise<StepResult> {
  try {
    await call();
    return { ok: true };
  } catch (err) {
    if (err instanceof PanelApiError) {
      const reason = shown(err);
      return { ok: false, message: RELEASE_FORM_ERR[reason.code] ?? [reason.message, reason.fix].filter(Boolean).join(' ') };
    }
    throw err;
  }
}

/** Ask for somewhere to upload one installer. */
export async function startReleaseUpload(applicationId: string, file: UploadRequest): Promise<StartedUpload> {
  try {
    const upload = await api<{ uploadId: string; url: string; headers: Record<string, string> }>({
      method: 'POST',
      path: `${appPath(applicationId)}/release-uploads`,
      body: file,
    });
    return { ok: true, uploadId: upload.uploadId, url: upload.url, headers: upload.headers };
  } catch (err) {
    if (err instanceof PanelApiError) {
      return { ok: false, message: UPLOAD_REFUSAL[err.code] ?? [err.message, err.fix].filter(Boolean).join(' ') };
    }
    throw err;
  }
}

/** Add one uploaded file to a version, as a draft. The page re-renders with it; the browser carries on with the next file. */
export async function addUploadedFile(applicationId: string, body: CreateReleaseBody): Promise<StepResult> {
  const result = await step(() => api({ method: 'POST', path: `${appPath(applicationId)}/releases`, body }));
  if (result.ok) revalidatePath(listPage(applicationId), 'layout');
  return result;
}

/** Attach a signature dropped on its own to a file already in the version. */
export async function attachSignature(applicationId: string, releaseId: string, signature: string): Promise<StepResult> {
  const text = readSignatureText(signature);
  if (text === null) return { ok: false, message: RELEASE_FORM_ERR.signature ?? '' };
  const result = await step(() =>
    api({ method: 'PATCH', path: `${appPath(applicationId)}/releases/${encodeURIComponent(releaseId)}`, body: { signature: text } }),
  );
  if (result.ok) revalidatePath(listPage(applicationId), 'layout');
  return result;
}

export async function linkHostedFile(applicationId: string, target: VersionTarget, formData: FormData): Promise<void> {
  const back = detailPage(applicationId, target);
  const read = readHostedFile(formData);
  if (!read.ok) redirect(withFlags(back, { error: read.code, linkFile: '1' }));
  await send(back, () => api({ method: 'POST', path: `${appPath(applicationId)}/releases`, body: read.body }), { linkFile: '1' });
  redirect(withFlags(back, { added: '1' }));
}

/** Set or clear one file's signature. An empty field clears it. */
export async function saveSignature(applicationId: string, target: VersionTarget, releaseId: string, formData: FormData): Promise<void> {
  const back = detailPage(applicationId, target);
  const typed = String(formData.get('signature') ?? '');
  const signature = typed.trim() === '' ? null : readSignatureText(typed);
  if (signature === null && typed.trim() !== '') redirect(withFlags(back, { error: 'signature', signature: releaseId }));
  await send(
    back,
    () => api({ method: 'PATCH', path: `${appPath(applicationId)}/releases/${encodeURIComponent(releaseId)}`, body: { signature } }),
    { signature: releaseId },
  );
  redirect(withFlags(back, { signed: signature === null ? 'removed' : 'saved' }));
}

export async function deleteFile(applicationId: string, target: VersionTarget, releaseId: string): Promise<void> {
  const back = detailPage(applicationId, target);
  await send(back, () => api({ method: 'DELETE', path: `${appPath(applicationId)}/releases/${encodeURIComponent(releaseId)}` }), {});
  redirect(withFlags(back, { fileDeleted: '1' }));
}

async function patchVersion(applicationId: string, target: VersionTarget, body: Record<string, unknown>, onRefusal: Record<string, string>): Promise<void> {
  await send(
    detailPage(applicationId, target),
    () => api({ method: 'PATCH', path: versionApiPath(applicationId, target.version, target.channel), body }),
    onRefusal,
  );
}

export async function saveVersionNotes(applicationId: string, target: VersionTarget, storedReleaseDate: string | null, formData: FormData): Promise<void> {
  const read = readVersionNotes(formData, storedReleaseDate);
  if (!read.ok) redirect(withFlags(detailPage(applicationId, target), { error: read.code }));
  await patchVersion(applicationId, target, read.body, {});
  redirect(withFlags(detailPage(applicationId, target), { saved: 'notes' }));
}

export async function saveVersionAdvanced(applicationId: string, target: VersionTarget, formData: FormData): Promise<void> {
  const read = readVersionAdvanced(formData, target.version);
  if (!read.ok) redirect(withFlags(detailPage(applicationId, target), { error: read.code, advanced: '1' }));
  await patchVersion(applicationId, target, read.body, { advanced: '1' });
  redirect(withFlags(detailPage(applicationId, target), { saved: 'advanced' }));
}

/**
 * Publishes the version's drafts. Its withdrawn files come back too for
 * "Publish again" (`alwaysIncludeWithdrawn`), or when the form's box is ticked.
 */
export async function publishVersion(applicationId: string, target: VersionTarget, alwaysIncludeWithdrawn: boolean, formData: FormData): Promise<void> {
  const rolloutPercentage = readRollout(formData);
  if (rolloutPercentage === null) redirect(withFlags(detailPage(applicationId, target), { error: 'rolloutPercentage', publish: '1' }));
  const includeWithdrawn = alwaysIncludeWithdrawn || formData.get('includeWithdrawn') === 'on';
  const body = { status: 'PUBLISHED', rolloutPercentage, ...(includeWithdrawn ? { includeWithdrawn: true } : {}) };
  await patchVersion(applicationId, target, body, { publish: '1' });
  redirect(withFlags(detailPage(applicationId, target), { published: String(rolloutPercentage) }));
}

export async function changeRollout(applicationId: string, target: VersionTarget, formData: FormData): Promise<void> {
  const rolloutPercentage = readRollout(formData);
  if (rolloutPercentage === null) redirect(withFlags(detailPage(applicationId, target), { error: 'rolloutPercentage', rollout: '1' }));
  await patchVersion(applicationId, target, { rolloutPercentage }, { rollout: '1' });
  redirect(withFlags(detailPage(applicationId, target), { rolledOut: String(rolloutPercentage) }));
}

export async function withdrawVersion(applicationId: string, target: VersionTarget): Promise<void> {
  await patchVersion(applicationId, target, { status: 'WITHDRAWN' }, {});
  redirect(withFlags(detailPage(applicationId, target), { withdrawn: '1' }));
}

export async function draftVersion(applicationId: string, target: VersionTarget): Promise<void> {
  await patchVersion(applicationId, target, { status: 'DRAFT', includeWithdrawn: true }, {});
  redirect(withFlags(detailPage(applicationId, target), { drafted: '1' }));
}

export async function deleteVersion(applicationId: string, target: VersionTarget): Promise<void> {
  const back = detailPage(applicationId, target);
  await send(
    back,
    () =>
      api({
        method: 'DELETE',
        path: `${appPath(applicationId)}/release-versions/${encodeURIComponent(target.version)}?channel=${encodeURIComponent(target.channel)}`,
      }),
    {},
  );
  redirect(withFlags(listPage(applicationId), { deleted: target.version }));
}

export async function setDownloadAccess(applicationId: string, releaseDownloadAccess: ReleaseDownloadAccess): Promise<void> {
  const back = setupPage(applicationId);
  await send(back, () => api({ method: 'PATCH', path: `${appPath(applicationId)}/release-settings`, body: { releaseDownloadAccess } }), {});
  redirect(withFlags(back, { accessSaved: releaseDownloadAccess === 'PUBLIC' ? 'public' : 'licence' }));
}

export async function setAccountAccess(applicationId: string, releaseAccountAccess: boolean): Promise<void> {
  const back = setupPage(applicationId);
  await send(back, () => api({ method: 'PATCH', path: `${appPath(applicationId)}/release-settings`, body: { releaseAccountAccess } }), {});
  redirect(withFlags(back, { accessSaved: releaseAccountAccess ? 'account-on' : 'account-off' }));
}

export async function saveReleaseStorage(applicationId: string, formData: FormData): Promise<void> {
  const back = setupPage(applicationId);
  const read = readStorage(formData);
  if (!read.ok) redirect(withFlags(back, { storageError: read.code, storage: '1' }));
  let uploadCors = 'skipped';
  await send(
    back,
    async () => {
      const saved = await api<{ uploadCors?: string }>({ method: 'PUT', path: `${appPath(applicationId)}/release-storage`, body: read.body });
      uploadCors = saved.uploadCors ?? 'skipped';
    },
    { storage: '1' },
  );
  redirect(withFlags(back, { storageSaved: uploadCors === 'set' || uploadCors === 'allowed' ? 'cors' : '1' }));
}

function checkUploads(applicationId: string): Promise<UploadCheck> {
  return api<UploadCheck>({ method: 'POST', path: `${appPath(applicationId)}/release-storage/check-uploads` });
}

export async function checkReleaseStorage(applicationId: string): Promise<void> {
  const back = setupPage(applicationId);
  let result = '';
  await send(back, async () => void (result = writeUploadCheck(await checkUploads(applicationId))), {});
  redirect(withFlags(back, { uploadCheck: result }));
}

/** Ask why an upload got no answer. Null when that could not be found out either. */
export async function explainNoAnswer(applicationId: string): Promise<UploadCheck | null> {
  try {
    return await checkUploads(applicationId);
  } catch (err) {
    if (err instanceof PanelApiError) return null;
    throw err;
  }
}

export async function saveStorageLimit(applicationId: string, formData: FormData): Promise<void> {
  const back = setupPage(applicationId);
  const read = readStorageLimit(formData);
  if (!read.ok) redirect(withFlags(back, { limitError: 'limitGib', storageLimit: '1' }));
  await send(
    back,
    () => api({ method: 'PUT', path: `${appPath(applicationId)}/release-storage-limit`, body: { maxBytes: read.maxBytes } }),
    { storageLimit: '1' },
  );
  redirect(withFlags(back, { limitSaved: read.maxBytes === null ? 'none' : 'set' }));
}

export async function removeReleaseStorage(applicationId: string): Promise<void> {
  const back = setupPage(applicationId);
  await send(back, () => api({ method: 'DELETE', path: `${appPath(applicationId)}/release-storage` }), {});
  redirect(withFlags(back, { storageRemoved: '1' }));
}

export async function saveSigningKey(applicationId: string, formData: FormData): Promise<void> {
  const back = setupPage(applicationId);
  const publicKey = String(formData.get('publicKey') ?? '').trim();
  await send(back, () => api({ method: 'PUT', path: `${appPath(applicationId)}/release-signing-key`, body: { format: 'MINISIGN', publicKey } }), {});
  redirect(withFlags(back, { signingKeySaved: '1' }));
}

export async function removeSigningKey(applicationId: string): Promise<void> {
  const back = setupPage(applicationId);
  await send(back, () => api({ method: 'DELETE', path: `${appPath(applicationId)}/release-signing-key` }), {});
  redirect(withFlags(back, { signingKeyRemoved: '1' }));
}
