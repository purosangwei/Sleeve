// Derive the CanaryLadder's canary points: for each curve, a point whose x-coordinate is a hash,
// so nobody knows its private key. Anyone can rerun this and compare against the deployed rungs.
//
// secp224k1 has p = 1 mod 4, so the (p+1)/4 shortcut used for secp256k1 does not give square
// roots there; Tonelli-Shanks below covers every case.
import { keccak_256 } from '@noble/hashes/sha3.js';

export const TAG = 'Sleeve canary ladder v1: nothing up our sleeve';

/** The ladder, weakest first. b is the curve constant in y^2 = x^3 + b; a is 0 on all of them. */
export const CURVES = [
  {
    name: 'secp160k1',
    bits: 80,
    p: 0xfffffffffffffffffffffffffffffffeffffac73n,
    b: 7n,
    gx: 0x3b4c382ce37aa192a4019e763036f4f5dd4d7ebbn,
    gy: 0x938cf935318fdced6bc28286531733c3f03c4feen,
    n: 0x0100000000000000000001b8fa16dfab9aca16b6b3n,
  },
  {
    name: 'secp192k1',
    bits: 96,
    p: 0xfffffffffffffffffffffffffffffffffffffffeffffee37n,
    b: 3n,
    gx: 0xdb4ff10ec057e9ae26b07d0280b7f4341da5d1b1eae06c7dn,
    gy: 0x9b2f2f6d9c5628a7844163d015be86344082aa88d95e2f9dn,
    n: 0xfffffffffffffffffffffffe26f2fc170f69466a74defd8dn,
  },
  {
    name: 'secp224k1',
    bits: 112,
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffeffffe56dn,
    b: 5n,
    gx: 0xa1455b334df099df30fc28a169a467e9e47075a90f7e650eb6b7a45cn,
    gy: 0x7e089fed7fba344282cafbd6f7e319f7c0b0bd59e2ca4bdb556d61a5n,
    n: 0x010000000000000000000000000001dce8d2ec6184caf0a971769fb1f7n,
  },
];

const mod = (a, m) => ((a % m) + m) % m;
export const powm = (b, e, m) => {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
};

/** Square root mod an odd prime, or null when the input is not a residue. */
export function sqrtMod(a, p) {
  a = mod(a, p);
  if (a === 0n) return 0n;
  if (powm(a, (p - 1n) / 2n, p) !== 1n) return null;
  if (p % 4n === 3n) return powm(a, (p + 1n) / 4n, p);
  // Tonelli-Shanks
  let q = p - 1n;
  let s = 0n;
  while (q % 2n === 0n) {
    q /= 2n;
    s++;
  }
  let z = 2n;
  while (powm(z, (p - 1n) / 2n, p) !== p - 1n) z++;
  let m = s;
  let c = powm(z, q, p);
  let t = powm(a, q, p);
  let r = powm(a, (q + 1n) / 2n, p);
  while (t !== 1n) {
    let i = 0n;
    let t2 = t;
    while (t2 !== 1n) {
      t2 = (t2 * t2) % p;
      i++;
    }
    const bb = powm(c, 1n << (m - i - 1n), p);
    m = i;
    c = (bb * bb) % p;
    t = (t * c) % p;
    r = (r * bb) % p;
  }
  return r;
}

const byteLen = (p) => Math.ceil(p.toString(16).length / 2);
const toBytes = (n, len) => Uint8Array.from(Buffer.from(n.toString(16).padStart(len * 2, '0'), 'hex'));
const toBig = (b) => BigInt('0x' + Buffer.from(b).toString('hex'));

/**
 * The canary point for one curve: hash the tag with a counter, read it as x, take the first
 * counter where x is on the curve. The even root is chosen so the result is deterministic.
 */
export function deriveCanary(curve, tag = TAG) {
  const len = byteLen(curve.p);
  for (let counter = 0n; counter < 10000n; counter++) {
    const x = toBig(keccak_256(new Uint8Array([...new TextEncoder().encode(tag), ...toBytes(counter, 32)]))) % curve.p;
    const rhs = mod(powm(x, 3n, curve.p) + curve.b, curve.p);
    const y = sqrtMod(rhs, curve.p);
    if (y === null) continue;
    const even = y % 2n === 0n ? y : curve.p - y;
    return { counter, x, y: even, len };
  }
  throw new Error('no canary point found for ' + curve.name);
}

/** Affine point arithmetic, used by the tests to build known-key points. */
export const onCurve = (P, c) => P === null || mod(P[1] * P[1], c.p) === mod(P[0] * P[0] * P[0] + c.b, c.p);
export function pointAdd(P, Q, c) {
  if (P === null) return Q;
  if (Q === null) return P;
  const [x1, y1] = P;
  const [x2, y2] = Q;
  if (x1 === x2 && mod(y1 + y2, c.p) === 0n) return null;
  const lam =
    x1 === x2 && y1 === y2
      ? mod(3n * x1 * x1 * powm(mod(2n * y1, c.p), c.p - 2n, c.p), c.p)
      : mod((y2 - y1) * powm(mod(x2 - x1, c.p), c.p - 2n, c.p), c.p);
  const x3 = mod(lam * lam - x1 - x2, c.p);
  return [x3, mod(lam * (x1 - x3) - y1, c.p)];
}
export function pointMul(k, P, c) {
  let R = null;
  let A = P;
  while (k > 0n) {
    if (k & 1n) R = pointAdd(R, A, c);
    A = pointAdd(A, A, c);
    k >>= 1n;
  }
  return R;
}

/** The constructor argument for CanaryLadder: [p, b, gx, gy, cx, cy, bits] per rung. */
export function ladderRungs(tag = TAG) {
  return CURVES.map((c) => {
    const { x, y } = deriveCanary(c, tag);
    return [c.p, c.b, c.gx, c.gy, x, y, BigInt(c.bits)];
  });
}

if (process.argv[1] && process.argv[1].endsWith('ladder.js')) {
  for (const c of CURVES) {
    const { counter, x, y } = deriveCanary(c);
    console.log(`${c.name.padEnd(10)} ~${c.bits}-bit  counter=${counter}  x=0x${x.toString(16)}  y=0x${y.toString(16)}`);
  }
}
