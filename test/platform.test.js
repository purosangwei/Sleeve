import test from 'node:test';
import assert from 'node:assert/strict';
import { hexToBytes, createAddressFromString } from '@ethereumjs/util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { generateKey, sign } from '../lib/hashsig.js';
import { newChain, call, hex, bytecode, CALLER } from './harness.js';

// ---- throwaway test keys ----
const canaryPriv = new Uint8Array(32).fill(7);
const canaryAddr = '0x' + hex(keccak_256(secp256k1.getPublicKey(canaryPriv, false).slice(1))).slice(24);
const mk = (n) => {
  const seed = hexToBytes('0x' + n.repeat(32));
  return { seed, key: generateKey(seed, hexToBytes('0x' + (n + 'f').slice(0, 2).repeat(32))) };
};
const K1 = mk('a1'), K2 = mk('a2'), KA = mk('a3'); // holder, second key, attester

const ME = CALLER.toString();
const BOB = '0x00000000000000000000000000000000000000b0';
const EVE = '0x00000000000000000000000000000000000000ee';
const ATT = '0x00000000000000000000000000000000000000a7';
const TREAS = '0x0000000000000000000000000000000000007e45';
const Z32 = '00'.repeat(32);
const E = 10n ** 18n;
const SUPPLY = 10n ** 27n;
const at = (a) => createAddressFromString(a);
const big = (r) => BigInt('0x' + (r.ret || '0'));
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const handle = (h) => '0x' + hex(keccak_256(new TextEncoder().encode(h)));
const EF = handle('ethereumfdn'), P11 = handle('projecteleven'), CREATOR_X = handle('canarysings');

function encodeToken(name, symbol, supply, to, registry, uri = '') {
  const str = (s) => { const b = Buffer.from(s); return word(b.length) + b.toString('hex').padEnd(64, '0'); };
  const n = str(name), sy = str(symbol);
  return [word(0xc0), word(0xc0 + n.length / 2), word(0xc0 + (n.length + sy.length) / 2), word(supply), word(to), word(registry)].join('') + n + sy + str(uri);
}

// Merkle tree matching SleeveFees.bind: leaf = keccak(keccak(abi.encode(handle, wallet))), sorted pairs.
const kh = (hexStr) => '0x' + hex(keccak_256(hexToBytes('0x' + hexStr)));
const bindLeaf = (h, wallet) => kh(kh(word(h) + word(wallet)).slice(2));
function tree(leaves) {
  const levels = [leaves];
  while (levels.at(-1).length > 1) {
    const l = levels.at(-1), next = [];
    for (let i = 0; i < l.length; i += 2) {
      const a = l[i], b = l[i + 1] ?? l[i];
      next.push(BigInt(a) < BigInt(b) ? kh(a.slice(2) + b.slice(2)) : kh(b.slice(2) + a.slice(2)));
    }
    levels.push(next);
  }
  const path = (i) => levels.slice(0, -1).map((l) => { const j = i ^ 1; i >>= 1; return l[j] ?? l[j - 1]; });
  return { root: levels.at(-1)[0], path };
}

