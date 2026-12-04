import test from 'node:test';
import assert from 'node:assert/strict';
import { hexToBytes, createAddressFromString } from '@ethereumjs/util';
import { generateKey, sign, digits } from '../lib/hashsig.js';
import { newChain, call, w, hex, txOverheadGas } from './harness.js';

const seed = hexToBytes('0x' + '11'.repeat(32)); // test-only secret
const pubSeed = hexToBytes('0x' + '22'.repeat(32));
const key = generateKey(seed, pubSeed);
const seed2 = hexToBytes('0x' + '33'.repeat(32));
const pubSeed2 = hexToBytes('0x' + '44'.repeat(32));
const key2 = generateKey(seed2, pubSeed2);

const ZERO = '0x' + '00'.repeat(20);
const Z32 = '00'.repeat(32);
const BOB = '0x00000000000000000000000000000000000000b0';
const EXEC = 'execute(uint8,address,address,uint256,bytes32,bytes32,uint256,bytes32[67],bytes32[8])';
const DIGEST = 'actionDigest(uint64,uint256,uint8,address,address,uint256,bytes32,bytes32)';
const RECOVER = 'recoverRoot(bytes32,bytes32,uint256,bytes32[67],bytes32[8])';

async function setup() {
  const c = await newChain();
  const vault = await c.deploy('QuantumVault.sol', 'QuantumVault', [pubSeed, key.root]);
  await c.send(vault, '0x', 10n ** 18n); // fund with 1 ETH
  const digestOf = async (a, leaf, epoch = 0) =>
    hexToBytes('0x' + (await c.send(vault, call(DIGEST, epoch, leaf, a.kind, a.token, a.to, a.amount, a.newSeed, a.newRoot))).ret);
  const exec = async (a, leaf, { signer = [seed, key], epoch = 0, mutate, signAs } = {}) => {
    const digest = await digestOf(signAs || a, leaf, epoch);
    const s = sign(signer[0], signer[1], leaf, digest);
    if (mutate) mutate(s);
    const data = call(EXEC, a.kind, a.token, a.to, a.amount, a.newSeed, a.newRoot, leaf, s.sig, s.proof);
    return { ...(await c.send(vault, data)), data };
  };
  return { c, vault, exec, digestOf };
}
const eth = (to, amount) => ({ kind: 0, token: ZERO, to, amount, newSeed: Z32, newRoot: Z32 });
const tok = (token, to, amount) => ({ kind: 1, token: token.toString(), to, amount, newSeed: Z32, newRoot: Z32 });
const rot = (k) => ({ kind: 2, token: ZERO, to: ZERO, amount: 0, newSeed: k.pubSeed, newRoot: k.root });
const bob = createAddressFromString(BOB);

test('checksum digits: 67 digits, all in range', () => {
  const d = digits(hexToBytes('0x' + 'ff'.repeat(32)));
  assert.equal(d.length, 67);
  assert.deepEqual(d.slice(64), [0, 0, 0]);
  assert.deepEqual(digits(new Uint8Array(32)).slice(64), [3, 12, 0]); // 960 = 0x3c0
});

test('library: valid signature recovers the root, for first, middle and last leaf', async () => {
  const c = await newChain();
  const h = await c.deploy('test/Mocks.sol', 'HashSigHarness');
  for (const leaf of [0, 137, 255]) {
    const digest = hexToBytes('0x' + (leaf & 0xff).toString(16).padStart(2, '0').repeat(32));
    const s = sign(seed, key, leaf, digest);
    const r = await c.send(h, call(RECOVER, pubSeed, digest, leaf, s.sig, s.proof));
    assert.ok(r.ok);
    assert.equal(r.ret, hex(key.root));
  }
});

