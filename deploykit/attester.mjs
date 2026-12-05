// Sleeve attester: turns account sign-ins on the site (X, GitHub, TikTok) into on-chain links.
// Every round it collects new sign-ins from the site, puts them in one Merkle tree, signs the root with the attester's
// hash-based key and posts it to SleeveFees. People then link and claim from the site. The key moves to a fresh one by
// itself when it runs low, so this can run for years.
//
//   node attester.mjs --new      make a secret for ATTEST_SEED (do this once, keep it safe, never share it)
//   node attester.mjs --setup    register the attester's hash key (sent from ATTESTER_KEY, the ATTESTER wallet, once)
//   node attester.mjs            keep running (every EVERY_MIN minutes, default 60)
//   node attester.mjs --once     one round        node attester.mjs --dry   show what it would post
//
// .env: ATTEST_SEED, SITE_URL (the site, https://…), ATTEST_TOKEN (same as on the site), KEEPER_KEY (pays gas),
//       ATTESTER_KEY only for --setup.
import crypto from 'node:crypto';
import { parseAbi, keccak256, encodeAbiParameters, encodePacked, toHex, hexToBytes, concat, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { env, clients, deployments } from './common.mjs';
import { generateKey, sign } from './hashsig.mjs';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const arg = (f) => process.argv.includes(f);
if (arg('--new')) { console.log('ATTEST_SEED=' + toHex(crypto.randomBytes(32))); process.exit(0); }

const DRY = arg('--dry'), ONCE = arg('--once') || DRY, SETUP = arg('--setup');
const { net, pub, wallet, account } = clients(DRY ? '__none__' : SETUP ? 'ATTESTER_KEY' : 'KEEPER_KEY');
const dep = deployments(net.name);
const SEED = env.ATTEST_SEED || '';
if (!/^0x[0-9a-fA-F]{64}$/.test(SEED)) throw new Error('Set ATTEST_SEED in .env (make one with: node attester.mjs --new).');
const SITE = (env.SITE_URL || '').replace(/\/$/, ''), TOKEN = env.ATTEST_TOKEN || '';
const EVERY = Number(env.EVERY_MIN || 60) * 60e3;
const LAST_LEAF = 255;

const REG = parseAbi([
  'function keyOf(address) view returns ((bytes32 pubSeed, bytes32 root, uint64 epoch, uint64 nextLeaf, bool selfLocked))',
  'function register(bytes32 pubSeed, bytes32 root)',
  'function digest(address holder, uint64 epoch, uint256 leaf, address app, bytes32 action) view returns (bytes32)',
  'function rotateAction(bytes32 newPubSeed, bytes32 newRoot) pure returns (bytes32)',
  'function rotate(address holder, bytes32 newPubSeed, bytes32 newRoot, uint256 leaf, bytes32[67] sig, bytes32[8] proof)',
]);
const FEES = parseAbi([
  'function registry() view returns (address)', 'function attester() view returns (address)', 'function batchCount() view returns (uint256)',
  'function batchAction(bytes32 root, uint256 index) pure returns (bytes32)',
  'function postBatch(bytes32 root, uint256 leaf, bytes32[67] sig, bytes32[8] proof)',
]);
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

// One key per epoch, all made from ATTEST_SEED, so the attester never has to store more than that one secret.
const keyCache = new Map();
function keyFor(epoch) {
  if (!keyCache.has(epoch)) {
    const seed = hexToBytes(keccak256(encodePacked(['bytes32', 'string', 'uint64'], [SEED, 'sleeve-attester', BigInt(epoch)])));
    const pubSeed = hexToBytes(keccak256(concat([seed, toHex('pub')])));
    keyCache.set(epoch, { seed, key: generateKey(seed, pubSeed) });
  }
  return keyCache.get(epoch);
}
const hx = (b) => toHex(b);

async function send(address, abi, functionName, args) {
  const { request } = await pub.simulateContract({ address, abi, functionName, args, account });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${functionName} failed: ${hash}`);
  console.log(`  ${functionName} ${net.explorer}/tx/${hash}`);
  return hash;
}

// ---------- the same Merkle rules as SleeveFees.bind (and the site's Fees page) ----------
export const handleHash = (platform, handle) => keccak256(toHex(platform === 'x' ? handle : `${platform}:${handle}`));
const leafOf = (p) => keccak256(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [handleHash(p.platform, p.handle), getAddress(p.wallet)])));
const pair = (a, b) => keccak256(concat(a < b ? [a, b] : [b, a]));
function rootOf(pairs) {
  let level = pairs.map(leafOf);
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? pair(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

// ---------- setup ----------
const registry = getAddress(await read(dep.fees, FEES, 'registry'));
const attester = getAddress(await read(dep.fees, FEES, 'attester'));
if (SETUP) {
  if (account.address !== attester) throw new Error(`ATTESTER_KEY is ${account.address}, but SleeveFees expects ${attester}.`);
  const k = await read(registry, REG, 'keyOf', [attester]);
  if (BigInt(k.root) !== 0n) { console.log('The attester already has a key registered. Nothing to do.'); process.exit(0); }
  const { key } = keyFor(0);
  console.log('Registering the attester\'s hash key…');
  await send(registry, REG, 'register', [hx(key.pubSeed), hx(key.root)]);
  console.log('Done. ATTESTER_KEY is no longer needed here: take it out of .env.');
  process.exit(0);
}
if (!SITE || !TOKEN) throw new Error('Set SITE_URL and ATTEST_TOKEN in .env.');

// Signs `action` for `app` with the attester's current key and returns the leaf and signature.
async function signFor(app, action, leafOverride) {
  const k = await read(registry, REG, 'keyOf', [attester]);
  if (BigInt(k.root) === 0n) throw new Error('The attester has no key yet. Run: node attester.mjs --setup');
  const epoch = Number(k.epoch), leaf = leafOverride ?? Number(k.nextLeaf);
  const { seed, key } = keyFor(epoch);
  if (hx(key.root) !== k.root) throw new Error('ATTEST_SEED doesn\'t match the key registered on-chain.');
  const d = await read(registry, REG, 'digest', [attester, BigInt(epoch), BigInt(leaf), app, action]);
  const s = sign(seed, key, leaf, hexToBytes(d));
  return { leaf, epoch, sig: s.sig.map(hx), proof: s.proof.map(hx) };
}

// Move to the next key before this one runs out (the last one-time key is kept for exactly this).
async function rotateIfLow() {
  const k = await read(registry, REG, 'keyOf', [attester]);
  if (Number(k.nextLeaf) < LAST_LEAF) return;
  const { key } = keyFor(Number(k.epoch) + 1);
  const action = await read(registry, REG, 'rotateAction', [hx(key.pubSeed), hx(key.root)]);
  const s = await signFor(registry, action, LAST_LEAF);
  console.log(`Key ${s.epoch} used up, moving to key ${s.epoch + 1}…`);
  if (!DRY) await send(registry, REG, 'rotate', [attester, hx(key.pubSeed), hx(key.root), BigInt(s.leaf), s.sig, s.proof]);
}

async function site(path, init = {}) {
  const r = await fetch(SITE + path, { ...init, headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

async function round() {
  const rows = await site('/api/attest/pending');
  if (!rows.length) return console.log(`${new Date().toISOString()} no new sign-ins`);
  // the latest sign-in for each account wins
  const latest = new Map();
  for (const r of rows) latest.set(`${r.platform}:${r.handle}`, { platform: r.platform, handle: r.handle, wallet: getAddress(r.wallet) });
  const pairs = [...latest.values()], root = rootOf(pairs);
  const index = Number(await read(dep.fees, FEES, 'batchCount'));
  console.log(`Batch ${index}: ${pairs.length} account${pairs.length === 1 ? '' : 's'}, root ${root}`);
  if (DRY) { for (const p of pairs) console.log(`  ${p.platform} ${p.handle} -> ${p.wallet}`); return; }
  await rotateIfLow();
  const action = await read(dep.fees, FEES, 'batchAction', [root, BigInt(index)]);
  const s = await signFor(dep.fees, action);
  const tx = await send(dep.fees, FEES, 'postBatch', [root, BigInt(s.leaf), s.sig, s.proof]);
  await site('/api/attest/done', { method: 'POST', body: JSON.stringify({ ids: rows.map((r) => r.id), batch: { index, root, tx, pairs } }) });
  console.log(`${new Date().toISOString()} batch ${index} posted`);
}

if (!DRY && !account) throw new Error('Set KEEPER_KEY in .env (a small wallet with gas money only).');
for (;;) {
  await round().catch((e) => console.log('round failed:', e.shortMessage || e.message));
  if (ONCE) break;
  await new Promise((r) => setTimeout(r, EVERY));
}
