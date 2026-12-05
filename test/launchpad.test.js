import test from 'node:test';
import assert from 'node:assert/strict';
import { hexToBytes, createAddressFromString } from '@ethereumjs/util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { generateKey } from '../lib/hashsig.js';
import { newChain, call, hex, bytecode, poolManagerBytecode, runtimeSize, selector, CALLER } from './harness.js';

const canaryPriv = new Uint8Array(32).fill(7);
const canaryAddr = '0x' + hex(keccak_256(secp256k1.getPublicKey(canaryPriv, false).slice(1))).slice(24);
const VAULT_KEY = generateKey(hexToBytes('0x' + 'c1'.repeat(32)), hexToBytes('0x' + 'c2'.repeat(32)));
const HOLDER_KEY = generateKey(hexToBytes('0x' + 'd1'.repeat(32)), hexToBytes('0x' + 'd2'.repeat(32)));

const ME = CALLER.toString();
const BOB = '0x00000000000000000000000000000000000000b0';
const EVE = '0x00000000000000000000000000000000000000ee';
const KEEPER = '0x00000000000000000000000000000000000000cc';
const ATT = '0x00000000000000000000000000000000000000a7';
const TREAS = '0x0000000000000000000000000000000000007e45';
const DEAD = '0x000000000000000000000000000000000000dead';
const E = 10n ** 18n;
const SUPPLY = 10n ** 27n;
const START_TICK = 200200n; // default: about 2 ETH starting market cap
const TOP_TICK = 191200n; // highest allowed: about 5 ETH
const at = (a) => createAddressFromString(a);
const big = (r) => BigInt('0x' + (r.ret || '0'));
const U = 1n << 256n;
const word = (v) => v instanceof Uint8Array ? hex(v).padStart(64, '0') : ((BigInt(v) % U + U) % U).toString(16).padStart(64, '0');
const handle = (h) => '0x' + hex(keccak_256(new TextEncoder().encode(h)));
const EF = handle('ethereumfdn'), P11 = handle('projecteleven');
const signed = (hexWord, bits = 256) => { let v = BigInt('0x' + hexWord); if (v >> BigInt(bits - 1)) v -= 1n << BigInt(bits); return v; };

let tickerN = 0;
function encLaunch({ name = 'Canary', symbol = 'CANARY' + (tickerN++), bps = 100, creator = ME, handle: h = 0, seed = 0, root = 0, tick = 0, maxFee = E, uri = '' }) {
  const str = (s) => { const b = Buffer.from(s); return word(b.length) + b.toString('hex').padEnd(Math.ceil(b.length / 32) * 64 || 64, '0'); };
  const n = str(name), s = str(symbol), u = str(uri);
  const tuple = [word(0x140), word(0x140 + n.length / 2), word(bps), word(creator), word(h), word(seed), word(root), word(tick), word(maxFee), word(0x140 + (n.length + s.length) / 2)].join('') + n + s + u;
  return '0x' + selector('launch((string,string,uint16,address,bytes32,bytes32,bytes32,int24,uint256,string))') + word(0x20) + tuple;
}
const keyWords = (k) => [k.c0, k.c1, 0, 200, k.hook].map(word).join('');

