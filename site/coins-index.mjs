// Built into coins-index.bundle.mjs (the server installs no packages):
//   esbuild coins-index.mjs --bundle --platform=node --format=esm --target=node20 --minify --legal-comments=none --outfile=coins-index.bundle.mjs
// Coin index: keeps the launchpad's coin list, market caps, 24h volume and launch times in memory, refreshed every
// 20 seconds, so the site can draw Explore and Trending from one quick request instead of hundreds of RPC calls.
// Read-only: no keys, nothing signed. History comes from a node that keeps it; the rest from the main RPC.
import { createPublicClient, http, fallback, parseAbi, parseAbiItem, encodeAbiParameters, keccak256 } from 'viem';
import { mainnet } from 'viem/chains';
import { NETS } from './src/config.js';

const NET = NETS.mainnet;
const live = createPublicClient({ chain: mainnet, transport: http(NET.rpc), batch: { multicall: true } });
const hist = createPublicClient({ chain: mainnet, transport: fallback([http(NET.logsRpc), http(NET.rpc)]) });
const ZERO = '0x0000000000000000000000000000000000000000';
const LP = parseAbi(['function coinCount() view returns (uint256)', 'function coins(uint256) view returns (address)', 'function lastTradeDay(address) view returns (uint32)', 'function fees() view returns (address)']);
const ERC20 = parseAbi(['function tokenURI() view returns (string)', 'function name() view returns (string)', 'function symbol() view returns (string)', 'function totalSupply() view returns (uint256)']);
const SV = parseAbi(['function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)']);
const FEES = parseAbi(['function feeBps(address) view returns (uint256)']);
const EV_LAUNCH = parseAbiItem('event Launched(address indexed coin, address indexed by, address vault, uint256 devBuy, uint256 tokensOut)');
const EV_FEE = parseAbiItem('event Fee(address indexed coin, uint256 amount)');
const KEY_T = { type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] };
const poolId = (coin) => keccak256(encodeAbiParameters([KEY_T], [{ currency0: ZERO, currency1: coin, fee: 0, tickSpacing: 200, hooks: NET.launchpad }]));

const coins = new Map();          // address -> { coin, n, name, symbol, uri, supply, bps, ts }
const fees = [];                  // { coin, amount, block } for the last day
const feesAll = {};               // coin -> every fee it has ever paid (for all-time volume)
const HANDLES = parseAbi(['function owedToHandle(bytes32) view returns (uint256)', 'function owedToWallet(address) view returns (uint256)']);
let scanned = (NET.fromBlock || 0n) - 1n, snapshot = null, busy = false;

// ---------- per-coin trades and holders (for coin pages) ----------
// Each coin's swaps (from the pool manager) and token transfers since launch, kept in memory and topped up every pass,
// so a coin page needs one request instead of scanning history from the browser.
const PM = '0x000000000004444c5dc75cB358380D2e3dE08A90';
const EV_SWAP = parseAbiItem('event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)');
const EV_XFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const books = new Map();          // coin -> { from, trades: [], bal: Map, json }
const blockTs = new Map(), txFrom = new Map();
const lc = (a) => a.toLowerCase();

