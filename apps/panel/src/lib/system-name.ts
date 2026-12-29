const SYSTEM_NAMES: Record<string, string> = {
  win32: 'Windows',
  windows: 'Windows',
  darwin: 'macOS',
  macos: 'macOS',
  linux: 'Linux',
};

/**
 * The operating system a computer reported, in the words its owner uses. A
 * name the seller's app made up is shown as sent.
 *
 * @example
 * systemName('win32'); // 'Windows'
 * systemName(null); // null
 */
export function systemName(reported: string | null | undefined): string | null {
  if (!reported) return null;
  return SYSTEM_NAMES[reported.toLowerCase()] ?? reported;
}