async function world() {
  const c = await newChain();
  const owner = await c.deploy('test/Mocks.sol', 'OwnerProxy');
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  const alarm = await c.deploy('test/Mocks.sol', 'QAlarmTest', [canaryAddr, owner.toString(), meter.toString()]);
  const reg = await c.deploy('KeyRegistry.sol', 'KeyRegistry', [alarm.toString()]);
  const pmr = await c.send(undefined, '0x' + poolManagerBytecode() + word(ME));
  assert.ok(pmr.ok, 'pool manager deploy');
  const pm = pmr.address;
  const buyback = await c.deploy('SleeveBuyback.sol', 'SleeveBuyback', [pm.toString(), KEEPER]);
  const fees = await c.deploy('SleeveFees.sol', 'SleeveFees', [reg.toString(), meter.toString(), alarm.toString(), TREAS, ATT, EF, P11, buyback.toString()]);
  assert.ok((await c.send(buyback, call('setFees(address)', fees.toString()))).ok);
  await c.send(meter, call('setRecorder(address)', fees.toString()));

  // Mine a CREATE2 salt that puts the hook on an address with exactly its permission bits.
  const d2 = await c.deploy('test/V4Mocks.sol', 'Create2Deployer');
  const ladder = await c.deploy('SleeveLadder.sol', 'SleeveLadder', [pm.toString()]);
  const init = bytecode('SleeveLaunchpad.sol', 'SleeveLaunchpad') + [pm.toString(), fees.toString(), ladder.toString(), reg.toString(), ME, START_TICK, TOP_TICK].map(word).join('');
  const initHash = keccak_256(hexToBytes('0x' + init));
  const pre = hexToBytes('0xff' + d2.toString().slice(2));
  let salt = 0n, addr;
  for (;; salt++) {
    const h = keccak_256(new Uint8Array([...pre, ...hexToBytes('0x' + word(salt)), ...initHash]));
    if (((h[30] << 8) | h[31]) % 16384 === 0x20cc) { addr = '0x' + hex(h.slice(12)); break; }
  }
  const len = init.length / 2;
  const dr = await c.send(d2, '0x' + selector('deploy(bytes32,bytes)') + word(salt) + word(0x40) + word(len) + init.padEnd(Math.ceil(len / 32) * 64, '0'));
  assert.ok(dr.ok, 'launchpad deploy');
  const pad = at(addr);
  assert.ok((await c.send(fees, call('addLauncher(address)', addr))).ok);
  assert.ok((await c.send(ladder, call('setLaunchpad(address)', addr))).ok);
  const router = await c.deploy('test/V4Mocks.sol', 'TestRouter', [pm.toString()]);

  const launch = async (opts = {}, value = 0n, from = ME) => {
    const r = await c.send(pad, encLaunch(opts), value, at(from));
    if (!r.ok) return { ok: false, r };
    const coin = '0x' + r.ret.slice(24, 64), vault = '0x' + r.ret.slice(88, 128);
    if (!opts.early) c.mine(5); // past the early-block fee, unless a test wants to trade inside it
    return { ok: true, coin, vault, gas: r.gas, key: { c0: 0, c1: coin, hook: addr } };
  };
  const swap = async (key, zeroForOne, amount, value = 0n, from = ME) => {
    const r = await c.send(router, '0x' + selector('swap((address,address,uint24,int24,address),bool,int256)') + keyWords(key) + word(zeroForOne ? 1 : 0) + word(amount), value, at(from));
    if (!r.ok) return { ok: false };
    return { ok: true, a0: signed(r.ret.slice(0, 64)), a1: signed(r.ret.slice(64, 128)), gas: r.gas };
  };
  const bal = async (tok, a) => big(await c.send(at(tok), call('balanceOf(address)', a)));
  const pending = async (coin) => big(await c.send(pad, call('pending(address)', coin)));
  return { c, pm, fees, reg, pad, addr, router, alarm, meter, launch, swap, bal, pending, ladder, buyback };
}

const trip = async (w) => {
  const d = hexToBytes('0x' + (await w.c.send(w.alarm, call('tripDigest(address)', EVE))).ret);
  const s = secp256k1.sign(d, canaryPriv, { prehash: false, format: 'recovered' });
  return w.c.send(w.alarm, call('trip(address,uint8,bytes32,bytes32)', EVE, s[0] + 27, hex(s.slice(1, 33)), hex(s.slice(33))));
};

test('launchpad: fits under the contract size limit', () => {
  const size = runtimeSize('SleeveLaunchpad.sol', 'SleeveLaunchpad');
  assert.ok(size < 24576);
  console.log(`    launchpad size: ${size} bytes of 24576`);
});

test('launch: one transaction makes the coin and puts the whole supply in the pool', async () => {
  const w = await world();
  const L = await w.launch({});
  assert.ok(L.ok);
  const inPool = await w.bal(L.coin, w.pm.toString());
  const dead = await w.bal(L.coin, DEAD);
  assert.equal(inPool + dead, SUPPLY);
  assert.ok(dead < SUPPLY / 10n ** 12n, 'rounding dust only');
  assert.equal(await w.bal(L.coin, w.addr), 0n);
  assert.equal(big(await w.c.send(w.fees, call('feeBps(address)', L.coin))), 230n);
  console.log(`    launch gas (no buy): ${L.gas}`);
});

