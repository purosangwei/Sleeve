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
let scanned = (NET.fromBlock || 0n) - 1n, snapshot = null, busy = false;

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
      const [launched, fee] = await Promise.all([logs(EV_LAUNCH, from, head), logs(EV_FEE, from > dayAgo ? from : dayAgo, head)]);
      const times = new Map();
      for (const l of launched) if (!times.has(l.blockNumber)) times.set(l.blockNumber, hist.getBlock({ blockNumber: l.blockNumber }).then((b) => Number(b.timestamp)));
      for (const l of launched) { const c = l.args.coin; const prev = coins.get(c) || {}; coins.set(c, { ...prev, coin: c, ts: await times.get(l.blockNumber) }); }
      for (const l of fee) fees.push({ coin: l.args.coin, amount: l.args.amount, block: l.blockNumber });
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
      vol: String(c.bps ? (vol[c.coin] || 0n) * 10000n / c.bps : 0n), ts: c.ts || 0, live: c.day >= today - 7,
    }));
    snapshot = JSON.stringify({ at: Math.floor(Date.now() / 1000), head: String(head), coins: list });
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