test('library: wrong digest, tampered signature, wrong leaf, bad proof all give a different root', async () => {
  const c = await newChain();
  const h = await c.deploy('test/Mocks.sol', 'HashSigHarness');
  const digest = hexToBytes('0x' + 'ab'.repeat(32));
  const s = sign(seed, key, 5, digest);
  const root = async (d, leaf, sig, proof) => (await c.send(h, call(RECOVER, pubSeed, d, leaf, sig, proof))).ret;
  assert.equal(await root(digest, 5, s.sig, s.proof), hex(key.root));
  const other = hexToBytes('0x' + 'ab'.repeat(31) + 'ac');
  assert.notEqual(await root(other, 5, s.sig, s.proof), hex(key.root));
  const bad = s.sig.slice(); bad[10] = new Uint8Array(32).fill(7);
  assert.notEqual(await root(digest, 5, bad, s.proof), hex(key.root));
  assert.notEqual(await root(digest, 4, s.sig, s.proof), hex(key.root));
  const badProof = s.proof.slice(); badProof[3] = new Uint8Array(32).fill(9);
  assert.notEqual(await root(digest, 5, s.sig, badProof), hex(key.root));
  assert.equal((await c.send(h, call(RECOVER, pubSeed, digest, 256, s.sig, s.proof))).ok, false);
});

test('library: raising a message digit cannot be forged from a seen signature', async () => {
  // A forger who saw a signature can hash chain values forward (raise digits) but the checksum
  // digits would then have to go down, which needs a hash preimage.
  const c = await newChain();
  const h = await c.deploy('test/Mocks.sol', 'HashSigHarness');
  const digest = hexToBytes('0x' + '00'.repeat(32));
  const s = sign(seed, key, 9, digest);
  const raised = hexToBytes('0x10' + '00'.repeat(31)); // first digit 0 -> 1
  const { keccak_256 } = await import('@noble/hashes/sha3.js');
  const tweak = new Uint8Array(32); tweak[29] = 9; // leaf 9, chain 0, pos 0
  const forged = s.sig.slice();
  forged[0] = keccak_256(new Uint8Array([...pubSeed, ...tweak, ...s.sig[0]]));
  const r = await c.send(h, call(RECOVER, pubSeed, raised, 9, forged, s.proof));
  assert.notEqual(r.ret, hex(key.root));
});

test('vault: sends ETH with a valid signature, relayed by anyone', async () => {
  const { c, vault, exec } = await setup();
  const r = await exec(eth(BOB, 4n * 10n ** 17n), 0);
  assert.ok(r.ok);
  assert.equal(await c.balance(bob), 4n * 10n ** 17n);
  assert.equal(await c.balance(vault), 6n * 10n ** 17n);
  const o = txOverheadGas(r.data);
  console.log(`    gas: execution ${r.gas}, calldata ${o.bytes} bytes, total ~${Number(r.gas) + o.standard} (floor-priced ~${Math.max(Number(r.gas) + o.standard, o.floor)})`);
});

test('vault: replay and older leaves are rejected; skipping forward is allowed', async () => {
  const { c, exec } = await setup();
  assert.ok((await exec(eth(BOB, 1), 3)).ok); // skip 0..2
  assert.equal((await exec(eth(BOB, 1), 3)).ok, false); // replay
  assert.equal((await exec(eth(BOB, 1), 2)).ok, false); // older
  assert.ok((await exec(eth(BOB, 1), 4)).ok);
  assert.equal(await c.balance(bob), 2n);
});

test('vault: a signature cannot be redirected to another recipient or amount', async () => {
  const { c, exec } = await setup();
  const EVE = '0x00000000000000000000000000000000000000ee';
  assert.equal((await exec(eth(EVE, 5), 0, { signAs: eth(BOB, 5) })).ok, false);
  assert.equal((await exec(eth(BOB, 6), 0, { signAs: eth(BOB, 5) })).ok, false);
  assert.equal(await c.balance(createAddressFromString(EVE)), 0n);
});

test('vault: a different key cannot sign; a signature for another vault does not work here', async () => {
  const { exec, c } = await setup();
  assert.equal((await exec(eth(BOB, 1), 0, { signer: [seed2, key2] })).ok, false);
  const vaultB = await c.deploy('QuantumVault.sol', 'QuantumVault', [pubSeed, key.root]);
  await c.send(vaultB, '0x', 100n);
  const a = eth(BOB, 1);
  const digestA = hexToBytes('0x' + (await c.send(vaultB, call(DIGEST, 0, 0, a.kind, a.token, a.to, a.amount, a.newSeed, a.newRoot))).ret);
  const s = sign(seed, key, 0, digestA); // valid for vault B only
  const r = await exec(a, 0, { mutate: (m) => { m.sig = s.sig; m.proof = s.proof; } });
  assert.equal(r.ok, false);
});