test('launch: the first buy goes into the creator\'s own quantum-safe vault, and pays the fee', async () => {
  const w = await world();
  const L = await w.launch({ bps: 200, seed: VAULT_KEY.pubSeed, root: VAULT_KEY.root }, E);
  assert.ok(L.ok);
  const got = await w.bal(L.coin, L.vault);
  assert.ok(got > 0n);
  assert.equal('0x' + (await w.c.send(at(L.vault), call('root()'))).ret, '0x' + hex(VAULT_KEY.root));
  assert.equal(await w.pending(L.coin), 33n * E / 1000n); // 3.3% of 1 ETH
  // 1 ETH at a ~2 ETH starting market cap buys a big share; sanity-check the curve
  const pct = Number(got * 10000n / SUPPLY) / 100;
  assert.ok(pct > 20 && pct < 50, `bought ${pct}%`);
  console.log(`    launch gas (with 1 ETH buy into a new vault): ${L.gas}; bought ${pct}% of supply`);
});

test('swaps: every direction pays the coin\'s fee in ETH', async () => {
  const w = await world();
  const L = await w.launch({ bps: 100 }); // 2.3%
  // exact ETH in
  let p0 = await w.pending(L.coin);
  const b = await w.swap(L.key, true, -E, E);
  assert.ok(b.ok);
  assert.equal(b.a0, -E);
  assert.equal((await w.pending(L.coin)) - p0, 23n * E / 1000n);
  // exact tokens out: fee added on top of the ETH paid
  p0 = await w.pending(L.coin);
  const bo = await w.swap(L.key, true, 10n ** 24n, E);
  assert.ok(bo.ok);
  assert.equal(bo.a1, 10n ** 24n);
  const fee1 = (await w.pending(L.coin)) - p0;
  assert.equal(fee1, (-bo.a0 - fee1) * 230n / 10000n);
  // exact tokens in (sell): fee taken from the ETH received
  await w.c.send(at(L.coin), call('approve(address,uint256)', w.router.toString(), SUPPLY));
  p0 = await w.pending(L.coin);
  const s = await w.swap(L.key, false, -(10n ** 25n));
  assert.ok(s.ok);
  const fee2 = (await w.pending(L.coin)) - p0;
  assert.equal(fee2, (s.a0 + fee2) * 230n / 10000n);
  // exact ETH out (sell): fee on the ETH asked for
  p0 = await w.pending(L.coin);
  const so = await w.swap(L.key, false, E / 10n);
  assert.ok(so.ok);
  assert.equal(so.a0, E / 10n);
  assert.equal((await w.pending(L.coin)) - p0, E / 10n * 230n / 10000n);
  console.log(`    swap gas through the hook: buy ${b.gas}, sell ${s.gas}`);
});

test('swaps: a round trip never makes money', async () => {
  const w = await world();
  const L = await w.launch({ bps: 0 });
  const before = E;
  const b = await w.swap(L.key, true, -before, before);
  await w.c.send(at(L.coin), call('approve(address,uint256)', w.router.toString(), SUPPLY));
  const s = await w.swap(L.key, false, -b.a1);
  assert.ok(s.ok);
  assert.ok(s.a0 < before);
  assert.ok(s.a0 > before * 97n / 100n, 'only the 1.3% each way plus rounding');
});

test('distribute: fees reach SleeveFees, split as agreed, and count for the meter', async () => {
  const w = await world();
  const L = await w.launch({ bps: 200, creator: BOB });
  await w.swap(L.key, true, -10n * E, 10n * E); // 0.33 ETH fee
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin), 0n, at(EVE))).ok);
  assert.equal(await w.pending(L.coin), 0n);
  assert.equal(big(await w.c.send(w.fees, call('owedToWallet(address)', BOB))), 19n * E / 100n); // 95% of the creator share
  assert.equal(big(await w.c.send(w.fees, call('owedToWallet(address)', ME))), E / 100n); // the launcher keeps 5%
  assert.equal(big(await w.c.send(w.fees, call('treasuryDue()'))), 9n * E / 100n);
  assert.equal(big(await w.c.send(w.fees, call('alarmDue()'))), 3n * E / 100n);
  assert.equal(big(await w.c.send(w.fees, call('owedToHandle(bytes32)', EF))), E / 200n);
  assert.equal(big(await w.c.send(w.meter, call('currentDayFees()'))), E / 10n);
  assert.equal(await w.c.balance(w.pad), 0n);
  // nothing to do is fine
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
});

test('pools: nobody else can open a pool on this hook, or call its hook functions', async () => {
  const w = await world();
  const L = await w.launch({});
  const fake = { c0: 0, c1: L.coin, hook: w.addr };
  const init = '0x' + selector('initialize((address,address,uint24,int24,address),uint160)') + [0, L.coin, 3000, 60, w.addr].map(word).join('') + word(1n << 96n);
  assert.equal((await w.c.send(w.pm, init)).ok, false);
  const sw = '0x' + selector('beforeSwap(address,(address,address,uint24,int24,address),(bool,int256,uint160),bytes)') + word(ME) + keyWords(fake) + word(1) + word(-1n) + word(1) + word(0x120) + word(0);
  assert.equal((await w.c.send(w.pad, sw)).ok, false);
  assert.equal((await w.c.send(w.pad, '0x', E)).ok, false); // stray ETH refused
});

