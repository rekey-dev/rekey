/**
 * Whether the operator panel may upload to a bucket. The browser sends the
 * file straight to the bucket, so the bucket's CORS rules must allow the
 * panel's address. Rekey asks the bucket as a browser would, and adds the rule
 * when it is missing and the key may change it.
 */

import { env } from '../../config/env.js';
import { panelBaseUrl } from '../../lib/panel-url.js';
import {
  addBucketCorsRule,
  allowsUploadsFrom,
  ObjectStoreRefusal,
  type ObjectStore,
} from './release-object-store.js';
import { managedReleaseStorage } from './managed-release-storage.js';

export const UPLOAD_CORS_RESULTS = ['allowed', 'set', 'refused', 'unreachable', 'skipped'] as const;

export interface UploadCorsCheck {
  uploadCors: (typeof UPLOAD_CORS_RESULTS)[number];
  /** The address the rule has to allow. Null when this deployment has no panel address. */
  panelOrigin: string | null;
  /** The bucket's HTTP status when it refused the rule. */
  bucketStatus: number | null;
}

/** For the whole check. The panel gives up on a request after 30 seconds, and saving a bucket waits for this too. */
const CHECK_TIMEOUT_MS = 10_000;

/** The address operators open the panel on. Null when none is set, or when the setting is not an http(s) address. */
function panelOriginOf(address: string | null): string | null {
  if (!address || !URL.canParse(address)) return null;
  const { protocol, origin } = new URL(address);
  return protocol === 'https:' || protocol === 'http:' ? origin : null;
}

/**
 * @example
 * await letPanelUploadTo('https://my-bucket.s3.eu-west-1.amazonaws.com', store);
 * // { uploadCors: 'set', panelOrigin: 'https://panel.example.com', bucketStatus: null }
 */
export async function letPanelUploadTo(bucketUrl: string, store: ObjectStore, timeoutMs = CHECK_TIMEOUT_MS): Promise<UploadCorsCheck> {
  const panelOrigin = panelOriginOf(env.PANEL_URL ?? panelBaseUrl());
  if (!panelOrigin) return { uploadCors: 'skipped', panelOrigin: null, bucketStatus: null };
  const answer = (uploadCors: UploadCorsCheck['uploadCors'], bucketStatus: number | null = null) => ({ uploadCors, panelOrigin, bucketStatus });
  const ask = async (): Promise<UploadCorsCheck> => {
    try {
      if (await allowsUploadsFrom(bucketUrl, panelOrigin, store)) return answer('allowed');
      await addBucketCorsRule(bucketUrl, panelOrigin, store);
      return answer('set');
    } catch (err) {
      return err instanceof ObjectStoreRefusal ? answer('refused', err.status) : answer('unreachable');
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<UploadCorsCheck>((resolve) => {
    timer = setTimeout(() => resolve(answer('unreachable')), timeoutMs);
  });
  return Promise.race([ask(), late]).finally(() => clearTimeout(timer));
}

/** Run at boot: nobody saves the managed bucket in the panel, so nothing else would set its rule. */
export async function letPanelUploadToManagedStorage(log: { warn: (details: object, message: string) => void }): Promise<void> {
  const managed = managedReleaseStorage();
  if (!managed) return;
  const check = await letPanelUploadTo(`${managed.endpoint}/${managed.bucket}`, managed);
  if (check.uploadCors === 'unreachable') {
    log.warn({ bucket: managed.bucket }, 'The managed release bucket gave no answer, so whether the panel can upload to it was not checked.');
  } else if (check.uploadCors === 'refused') {
    log.warn(
      { bucket: managed.bucket, ...check },
      'The managed release bucket does not accept uploads from the panel. Add a CORS rule that allows PUT from the panel address, or give the key permission to change the bucket.',
    );
  }
}