async function world() {
  const c = await newChain();
  const owner = await c.deploy('test/Mocks.sol', 'OwnerProxy');
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  const alarm = await c.deploy('test/Mocks.sol', 'QAlarmTest', [canaryAddr, owner.toString(), meter.toString()]);
  const reg = await c.deploy('KeyRegistry.sol', 'KeyRegistry', [alarm.toString()]);
  const fees = await c.deploy('SleeveFees.sol', 'SleeveFees', [reg.toString(), meter.toString(), alarm.toString(), TREAS, ATT, EF, P11, '0x0000000000000000000000000000000000000000']);
  await c.send(meter, call('setRecorder(address)', fees.toString()));
  assert.ok((await c.send(fees, call('addLauncher(address)', ME))).ok);

  const newCoin = async () => {
    const r = await c.send(undefined, '0x' + bytecode('QToken.sol', 'QToken') + encodeToken('Canary', 'CANARY', SUPPLY, ME, reg.toString()));
    assert.ok(r.ok, 'token deploy');
    return r.address;
  };
  const token = await newCoin();

  const trip = async () => {
    const d = hexToBytes('0x' + (await c.send(alarm, call('tripDigest(address)', EVE))).ret);
    const s = secp256k1.sign(d, canaryPriv, { prehash: false, format: 'recovered' });
    return c.send(alarm, call('trip(address,uint8,bytes32,bytes32)', EVE, s[0] + 27, hex(s.slice(1, 33)), hex(s.slice(33))));
  };
  const register = (k = K1, from = ME) => c.send(reg, call('register(bytes32,bytes32)', k.key.pubSeed, k.key.root), 0n, at(from));
  // Sign `action` for `app` as `holder` with one-time key `leaf`.
  const signFor = async (holder, app, action, leaf, k = K1, epoch = 0) => {
    const d = hexToBytes('0x' + (await c.send(reg, call('digest(address,uint64,uint256,address,bytes32)', holder, epoch, leaf, app.toString(), action))).ret);
    return sign(k.seed, k.key, leaf, d);
  };
  const view = async (to, sig, ...a) => '0x' + (await c.send(to, call(sig, ...a))).ret;
  const qTransfer = async (tok, holder, to, amt, leaf, k = K1, signed = { to, amt }, epoch = 0) => {
    const action = await view(tok, 'transferAction(address,uint256)', signed.to, signed.amt);
    const s = await signFor(holder, tok, action, leaf, k, epoch);
    return c.send(tok, call('qTransfer(address,address,uint256,uint256,bytes32[67],bytes32[8])', holder, to, amt, leaf, s.sig, s.proof));
  };
  const bal = async (tok, a) => big(await c.send(tok, call('balanceOf(address)', a)));
  const xfer = (tok, to, amt, from = ME) => c.send(tok, call('transfer(address,uint256)', to, amt), 0n, at(from));
  return { c, owner, meter, alarm, reg, fees, token, newCoin, trip, register, signFor, view, qTransfer, bal, xfer };
}

// ============================ KeyRegistry + QToken ============================

test('registry: one registration covers every Sleeve coin', async () => {
  const w = await world();
  const second = await w.newCoin();
  assert.ok((await w.register()).ok);
  await w.trip();
  assert.equal((await w.xfer(w.token, BOB, 1n)).ok, false);
  assert.equal((await w.xfer(second, BOB, 1n)).ok, false);
  assert.ok((await w.qTransfer(w.token, ME, BOB, 5n, 0)).ok);
  assert.ok((await w.qTransfer(second, ME, BOB, 7n, 1)).ok);
  assert.equal(await w.bal(w.token, BOB), 5n);
  assert.equal(await w.bal(second, BOB), 7n);
});

test('registry: a signature made for one coin cannot be used on another', async () => {
  const w = await world();
  const second = await w.newCoin();
  await w.register();
  await w.trip();
  const action = await w.view(w.token, 'transferAction(address,uint256)', EVE, 9n);
  const s = await w.signFor(ME, w.token, action, 0);
  const r = await w.c.send(second, call('qTransfer(address,address,uint256,uint256,bytes32[67],bytes32[8])', ME, EVE, 9n, 0, s.sig, s.proof));
  assert.equal(r.ok, false);
  assert.equal(await w.bal(second, EVE), 0n);
});

test('token: before Q-day a registered holder trades normally', async () => {
  const w = await world();
  await w.register();
  assert.ok((await w.xfer(w.token, BOB, 100n)).ok);
  assert.equal(await w.bal(w.token, BOB), 100n);
});

test('token: after Q-day only the hash key moves a registered balance; allowances cannot drain it', async () => {
  const w = await world();
  await w.register();
  assert.ok((await w.c.send(w.token, call('approve(address,uint256)', EVE, SUPPLY))).ok);
  await w.trip();
  assert.equal((await w.xfer(w.token, EVE, 1n)).ok, false);
  assert.equal((await w.c.send(w.token, call('transferFrom(address,address,uint256)', ME, EVE, 1n), 0n, at(EVE))).ok, false);
  assert.equal((await w.c.send(w.token, call('approve(address,uint256)', EVE, 1n))).ok, false);
  const r = await w.qTransfer(w.token, ME, BOB, 500n, 0);
  assert.ok(r.ok);
  assert.equal(await w.bal(w.token, BOB), 500n);
  console.log(`    qTransfer gas: ${r.gas}`);
});