test('Q-day: a registered holder cannot be sold out by a cracked key; unregistered still trade', async () => {
  const w = await world();
  const L = await w.launch({});
  await w.swap(L.key, true, -E, E);
  await w.c.send(w.reg, call('register(bytes32,bytes32)', HOLDER_KEY.pubSeed, HOLDER_KEY.root));
  await w.c.send(at(L.coin), call('approve(address,uint256)', w.router.toString(), SUPPLY));
  // BOB buys too and never registers
  const bb = await w.swap(L.key, true, -E, E, BOB);
  await w.c.send(at(L.coin), call('approve(address,uint256)', w.router.toString(), SUPPLY), 0n, at(BOB));
  assert.ok((await trip(w)).ok);
  assert.equal((await w.swap(L.key, false, -(10n ** 20n))).ok, false); // locked: the router can't pull
  assert.ok((await w.swap(L.key, false, -bb.a1, 0n, BOB)).ok);
});

// ---------------- selling after Q-day ----------------
import { sign } from '../lib/hashsig.js';
const HSEED = hexToBytes('0x' + 'd1'.repeat(32));
async function qSell(w, coin, holder, { amount, minOut, to, deadline, leaf = 0, signedTo = to, signedMin = minOut, from = EVE }) {
  const action = '0x' + (await w.c.send(at(coin), call('sellAction(uint256,uint256,address,uint256)', amount, signedMin, signedTo, deadline))).ret;
  const d = hexToBytes('0x' + (await w.c.send(w.reg, call('digest(address,uint64,uint256,address,bytes32)', holder, 0, leaf, coin, action))).ret);
  const s = sign(HSEED, HOLDER_KEY, leaf, d);
  return w.c.send(at(coin), call('qSell(address,uint256,uint256,address,uint256,uint256,bytes32[67],bytes32[8])', holder, amount, minOut, to, deadline, leaf, s.sig, s.proof), 0n, at(from));
}

test('Q-day: a locked holder sells in one signed step; price floor, payee and deadline are fixed by the signature', async () => {
  const w = await world();
  const L = await w.launch({ bps: 100 });
  const b = await w.swap(L.key, true, -E, E);
  await w.c.send(w.reg, call('register(bytes32,bytes32)', HOLDER_KEY.pubSeed, HOLDER_KEY.root));
  assert.ok((await trip(w)).ok);
  const half = b.a1 / 2n, later = 10n ** 10n;
  // a relayer can't change who gets paid, or lower the floor
  assert.equal((await qSell(w, L.coin, ME, { amount: half, minOut: 1n, to: EVE, deadline: later, signedTo: BOB })).ok, false);
  assert.equal((await qSell(w, L.coin, ME, { amount: half, minOut: 1n, to: BOB, deadline: later, signedMin: 4n * E / 10n })).ok, false);
  // a floor the pool can't meet fails cleanly
  assert.equal((await qSell(w, L.coin, ME, { amount: half, minOut: 10n * E, to: BOB, deadline: later })).ok, false);
  // expired
  assert.equal((await qSell(w, L.coin, ME, { amount: half, minOut: 1n, to: BOB, deadline: 1n })).ok, false);
  const p0 = await w.pending(L.coin);
  const r = await qSell(w, L.coin, ME, { amount: half, minOut: 3n * E / 10n, to: BOB, deadline: later });
  assert.ok(r.ok);
  const got = await w.c.balance(at(BOB));
  const fee = (await w.pending(L.coin)) - p0;
  assert.ok(got >= 3n * E / 10n);
  assert.equal(fee, (got + fee) * 230n / 10000n); // the usual 2.3%, even though the hook is skipped
  assert.equal(await w.bal(L.coin, ME), b.a1 - half);
  assert.equal(await w.bal(L.coin, w.addr), 0n); // nothing left behind in the launchpad
  // the same signature can't be used twice
  assert.equal((await qSell(w, L.coin, ME, { amount: half, minOut: 3n * E / 10n, to: BOB, deadline: later })).ok, false);
  console.log(`    qSell gas: ${r.gas}; half the bag sold for ${Number(got) / 1e18} ETH`);
});

