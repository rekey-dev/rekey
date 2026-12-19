const NEAR_MATCH_PREFIX_LENGTH = 4;
const NEAR_MATCH_SHORTEST = 2;

/**
 * A shorter search to try when a customer search finds nobody: the start of
 * what was typed before the `@`, which survives a typo later in the address.
 * Null when the search is already that short, so the retry could find nothing
 * new, or when one letter is all there is to go on.
 *
 * @example
 * nearMatchSearch('noah.fisher@example.com'); // 'noah'
 * nearMatchSearch('noah'); // null
 */
export function nearMatchSearch(search: string): string | null {
  const start = (search.split('@')[0] ?? '').slice(0, NEAR_MATCH_PREFIX_LENGTH);
  return start.length >= NEAR_MATCH_SHORTEST && start !== search ? start : null;
}
