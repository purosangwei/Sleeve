import test from 'node:test';
import assert from 'node:assert/strict';
import { hexToBytes, createAddressFromString } from '@ethereumjs/util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { generateKey, sign } from '../lib/hashsig.js';
import { deriveCanary, P } from '../lib/canary.js';
import { newChain, call, hex, CALLER, txOverheadGas } from './harness.js';

// ---- test keys (never used anywhere real) ----
const canaryPriv = new Uint8Array(32).fill(7); // the test canary: a key the tests DO know
const canaryAddr = '0x' + hex(keccak_256(secp256k1.getPublicKey(canaryPriv, false).slice(1))).slice(24);
const k1 = generateKey(hexToBytes('0x' + 'a1'.repeat(32)), hexToBytes('0x' + 'b1'.repeat(32)));
const seed1 = hexToBytes('0x' + 'a1'.repeat(32));
const k2 = generateKey(hexToBytes('0x' + 'a2'.repeat(32)), hexToBytes('0x' + 'b2'.repeat(32)));
const seed2 = hexToBytes('0x' + 'a2'.repeat(32));

const HOLDER = CALLER.toString(); // the default caller plays the holder
const BOB = '0x00000000000000000000000000000000000000b0';
const EVE = '0x00000000000000000000000000000000000000ee';
const ZERO = '0x' + '00'.repeat(20);
const Z32 = '00'.repeat(32);
const SUPPLY = 10n ** 27n;
const QEXEC = 'qExecute(address,uint8,address,uint256,bytes32,bytes32,uint256,bytes32[67],bytes32[8])';
const QDIGEST = 'qDigest(address,uint64,uint256,uint8,address,uint256,bytes32,bytes32)';
const big = (r) => BigInt('0x' + (r.ret || '0'));

function canarySign(digest) {
  const s = secp256k1.sign(digest, canaryPriv, { prehash: false, format: 'recovered' });
  return { v: s[0] + 27, r: hex(s.slice(1, 33)), s: hex(s.slice(33, 65)) };
}

// Deploying a contract with string arguments needs proper ABI encoding; do it by hand here.
function encodeToken(name, symbol, supply, to, alarm) {
  const word = (v) => BigInt(v).toString(16).padStart(64, '0');
  const str = (s) => {
    const b = Buffer.from(s, 'utf8');
    return word(b.length) + b.toString('hex').padEnd(Math.ceil(b.length / 32) * 64 || 64, '0');
  };
  const nameEnc = str(name);
  const head = [word(0xa0), word(0xa0 + nameEnc.length / 2), word(supply), word(to), word(alarm)];
  return head.join('') + nameEnc + str(symbol);
}

async function world() {
  const c = await newChain();
  const owner = await c.deploy('test/Mocks.sol', 'OwnerProxy');
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  await c.send(meter, call('setRecorder(address)', HOLDER));
  const alarm = await c.deploy('test/Mocks.sol', 'QAlarmTest', [canaryAddr, owner.toString(), meter.toString()]);
  const trip = async (recipient = EVE) => {
    const d = hexToBytes('0x' + (await c.send(alarm, call('tripDigest(address)', recipient))).ret);
    const s = canarySign(d);
    return c.send(alarm, call('trip(address,uint8,bytes32,bytes32)', recipient, s.v, s.r, s.s));
  };
  return { c, owner, meter, alarm, trip };
};

// ============================ QAlarm ============================

test('alarm: production canary derives onchain from a hash; a wrong y is rejected', async () => {
  const cn = deriveCanary();
  const c = await newChain();
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  const alarm = await c.deploy('QAlarm.sol', 'QAlarm', [cn.counter, cn.y, BOB, meter.toString()]); // BOB stands in for the vault
  assert.equal('0x' + (await c.send(alarm, call('canary()'))).ret.slice(24), cn.address);
  await assert.rejects(c.deploy('QAlarm.sol', 'QAlarm', [cn.counter, cn.y + 1n, BOB, meter.toString()]));
  await assert.rejects(c.deploy('QAlarm.sol', 'QAlarm', [cn.counter, P - cn.y + P, BOB, meter.toString()])); // y out of range
  await assert.rejects(c.deploy('QAlarm.sol', 'QAlarm', [cn.counter, cn.y, BOB, BOB])); // meter must be a contract
  // The other valid y (p - y) also works: same x, mirror point, still nobody's key.
  const mirror = await c.deploy('QAlarm.sol', 'QAlarm', [cn.counter, P - cn.y, BOB, meter.toString()]);
  assert.ok(mirror);
  console.log(`    production canary: ${cn.address} (counter ${cn.counter})`);
});