test('sell desk: only Sleeve coins can ask the launchpad to sell', async () => {
  const w = await world();
  await w.launch({});
  assert.equal((await w.c.send(w.pad, call('sellFor(address,uint256,uint256,address)', ME, E, 0, ME))).ok, false);
});

test('launch: creators pick a starting market cap from about 2 ETH (default) to about 5 ETH', async () => {
  const w = await world();
  const mcOf = async (coin) => { // starting market cap from what 0.01 ETH buys at the very start
    const L = await w.launch({ bps: 0, tick: coin });
    assert.ok(L.ok);
    const b = await w.swap(L.key, true, -(10n ** 16n), 10n ** 16n);
    return Number(SUPPLY * (10n ** 16n * 9870n / 10000n) / b.a1) / 1e18;
  };
  const def = await mcOf(0), top = await mcOf(Number(TOP_TICK)), mid = await mcOf(195000);
  assert.ok(Math.abs(def - 2.02) < 0.03, `default ${def}`);
  assert.ok(Math.abs(top - 4.97) < 0.06, `top ${top}`);
  assert.ok(mid > def && mid < top);
  for (const t of [191000, 200400, 195050, -200]) assert.equal((await w.launch({ tick: t })).ok, false, `tick ${t} refused`);
  console.log(`    starting market caps: default ${def.toFixed(2)} ETH, top ${top.toFixed(2)} ETH`);
});

// ---------------- ticker spam limit ----------------
test('tickers: three live coins per ticker; repeats pay 0.05 then 0.1 ETH to the platform (a tenth to research)', async () => {
  const w = await world();
  const status = async (sym) => {
    const r = await w.c.send(w.pad, call('tickerStatus(string)', 0x20, sym.length) + Buffer.from(sym).toString('hex').padEnd(64, '0'));
    return [BigInt('0x' + r.ret.slice(0, 64)), BigInt('0x' + r.ret.slice(64, 128)), r.ret.slice(128).endsWith('1')];
  };
  assert.deepEqual(await status('PEPE'), [0n, 0n, false]);
  assert.ok((await w.launch({ symbol: 'PEPE' })).ok); // free
  assert.equal((await w.launch({ symbol: 'PEPE' }, E / 25n)).ok, false); // second needs 0.05; 0.04 is short
  const t0 = await w.c.balance(w.fees);
  assert.deepEqual(await status('PEPE'), [1n, E / 20n, false]);
  const second = await w.launch({ symbol: 'PEPE' }, E / 20n);
  assert.ok(second.ok);
  assert.equal((await w.c.balance(w.fees)) - t0, E / 20n);
  assert.equal(big(await w.c.send(w.fees, call('owedToHandle(bytes32)', EF))), E / 400n); // 5% of it to the EF
  assert.equal(big(await w.c.send(w.fees, call('treasuryDue()'))), 45n * E / 1000n);
  assert.deepEqual(await status('PEPE'), [2n, E / 10n, false]);
  assert.equal((await w.launch({ symbol: 'PEPE' }, E / 20n)).ok, false); // third needs 0.1
  // third pays 0.1; anything above the fee is the first buy
  const third = await w.launch({ symbol: 'PEPE', seed: VAULT_KEY.pubSeed, root: VAULT_KEY.root }, E / 10n + E / 10n);
  assert.ok(third.ok);
  assert.ok((await w.bal(third.coin, third.vault)) > 0n);
  assert.deepEqual(await status('PEPE'), [3n, 0n, true]);
  assert.equal((await w.launch({ symbol: 'PEPE' }, E)).ok, false); // full
  // a different ticker is unaffected; messy tickers are refused
  assert.ok((await w.launch({ symbol: 'PEPE2' })).ok);
  assert.equal((await w.launch({ symbol: 'pepe' }, E)).ok, false); // lowercase is the same ticker: still full
  assert.ok((await w.launch({ symbol: 'moon' })).ok); // lowercase tickers are fine
  assert.equal((await w.launch({ symbol: 'MOON' })).ok, false); // and share MOON's quota
  for (const bad of ['PE PE', 'PEPE!', 'ΡΕΡΕ', '', 'ABCDEFGHIJK']) assert.equal((await w.launch({ symbol: bad }, E)).ok, false, bad);
});

