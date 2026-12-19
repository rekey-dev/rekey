/**
 * Plain words for each outcome of a Lemon Squeezy licence-key import preview,
 * and what the vendor does about the rows that were held back.
 */

export type LemonSqueezyOutcome =
  | 'create'
  | 'skip_exists'
  | 'skip_conflict'
  | 'skip_invalid'
  | 'skip_unverified_holder'
  | 'error';

export interface LemonSqueezyImportRun {
  id: string;
  status: 'ready' | 'applying' | 'applied' | 'failed';
  storeId: number | null;
  counts: Record<string, number>;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface LemonSqueezyImportItem {
  id: string;
  externalId: string;
  keyPrefix: string;
  email: string | null;
  outcome: LemonSqueezyOutcome;
  detail: Record<string, unknown>;
}

export interface OutcomeGroup {
  outcome: LemonSqueezyOutcome;
  title: string;
  explanation: string;
  /** What the vendor does about these rows; absent when nothing is needed. */
  todo?: string;
  tone: 'success' | 'neutral' | 'warning' | 'danger';
}

export const OUTCOME_GROUPS: readonly OutcomeGroup[] = [
  {
    outcome: 'create',
    title: 'Will be imported',
    explanation:
      'Each key comes across as it is: the same key string, how many computers it may be used on, its expiry, and the computers already using it. A buyer new to this product gets a customer account with no password. No email is sent.',
    tone: 'success',
  },
  {
    outcome: 'skip_exists',
    title: 'Already imported',
    explanation: 'These keys are already in this product from an earlier import. Nothing changes.',
    tone: 'neutral',
  },
  {
    outcome: 'skip_unverified_holder',
    title: 'Held back: the account at that email was never confirmed',
    explanation:
      "Someone has an account in this product at the buyer's email address but never confirmed the address, so it may not be the buyer. Giving them the licence would let them see and free the buyer's computers.",
    todo:
      "Ask the buyer to sign in once with an emailed sign-in link or a password reset, which confirms the address. Then run a new preview and these keys come in. Until then the buyer's copy of your software gets \"license_key not found\" from Rekey.",
    tone: 'warning',
  },
  {
    outcome: 'skip_conflict',
    title: 'Held back: another product already has this key',
    explanation: 'A licence with exactly this key already exists outside this product. A key can belong to one product only.',
    todo:
      'If you imported this store into another product before, keep using that product for it. Import each Lemon Squeezy store into one product only. If the buyer needs the key here, issue them a new key under Licences.',
    tone: 'warning',
  },
  {
    outcome: 'skip_invalid',
    title: 'Cannot be imported',
    explanation:
      'The key is empty or too long, there is no buyer email to give it to, or the buyer was erased from this product. Each row says which.',
    todo: 'If one of these buyers contacts you, issue them a new key under Licences.',
    tone: 'danger',
  },
  {
    outcome: 'error',
    title: 'Failed while importing',
    explanation: 'These rows were planned but could not be written. Each row says why.',
    todo: 'Run a new preview. What did land shows as already imported, and the rest is offered again.',
    tone: 'danger',
  },
];

/**
 * One line describing an item, from its stored detail.
 *
 * @example
 * itemSummary({ outcome: 'create', detail: { endUser: 'create', seatsAllowed: 5, instances: 2 } }); // 'New customer · 5 computers · 2 in use'
 */
export function itemSummary(item: Pick<LemonSqueezyImportItem, 'outcome' | 'detail'>): string {
  const d = item.detail;
  if (item.outcome !== 'create') return typeof d.reason === 'string' ? d.reason : '';
  const parts = [d.endUser === 'match' ? 'Existing customer' : 'New customer'];
  parts.push(typeof d.seatsAllowed === 'number' ? `${d.seatsAllowed} computer${d.seatsAllowed === 1 ? '' : 's'}` : 'Unlimited computers');
  if (typeof d.instances === 'number' && d.instances > 0) parts.push(`${d.instances} in use`);
  if (typeof d.expiresAt === 'string') parts.push(`expires ${d.expiresAt.slice(0, 10)}`);
  if (d.status === 'REVOKED') parts.push('disabled in Lemon Squeezy, stays revoked');
  else if (d.status === 'EXPIRED') parts.push('already expired');
  return parts.join(' · ');
}

/** Where a migrated app sends the licence calls it used to send to Lemon Squeezy. */
export function licenseApiBaseUrl(apiBase: string, slug: string): string {
  return `${apiBase}/api/v1/lemon-squeezy/${slug}`;
}

/** The store id typed in the optional field, or undefined when it is empty or not a positive whole number. */
export function parseStoreId(raw: string): number | undefined {
  const n = Number(raw.trim());
  return raw.trim() !== '' && Number.isInteger(n) && n > 0 ? n : undefined;
}
