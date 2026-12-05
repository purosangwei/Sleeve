import test from 'node:test';
import assert from 'node:assert/strict';
import { hexToBytes, createAddressFromString } from '@ethereumjs/util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeFunctionData, parseAbi } from 'viem';
import { newChain, call, hex, bytecode, poolManagerBytecode, runtimeSize, selector, CALLER } from './harness.js';

const canaryPriv = new Uint8Array(32).fill(7);
const canaryAddr = '0x' + hex(keccak_256(secp256k1.getPublicKey(canaryPriv, false).slice(1))).slice(24);
const ME = CALLER.toString();
const BOB = '0x00000000000000000000000000000000000000b0';
const EVE = '0x00000000000000000000000000000000000000ee';
const KEEPER = '0x00000000000000000000000000000000000000cc';
const ATT = '0x00000000000000000000000000000000000000a7';
const TREAS = '0x0000000000000000000000000000000000007e45';
const DEAD = '0x000000000000000000000000000000000000dead';
const E = 10n ** 18n;
const at = (a) => createAddressFromString(a);
const big = (r) => BigInt('0x' + (r.ret || '0'));
const U = 1n << 256n;
const word = (v) => ((BigInt(v) % U + U) % U).toString(16).padStart(64, '0');
const handle = (h) => '0x' + hex(keccak_256(new TextEncoder().encode(h)));
const EF = handle('ethereumfdn'), P11 = handle('projecteleven');
const signed = (w) => { let v = BigInt('0x' + w); if (v >> 255n) v -= U; return v; };
const TICK = -172200n; // about $5k starting market cap with the stock at $150
const MIN_T = -180000n, MAX_T = -160000n;

const LAUNCH = parseAbi(['function launch((string name,string symbol,address stock,uint16 creatorBps,address creator,bytes32 handle,bytes32 vaultPubSeed,bytes32 vaultRoot,int24 startTick,uint256 devBuy,uint256 maxLaunchFee,string uri) p) payable returns (address coin,address vault)']);
let n = 0;
const enc = (o) => encodeFunctionData({ abi: LAUNCH, functionName: 'launch', args: [{
  name: 'Stock coin', symbol: o.symbol || 'STK' + (n++), stock: o.stock, creatorBps: o.bps ?? 100, creator: o.creator ?? ME,
  handle: o.handle || '0x' + '00'.repeat(32), vaultPubSeed: '0x' + '00'.repeat(32), vaultRoot: '0x' + '00'.repeat(32),
  startTick: Number(o.tick ?? TICK), devBuy: o.devBuy ?? 0n, maxLaunchFee: E, uri: '' }] });