async function rangeLogs(args, from, to) {
  const out = [];
  for (let lo = from; lo <= to; lo += 9000n) {
    const hi = lo + 8999n < to ? lo + 8999n : to;
    let got; for (let i = 0; i < 3 && !got; i++) got = await hist.getLogs({ ...args, fromBlock: lo, toBlock: hi }).catch(() => null);
    if (!got) throw new Error('logs unavailable');
    out.push(...got);
  }
  return out;
}
async function tsOf(b) {
  if (!blockTs.has(b)) blockTs.set(b, hist.getBlock({ blockNumber: b }).then((x) => Number(x.timestamp)).catch(() => { blockTs.delete(b); return 0; }));
  return blockTs.get(b);
}
async function fromOf(tx) {
  if (!txFrom.has(tx)) txFrom.set(tx, hist.getTransaction({ hash: tx }).then((x) => x.from).catch(() => { txFrom.delete(tx); return null; }));
  return txFrom.get(tx);
}
// Shielded: the share of a coin held in wallets (not the pool or Sleeve's contracts) whose owner has registered a backup key.
const REG = parseAbi(['function isRegistered(address) view returns (bool)']);
const regCache = new Map();       // address -> { t, v }
const NOT_WALLETS = new Set([PM, NET.launchpad, NET.ladder, NET.fees, NET.buyback, NET.alarm, '0x000000000000000000000000000000000000dEaD'].filter(Boolean).map(lc));
async function isReg(a) {
  const h = regCache.get(a); if (h && Date.now() - h.t < 300e3) return h.v;
  const v = NET.registry ? await live.readContract({ address: NET.registry, abi: REG, functionName: 'isRegistered', args: [a] }).catch(() => h?.v ?? false) : false;
  regCache.set(a, { t: Date.now(), v }); return v;
}
async function shieldedOf(bal) {
  let held = 0n, safe = 0n;
  const ws = [...bal].filter(([a, v]) => v > 0n && a !== ZERO && !NOT_WALLETS.has(a));
  const regs = await Promise.all(ws.map(([a]) => isReg(a)));
  ws.forEach(([, v], i) => { held += v; if (regs[i]) safe += v; });
  return held ? Number(safe * 1000n / held) / 10 : 0;
}
function lastBuyOf(coin) { const t = books.get(coin)?.trades; if (!t) return null; for (let i = t.length - 1; i >= 0; i--) if (t[i].buy) return { eth: String(t[i].eth), coins: String(t[i].coins), ts: t[i].ts || 0 }; return null; }
async function indexCoin(c, head) {
  if (!c.block) return;
  let b = books.get(c.coin);
  if (!b) { b = { from: c.block, trades: [], bal: new Map(), json: null }; books.set(c.coin, b); }
  if (b.from > head && b.json) return;
  const [swaps, xfers] = await Promise.all([
    rangeLogs({ address: PM, event: EV_SWAP, args: { id: poolId(c.coin) } }, b.from, head),
    rangeLogs({ address: c.coin, event: EV_XFER }, b.from, head),
  ]);
  const fresh = [];
  for (const l of swaps) {
    const a0 = l.args.amount0, a1 = l.args.amount1, buy = a0 < 0n;
    fresh.push({ buy, eth: String(buy ? -a0 : a0), coins: String(buy ? a1 : -a1), sqrtP: String(l.args.sqrtPriceX96), block: String(l.blockNumber), tx: l.transactionHash, idx: l.logIndex, _b: l.blockNumber });
  }
  for (let i = 0; i < fresh.length; i += 16) {
    await Promise.all(fresh.slice(i, i + 16).map(async (t) => { t.ts = await tsOf(t._b); t.who = await fromOf(t.tx); delete t._b; }));
  }
  b.trades.push(...fresh);
  for (const l of xfers) {
    const f = lc(l.args.from), t = lc(l.args.to), v = l.args.value;
    if (f !== ZERO) b.bal.set(f, (b.bal.get(f) || 0n) - v);
    b.bal.set(t, (b.bal.get(t) || 0n) + v);
  }
  b.from = head + 1n;
  const holders = [...b.bal].filter(([a, v]) => v > 0n && a !== ZERO).sort((x, y) => (y[1] > x[1] ? 1 : -1)).map(([a, v]) => [a, String(v)]);
  b.shielded = await shieldedOf(b.bal).catch(() => b.shielded ?? null);
  b.json = JSON.stringify({ head: String(head), trades: b.trades, holders, shielded: b.shielded });
}
export function coinRoute(req, res, addr) {
  const b = books.get([...coins.keys()].find((k) => lc(k) === lc(addr)) || '');
  if (!b || !b.json) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not indexed yet"}'); return; }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=5' }); res.end(b.json);
}

async function logs(event, from, to) {
  const out = [];
  for (let lo = from; lo <= to; lo += 9000n) {
    const hi = lo + 8999n < to ? lo + 8999n : to;
    let got; for (let i = 0; i < 3 && !got; i++) got = await hist.getLogs({ address: NET.launchpad, event, fromBlock: lo, toBlock: hi }).catch(() => null);
    if (!got) throw new Error('logs unavailable');
    out.push(...got);
  }
  return out;
}

