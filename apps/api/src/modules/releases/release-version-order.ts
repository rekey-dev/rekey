const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isPrerelease(version: string): boolean {
  return SEMVER.exec(version)?.[4] !== undefined;
}

const NUMERIC = /^\d+$/;

/** Digit strings of any length: `Number` would make two long timestamps equal. */
function compareNumeric(a: string, b: string): number {
  const [left, right] = [a.replace(/^0+/, ''), b.replace(/^0+/, '')];
  return Math.sign(left.length - right.length) || (left < right ? -1 : left > right ? 1 : 0);
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a);
  const bNumeric = NUMERIC.test(b);
  if (aNumeric && bNumeric) return compareNumeric(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Semantic version precedence, the order electron-updater uses to decide
 * whether a feed version is newer than the installed one. Build metadata is
 * ignored, as semver requires.
 *
 * @example
 * ['1.10.0', '1.9.0', '1.10.0-beta.2'].sort(compareVersions); // ['1.9.0', '1.10.0-beta.2', '1.10.0']
 */
export function compareVersions(a: string, b: string): number {
  const left = SEMVER.exec(a);
  const right = SEMVER.exec(b);
  if (!left || !right) throw new Error(`Not a semantic version: ${left ? b : a}`);
  for (let part = 1; part <= 3; part++) {
    const order = compareNumeric(left[part]!, right[part]!);
    if (order !== 0) return order;
  }
  const [leftPre, rightPre] = [left[4], right[4]];
  if (leftPre === undefined || rightPre === undefined) {
    return leftPre === rightPre ? 0 : leftPre === undefined ? 1 : -1;
  }
  const leftIds = leftPre.split('.');
  const rightIds = rightPre.split('.');
  for (let i = 0; i < Math.min(leftIds.length, rightIds.length); i++) {
    const order = compareIdentifiers(leftIds[i]!, rightIds[i]!);
    if (order !== 0) return order;
  }
  return Math.sign(leftIds.length - rightIds.length);
}