async function world() {
  const c = await newChain();
  const owner = await c.deploy('test/Mocks.sol', 'OwnerProxy');
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  const alarm = await c.deploy('test/Mocks.sol', 'QAlarmTest', [canaryAddr, owner.toString(), meter.toString()]);
  const reg = await c.deploy('KeyRegistry.sol', 'KeyRegistry', [alarm.toString()]);
  const pm = (await c.send(undefined, '0x' + poolManagerBytecode() + word(ME))).address;
  const buyback = await c.deploy('SleeveBuyback.sol', 'SleeveBuyback', [pm.toString(), KEEPER]);
  const fees = await c.deploy('SleeveFees.sol', 'SleeveFees', [reg.toString(), meter.toString(), alarm.toString(), TREAS, ATT, EF, P11, buyback.toString()]);
  await c.send(meter, call('setRecorder(address)', fees.toString()));
  const sfees = await c.deploy('SleeveStockFees.sol', 'SleeveStockFees', [reg.toString(), meter.toString(), fees.toString(), TREAS, EF, P11]);
  const vaults = await c.deploy('SleeveVaultFactory.sol', 'SleeveVaultFactory');

  const d2 = await c.deploy('test/V4Mocks.sol', 'Create2Deployer');
  const init = bytecode('SleeveStockLaunchpad.sol', 'SleeveStockLaunchpad') + [pm.toString(), sfees.toString(), fees.toString(), reg.toString(), vaults.toString(), ME].map(word).join('');
  const initHash = keccak_256(hexToBytes('0x' + init));
  const pre = hexToBytes('0xff' + d2.toString().slice(2));
  let salt = 0n, addr;
  for (;; salt++) {
    const h = keccak_256(new Uint8Array([...pre, ...hexToBytes('0x' + word(salt)), ...initHash]));
    if (((h[30] << 8) | h[31]) % 16384 === 0x20cc) { addr = '0x' + hex(h.slice(12)); break; }
  }
  const len = init.length / 2;
  const dr = await c.send(d2, '0x' + selector('deploy(bytes32,bytes)') + word(salt) + word(0x40) + word(len) + init.padEnd(Math.ceil(len / 32) * 64, '0'));
  assert.ok(dr.ok, 'stock launchpad deploy');
  const pad = at(addr);
  const asDeployer = (data) => c.send(pad, data);
  assert.ok((await c.send(sfees, call('addLauncher(address)', addr))).ok);
  assert.ok((await c.send(fees, call('addLauncher(address)', addr))).ok);

  const stock = await c.deploy('test/Mocks.sol', 'MockStock');
  await c.send(stock, call('mint(address,uint256)', ME, 10n ** 30n));
  const router = await c.deploy('test/V4Mocks.sol', 'TokenRouter', [pm.toString()]);
  await c.send(stock, call('approve(address,uint256)', router.toString(), U - 1n));
  await c.send(stock, call('approve(address,uint256)', addr, U - 1n));

  const launch = async (o = {}, value = 0n, from = ME) => {
    const r = await c.send(pad, enc({ stock: stock.toString(), ...o }), value, at(from));
    if (!r.ok) return { ok: false };
    const coin = '0x' + r.ret.slice(24, 64);
    const k = await c.send(pad, call('poolKey(address)', coin));
    const c0 = '0x' + k.ret.slice(24, 64), c1 = '0x' + k.ret.slice(88, 128);
    const stockIs0 = c0.toLowerCase() === stock.toString().toLowerCase();
    if (!o.early) c.mine(5);
    await c.send(at(coin), call('approve(address,uint256)', router.toString(), U - 1n));
    return { ok: true, coin, stockIs0, key: [c0, c1, 0, 200, addr] };
  };
  const swap = async (L, buy, amount) => {
    const zf1 = buy === L.stockIs0;
    const r = await c.send(router, '0x' + selector('swap((address,address,uint24,int24,address),bool,int256)') + L.key.map(word).join('') + word(zf1 ? 1 : 0) + word(amount));
    if (!r.ok) return { ok: false };
    const a0 = signed(r.ret.slice(0, 64)), a1 = signed(r.ret.slice(64, 128));
    return { ok: true, stockDelta: L.stockIs0 ? a0 : a1, coinDelta: L.stockIs0 ? a1 : a0 };
  };
  const bal = async (tok, a) => big(await c.send(at(tok.toString()), call('balanceOf(address)', a)));
  const view = async (to, sig, ...args) => big(await c.send(to, call(sig, ...args)));
  return { c, pm, fees, sfees, pad, addr, stock, router, launch, swap, bal, view, asDeployer, d2, meter };
}

const setStockData = (stock, paused, min, max, liveMin) =>
  '0x' + selector('setStock(address,bool,int24,int24,uint256)') + [stock, paused ? 1 : 0, min, max, liveMin].map(word).join('');
const listStock = async (w, paused = false, min = MIN_T, max = MAX_T) =>
  w.asDeployer(setStockData(w.stock.toString(), paused, min, max, E / 100n));

test('stock: fits under the contract size limit', () => {
  const size = runtimeSize('SleeveStockLaunchpad.sol', 'SleeveStockLaunchpad');
  console.log(`    stock launchpad size: ${size} bytes of 24576`);
  assert.ok(size <= 24576);
});

test('stock: launches on either side of the stock, trades both ways, and takes the fee in the stock', async () => {
  const w = await world();
  assert.ok((await listStock(w)).ok);
  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    const L = await w.launch({ bps: 200, devBuy: E });
    assert.ok(L.ok, 'launch');
    seen.add(L.stockIs0);
    const p0 = await w.view(w.pad, 'pending(address)', L.coin);
    assert.equal(p0, E * 300n / 10000n, 'first buy pays the normal 3%');
    assert.ok(await w.bal(L.coin, ME) > 0n, 'creator got coins');
    const b = await w.swap(L, true, -10n * E); // buy with 10 stock
    assert.ok(b.ok);
    assert.ok(b.coinDelta > 0n);
    assert.equal(await w.view(w.pad, 'pending(address)', L.coin), p0 + 10n * E * 300n / 10000n);
    const s = await w.swap(L, false, -(b.coinDelta / 2n)); // sell half back
    assert.ok(s.ok);
    assert.ok(s.stockDelta > 0n);
    // with 200 pool coins at most this coin's coins are all in the pool or with the creator / buyer
    assert.equal(await w.bal(L.coin, w.pad.toString()), 0n);
  }
  assert.equal(seen.size, 2, 'tested with the stock as both currency0 and currency1');
});

