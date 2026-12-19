export const DUNNING_STATUSES = ['OPEN', 'RECOVERED', 'EXHAUSTED', 'CANCELED'] as const;
export type DunningStatus = (typeof DUNNING_STATUSES)[number];

/** Labels for the failed-payment recovery filter and table; the raw enum still goes to the API. */
export const DUNNING_STATUS_LABEL: Record<DunningStatus, string> = {
  OPEN: 'Open',
  RECOVERED: 'Recovered',
  EXHAUSTED: 'Exhausted',
  CANCELED: 'Cancelled',
};
