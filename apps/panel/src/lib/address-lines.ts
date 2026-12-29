/**
 * The addresses an `AddressListField` posted, blanks dropped. The API validates them.
 *
 * @example
 * addressLines(formData, 'websiteOrigins'); // ['https://example.com']
 */
export function addressLines(formData: FormData, name: string): string[] {
  return formData
    .getAll(name)
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0);
}