test('tickers: a coin that stops trading frees its slot after 7 days; trading keeps it live', async () => {
  const w = await world();
  const a = await w.launch({ symbol: 'DOGE' });
  await w.launch({ symbol: 'DOGE' }, E / 20n);
  await w.launch({ symbol: 'DOGE' }, E / 10n);
  w.c.warp(6 * 86400);
  assert.equal((await w.launch({ symbol: 'DOGE' }, E)).ok, false); // day 6: all three still live
  await w.swap(a.key, true, -(10n ** 16n), 10n ** 16n); // only the first keeps trading (0.01 ETH, the minimum that counts)
  w.c.warp(2 * 86400);
  // day 8: the two quiet ones have dropped out; only the first counts, so the next repeat costs 0.05 again
  assert.equal((await w.launch({ symbol: 'DOGE' })).ok, false);
  assert.ok((await w.launch({ symbol: 'DOGE' }, E / 20n)).ok);
});

// ---------------- security review additions ----------------
test('security: a front-runner who launches your ticker first cannot make you pay a PvP fee you didn\'t agree to', async () => {
  const w = await world();
  // the creator expects a free launch (maxFee 0) and sends 0.5 ETH as a first buy
  assert.ok((await w.launch({ symbol: 'ALPHA' }, 0n, BOB)).ok); // the front-runner gets in first
  const t0 = await w.c.balance(w.fees);
  assert.equal((await w.launch({ symbol: 'ALPHA', maxFee: 0n }, E / 2n)).ok, false); // refused, nothing charged
  assert.equal(await w.c.balance(w.fees), t0);
  assert.ok((await w.launch({ symbol: 'ALPHA', maxFee: E / 20n }, E / 2n)).ok); // with consent it goes through
});

test('security: dust trades no longer keep a coin live for the ticker limit', async () => {
  const w = await world();
  const a = await w.launch({ symbol: 'SQUAT' });
  await w.launch({ symbol: 'SQUAT' }, E / 20n);
  const c3 = await w.launch({ symbol: 'SQUAT' }, E / 10n);
  for (let d = 0; d < 8; d++) { // the squatter pokes all three with tiny trades every day
    w.c.warp(86400);
    for (const L of [a, c3]) assert.ok((await w.swap(L.key, true, -(10n ** 15n), 10n ** 15n)).ok);
  }
  // day 8: tiny trades didn't count, so all three have gone quiet and the ticker is free again
  assert.ok((await w.launch({ symbol: 'SQUAT', maxFee: 0n })).ok);
});

test('security: names must be 1 to 32 characters', async () => {
  const w = await world();
  assert.equal((await w.launch({ name: '' })).ok, false);
  assert.equal((await w.launch({ name: 'x'.repeat(33) })).ok, false);
  assert.ok((await w.launch({ name: 'x'.repeat(32) })).ok);
});

test('metadata: ipfs links are stored on the coin; anything else is refused', async () => {
  const w = await world();
  const uri = 'ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
  const r = await w.launch({ uri });
  assert.ok(r.ok);
  const got = await w.c.send(at(r.coin), call('tokenURI()'));
  const len = Number(BigInt('0x' + got.ret.slice(64, 128)));
  assert.equal(Buffer.from(got.ret.slice(128, 128 + len * 2), 'hex').toString(), uri);
  assert.ok((await w.launch({})).ok); // no link is fine
  for (const bad of ['https://evil.example/x.json', 'ipfs://has space', 'ipfs://"><script>', 'ipfs://' + 'a'.repeat(130), 'ipfs://'])
    assert.equal((await w.launch({ uri: bad })).ok, false, bad);
});

// ---------------- flagship launch: airdrops at launch + a sell ladder that never buys back ----------------
import { encodeFunctionData, parseAbi } from 'viem';
const FLAG_ABI = parseAbi(['function launchFlagship((string name,string symbol,uint16 creatorBps,address creator,bytes32 handle,bytes32 vaultPubSeed,bytes32 vaultRoot,int24 startTick,uint256 maxLaunchFee,string uri) p,(address[] to,uint256[] amounts,uint256 ladderCoins,int24 ladderLower,int24 ladderUpper,uint256 ladderSteps,address ladderTo) plan) payable returns (address,address)']);
const Z32 = '0x' + '0'.repeat(64), VIT = '0x00000000000000000000000000000000000000f1';
const PCT = (p) => SUPPLY * BigInt(Math.round(p * 1e6)) / 100_000_000n;
function encFlag({ symbol = 'SLEEVE', to = [VIT, BOB, EVE], amounts = [PCT(2), PCT(1.929384), PCT(1.5)], ladderCoins = PCT(20), lower = 149200, upper = 177400, steps = 20, ladderTo = ATT, start = 196200 } = {}) {
  return encodeFunctionData({ abi: FLAG_ABI, functionName: 'launchFlagship', args: [
    { name: 'Sleeve', symbol, creatorBps: 200, creator: ME, handle: Z32, vaultPubSeed: Z32, vaultRoot: Z32, startTick: start, maxLaunchFee: 0n, uri: '' },
    { to, amounts, ladderCoins, ladderLower: lower, ladderUpper: upper, ladderSteps: BigInt(steps), ladderTo }] });
}
async function flagship(w, opts, from = ME) {
  const r = await w.c.send(w.pad, encFlag(opts), 0n, at(from));
  if (!r.ok) return { ok: false };
  const coin = '0x' + r.ret.slice(24, 64);
  return { ok: true, coin, gas: r.gas, key: { c0: 0, c1: coin, hook: w.addr } };
}
const owed = async (w, who) => big(await w.c.send(w.ladder, call('owed(address)', who)));
const soldOut = async (w, coin) => big(await w.c.send(w.ladder, call('next(address)', coin)));