test('alarm: only the canary key can trip it; it pays the bounty and stays tripped', async () => {
  const { c, alarm, trip } = await world();
  await c.send(alarm, '0x', 3n * 10n ** 18n);
  // a random key cannot trip it
  const d = hexToBytes('0x' + (await c.send(alarm, call('tripDigest(address)', EVE))).ret);
  const s = secp256k1.sign(d, new Uint8Array(32).fill(8), { prehash: false, format: 'recovered' });
  const bad = await c.send(alarm, call('trip(address,uint8,bytes32,bytes32)', EVE, s[0] + 27, hex(s.slice(1, 33)), hex(s.slice(33))));
  assert.equal(bad.ok, false);
  const r = await trip(EVE);
  assert.ok(r.ok);
  assert.equal(await c.balance(createAddressFromString(EVE)), 3n * 10n ** 18n);
  assert.equal(big(await c.send(alarm, call('tripped()'))), 1n);
  assert.equal((await trip(EVE)).ok, false); // once only
  console.log(`    trip gas: ${r.gas}`);
});

test('alarm: a copied trip signature cannot be redirected to another recipient', async () => {
  const { c, alarm } = await world();
  await c.send(alarm, '0x', 10n ** 18n);
  const d = hexToBytes('0x' + (await c.send(alarm, call('tripDigest(address)', BOB))).ret);
  const s = canarySign(d);
  const stolen = await c.send(alarm, call('trip(address,uint8,bytes32,bytes32)', EVE, s.v, s.r, s.s));
  assert.equal(stolen.ok, false);
  assert.ok((await c.send(alarm, call('trip(address,uint8,bytes32,bytes32)', BOB, s.v, s.r, s.s))).ok);
});

test('alarm: an unclaimed bounty goes back to the vault only when the platform is quiet; anyone can trigger it; a trip ends it', async () => {
  const { c, alarm, owner: vault, meter, trip } = await world();
  await c.send(alarm, '0x', 2n * 10n ** 18n);
  const reclaim = () => c.send(alarm, call('withdraw()'), 0n, createAddressFromString(EVE)); // a stranger calls it
  const rec = (eth) => c.send(meter, call('record(uint256)', eth));
  assert.equal((await reclaim()).ok, false); // platform is active
  c.warp(10 * 86400);
  assert.ok((await rec(5n * 10n ** 16n)).ok); // an active day (0.05 ETH) resets the clock
  c.warp(14 * 86400);
  assert.equal((await reclaim()).ok, false); // exactly 14 days: not yet
  for (let d = 0; d < 3; d++) { c.warp(86400); await rec(4n * 10n ** 16n); } // busy-ish but under 0.05 a day
  assert.ok((await reclaim()).ok); // quiet: back to the vault, whoever calls it
  assert.equal(await c.balance(vault), 2n * 10n ** 18n);
  assert.equal(await c.balance(createAddressFromString(EVE)), 0n);
  // once tripped, never reclaimable
  await c.send(alarm, '0x', 10n ** 18n);
  assert.ok((await trip(EVE)).ok);
  assert.equal((await reclaim()).ok, false);
});

test('meter: only the deployer sets the recorder, once; only the recorder records; small fees add up within a day', async () => {
  const c = await newChain();
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  const stranger = createAddressFromString(EVE);
  assert.equal((await c.send(meter, call('setRecorder(address)', BOB), 0n, stranger)).ok, false);
  assert.ok((await c.send(meter, call('setRecorder(address)', HOLDER))).ok);
  assert.equal((await c.send(meter, call('setRecorder(address)', BOB))).ok, false); // fixed forever
  assert.equal((await c.send(meter, call('record(uint256)', 10n ** 18n), 0n, stranger)).ok, false);
  c.warp(20 * 86400);
  assert.equal(big(await c.send(meter, call('isQuiet()'))), 1n);
  for (let i = 0; i < 5; i++) await c.send(meter, call('record(uint256)', 10n ** 16n)); // 5 x 0.01 = 0.05 in one day
  assert.equal(big(await c.send(meter, call('isQuiet()'))), 0n);
});