test('stock: 25% on every trade for 2 blocks, stepping down to normal by block 5', async () => {
  const w = await world();
  await listStock(w);
  const L = await w.launch({ bps: 100, early: true });
  const extra = () => w.view(w.pad, 'extraPending(address)', w.stock.toString());
  assert.ok((await w.swap(L, true, -E)).ok);
  assert.equal(await extra(), E * (2500n - 200n) / 10000n);
  w.c.mine(1);
  const x1 = await extra();
  const got = (await w.swap(L, true, -E)).coinDelta;
  const s = await w.swap(L, false, -(got / 2n));
  assert.ok(s.ok);
  assert.ok((await extra()) > x1 + E * 2000n / 10000n, 'block 1 buy and sell both paid 25%');
  w.c.mine(1);
  const xa = await extra();
  assert.ok((await w.swap(L, true, -E)).ok);
  assert.equal(await extra() - xa, E * (2500n - (2500n - 200n) / 4n) / 10000n - E * 200n / 10000n, 'block 2: stepping down');
  w.c.mine(3);
  const x2 = await extra();
  assert.ok((await w.swap(L, true, -E)).ok);
  assert.ok((await w.swap(L, false, -(got / 4n))).ok);
  assert.equal(await extra(), x2, 'block 5: normal again');
  // the extra goes to Sleeve (vault and research), not the creator
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
  const due = await w.view(w.sfees, 'treasuryDue(address)', w.stock.toString());
  assert.ok(due > x2 * 85n / 100n);
});

test('stock: fees split in the stock, the launcher keeps 5%, and wallets withdraw', async () => {
  const w = await world();
  await listStock(w);
  const L = await w.launch({ bps: 200, creator: BOB }); // ME launches, fees to BOB
  assert.ok((await w.swap(L, true, -100n * E)).ok);
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
  const S = w.stock.toString();
  const total = 100n * E * 300n / 10000n; // 3 stock
  const creator = total * 200n / 300n;
  assert.equal(await w.view(w.sfees, 'owedToWallet(address,address)', S, ME), creator * 5n / 100n);
  assert.equal(await w.view(w.sfees, 'owedToWallet(address,address)', S, BOB), creator - creator * 5n / 100n);
  const platform = total - creator;
  assert.equal(await w.view(w.sfees, 'treasuryDue(address)', S), platform - platform / 10n);
  assert.equal(await w.view(w.sfees, 'owedToHandle(address,bytes32)', S, EF), platform / 10n / 2n);
  const before = await w.bal(S, BOB);
  assert.ok((await w.c.send(w.sfees, call('withdraw(address,address)', S, BOB), 0n, at(BOB))).ok);
  assert.equal(await w.bal(S, BOB) - before, creator - creator * 5n / 100n);
  assert.ok((await w.c.send(w.sfees, call('flush(address)', S))).ok);
  assert.equal(await w.bal(S, TREAS), platform - platform / 10n);
});

test('stock: "holders" buys the coin back and burns it', async () => {
  const w = await world();
  await listStock(w);
  const L = await w.launch({ bps: 200, creator: w.sfees.toString() });
  assert.ok(L.ok);
  for (let i = 0; i < 3; i++) assert.ok((await w.swap(L, true, -20n * E)).ok);
  assert.ok((await w.c.send(w.pad, call('distribute(address)', L.coin))).ok);
  const pot = await w.view(w.sfees, 'pot(address)', L.coin);
  assert.ok(pot > 0n);
  const dead0 = await w.bal(L.coin, DEAD);
  assert.ok((await w.c.send(w.sfees, call('burn(address,uint256)', L.coin, 0), 0n, at(EVE))).ok, 'anyone can trigger it');
  assert.ok(await w.bal(L.coin, DEAD) > dead0);
  assert.equal(await w.view(w.sfees, 'pot(address)', L.coin), 0n);
});

test('stock: only listed, unpaused stocks within range; the list can be given up for good', async () => {
  const w = await world();
  assert.equal((await w.launch({})).ok, false, 'not listed yet');
  assert.equal((await w.c.send(w.pad, setStockData(w.stock.toString(), false, MIN_T, MAX_T, 0), 0n, at(EVE))).ok, false);
  await listStock(w);
  assert.equal((await w.launch({ tick: MIN_T - 200n })).ok, false, 'below the range');
  assert.equal((await w.launch({ tick: -172100n })).ok, false, 'off the tick spacing');
  assert.ok((await w.launch({ tick: MAX_T })).ok);
  await listStock(w, true);
  assert.equal((await w.launch({})).ok, false, 'paused');
  await listStock(w, false);
  assert.ok((await w.asDeployer(call('renounce()'))).ok);
  assert.equal((await listStock(w, true)).ok, false, 'nobody can change it after renounce');
});

test('stock: if the issuer blocks transfers, trades stop but nothing else breaks', async () => {
  const w = await world();
  await listStock(w);
  const L = await w.launch({});
  assert.ok((await w.swap(L, true, -E)).ok);
  await w.c.send(w.stock, call('setBlocked(bool)', 1));
  assert.equal((await w.swap(L, true, -E)).ok, false);
  await w.c.send(w.stock, call('setBlocked(bool)', 0));
  assert.ok((await w.swap(L, true, -E)).ok, 'trading resumes when the issuer allows it');
});
