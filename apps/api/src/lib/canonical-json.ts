export type CanonicalJsonValue =
  | string
  | number
  | boolean
  | null
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

/**
 * RFC 8785 (JSON Canonicalization Scheme) encoding.
 *
 * JCS defines numbers and strings by ECMAScript's own serialisation and sorts
 * object keys by UTF-16 code units, which is what `JSON.stringify` and the
 * default `Array.prototype.sort` already do, so only the key order and the
 * absence of whitespace are added here.
 *
 * @example
 * canonicalJson({ b: 1, a: [true, null] }); // '{"a":[true,null],"b":1}'
 */
export function canonicalJson(value: CanonicalJsonValue): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('RFC 8785 cannot encode NaN or Infinity.');
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const members = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`);
  return `{${members.join(',')}}`;
}
