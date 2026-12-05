// Off-chain half of HashSig: key generation and signing. Mirrors contracts/HashSig.sol exactly.
// The secret seed never leaves the machine that runs this. It must come from fresh randomness,
// never from a wallet signature (a broken wallet key could reproduce that signature).
// Made from lib/hashsig.js by scripts/build-kit.mjs. Do not edit.
import { keccak256 } from 'viem';
const keccak_256 = (b) => keccak256(b, 'bytes');

export const CHAINS = 67;
export const HEIGHT = 8;
export const LEAVES = 1 << HEIGHT;

const T_LEAF = 1n << 248n;
const T_NODE = 2n << 248n;

const word = (n) => {
  const out = new Uint8Array(32);
  let v = BigInt(n);
  for (let i = 31; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
};
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const H = (...parts) => keccak_256(cat(...parts));

const step = (pubSeed, leaf, chain, pos, value) =>
  H(pubSeed, word((BigInt(leaf) << 16n) | (BigInt(chain) << 8n) | BigInt(pos)), value);

function walk(pubSeed, leaf, chain, from, to, value) {
  for (let pos = from; pos < to; pos++) value = step(pubSeed, leaf, chain, pos, value);
  return value;
}

const secretKey = (seed, leaf, chain) => H(seed, new TextEncoder().encode('hashsig.sk'), word(leaf), word(chain));

export function digits(digest) {
  const out = [];
  let checksum = 0;
  for (const byte of digest) for (const d of [byte >> 4, byte & 15]) { out.push(d); checksum += 15 - d; }
  out.push((checksum >> 8) & 15, (checksum >> 4) & 15, checksum & 15);
  return out;
}

function leafHash(seed, pubSeed, leaf) {
  const ends = [];
  for (let c = 0; c < CHAINS; c++) ends.push(walk(pubSeed, leaf, c, 0, 15, secretKey(seed, leaf, c)));
  return H(pubSeed, word(T_LEAF | BigInt(leaf)), ...ends);
}

/** Build the full tree. Returns { pubSeed, root, levels } where levels[0] are the leaves. */
export function generateKey(seed, pubSeed) {
  let level = [];
  for (let leaf = 0; leaf < LEAVES; leaf++) level.push(leafHash(seed, pubSeed, leaf));
  const levels = [level];
  for (let h = 0; h < HEIGHT; h++) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(H(pubSeed, word(T_NODE | (BigInt(h) << 32n) | BigInt(i >> 1)), level[i], level[i + 1]));
    }
    levels.push(next);
    level = next;
  }
  return { pubSeed, root: level[0], levels };
}

/** Sign a 32-byte digest with one-time key `leaf`. Never call twice with the same leaf. */
export function sign(seed, key, leaf, digest) {
  const ds = digits(digest);
  const sig = ds.map((d, c) => walk(key.pubSeed, leaf, c, 0, d, secretKey(seed, leaf, c)));
  const proof = [];
  let index = leaf;
  for (let h = 0; h < HEIGHT; h++) { proof.push(key.levels[h][index ^ 1]); index >>= 1; }
  return { sig, proof };
}