test('vault: sends standard and no-return tokens; rejects false-returning tokens and non-contracts', async () => {
  const { c, vault, exec } = await setup();
  const t1 = await c.deploy('test/Mocks.sol', 'MockToken');
  const t2 = await c.deploy('test/Mocks.sol', 'MockTokenNoReturn');
  const t3 = await c.deploy('test/Mocks.sol', 'MockTokenFalse');
  for (const t of [t1, t2]) await c.send(t, call('mint(address,uint256)', vault.toString(), 1000));
  assert.ok((await exec(tok(t1, BOB, 400), 0)).ok);
  assert.ok((await exec(tok(t2, BOB, 250), 1)).ok);
  assert.equal(BigInt('0x' + (await c.send(t1, call('balanceOf(address)', BOB))).ret), 400n);
  assert.equal(BigInt('0x' + (await c.send(t2, call('balanceOf(address)', BOB))).ret), 250n);
  assert.equal((await exec(tok(t3, BOB, 1), 2)).ok, false);
  assert.equal((await exec(tok(createAddressFromString(BOB), BOB, 1), 3)).ok, false);
  assert.equal((await exec(tok(t1, BOB, 5000), 4)).ok, false); // more than balance
});

test('vault: last key is reserved for rotation; rotation swaps the key and resets counters', async () => {
  const { c, vault, exec } = await setup();
  assert.equal((await exec(eth(BOB, 1), 255)).ok, false); // reserved
  assert.ok((await exec(rot(key2), 255)).ok);
  assert.equal((await c.send(vault, call('root()'))).ret, hex(key2.root));
  assert.equal(BigInt('0x' + (await c.send(vault, call('epoch()'))).ret), 1n);
  assert.equal((await exec(eth(BOB, 1), 0, { epoch: 1 })).ok, false); // old key is dead
  assert.equal((await exec(eth(BOB, 1), 0, { signer: [seed2, key2], epoch: 0 })).ok, false); // wrong epoch
  assert.ok((await exec(eth(BOB, 1), 0, { signer: [seed2, key2], epoch: 1 })).ok);
  assert.equal((await exec(rot({ pubSeed: pubSeed, root: new Uint8Array(32) }), 1, { signer: [seed2, key2], epoch: 1 })).ok, false); // zero root
});

test('vault: rotation is allowed early, from any unused key', async () => {
  const { exec } = await setup();
  assert.ok((await exec(rot(key2), 7)).ok);
  assert.ok((await exec(eth(BOB, 1), 0, { signer: [seed2, key2], epoch: 1 })).ok);
});

test('vault: a malicious receiver cannot re-enter', async () => {
  const { c, vault, exec, digestOf } = await setup();
  const evil = await c.deploy('test/Mocks.sol', 'Reenterer');
  const E = evil.toString();
  // Evil pre-loads a second, validly signed withdrawal (leaf 1) to fire during the first.
  const second = eth(E, 5n * 10n ** 17n);
  const s2 = sign(seed, key, 1, await digestOf(second, 1));
  const payload = call(EXEC, second.kind, second.token, second.to, second.amount, second.newSeed, second.newRoot, 1, s2.sig, s2.proof);
  const len = (payload.length - 2) / 2;
  await c.send(evil, call('prime(address,bytes)', vault.toString(), 0x40, len) + payload.slice(2).padEnd(Math.ceil(len / 32) * 64, '0'));
  const r = await exec(eth(E, 1n * 10n ** 17n), 0);
  assert.ok(r.ok);
  assert.equal((await c.send(evil, call('reenterWorked()'))).ret.slice(-1), '0');
  assert.equal(await c.balance(vault), 9n * 10n ** 17n);
});

test('vault: unknown action kind and zero recipient are rejected; constructor rejects zero root', async () => {
  const { exec, c } = await setup();
  assert.equal((await exec({ ...eth(BOB, 1), kind: 3 }, 0)).ok, false);
  assert.equal((await exec(eth(ZERO, 1), 0)).ok, false);
  await assert.rejects(c.deploy('QuantumVault.sol', 'QuantumVault', [pubSeed, Z32]));
});
