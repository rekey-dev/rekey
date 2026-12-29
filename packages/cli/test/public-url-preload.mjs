/**
 * Loaded into the CLI's process with `--import`: requests for
 * STUB_PUBLIC_URL go to the stub server at STUB_URL. A production check
 * refuses the stub's own http://127.0.0.1 address.
 */

const { STUB_PUBLIC_URL, STUB_URL } = process.env;
const realFetch = globalThis.fetch;

globalThis.fetch = (url, init) => {
  const asked = String(url);
  return realFetch(asked.startsWith(STUB_PUBLIC_URL) ? STUB_URL + asked.slice(STUB_PUBLIC_URL.length) : asked, init);
};
