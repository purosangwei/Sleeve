import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createAddressFromString, hexToBytes } from '@ethereumjs/util';
import { newChain, call, CALLER, w } from './harness.js';
import { CURVES, deriveCanary, ladderRungs, pointMul, onCurve } from '../lib/ladder.js';

// The shared harness compiles every contract at once, which currently fails in a clean clone
// because contracts/v4 (Uniswap v4) is not in the repo. CanaryLadder has no dependencies, so
// compile it on its own and stay independent of that.
const solc = createRequire(import.meta.url)('solc');
let ladderBytecode;
function compileLadder() {
  if (ladderBytecode) return ladderBytecode;
  const out = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: 'Solidity',
        sources: { 'CanaryLadder.sol': { content: readFileSync(new URL('../contracts/CanaryLadder.sol', import.meta.url), 'utf8') } },
        settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, outputSelection: { '*': { '*': ['evm.bytecode.object'] } } },
      }),
    ),
  );
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  ladderBytecode = out.contracts['CanaryLadder.sol'].CanaryLadder.evm.bytecode.object;
  return ladderBytecode;
}

const BOB = '0x00000000000000000000000000000000000000b0';
const EVE = '0x00000000000000000000000000000000000000ee';
const SALT = '0x' + '11'.repeat(32);
const big = (r) => BigInt('0x' + (r.ret || '0'));

// uint256[7][] is a dynamic array of static members, so the members sit inline after the length.
const encodeRungs = (rungs) => [32n, BigInt(rungs.length), ...rungs.flat()];

/** A ladder whose rung i has canary = k_i * G, so the test knows every private key. */
function knownKeyRungs(pairs) {
  return pairs.map(([c, k]) => {
    const P = pointMul(k, [c.gx, c.gy], c);
    assert.ok(onCurve(P, c), 'test point must be on curve');
    return [c.p, c.b, c.gx, c.gy, P[0], P[1], BigInt(c.bits)];
  });
}

const COMMIT = 'commit(bytes32)';
const TRIP = 'trip(uint8,uint256,address,bytes32)';
const COMMITMENT = 'commitment(uint8,uint256,address,bytes32)';

async function deployLadder(chain, rungs) {
  const data = '0x' + compileLadder() + encodeRungs(rungs).map(w).join('');
  const r = await chain.send(undefined, data);
  if (!r.ok || !r.address) throw new Error('deploy failed: CanaryLadder');
  return r.address;
}

const addrOf = (a) => createAddressFromString(a);

async function commitAndTrip(chain, addr, i, k, recipient, { delay = 12, salt = SALT } = {}) {
  const h = await chain.send(addr, call(COMMITMENT, i, k, recipient, salt));
  assert.ok(h.ok, 'commitment() should not revert');
  await chain.send(addr, call(COMMIT, '0x' + h.ret));
  chain.mine(delay);
  return chain.send(addr, call(TRIP, i, k, recipient, salt));
}

test('the real ladder deploys, and every canary point is on its curve', async () => {
  const chain = await newChain();
  const rungs = ladderRungs();
  const addr = await deployLadder(chain, rungs);
  assert.equal(big(await chain.send(addr, call('count()'))), 3n);
  assert.equal(big(await chain.send(addr, call('brokenBits()'))), 0n);
  assert.equal(big(await chain.send(addr, call('anyTripped()'))), 0n);

  // The constructor rejects anything off curve, so reaching here already proves the points are
  // valid; assert it off-chain too so a bad derivation is caught at its source.
  for (const c of CURVES) {
    const d = deriveCanary(c);
    assert.ok(onCurve([d.x, d.y], c), `${c.name} canary off curve`);
  }
});

test('the constructor refuses a canary that is not on the curve', async () => {
  const chain = await newChain();
  const bad = ladderRungs().map((r) => [...r]);
  bad[0][4] = bad[0][4] + 1n; // nudge x off the curve
  await assert.rejects(() => deployLadder(chain, bad), /deploy failed/);
});

test('scalar multiplication matches points computed independently', async () => {
  const chain = await newChain();
  // Small, large and near-order scalars on each curve, to exercise doubling, mixed addition
  // and the most-significant-bit seeding.
  for (const c of CURVES) {
    const keys = [1n, 2n, 3n, 4n, 255n, 256n, 0x1234567890abcdefn, c.n - 1n];
    const rungs = knownKeyRungs(keys.map((k) => [c, k]));
    const addr = await deployLadder(chain, rungs);
    for (let i = 0; i < keys.length; i++) {
      const r = await commitAndTrip(chain, addr, i, keys[i], BOB, { salt: '0x' + (i + 1).toString(16).padStart(64, '0') });
      assert.ok(r.ok, `${c.name}: k=${keys[i]} should trip`);
    }
  }
});