test('flagship: only the flagship wallet, as often as it likes; standard launches stay airdrop-free', async () => {
  const w = await world();
  assert.equal((await flagship(w, {}, BOB)).ok, false, 'not the flagship wallet');
  const F = await flagship(w, {});
  assert.ok(F.ok);
  assert.ok((await flagship(w, { symbol: 'AGAIN' })).ok, 'the flagship wallet can use it again');
  assert.equal((await flagship(w, { symbol: 'NOPE' }, BOB)).ok, false, 'still nobody else');
  assert.ok((await w.launch({})).ok, 'standard launch still works');
  console.log(`    flagship launch gas: ${F.gas}`);
});

test('flagship: airdrops land exactly, the rest is pool + ladder, nothing minted', async () => {
  const w = await world();
  const F = await flagship(w, {});
  assert.equal(await w.bal(F.coin, VIT), PCT(2));
  assert.equal(await w.bal(F.coin, BOB), PCT(1.929384));
  assert.equal(await w.bal(F.coin, EVE), PCT(1.5));
  const inPm = await w.bal(F.coin, w.pm.toString()), dead = await w.bal(F.coin, DEAD);
  assert.equal(inPm + dead + PCT(2) + PCT(1.929384) + PCT(1.5), SUPPLY);
  assert.ok(dead < SUPPLY / 10n ** 9n, 'rounding dust only');
  assert.equal(big(await w.c.send(at(F.coin), call('totalSupply()'))), SUPPLY);
  assert.equal(await soldOut(w, F.coin), 0n);
});

test('flagship: caps and bad plans are refused', async () => {
  for (const bad of [
    { amounts: [PCT(30), PCT(10), PCT(1)] }, // 41% airdropped
    { ladderCoins: PCT(26) }, // ladder over 25%
    { upper: 196400 }, // ladder starts below the starting price
    { steps: 41 },
    { lower: 177400, upper: 177400 },
  ]) {
    const w = await world();
    assert.equal((await flagship(w, bad)).ok, false, JSON.stringify(bad, (k, v) => typeof v === 'bigint' ? String(v) : v));
  }
});

test('flagship: buying through the range sells out steps into ETH for the payee, and a dump never buys back', async () => {
  const w = await world();
  const F = await flagship(w, {});
  // small buys below the range: nothing sold
  assert.ok((await w.swap(F.key, true, -(E / 2n), E / 2n)).ok);
  assert.equal(await soldOut(w, F.coin), 0n);
  // a big buy runs through the first steps
  const b = await w.swap(F.key, true, -(8n * E), 8n * E);
  assert.ok(b.ok);
  const n1 = await soldOut(w, F.coin), o1 = await owed(w, ATT);
  assert.ok(n1 > 0n && o1 > 0n, `steps sold ${n1}, owed ${o1}`);
  console.log(`    8 ETH buy sold ${n1} of 20 steps for ${Number(o1) / 1e18} ETH, gas ${b.gas}`);
  // dump everything back: sold steps stay sold, the payee's ETH is untouched
  await w.c.send(at(F.coin), call('approve(address,uint256)', w.router.toString(), SUPPLY));
  const s = await w.swap(F.key, false, -(b.a1));
  assert.ok(s.ok);
  assert.equal(await soldOut(w, F.coin), n1);
  assert.equal(await owed(w, ATT), o1);
  // buy back up again: the same steps can't sell twice
  assert.ok((await w.swap(F.key, true, -(8n * E), 8n * E)).ok);
  assert.ok(await soldOut(w, F.coin) >= n1);
  // anyone can trigger the payout; it goes only to the payee
  const due = await owed(w, ATT), before = await w.c.balance(at(ATT));
  const r = await w.c.send(w.ladder, call('withdraw(address)', ATT), 0n, at(EVE));
  assert.ok(r.ok);
  assert.equal(await owed(w, ATT), 0n);
  assert.equal(await w.c.balance(at(ATT)) - before, due);
});