test('token: a signed transfer cannot be redirected, inflated, replayed or reused at an older leaf', async () => {
  const w = await world();
  await w.register();
  await w.trip();
  assert.equal((await w.qTransfer(w.token, ME, EVE, 500n, 0, K1, { to: BOB, amt: 500n })).ok, false);
  assert.equal((await w.qTransfer(w.token, ME, BOB, 900n, 0, K1, { to: BOB, amt: 500n })).ok, false);
  assert.ok((await w.qTransfer(w.token, ME, BOB, 1n, 4)).ok);
  assert.equal((await w.qTransfer(w.token, ME, BOB, 1n, 4)).ok, false);
  assert.equal((await w.qTransfer(w.token, ME, BOB, 1n, 3)).ok, false);
  assert.equal((await w.qTransfer(w.token, ME, BOB, SUPPLY, 5)).ok, false); // more than the balance
  assert.equal(await w.bal(w.token, EVE), 0n);
});

test('token: unregistered holders are never locked, and nobody can register after Q-day', async () => {
  const w = await world();
  await w.trip();
  assert.ok((await w.xfer(w.token, BOB, 7n)).ok);
  assert.equal((await w.register()).ok, false);
});

test('registry: keys cannot be replaced or registered twice; another key cannot sign', async () => {
  const w = await world();
  await w.register(K1);
  assert.equal((await w.register(K2)).ok, false);
  await w.trip();
  assert.equal((await w.qTransfer(w.token, ME, EVE, 1n, 0, K2)).ok, false);
});

test('registry: early lock; only the hash key unlocks, and only before Q-day', async () => {
  const w = await world();
  await w.register();
  assert.ok((await w.c.send(w.reg, call('lockNow()'))).ok);
  assert.equal((await w.xfer(w.token, BOB, 1n)).ok, false);
  const unlock = async (leaf) => {
    const s = await w.signFor(ME, w.reg, await w.view(w.reg, 'unlockAction()'), leaf);
    return w.c.send(w.reg, call('unlock(address,uint256,bytes32[67],bytes32[8])', ME, leaf, s.sig, s.proof));
  };
  assert.ok((await unlock(0)).ok);
  assert.ok((await w.xfer(w.token, BOB, 1n)).ok);
  await w.c.send(w.reg, call('lockNow()'));
  await w.trip();
  assert.equal((await unlock(1)).ok, false);
});

test('registry: rotation swaps the key; the last key is kept for it', async () => {
  const w = await world();
  await w.register(K1);
  await w.trip();
  assert.equal((await w.qTransfer(w.token, ME, BOB, 1n, 255)).ok, false); // reserved
  const action = await w.view(w.reg, 'rotateAction(bytes32,bytes32)', K2.key.pubSeed, K2.key.root);
  const s = await w.signFor(ME, w.reg, action, 255);
  assert.ok((await w.c.send(w.reg, call('rotate(address,bytes32,bytes32,uint256,bytes32[67],bytes32[8])', ME, K2.key.pubSeed, K2.key.root, 255, s.sig, s.proof))).ok);
  assert.equal((await w.qTransfer(w.token, ME, BOB, 1n, 0, K1, undefined, 1)).ok, false); // old key dead
  assert.ok((await w.qTransfer(w.token, ME, BOB, 2n, 0, K2, undefined, 1)).ok);
});

test('token and registry refuse to deploy without a real contract behind them', async () => {
  const c = await newChain();
  assert.equal((await c.send(undefined, '0x' + bytecode('QToken.sol', 'QToken') + encodeToken('T', 'T', 1n, ME, BOB))).ok, false);
  await assert.rejects(c.deploy('KeyRegistry.sol', 'KeyRegistry', [BOB]));
});

// ============================ SleeveFees ============================

const owedW = async (w, a) => big(await w.c.send(w.fees, call('owedToWallet(address)', a)));
const owedH = async (w, h) => big(await w.c.send(w.fees, call('owedToHandle(bytes32)', h)));

