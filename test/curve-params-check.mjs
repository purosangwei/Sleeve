// Self-check for the ladder's curve constants. Every parameter below is verified here rather
// than trusted: p is probable-prime, b is consistent with G being on the curve, and n*G is the
// point at infinity. A misremembered constant fails at least one of these.
const CURVES = {
  secp160k1: {
    p: 0xfffffffffffffffffffffffffffffffeffffac73n,
    b: 7n,
    gx: 0x3b4c382ce37aa192a4019e763036f4f5dd4d7ebbn,
    gy: 0x938cf935318fdced6bc28286531733c3f03c4feen,
    n: 0x0100000000000000000001b8fa16dfab9aca16b6b3n,
  },
  secp192k1: {
    p: 0xfffffffffffffffffffffffffffffffffffffffeffffee37n,
    b: 3n,
    gx: 0xdb4ff10ec057e9ae26b07d0280b7f4341da5d1b1eae06c7dn,
    gy: 0x9b2f2f6d9c5628a7844163d015be86344082aa88d95e2f9dn,
    n: 0xfffffffffffffffffffffffe26f2fc170f69466a74defd8dn,
  },
  secp224k1: {
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffeffffe56dn,
    b: 5n,
    gx: 0xa1455b334df099df30fc28a169a467e9e47075a90f7e650eb6b7a45cn,
    gy: 0x7e089fed7fba344282cafbd6f7e319f7c0b0bd59e2ca4bdb556d61a5n,
    n: 0x010000000000000000000000000001dce8d2ec6184caf0a971769fb1f7n,
  },
  secp256k1: {
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn,
    b: 7n,
    gx: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
    gy: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
    n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  },
};

const mod = (a, m) => ((a % m) + m) % m;
const powm = (b, e, m) => { let r = 1n; b = mod(b, m); while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; };

function isProbablePrime(n, rounds = 24) {
  if (n < 2n) return false;
  for (const p of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) {
    if (n === p) return true;
    if (n % p === 0n) return false;
  }
  let d = n - 1n, s = 0n;
  while (d % 2n === 0n) { d /= 2n; s++; }
  for (let i = 0; i < rounds; i++) {
    const a = 2n + BigInt(i) * 7919n;
    let x = powm(a % (n - 2n) + 2n, d, n);
    if (x === 1n || x === n - 1n) continue;
    let ok = false;
    for (let r = 1n; r < s; r++) { x = (x * x) % n; if (x === n - 1n) { ok = true; break; } }
    if (!ok) return false;
  }
  return true;
}

// Affine point arithmetic on y^2 = x^3 + b (a = 0). null is the point at infinity.
const onCurve = (P, c) => P === null || mod(P[1] * P[1], c.p) === mod(P[0] * P[0] * P[0] + c.b, c.p);
function add(P, Q, c) {
  if (P === null) return Q;
  if (Q === null) return P;
  const [x1, y1] = P, [x2, y2] = Q;
  if (x1 === x2 && mod(y1 + y2, c.p) === 0n) return null;
  const lam = x1 === x2 && y1 === y2
    ? mod(3n * x1 * x1 * powm(mod(2n * y1, c.p), c.p - 2n, c.p), c.p)
    : mod((y2 - y1) * powm(mod(x2 - x1, c.p), c.p - 2n, c.p), c.p);
  const x3 = mod(lam * lam - x1 - x2, c.p);
  return [x3, mod(lam * (x1 - x3) - y1, c.p)];
}
function mul(k, P, c) { let R = null, A = P; while (k > 0n) { if (k & 1n) R = add(R, A, c); A = add(A, A, c); k >>= 1n; } return R; }

let bad = 0;
for (const [name, c] of Object.entries(CURVES)) {
  const G = [c.gx, c.gy];
  const checks = {
    'p is probable prime': isProbablePrime(c.p),
    'n is probable prime': isProbablePrime(c.n),
    'G on curve': onCurve(G, c),
    'n*G is infinity': mul(c.n, G, c) === null,
    '(n-1)*G is finite': mul(c.n - 1n, G, c) !== null,
  };
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const bits = c.n.toString(2).length;
  // Not a correctness requirement, just which square-root method lib/ladder.js has to use.
  const sqrtNote = c.p % 4n === 3n ? 'sqrt: p=3 mod 4' : 'sqrt: Tonelli-Shanks';
  console.log(
    `${name.padEnd(11)} group ${String(bits).padStart(3)} bits -> ~${Math.floor(bits / 2)}-bit generic security  ${sqrtNote.padEnd(21)} ${failed.length ? 'FAIL: ' + failed.join(', ') : 'all checks pass'}`,
  );
  if (failed.length) bad++;
}
process.exit(bad ? 1 : 0);