test('holders: a coin whose creator fee goes to holders buys itself back and burns it', async () => {
  const w = await world();
  const L = await w.launch({ symbol: 'HODL', bps: 200, creator: w.buyback.toString() });
  assert.ok(L.ok);
  for (let i = 0; i < 4; i++) assert.ok((await w.swap(L.key, true, -E, E)).ok);
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
  const potBefore = big(await w.c.send(w.buyback, call('pot(address)', L.coin)));
  assert.ok(potBefore > 0n, 'the holder share arrived');
  const deadBefore = await w.bal(L.coin, DEAD);
  assert.equal((await w.c.send(w.buyback, call('burn(address,uint256)', L.coin, 0), 0n, at(EVE))).ok, false, 'only the keeper, at first');
  const r = await w.c.send(w.buyback, call('burn(address,uint256)', L.coin, 0), 0n, at(KEEPER));
  assert.ok(r.ok);
  assert.equal(big(await w.c.send(w.buyback, call('pot(address)', L.coin))), 0n);
  assert.ok(await w.bal(L.coin, DEAD) > deadBefore, 'coins burned');
  assert.equal((await w.c.send(w.buyback, call('fund(address)', L.coin), E, at(EVE))).ok, false, 'only the fee contract funds it');
  // after 3 days with no burn, anyone may trigger one, so a pot can't get stuck if the keeper stops
  for (let i = 0; i < 4; i++) assert.ok((await w.swap(L.key, true, -E, E)).ok);
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
  assert.equal((await w.c.send(w.buyback, call('burn(address,uint256)', L.coin, 0), 0n, at(EVE))).ok, false);
  w.c.warp(3 * 86400 + 60);
  assert.ok((await w.c.send(w.buyback, call('burn(address,uint256)', L.coin, 0), 0n, at(EVE))).ok, 'open to anyone after 3 days');
  console.log(`    holder share ${Number(potBefore) / 1e18} ETH bought back and burned, gas ${r.gas}`);
});

test('early blocks: 25% on every trade for 2 blocks, stepping down to normal by block 5; the extra goes to Sleeve', async () => {
  const w = await world();
  const L = await w.launch({ symbol: 'EARLY', bps: 200, early: true });
  assert.ok(L.ok);
  const extra = async () => big(await w.c.send(w.pad, call('extraPending()')));
  // launch block: a 1 ETH buy pays 25%
  assert.ok((await w.swap(L.key, true, -E, E)).ok);
  assert.equal(await w.pending(L.coin), E * 330n / 10000n);
  assert.equal(await extra(), E * (2500n - 330n) / 10000n);
  // block 1: a sell pays 25% too
  w.c.mine(1);
  await w.c.send(at(L.coin), call('approve(address,uint256)', w.router.toString(), SUPPLY));
  const x1 = await extra();
  const s1 = await w.swap(L.key, false, -(10n ** 24n), 0n);
  assert.ok(s1.ok);
  assert.ok((await extra()) - x1 > s1.a0 / 4n, 'about 21.7% of the sale went to the extra');
  // block 2: the fee has started stepping down: 25% - (25% - 3.3%) / 4
  w.c.mine(1);
  const xa = await extra();
  assert.ok((await w.swap(L.key, true, -E, E)).ok);
  const b2 = 2500n - (2500n - 330n) * 1n / 4n;
  assert.equal(await extra() - xa, E * b2 / 10000n - E * 330n / 10000n);
  // block 5: buys and sells are normal
  w.c.mine(3);
  const x2 = await extra();
  assert.ok((await w.swap(L.key, true, -E, E)).ok);
  assert.ok((await w.swap(L.key, false, -(10n ** 24n), 0n)).ok);
  assert.equal(await extra(), x2);
  // distribute passes the extra to Sleeve as revenue (vault and research), not to the creator
  const tBefore = big(await w.c.send(w.fees, call('treasuryDue()')));
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
  assert.equal(await extra(), 0n);
  assert.ok(big(await w.c.send(w.fees, call('treasuryDue()'))) - tBefore > x2 * 8n / 10n);
});
