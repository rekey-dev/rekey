/**
 * Reads a vendor's licence keys out of the Lemon Squeezy API, with the API key
 * the operator sends for the run. The key is used for these requests only and
 * is never stored or logged.
 *
 * One list of licence keys (with each key's order item included, which is
 * where the product and variant names live) and one list of licence key
 * instances, joined on `license_key_id`.
 */

import { RekeyError } from '../../lib/error.js';

export const LEMON_SQUEEZY_API_ORIGIN = 'https://api.lemonsqueezy.com';

const PAGE_SIZE = 100;
/** 20,000 rows per list, past which an import should be split by store. */
const MAX_PAGES = 200;
const REQUEST_TIMEOUT_MS = 20_000;

export interface LemonSqueezyInstance {
  /** The `instance_id` the License API returned when this machine activated. */
  id: string;
  name: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LemonSqueezyLicence {
  /** Lemon Squeezy's numeric licence key id, as a string. */
  id: string;
  key: string;
  status: string;
  disabled: boolean;
  /** Null or 0 is unlimited, as Lemon Squeezy documents it. */
  activationLimit: number | null;
  expiresAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  email: string | null;
  name: string | null;
  storeId: number | null;
  customerId: number | null;
  orderId: number | null;
  orderItemId: number | null;
  productId: number | null;
  productName: string | null;
  variantId: number | null;
  variantName: string | null;
  instances: LemonSqueezyInstance[];
}

interface Resource {
  type: string;
  id: string;
  attributes: Record<string, unknown>;
}

interface ListResult {
  data: Resource[];
  included: Resource[];
}

function unavailable(message: string): RekeyError {
  return new RekeyError({
    statusCode: 502,
    code: 'LEMON_SQUEEZY_UNAVAILABLE',
    message,
    fix: 'Try again in a minute. If it keeps failing, check https://status.lemonsqueezy.com.',
  });
}

function isResource(v: unknown): v is Resource {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.attributes === 'object' && r.attributes !== null;
}

async function readPage(url: string, apiKey: string): Promise<{ page: ListResult; next: string | null }> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.api+json',
        'Content-Type': 'application/vnd.api+json',
        Authorization: `Bearer ${apiKey}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw unavailable('Lemon Squeezy could not be reached.');
  }
  if (res.status === 401 || res.status === 403) {
    throw new RekeyError({
      statusCode: 400,
      code: 'LEMON_SQUEEZY_API_KEY_REJECTED',
      message: 'Lemon Squeezy refused the API key.',
      fix: 'Create an API key in Lemon Squeezy under Settings, API (live mode for live keys) and send it as `apiKey`.',
    });
  }
  if (!res.ok) throw unavailable(`Lemon Squeezy answered ${res.status}.`);
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (body === null || !Array.isArray(body.data)) throw unavailable('Lemon Squeezy returned a list this import cannot read.');
  const links = (body.links ?? {}) as Record<string, unknown>;
  return {
    page: {
      data: body.data.filter(isResource),
      included: Array.isArray(body.included) ? body.included.filter(isResource) : [],
    },
    next: typeof links.next === 'string' && links.next !== '' ? links.next : null,
  };
}

async function readAll(path: string, apiKey: string, tooLargeFix: string): Promise<ListResult> {
  const out: ListResult = { data: [], included: [] };
  let url: string | null = `${LEMON_SQUEEZY_API_ORIGIN}${path}`;
  for (let pages = 0; url !== null; pages++) {
    if (pages === MAX_PAGES) {
      throw new RekeyError({
        statusCode: 400,
        code: 'LEMON_SQUEEZY_IMPORT_TOO_LARGE',
        message: `More than ${MAX_PAGES * PAGE_SIZE} rows to read in one import.`,
        fix: tooLargeFix,
      });
    }
    const { page, next } = await readPage(url, apiKey);
    out.data.push(...page.data);
    out.included.push(...page.included);
    // The API key rides on every request, so a next link is only followed to
    // Lemon Squeezy itself.
    if (next !== null && (!URL.canParse(next) || new URL(next).origin !== LEMON_SQUEEZY_API_ORIGIN)) {
      throw unavailable('Lemon Squeezy returned a next page on another host.');
    }
    url = next;
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const date = (v: unknown): Date | null => {
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Every licence key the API key can see (one store's with `storeId`), each
 * with its current instances.
 *
 * @example
 *   const licences = await readLemonSqueezyLicences(body.apiKey, body.storeId);
 */
export async function readLemonSqueezyLicences(apiKey: string, storeId?: number): Promise<LemonSqueezyLicence[]> {
  const store = storeId === undefined ? '' : `&filter[store_id]=${storeId}`;
  const keys = await readAll(
    `/v1/license-keys?include=order-item&page[size]=${PAGE_SIZE}${store}`,
    apiKey,
    'Import one store at a time with `storeId`.',
  );
  // Lemon Squeezy filters instances by licence key only, so `storeId` does not shorten this list.
  const instances = await readAll(
    `/v1/license-key-instances?page[size]=${PAGE_SIZE}`,
    apiKey,
    'Deactivate the instances no longer in use in Lemon Squeezy, then run the import again.',
  );

  const orderItems = new Map(
    keys.included.filter((r) => r.type === 'order-items').map((r) => [r.id, r.attributes] as const),
  );
  const instancesByKey = new Map<string, LemonSqueezyInstance[]>();
  for (const r of instances.data) {
    const a = r.attributes;
    const keyId = num(a.license_key_id);
    const id = str(a.identifier);
    if (keyId === null || id === null) continue;
    const list = instancesByKey.get(String(keyId)) ?? [];
    list.push({ id, name: str(a.name) ?? '', createdAt: date(a.created_at), updatedAt: date(a.updated_at) });
    instancesByKey.set(String(keyId), list);
  }

  return keys.data.map((r) => {
    const a = r.attributes;
    const orderItemId = num(a.order_item_id);
    const item = orderItemId === null ? undefined : orderItems.get(String(orderItemId));
    return {
      id: r.id,
      key: typeof a.key === 'string' ? a.key : '',
      status: str(a.status) ?? '',
      disabled: a.disabled === true || a.disabled === 1,
      activationLimit: num(a.activation_limit),
      expiresAt: date(a.expires_at),
      createdAt: date(a.created_at),
      updatedAt: date(a.updated_at),
      email: str(a.user_email)?.toLowerCase() ?? null,
      name: str(a.user_name),
      storeId: num(a.store_id),
      customerId: num(a.customer_id),
      orderId: num(a.order_id),
      orderItemId,
      productId: num(a.product_id),
      productName: str(item?.product_name),
      variantId: num(item?.variant_id),
      variantName: str(item?.variant_name),
      instances: instancesByKey.get(r.id) ?? [],
    };
  });
}
