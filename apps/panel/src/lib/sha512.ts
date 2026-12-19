/**
 * SHA-512 fed a piece at a time. Web Crypto only hashes a whole buffer, so an
 * installer of a few gigabytes would have to sit in memory twice; this reads
 * it in slices instead, with progress and a way to stop.
 */

const MASK64 = (1n << 64n) - 1n;

function primes(count: number): bigint[] {
  const found: number[] = [];
  for (let n = 2; found.length < count; n += 1) if (found.every((p) => n % p !== 0)) found.push(n);
  return found.map(BigInt);
}

/** floor(n ** (1 / k)), by Newton's method from above. */
function integerRoot(n: bigint, k: bigint): bigint {
  let x = 1n << (BigInt(n.toString(2).length) / k + 1n);
  for (;;) {
    const next = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (next >= x) return x;
    x = next;
  }
}

/** The standard's constants are the fractional bits of square and cube roots of the first primes. */
function split(words: bigint[]): Int32Array {
  const out = new Int32Array(words.length * 2);
  words.forEach((w, i) => {
    out[i * 2] = Number(w >> 32n) | 0;
    out[i * 2 + 1] = Number(w & 0xffffffffn) | 0;
  });
  return out;
}

const PRIMES = primes(80);
const K = split(PRIMES.map((p) => integerRoot(p << 192n, 3n) & MASK64));
const IV = split(PRIMES.slice(0, 8).map((p) => integerRoot(p << 128n, 2n) & MASK64));

const W = new Int32Array(160);

function compress(state: Int32Array, block: DataView, at: number): void {
  for (let i = 0; i < 32; i += 1) W[i] = block.getInt32(at + i * 4);
  for (let i = 16; i < 80; i += 1) {
    const xh = W[(i - 15) * 2]!, xl = W[(i - 15) * 2 + 1]!;
    const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
    const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
    const yh = W[(i - 2) * 2]!, yl = W[(i - 2) * 2 + 1]!;
    const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
    const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
    const l = (s0l >>> 0) + (s1l >>> 0) + (W[(i - 7) * 2 + 1]! >>> 0) + (W[(i - 16) * 2 + 1]! >>> 0);
    W[i * 2] = s0h + s1h + W[(i - 7) * 2]! + W[(i - 16) * 2]! + ((l / 0x100000000) | 0);
    W[i * 2 + 1] = l | 0;
  }
  let ah = state[0]!, al = state[1]!, bh = state[2]!, bl = state[3]!, ch = state[4]!, cl = state[5]!;
  let dh = state[6]!, dl = state[7]!, eh = state[8]!, el = state[9]!, fh = state[10]!, fl = state[11]!;
  let gh = state[12]!, gl = state[13]!, hh = state[14]!, hl = state[15]!;
  for (let i = 0; i < 80; i += 1) {
    const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
    const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
    const chh = (eh & fh) ^ (~eh & gh), chl = (el & fl) ^ (~el & gl);
    const t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K[i * 2 + 1]! >>> 0) + (W[i * 2 + 1]! >>> 0);
    const t1h = hh + S1h + chh + K[i * 2]! + W[i * 2]! + ((t1l / 0x100000000) | 0);
    const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
    const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
    const majh = (ah & bh) ^ (ah & ch) ^ (bh & ch), majl = (al & bl) ^ (al & cl) ^ (bl & cl);
    const t2l = (S0l >>> 0) + (majl >>> 0);
    const t2h = S0h + majh + ((t2l / 0x100000000) | 0);
    hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
    const dsum = (dl >>> 0) + (t1l >>> 0);
    eh = (dh + t1h + ((dsum / 0x100000000) | 0)) | 0; el = dsum | 0;
    dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
    const asum = (t1l >>> 0) + (t2l >>> 0);
    ah = (t1h + t2h + ((asum / 0x100000000) | 0)) | 0; al = asum | 0;
  }
  const add = (i: number, h: number, l: number): void => {
    const sum = (state[i + 1]! >>> 0) + (l >>> 0);
    state[i] = state[i]! + h + ((sum / 0x100000000) | 0);
    state[i + 1] = sum | 0;
  };
  add(0, ah, al); add(2, bh, bl); add(4, ch, cl); add(6, dh, dl);
  add(8, eh, el); add(10, fh, fl); add(12, gh, gl); add(14, hh, hl);
}

export class Sha512 {
  private readonly state = IV.slice();
  private readonly buffer = new Uint8Array(128);
  private readonly view = new DataView(this.buffer.buffer);
  private buffered = 0;
  private length = 0;

  update(bytes: Uint8Array): this {
    this.length += bytes.length;
    let at = 0;
    if (this.buffered > 0) {
      const take = Math.min(128 - this.buffered, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.buffered);
      this.buffered += take;
      at = take;
      if (this.buffered < 128) return this;
      compress(this.state, this.view, 0);
      this.buffered = 0;
    }
    const whole = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (; at + 128 <= bytes.length; at += 128) compress(this.state, whole, at);
    this.buffer.set(bytes.subarray(at), 0);
    this.buffered = bytes.length - at;
    return this;
  }

  digest(): Uint8Array {
    const { buffer, view } = this;
    buffer.fill(0, this.buffered);
    buffer[this.buffered] = 0x80;
    if (this.buffered >= 112) {
      compress(this.state, view, 0);
      buffer.fill(0);
    }
    view.setUint32(120, Math.floor(this.length / 0x20000000));
    view.setUint32(124, (this.length % 0x20000000) * 8);
    compress(this.state, view, 0);
    const out = new Uint8Array(64);
    const outView = new DataView(out.buffer);
    this.state.forEach((word, i) => outView.setInt32(i * 4, word));
    return out;
  }
}

const SLICE_BYTES = 4 * 1024 * 1024;
/** Up to this size Web Crypto hashes the whole file at once, many times faster than slices in JavaScript. */
const WHOLE_FILE_BYTES = 256 * 1024 * 1024;

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The SHA-512 of a file in the base64 form electron-builder writes and the API
 * checks. A large file is read one slice at a time, so memory stays flat and
 * the page keeps responding however large the installer is.
 */
export async function sha512Base64(
  file: Blob,
  { onProgress, signal }: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
): Promise<string> {
  signal?.throwIfAborted();
  if (file.size <= WHOLE_FILE_BYTES) {
    const digest = await crypto.subtle.digest('SHA-512', await file.arrayBuffer());
    signal?.throwIfAborted();
    return base64(new Uint8Array(digest));
  }
  const hash = new Sha512();
  for (let at = 0; at < file.size; at += SLICE_BYTES) {
    signal?.throwIfAborted();
    hash.update(new Uint8Array(await file.slice(at, at + SLICE_BYTES).arrayBuffer()));
    onProgress?.(Math.min(1, (at + SLICE_BYTES) / file.size));
  }
  signal?.throwIfAborted();
  return base64(hash.digest());
}