test('fees: split is 1% Sleeve (a tenth to research, 5% each), 0.3% bounty, creator 0/1/2%', async () => {
  const w = await world();
  const coins = [await w.newCoin(), await w.newCoin(), await w.newCoin()];
  for (const [i, bps] of [0, 100, 200].entries()) {
    assert.ok((await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', coins[i].toString(), bps, bps ? BOB : 0, 0, bps ? BOB : 0))).ok);
    assert.equal(big(await w.c.send(w.fees, call('feeBps(address)', coins[i].toString()))), BigInt(130 + bps));
  }
  // a 10 ETH trade on the 2% coin pays 0.33 ETH
  const r = await w.c.send(w.fees, call('collect(address)', coins[2].toString()), 33n * 10n ** 16n);
  assert.ok(r.ok);
  assert.equal(await owedW(w, BOB), 2n * 10n ** 17n); // 0.2 creator (checked before the second trade)
  assert.equal(await owedH(w, EF), 5n * 10n ** 15n); // 0.005
  assert.equal(await owedH(w, P11), 5n * 10n ** 15n); // 0.005
  assert.equal(big(await w.c.send(w.fees, call('treasuryDue()'))), 9n * 10n ** 16n); // 0.09
  assert.equal(big(await w.c.send(w.fees, call('alarmDue()'))), 3n * 10n ** 16n); // 0.03
  const r2 = await w.c.send(w.fees, call('collect(address)', coins[2].toString()), 33n * 10n ** 16n);
  console.log(`    collect gas: first ${r.gas}, later trades ${r2.gas}`);
  // flush pushes vault and bounty shares out
  const before = await w.c.balance(w.alarm);
  assert.ok((await w.c.send(w.fees, call('flush()'), 0n, at(EVE))).ok);
  assert.equal(await w.c.balance(at(TREAS)), 18n * 10n ** 16n); // two trades
  assert.equal((await w.c.balance(w.alarm)) - before, 6n * 10n ** 16n);
  // rounding never leaks: everything collected is accounted for
  await w.c.send(w.fees, call('collect(address)', coins[1].toString()), 999_999_999_999n);
  const held = await w.c.balance(w.fees);
  const sum = big(await w.c.send(w.fees, call('totalOwed()'))) + big(await w.c.send(w.fees, call('treasuryDue()'))) + big(await w.c.send(w.fees, call('alarmDue()')));
  assert.equal(held, sum);
});

test('fees: only the launcher registers and collects; bad creator settings are refused', async () => {
  const w = await world();
  const reg = (bps, cr, h, from = ME) => w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), bps, cr, h, cr), 0n, at(from));
  assert.equal((await reg(100, BOB, 0, EVE)).ok, false);
  assert.equal((await reg(150, BOB, 0)).ok, false); // only 0, 1 or 2%
  assert.equal((await reg(100, 0, 0)).ok, false); // no payee
  assert.equal((await reg(100, BOB, CREATOR_X)).ok, false); // two payees
  assert.ok((await reg(100, 0, CREATOR_X)).ok);
  assert.equal((await reg(100, 0, CREATOR_X)).ok, false); // once
  assert.equal((await w.c.send(w.fees, call('collect(address)', w.token.toString()), E, at(EVE))).ok, false);
  assert.equal((await w.c.send(w.fees, call('addLauncher(address)', EVE), 0n, at(EVE))).ok, false); // only the deployer adds launchpads
  // a second launchpad can be added, but it can't send fees for a coin it didn't make
  assert.ok((await w.c.send(w.fees, call('addLauncher(address)', EVE))).ok);
  assert.equal((await w.c.send(w.fees, call('collect(address)', w.token.toString()), E, at(EVE))).ok, false);
  // once locked, the list is fixed for good
  assert.ok((await w.c.send(w.fees, call('lockLaunchers()'))).ok);
  assert.equal((await w.c.send(w.fees, call('addLauncher(address)', BOB))).ok, false);
});

