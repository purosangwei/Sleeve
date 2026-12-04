// Derive the QAlarm canary: a secp256k1 point whose x-coordinate is a hash, so nobody knows its key.
// Anyone can rerun this and compare with the deployed contract's canary().
import { keccak_256 } from '@noble/hashes/sha3.js';

export const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const TAG = 'Sleeve canary v1: nothing up our sleeve';

const modpow = (b, e, m) => {
  let r = 1n; b %= m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
};
const toBytes = (n) => Uint8Array.from(Buffer.from(n.toString(16).padStart(64, '0'), 'hex'));
const toBig = (b) => BigInt('0x' + Buffer.from(b).toString('hex'));

export function deriveCanary(tag = TAG) {
  for (let counter = 0n; ; counter++) {
    const x = toBig(keccak_256(new Uint8Array([...new TextEncoder().encode(tag), ...toBytes(counter)]))) % P;
    const rhs = (modpow(x, 3n, P) + 7n) % P;
    const y = modpow(rhs, (P + 1n) / 4n, P);
    if ((y * y) % P !== rhs) continue; // no point with this x; try the next counter
    const address = '0x' + Buffer.from(keccak_256(new Uint8Array([...toBytes(x), ...toBytes(y)]))).toString('hex').slice(24);
    return { counter, x, y, address };
  }
}

if (process.argv[1] && process.argv[1].endsWith('canary.js')) {
  const c = deriveCanary();
  console.log({ counter: c.counter.toString(), x: '0x' + c.x.toString(16), y: '0x' + c.y.toString(16), canary: c.address });
}
