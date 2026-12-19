/**
 * A subscription, payment or licence status in lower-case words, with the
 * interface's spelling: `PAST_DUE` is "past due", `CANCELED` is "cancelled".
 *
 * @example
 * statusWords('CANCELED'); // 'cancelled'
 */
export function statusWords(status: string): string {
  return status === 'CANCELED' ? 'cancelled' : status.toLowerCase().replace(/_/g, ' ');
}