test('fees: every Sleeve fee counts towards the activity meter', async () => {
  const w = await world();
  await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), 0, 0, 0, 0));
  w.c.warp(20 * 86400);
  assert.equal(big(await w.c.send(w.meter, call('isQuiet()'))), 1n);
  // 0.065 ETH fee on a 0% creator coin = 0.05 Sleeve + 0.015 bounty: an active day
  await w.c.send(w.fees, call('collect(address)', w.token.toString()), 65n * 10n ** 15n);
  assert.equal(big(await w.c.send(w.meter, call('isQuiet()'))), 0n);
});

test('fees: a creator wallet withdraws; once locked, only its hash key can', async () => {
  const w = await world();
  await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), 200, ME, 0, ME));
  await w.c.send(w.fees, call('collect(address)', w.token.toString()), 33n * 10n ** 16n);
  await w.register();
  await w.trip();
  assert.equal((await w.c.send(w.fees, call('withdraw(address)', EVE))).ok, false); // a cracked key gets nothing
  const action = await w.view(w.fees, 'withdrawAction(address)', BOB);
  const s = await w.signFor(ME, w.fees, action, 0);
  const steal = await w.c.send(w.fees, call('qWithdraw(address,address,uint256,bytes32[67],bytes32[8])', ME, EVE, 0, s.sig, s.proof));
  assert.equal(steal.ok, false);
  assert.ok((await w.c.send(w.fees, call('qWithdraw(address,address,uint256,bytes32[67],bytes32[8])', ME, BOB, 0, s.sig, s.proof), 0n, at(EVE))).ok);
  assert.equal(await w.c.balance(at(BOB)), 2n * 10n ** 17n);
});

async function postAndBind(w, pairs, leaf = 0) {
  const t = tree(pairs.map(([h, a]) => bindLeaf(h, a)));
  const action = await w.view(w.fees, 'batchAction(bytes32,uint256)', t.root, big(await w.c.send(w.fees, call('batchCount()'))));
  const s = await w.signFor(ATT, w.fees, action, leaf, KA);
  const r = await w.c.send(w.fees, call('postBatch(bytes32,uint256,bytes32[67],bytes32[8])', t.root, leaf, s.sig, s.proof));
  return { t, ok: r.ok };
}
const bind = (w, h, a, batch, path) =>
  w.c.send(w.fees, call('bind(bytes32,address,uint256,bytes32[])', h, a, batch, 0x80, path.length, ...path));

test('fees: X accounts claim with the linked wallet\'s hash key (creator and research)', async () => {
  const w = await world();
  await w.register(KA, ATT);
  await w.register(K1, ME);
  await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), 100, 0, CREATOR_X, 0));
  await w.c.send(w.fees, call('collect(address)', w.token.toString()), 23n * 10n ** 16n); // 10 ETH trade, 2.3%
  assert.equal(await owedH(w, CREATOR_X), 10n ** 17n);

  const { t, ok } = await postAndBind(w, [[CREATOR_X, ME], [EF, BOB]]);
  assert.ok(ok);
  assert.equal((await bind(w, CREATOR_X, EVE, 0, t.path(0))).ok, false); // wrong wallet
  assert.ok((await bind(w, CREATOR_X, ME, 0, t.path(0))).ok);
  assert.ok((await bind(w, EF, BOB, 0, t.path(1))).ok);

  const claim = async (h, holder, to, leaf, k) => {
    const s = await w.signFor(holder, w.fees, await w.view(w.fees, 'claimAction(bytes32,address)', h, to), leaf, k);
    return w.c.send(w.fees, call('claim(bytes32,address,uint256,bytes32[67],bytes32[8])', h, to, leaf, s.sig, s.proof), 0n, at(EVE));
  };
  assert.equal((await claim(CREATOR_X, ME, EVE, 0, K2)).ok, false); // wrong key
  assert.ok((await claim(CREATOR_X, ME, TREAS, 0, K1)).ok);
  assert.equal(await w.c.balance(at(TREAS)), 10n ** 17n);
  assert.equal((await claim(CREATOR_X, ME, TREAS, 1, K1)).ok, false); // nothing left
  // EF's wallet has no hash key yet: it cannot claim until it registers one
  assert.equal((await claim(EF, BOB, BOB, 0, K2)).ok, false);
  await w.register(K2, BOB);
  assert.ok((await claim(EF, BOB, BOB, 0, K2)).ok);
  assert.equal(await w.c.balance(at(BOB)), 5n * 10n ** 15n);
});