test('a wrong key is rejected, and the real canaries resist a guess', async () => {
  const chain = await newChain();
  const addr = await deployLadder(chain, ladderRungs());
  for (let i = 0; i < 3; i++) {
    const r = await commitAndTrip(chain, addr, i, 123456789n, BOB);
    assert.ok(!r.ok, `rung ${i} must not trip on a guessed key`);
  }
  assert.equal(big(await chain.send(addr, call('anyTripped()'))), 0n);
});

test('a reveal needs a commit, and needs to wait', async () => {
  const chain = await newChain();
  const c = CURVES[0];
  const addr = await deployLadder(chain, knownKeyRungs([[c, 42n]]));

  // no commit at all
  const bare = await chain.send(addr, call(TRIP, 0, 42n, BOB, SALT));
  assert.ok(!bare.ok, 'trip without a commit must revert');

  // committed, but revealed too early
  const early = await commitAndTrip(chain, addr, 0, 42n, BOB, { delay: 11 });
  assert.ok(!early.ok, 'trip inside COMMIT_DELAY must revert');

  // one more block and it goes through
  chain.mine(1);
  const ok = await chain.send(addr, call(TRIP, 0, 42n, BOB, SALT));
  assert.ok(ok.ok, 'trip after the delay should succeed');
});

test('front-running the reveal does not work', async () => {
  const chain = await newChain();
  const c = CURVES[0];
  const addr = await deployLadder(chain, knownKeyRungs([[c, 99n]]));

  // The finder commits and waits.
  const h = await chain.send(addr, call(COMMITMENT, 0, 99n, BOB, SALT));
  await chain.send(addr, call(COMMIT, '0x' + h.ret));
  chain.mine(12);

  // Eve has seen the key in the mempool and commits her own version now.
  const eh = await chain.send(addr, call(COMMITMENT, 0, 99n, EVE, SALT));
  await chain.send(addr, call(COMMIT, '0x' + eh.ret), 0n, CALLER);
  const stolen = await chain.send(addr, call(TRIP, 0, 99n, EVE, SALT));
  assert.ok(!stolen.ok, "Eve's fresh commit must be too young to use");

  // The finder's aged commit still works.
  const won = await chain.send(addr, call(TRIP, 0, 99n, BOB, SALT));
  assert.ok(won.ok, 'the original commit should still win');
});

test('the bounty goes to the recipient, and a rung only trips once', async () => {
  const chain = await newChain();
  const c = CURVES[0];
  const addr = await deployLadder(chain, knownKeyRungs([[c, 7n]]));

  await chain.send(addr, call('fund(uint8)', 0), 5n * 10n ** 18n);
  assert.equal(await chain.balance(addr), 5n * 10n ** 18n);

  const before = await chain.balance(addrOf(BOB));
  const r = await commitAndTrip(chain, addr, 0, 7n, BOB);
  assert.ok(r.ok, 'trip should succeed');
  const after = await chain.balance(addrOf(BOB));
  assert.equal(after - before, 5n * 10n ** 18n, 'bounty should reach the recipient');
  assert.equal(await chain.balance(addr), 0n, 'ladder should be emptied for that rung');

  assert.equal(big(await chain.send(addr, call('brokenBits()'))), 80n);
  assert.equal(big(await chain.send(addr, call('anyTripped()'))), 1n);

  const again = await commitAndTrip(chain, addr, 0, 7n, BOB, { salt: '0x' + '22'.repeat(32) });
  assert.ok(!again.ok, 'a tripped rung must not trip again');
});

test('brokenBits reports the strongest rung that has fallen', async () => {
  const chain = await newChain();
  const rungs = knownKeyRungs([[CURVES[0], 11n], [CURVES[1], 13n], [CURVES[2], 17n]]);
  const addr = await deployLadder(chain, rungs);

  await commitAndTrip(chain, addr, 0, 11n, BOB, { salt: '0x' + '01'.repeat(32) });
  assert.equal(big(await chain.send(addr, call('brokenBits()'))), 80n);
  await commitAndTrip(chain, addr, 2, 17n, BOB, { salt: '0x' + '03'.repeat(32) });
  assert.equal(big(await chain.send(addr, call('brokenBits()'))), 112n, 'should report the strongest, not the latest');
});

test('tripping costs a sane amount of gas', async () => {
  const chain = await newChain();
  const c = CURVES[2]; // the widest curve, so the worst case
  const addr = await deployLadder(chain, knownKeyRungs([[c, c.n - 1n]]));
  const h = await chain.send(addr, call(COMMITMENT, 0, c.n - 1n, BOB, SALT));
  await chain.send(addr, call(COMMIT, '0x' + h.ret));
  chain.mine(12);
  const r = await chain.send(addr, call(TRIP, 0, c.n - 1n, BOB, SALT));
  assert.ok(r.ok);
  console.log(`      trip on ${c.name}: ${r.gas} gas`);
  assert.ok(r.gas < 3_000_000n, 'a trip should fit comfortably in a block');
});
