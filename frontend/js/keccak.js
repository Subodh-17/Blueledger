// Recomputes a record's hash in the visitor's own browser: canonical JSON (sorted keys, no spaces) hashed with keccak-256.
// Must agree with backend/src/utils/hash.js; the browser's built-in crypto has no keccak-256.
export function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
    .join(",")}}`;
}

const MASK = (1n << 64n) - 1n,
  RATE = 136;
const rotl = (x, n) => (n ? ((x << n) | (x >> (64n - n))) & MASK : x);

function permute(s) {
  let lfsr = 1;
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let i = 0; i < 25; i++) s[i] ^= c[(i + 4) % 5] ^ rotl(c[(i + 1) % 5], 1n);
    let x = 1,
      y = 0,
      cur = s[1];
    for (let t = 0; t < 24; t++) {
      // rotate each lane and move it to its new position
      [x, y] = [y, (2 * x + 3 * y) % 5];
      const next = s[x + 5 * y];
      s[x + 5 * y] = rotl(cur, BigInt((((t + 1) * (t + 2)) / 2) % 64));
      cur = next;
    }
    for (let r = 0; r < 25; r += 5) {
      const row = s.slice(r, r + 5);
      for (let i = 0; i < 5; i++) s[r + i] = row[i] ^ (~row[(i + 1) % 5] & MASK & row[(i + 2) % 5]);
    }
    for (let j = 0; j < 7; j++) {
      // round constant bits from the standard's shift register
      if (lfsr & 1) s[0] ^= 1n << BigInt((1 << j) - 1);
      lfsr = lfsr & 0x80 ? ((lfsr << 1) ^ 0x71) & 0xff : lfsr << 1;
    }
  }
}

export function keccak256(text) {
  const bytes = new TextEncoder().encode(text),
    msg = new Uint8Array((Math.floor(bytes.length / RATE) + 1) * RATE);
  msg.set(bytes);
  msg[bytes.length] ^= 0x01;
  msg[msg.length - 1] ^= 0x80;
  const s = Array(25).fill(0n);
  for (let off = 0; off < msg.length; off += RATE) {
    for (let i = 0; i < RATE; i++) s[i >> 3] ^= BigInt(msg[off + i]) << BigInt(8 * (i % 8));
    permute(s);
  }
  let out = "0x";
  for (let i = 0; i < 32; i++)
    out += Number((s[i >> 3] >> BigInt(8 * (i % 8))) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  return out;
}
export const hashJSON = (v) => keccak256(canonical(v));