test('fees: batches need the attester\'s hash key; a newer sign-in replaces an older one, never the reverse', async () => {
  const w = await world();
  await w.register(KA, ATT);
  // a forged batch signed by someone else fails
  const t0 = tree([bindLeaf(CREATOR_X, EVE)]);
  const s = await w.signFor(ATT, w.fees, await w.view(w.fees, 'batchAction(bytes32,uint256)', t0.root, 0), 0, K2);
  assert.equal((await w.c.send(w.fees, call('postBatch(bytes32,uint256,bytes32[67],bytes32[8])', t0.root, 0, s.sig, s.proof))).ok, false);

  const a = await postAndBind(w, [[CREATOR_X, BOB]], 0);
  const b = await postAndBind(w, [[CREATOR_X, ME]], 1);
  assert.ok(a.ok && b.ok);
  assert.ok((await bind(w, CREATOR_X, ME, 1, b.t.path(0))).ok);
  assert.equal((await bind(w, CREATOR_X, BOB, 0, a.t.path(0))).ok, false); // stale
  assert.equal('0x' + (await w.c.send(w.fees, call('boundTo(bytes32)', CREATOR_X))).ret.slice(24), ME);
});

test('fees: unclaimed money goes to the Sleeve vault only once the platform is quiet, and old claims die', async () => {
  const w = await world();
  await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), 200, ME, 0, ME));
  await w.c.send(w.fees, call('collect(address)', w.token.toString()), 33n * 10n ** 16n); // 0.08 Sleeve: active day
  assert.equal((await w.c.send(w.fees, call('sweep()'), 0n, at(EVE))).ok, false);
  w.c.warp(14 * 86400);
  assert.equal((await w.c.send(w.fees, call('sweep()'), 0n, at(EVE))).ok, false); // 14 days exactly: not yet
  w.c.warp(86400);
  assert.ok((await w.c.send(w.fees, call('sweep()'), 0n, at(EVE))).ok);
  assert.equal(await w.c.balance(at(TREAS)), 21n * 10n ** 16n); // creator 0.2 + research 0.01
  assert.equal(await owedW(w, ME), 0n);
  assert.equal(await owedH(w, EF), 0n);
  assert.equal((await w.c.send(w.fees, call('withdraw(address)', ME))).ok, false);
  // new fees after the sweep are owed again as normal
  await w.c.send(w.fees, call('collect(address)', w.token.toString()), 33n * 10n ** 16n);
  assert.equal(await owedW(w, ME), 2n * 10n ** 17n);
  assert.ok((await w.c.send(w.fees, call('withdraw(address)', BOB))).ok);
});

test('fees: after Q-day the bounty share goes to the vault, so nothing gets stuck in a spent alarm', async () => {
  const w = await world();
  await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), 0, 0, 0, 0));
  await w.trip();
  const before = await w.c.balance(w.alarm);
  await w.c.send(w.fees, call('collect(address)', w.token.toString()), 13n * 10n ** 16n); // 0.1 Sleeve + 0.03 bounty
  assert.ok((await w.c.send(w.fees, call('flush()'))).ok);
  assert.equal(await w.c.balance(w.alarm), before);
  assert.equal(await w.c.balance(at(TREAS)), 12n * 10n ** 16n); // 0.09 + 0.03 (research 0.01 stays claimable)
});

test('fees: the launcher keeps 5% of the creator share when it goes to someone else', async () => {
  const w = await world();
  // ME launches, fees to an X account: ME keeps 5% of the creator share
  await w.c.send(w.fees, call('registerCoin(address,uint16,address,bytes32,address)', w.token.toString(), 200, 0, CREATOR_X, ME));
  assert.ok((await w.c.send(w.fees, call('collect(address)', w.token.toString()), 3300n)).ok);
  assert.equal(big(await w.c.send(w.fees, call('owedToWallet(address)', ME))), 100n); // 5% of 2000
  assert.equal(big(await w.c.send(w.fees, call('owedToHandle(bytes32)', CREATOR_X))), 1900n);
});