async function refresh() {
  if (busy) return; busy = true;
  try {
    const head = await live.getBlockNumber();
    const from = scanned + 1n, dayAgo = head - 7200n;
    if (from <= head) {
      const [launched, fee] = await Promise.all([logs(EV_LAUNCH, from, head), logs(EV_FEE, from, head)]);
      const times = new Map();
      for (const l of launched) if (!times.has(l.blockNumber)) times.set(l.blockNumber, hist.getBlock({ blockNumber: l.blockNumber }).then((b) => Number(b.timestamp)));
      for (const l of launched) { const c = l.args.coin; const prev = coins.get(c) || {}; coins.set(c, { ...prev, coin: c, ts: await times.get(l.blockNumber), block: l.blockNumber }); }
      for (const l of fee) { feesAll[l.args.coin] = (feesAll[l.args.coin] || 0n) + l.args.amount; if (l.blockNumber >= dayAgo) fees.push({ coin: l.args.coin, amount: l.args.amount, block: l.blockNumber }); }
      scanned = head;
    }
    while (fees.length && fees[0].block < dayAgo) fees.shift();
    // every coin the launchpad lists (also catches any launch the logs missed)
    const count = Number(await live.readContract({ address: NET.launchpad, abi: LP, functionName: 'coinCount' }));
    const addrs = await Promise.all(Array.from({ length: count }, (_, i) => live.readContract({ address: NET.launchpad, abi: LP, functionName: 'coins', args: [BigInt(i)] })));
    const feesAddr = await live.readContract({ address: NET.launchpad, abi: LP, functionName: 'fees' }).catch(() => null);
    await Promise.all(addrs.map(async (a, n) => {
      const c = coins.get(a) || { coin: a };
      if (!c.name) {
        [c.name, c.symbol, c.supply] = await Promise.all(['name', 'symbol', 'totalSupply'].map((f) => live.readContract({ address: a, abi: ERC20, functionName: f })));
        c.uri = await live.readContract({ address: a, abi: ERC20, functionName: 'tokenURI' }).catch(() => '');
        c.bps = feesAddr ? await live.readContract({ address: feesAddr, abi: FEES, functionName: 'feeBps', args: [a] }).catch(() => 0n) : 0n;
      }
      const [[sqrtP], day] = await Promise.all([
        live.readContract({ address: NET.stateView, abi: SV, functionName: 'getSlot0', args: [poolId(a)] }),
        live.readContract({ address: NET.launchpad, abi: LP, functionName: 'lastTradeDay', args: [a] }),
      ]);
      c.n = n; c.sqrtP = sqrtP; c.day = Number(day);
      coins.set(a, c);
    }));
    const today = Math.floor(Date.now() / 86400000), vol = {};
    for (const f of fees) vol[f.coin] = (vol[f.coin] || 0n) + f.amount;
    const list = [...coins.values()].filter((c) => c.name).map((c) => ({
      coin: c.coin, n: c.n, name: c.name, symbol: c.symbol, uri: c.uri, supply: String(c.supply), sqrtP: String(c.sqrtP || 0n),
      vol: String(c.bps ? (vol[c.coin] || 0n) * 10000n / c.bps : 0n), allVol: String(c.bps ? (feesAll[c.coin] || 0n) * 10000n / c.bps : 0n), ts: c.ts || 0, live: c.day >= today - 7, shielded: books.get(c.coin)?.shielded ?? null, lastBuy: lastBuyOf(c.coin),
    }));
    // platform totals for the counters: all-time volume, fees set aside for research, the Q-day pot
    const allVol = list.reduce((a, c) => a + BigInt(c.allVol), 0n), allFees = Object.values(feesAll).reduce((a, b) => a + b, 0n);
    let research = 0n; try { for (const h of ['0x' + keccak256(new TextEncoder().encode('ethereumfdn')).slice(2), '0x' + keccak256(new TextEncoder().encode('projecteleven')).slice(2)]) research += await live.readContract({ address: feesAddr, abi: HANDLES, functionName: 'owedToHandle', args: [h] }); } catch {}
    const alarm = NET.alarm ? await live.getBalance({ address: NET.alarm }).catch(() => 0n) : 0n;
    const stats = { allVol: String(allVol), allFees: String(allFees), research: String(research), alarm: String(alarm), coins: list.length };
    snapshot = JSON.stringify({ at: Math.floor(Date.now() / 1000), head: String(head), stats, coins: list });
    for (const c of coins.values()) { try { await indexCoin(c, head); } catch (e) { console.error('coin book', c.symbol, e.shortMessage || e.message); } }
  } catch (e) { console.error('coins index:', e.shortMessage || e.message); }
  finally { busy = false; }
}

export function startCoinIndex() {
  if (!NET.launchpad) return;
  refresh(); setInterval(refresh, 20000);
}
export function coinsRoute(req, res) {
  if (!snapshot) { res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '3' }); res.end('{"error":"warming up"}'); return; }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=10' }); res.end(snapshot);
}
