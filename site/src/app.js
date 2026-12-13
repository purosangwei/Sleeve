import { createPublicClient, createWalletClient, custom, http, fallback, parseAbi, parseEther, formatEther, formatUnits,
  encodeAbiParameters, keccak256, concat, toHex, decodeEventLog, maxUint160, isAddress, getAddress } from 'viem';
import { NETS, PERMIT2, START_TICKS, GATEWAY } from './config.js';
import { createChart, CandlestickSeries, HistogramSeries, CrosshairMode } from 'lightweight-charts';

// ---------- network ----------
const want = new URLSearchParams(location.search).get('net');
const NET_KEY = want && NETS[want]?.launchpad ? want : NETS.mainnet.launchpad ? 'mainnet' : 'sepolia';
const NET = NETS[NET_KEY];
const chain = { id: NET.id, name: NET.name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [NET.rpc] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } };
const pub = createPublicClient({ chain, transport: http(NET.rpc), batch: { multicall: true } });
// History (event logs, old transactions) comes from a node that keeps it; everything else from the main RPC.
if (NET.logsRpc) {
  const hist = createPublicClient({ chain, transport: fallback([http(NET.logsRpc), http(NET.rpc)]) });
  pub.getLogs = (a) => hist.getLogs(a);
  pub.getTransaction = (a) => hist.getTransaction(a);
}
const ZERO = '0x0000000000000000000000000000000000000000', Z32 = '0x' + '0'.repeat(64);

const LP = parseAbi([
  'function coinCount() view returns (uint256)',
  'function coins(uint256) view returns (address)',
  'function lastTradeDay(address) view returns (uint32)',
  'function tickerStatus(string) view returns (uint256 live, uint256 fee, bool full)',
  'function launch((string name,string symbol,uint16 creatorBps,address creator,bytes32 handle,bytes32 vaultPubSeed,bytes32 vaultRoot,int24 startTick,uint256 maxLaunchFee,string uri)) payable returns (address coin, address vault)',
  'event Launched(address indexed coin, address indexed by, address vault, uint256 devBuy, uint256 tokensOut)',
  'event Fee(address indexed coin, uint256 amount)',
]);
const ERC20 = parseAbi(['function tokenURI() view returns (string)', 'function name() view returns (string)', 'function symbol() view returns (string)', 'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const SV = parseAbi(['function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)']);
const QT = parseAbi(['function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns (uint256 amountOut, uint256 gasEstimate)']);
const P2 = parseAbi(['function approve(address,address,uint160,uint48)', 'function allowance(address,address,address) view returns (uint160,uint48,uint48)']);
const UR = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const FEES = parseAbi(['function feeBps(address) view returns (uint256)']);
const BB = parseAbi(['function pot(address) view returns (uint256)', 'function burned(address) view returns (uint256)', 'function lastBurn(address) view returns (uint256)', 'function burn(address,uint256) returns (uint256)']);

const keyOf = (coin) => ({ currency0: ZERO, currency1: coin, fee: 0, tickSpacing: 200, hooks: NET.launchpad });
const KEY_T = { type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] };
const poolId = (coin) => keccak256(encodeAbiParameters([KEY_T], [keyOf(coin)]));
const mcWei = (supply, sqrtP) => (sqrtP ? supply * (1n << 192n) / (sqrtP * sqrtP) : 0n);

// ETH price in dollars, from Chainlink's ETH/USD feed on mainnet (also used on the Sepolia test site)
let ethUsd = 0;
const ethUsdP = createPublicClient({ chain: { id: 1, name: 'Ethereum', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [NETS.mainnet.rpc] } } }, transport: http(NETS.mainnet.rpc) })
  .readContract({ address: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', abi: parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']), functionName: 'latestRoundData' })
  .then((r) => (ethUsd = Number(r[1]) / 1e8)).catch(() => 0);
// market cap in dollars ($3.2k, $1.25M); falls back to ETH if the price can't be read
function mcap(wei) {
  const e = Number(formatEther(wei)); if (!ethUsd) return eth(wei, 2) + ' ETH';
  const d = e * ethUsd;
  return '$' + (d >= 1e9 ? (d / 1e9).toFixed(2) + 'B' : d >= 1e6 ? (d / 1e6).toFixed(2) + 'M' : d >= 1e3 ? (d / 1e3).toFixed(1) + 'k' : d.toFixed(0));
}

// ---------- small helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (a) => a.slice(0, 6) + '…' + a.slice(-4);
function eth(wei, dp = 3) { const n = Number(formatEther(wei)); return n === 0 ? '0' : n < 10 ** -dp ? '<' + 10 ** -dp : n.toLocaleString('en-GB', { maximumFractionDigits: dp }); }
function big(n) { return n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : n.toLocaleString('en-GB', { maximumFractionDigits: 2 }); }
const coinsOf = (wei) => Number(formatUnits(wei, 18));
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
function glowCells(root) {
  root.querySelectorAll('.gf').forEach((c) => c.addEventListener('pointermove', (e) => {
    const r = c.getBoundingClientRect(); c.style.setProperty('--mx', e.clientX - r.left + 'px'); c.style.setProperty('--my', e.clientY - r.top + 'px');
  }));
}
function pulse(el) { const box = el.closest('.gf'); if (!box || reduced) return; box.classList.remove('pulse'); void box.offsetWidth; box.classList.add('pulse'); }
function setOut(el, text) { if (el && el.textContent !== text) { el.textContent = text; pulse(el); } }
function toggles(root) {
  root.querySelectorAll('.tg').forEach((g) => g.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    g.querySelectorAll('button').forEach((o) => o.setAttribute('aria-pressed', o === b ? 'true' : 'false'));
    g.dispatchEvent(new CustomEvent('pick', { detail: b.dataset.v }));
  })));
}
const picked = (g) => g.querySelector('[aria-pressed="true"]').dataset.v;
function errText(e) { const m = e?.shortMessage || e?.message || String(e); return /reject|denied|cancel/i.test(m) ? 'Cancelled in your wallet.' : m.split('\n')[0].slice(0, 160); }

// ---------- wallet ----------
const providers = new Map();
window.addEventListener('eip6963:announceProvider', (e) => providers.set(e.detail.info.rdns || e.detail.info.name, e.detail));
window.dispatchEvent(new Event('eip6963:requestProvider'));
let wallet = null, me = null, curProv = null;
async function connect() {
  if (me) return me;
  const list = [...providers.values()];
  let prov = list[0]?.provider || window.ethereum;
  if (list.length > 1) prov = await chooseWallet(list);
  if (!prov) throw new Error('No wallet found. Install one such as Rabby or MetaMask.');
  const [addr] = await prov.request({ method: 'eth_requestAccounts' });
  const cid = parseInt(await prov.request({ method: 'eth_chainId' }), 16);
  if (cid !== NET.id) {
    try { await prov.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + NET.id.toString(16) }] }); }
    catch { throw new Error(`Switch your wallet to ${NET.name}.`); }
  }
  curProv = prov;
  wallet = createWalletClient({ chain, transport: custom(prov), account: getAddress(addr) });
  me = getAddress(addr);
  prov.on?.('accountsChanged', () => me && location.reload());
  prov.on?.('chainChanged', () => location.reload());
  paintWallet();
  showFlagshipLink();
  return me;
}
function chooseWallet(list) {
  return new Promise((res) => {
    const d = document.createElement('div'); d.className = 'menu'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Choose a wallet');
    d.innerHTML = list.map((p, i) => `<button type="button" data-i="${i}">${p.info.icon?.startsWith('data:image/') ? `<img src="${esc(p.info.icon)}" alt="" width="20" height="20">` : ''}${esc(p.info.name)}</button>`).join('');
    d.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; d.remove(); res(list[+b.dataset.i].provider); });
    $('#wallet').after(d); d.querySelector('button')?.focus();
  });
}
async function disconnect() {
  // Ask the wallet to drop this site's permission where it can (MetaMask, Rabby); either way the page forgets it.
  try { await curProv?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }); } catch {}
  wallet = null; me = null; curProv = null;
  $('#flagLink')?.remove();
  paintWallet();
  if (/^#\/(fees|flagship)/.test(location.hash)) route();
}
function walletMenu() {
  if ($('#wmenu')) return $('#wmenu').remove();
  const d = document.createElement('div'); d.className = 'menu'; d.id = 'wmenu'; d.setAttribute('role', 'menu');
  d.innerHTML = '<button type="button" role="menuitem" data-a="copy">Copy address</button><button type="button" role="menuitem" data-a="switch">Switch wallet</button><button type="button" role="menuitem" data-a="off">Disconnect</button>';
  const close = () => { d.remove(); document.removeEventListener('click', out, true); document.removeEventListener('keydown', esc_); };
  const out = (e) => { if (!d.contains(e.target) && e.target !== $('#wallet')) close(); };
  const esc_ = (e) => { if (e.key === 'Escape') { close(); $('#wallet').focus(); } };
  d.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const a = b.dataset.a;
    if (a === 'copy') { try { await navigator.clipboard.writeText(me); b.textContent = 'Copied'; setTimeout(close, 700); } catch { close(); } return; }
    close();
    await disconnect();
    if (a === 'switch') connect().catch((e) => alertNote(errText(e)));
  });
  $('#wallet').after(d);
  setTimeout(() => { document.addEventListener('click', out, true); document.addEventListener('keydown', esc_); });
  d.querySelector('button').focus();
}
function paintWallet() { const b = $('#wallet'); b.textContent = me ? short(me) : 'Connect'; b.classList.toggle('on', !!me); if (me) b.setAttribute('aria-haspopup', 'menu'); else b.removeAttribute('aria-haspopup'); }
async function send(req) {
  await connect();
  const hash = await wallet.writeContract({ ...req, account: me, chain });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error('The transaction failed onchain.');
  return rc;
}

// ---------- reading coins ----------
const cache = new Map();
async function coinInfo(coin) {
  if (cache.has(coin)) return cache.get(coin);
  const [name, symbol, supply] = await Promise.all([
    pub.readContract({ address: coin, abi: ERC20, functionName: 'name' }),
    pub.readContract({ address: coin, abi: ERC20, functionName: 'symbol' }),
    pub.readContract({ address: coin, abi: ERC20, functionName: 'totalSupply' }),
  ]);
  const uri = await pub.readContract({ address: coin, abi: ERC20, functionName: 'tokenURI' }).catch(() => '');
  const info = { coin, name, symbol, supply, uri, meta: null }; cache.set(coin, info);
  if (uri) info.metaP = loadMeta(uri).then((m) => (info.meta = m)).catch(() => null);
  return info;
}
// ipfs://CID → gateway URL, only for plain content ids (nothing that could break out of a URL or attribute)
const gw = (u) => { const m = /^ipfs:\/\/([A-Za-z0-9]{46,100})$/.exec(u || ''); return m ? GATEWAY + m[1] : ''; };
const safeLink = (u, hosts) => { try { const x = new URL(u); if (x.protocol !== 'https:') return ''; if (hosts && !hosts.includes(x.hostname.replace(/^www\./, ''))) return ''; return x.href; } catch { return ''; } };
async function loadMeta(uri) {
  const url = gw(uri); if (!url) return null;
  const ctl = new AbortController(); setTimeout(() => ctl.abort(), 8000);
  const j = await (await fetch(url, { signal: ctl.signal })).json();
  return { image: gw(j.image), description: String(j.description || '').slice(0, 280), website: safeLink(j.website),
    twitter: safeLink(j.twitter, ['x.com', 'twitter.com']), telegram: safeLink(j.telegram, ['t.me', 'telegram.me']) };
}
async function mcOf(info) {
  const [sqrtP] = await pub.readContract({ address: NET.stateView, abi: SV, functionName: 'getSlot0', args: [poolId(info.coin)] });
  return mcWei(info.supply, sqrtP);
}
async function latestCoins(n = 60) {
  const count = Number(await pub.readContract({ address: NET.launchpad, abi: LP, functionName: 'coinCount' }));
  const idx = Array.from({ length: Math.min(n, count) }, (_, i) => count - 1 - i);
  const addrs = await Promise.all(idx.map((i) => pub.readContract({ address: NET.launchpad, abi: LP, functionName: 'coins', args: [BigInt(i)] })));
  const today = Math.floor(Date.now() / 86400000);
  return Promise.all(addrs.map(async (a, k) => {
    const info = await coinInfo(a);
    const [mc, day] = await Promise.all([mcOf(info), pub.readContract({ address: NET.launchpad, abi: LP, functionName: 'lastTradeDay', args: [a] })]);
    return Object.assign(info, { mc, live: Number(day) >= today - 7, n: idx[k], vol: 0n, ts: 0 });
  }));
}

// Links: all optional. X and Telegram take a handle or a link; the website takes any address. Returns a full https link,
// '' when empty, or null when it can't be read.
function normLink(kind, raw) {
  let v = String(raw || '').trim(); if (!v) return '';
  if (kind === 'x' || kind === 'tg') {
    const hosts = kind === 'x' ? /^(https?:\/\/)?(www\.)?(x|twitter)\.com\//i : /^(https?:\/\/)?(www\.)?(t|telegram)\.me\//i;
    v = v.replace(hosts, '').replace(/^@/, '').split(/[/?#]/)[0];
    if (!/^[A-Za-z0-9_]{1,32}$/.test(v)) return null;
    return (kind === 'x' ? 'https://x.com/' : 'https://t.me/') + v;
  }
  if (/\s/.test(v)) return null;
  try { const u = new URL(/^https?:\/\//i.test(v) ? v : 'https://' + v); if (!/\.[a-z]{2,}$/i.test(u.hostname)) return null; u.protocol = 'https:'; return u.href.replace(/\/$/, ''); } catch { return null; }
}

// ---------- pages ----------
const view = () => $('#view');
function avatar(sym, info) {
  const img = info?.meta?.image;
  return `<span class="av" aria-hidden="true" data-av="${info ? info.coin : ''}">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : esc((sym || '?').slice(0, 1).toUpperCase())}</span>`;
}
function fillAvatars(list) { // images arrive after the list draws; swap them in as they load
  for (const c of list) c.metaP?.then((m) => { if (!m?.image) return; document.querySelectorAll(`[data-av="${c.coin}"]`).forEach((el) => { el.innerHTML = `<img src="${esc(m.image)}" alt="" loading="lazy">`; }); });
}

// Event logs in chunks the public RPCs accept (they refuse big ranges)
async function logsSince(fromBlock, event, maxChunks = 40) {
  const head = await pub.getBlockNumber(), out = [];
  for (let to = head, n = 0; to >= fromBlock && n < maxChunks; n++) {
    const from = to - 9000n > fromBlock ? to - 9000n : fromBlock;
    let got; for (let t = 0; t < 3 && !got; t++) got = await pub.getLogs({ address: NET.launchpad, event, fromBlock: from, toBlock: to }).catch(() => null);
    if (got) out.push(...got);
    to = from - 1n;
  }
  return { logs: out, head };
}
const EV_LAUNCH = LP.find((x) => x.name === 'Launched'), EV_FEE = LP.find((x) => x.name === 'Fee');
function ago(sec) { const d = sec / 86400; return d >= 1 ? Math.floor(d) + 'd' : sec >= 3600 ? Math.floor(sec / 3600) + 'h' : Math.max(1, Math.floor(sec / 60)) + 'm'; }
function hue(addr) { return parseInt(addr.slice(2, 8), 16) % 360; }
function banner(c) {
  const h = hue(c.coin);
  return c.meta?.image ? `background:center/cover url('${esc(c.meta.image)}')` : `background:radial-gradient(120% 140% at 20% 0%,hsl(${h} 95% 60% / .95),transparent 62%),radial-gradient(90% 120% at 100% 100%,hsl(${(h + 60) % 360} 95% 55% / .85),transparent 58%),radial-gradient(60% 80% at 70% 20%,hsl(${(h + 300) % 360} 90% 65% / .5),transparent 60%),hsl(${h} 60% 10%)`;
}
const tints = new Map();
// Main colour of an image as a hue (images are same-origin or data: URLs, so the canvas can read them).
function imgHue(src) {
  if (!src) return Promise.resolve(null);
  if (tints.has(src)) return Promise.resolve(tints.get(src));
  return new Promise((res) => {
    const im = new Image(); im.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = c.height = 12; const x = c.getContext('2d'); x.drawImage(im, 0, 0, 12, 12);
        const d = x.getImageData(0, 0, 12, 12).data; let bx = 0, by = 0;
        for (let i = 0; i < d.length; i += 4) {
          const R = d[i] / 255, G = d[i + 1] / 255, B = d[i + 2] / 255, mx = Math.max(R, G, B), mn = Math.min(R, G, B), sat = mx - mn;
          if (sat < 0.08) continue;
          const h = mx === R ? ((G - B) / sat) % 6 : mx === G ? (B - R) / sat + 2 : (R - G) / sat + 4, a = h * Math.PI / 3;
          bx += Math.cos(a) * sat; by += Math.sin(a) * sat;
        }
        const hh = bx || by ? Math.round((Math.atan2(by, bx) * 180 / Math.PI + 360) % 360) : null; tints.set(src, hh); res(hh);
      } catch { tints.set(src, null); res(null); }
    };
    im.onerror = () => res(null); im.src = src;
  });
}
function tintCards() {
  $$('#track .tb.ti img').forEach((im) => {
    const fit = () => im.naturalWidth && im.parentNode.classList.toggle('wide', im.naturalWidth / im.naturalHeight > 2.2);
    if (im.complete) fit(); else im.addEventListener('load', fit, { once: true });
  });
  // Glow each card in its own banner's main colour (images are same-origin or data: URLs, so the canvas can read them).
  $$('#track .tc').forEach((el) => {
    const src = el.dataset.img; if (!src) return;
    const set = (h) => el.style.setProperty('--h', h);
    if (tints.has(src)) return tints.get(src) != null && set(tints.get(src));
    const im = new Image(); im.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = c.height = 12; const x = c.getContext('2d'); x.drawImage(im, 0, 0, 12, 12);
        const d = x.getImageData(0, 0, 12, 12).data; let bx = 0, by = 0;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx - mn;
          if (sat < 0.08) continue;
          const h = mx === r ? ((g - b) / sat) % 6 : mx === g ? (b - r) / sat + 2 : (r - g) / sat + 4, a = h * Math.PI / 3;
          bx += Math.cos(a) * sat; by += Math.sin(a) * sat;
        }
        const hh = bx || by ? Math.round((Math.atan2(by, bx) * 180 / Math.PI + 360) % 360) : null;
        tints.set(src, hh); if (hh != null) $$('#track .tc').forEach((e) => e.dataset.img === src && e.style.setProperty('--h', hh));
      } catch { tints.set(src, null); }
    };
    im.src = src;
  });
}
function logoBg(c) { const h = hue(c.coin); return `background:radial-gradient(circle at 30% 30%,hsl(${h} 70% 45%),hsl(${(h + 40) % 360} 60% 18%))`; }

let exploreState = { filter: 'all', sort: 'trend', q: '' };
// Hero: a Bloch sphere of glowing qubits drawn on a 2D canvas (no libraries). Real trades fire a pulse across it.
const sphere = { pulses: [], raf: 0, three: null };
function startSphere(cv) {
  cancelAnimationFrame(sphere.raf);
  const ctx = cv.getContext('2d'), still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const N = 900, P = [], ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < N; i++) { const y = 1 - (i / (N - 1)) * 2, r = Math.sqrt(1 - y * y), t = ga * i; P.push({ x: Math.cos(t) * r, y, z: Math.sin(t) * r, s: Math.random(), push: 0 }); }
  let W = 0, H = 0, dpr = 1, t0 = performance.now(), seen = true;
  // the pointer: where it is over the canvas (-1..1), eased so the sphere turns towards you rather than snapping
  const m = { x: 0, y: 0, tx: 0, ty: 0, in: false, near: 0, last: 0 };
  const size = () => { dpr = Math.min(2, devicePixelRatio || 1); const b = cv.getBoundingClientRect(); W = b.width; H = b.height; cv.width = W * dpr; cv.height = H * dpr; };
  size(); addEventListener('resize', size);
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; }).observe(cv);
  const onMove = (e) => { const b = cv.getBoundingClientRect(); m.tx = ((e.clientX - b.left) / b.width) * 2 - 1; m.ty = ((e.clientY - b.top) / b.height) * 2 - 1; m.in = Math.abs(m.tx) < 1.3 && Math.abs(m.ty) < 1.3; m.last = performance.now(); };
  addEventListener('pointermove', onMove, { passive: true });
  cv.style.cursor = 'crosshair';
  cv.addEventListener('pointerdown', () => pulseSphere(true));
  let yaw = 0;
  function frame(now) {
    sphere.raf = requestAnimationFrame(frame);
    if (!cv.isConnected) { cancelAnimationFrame(sphere.raf); removeEventListener('pointermove', onMove); return; }
    if (!seen || document.hidden) return;
    const t = still ? 0 : (now - t0) / 1000;
    // idle: wander slowly; with the pointer near: lean towards it
    const idle = now - m.last > 4000;
    const gx = idle ? Math.sin(t * 0.3) * 0.25 : m.tx, gy = idle ? Math.cos(t * 0.23) * 0.15 : m.ty;
    m.x += (gx - m.x) * 0.05; m.y += (gy - m.y) * 0.05;
    m.near += ((m.in && !idle ? 1 : 0) - m.near) * 0.06;
    yaw += still ? 0 : 0.0021 + m.x * 0.004;
    const tilt = 0.42 + m.y * 0.35, tiltZ = -m.x * 0.12;
    // scroll: the sphere sinks back and dims as the hero leaves the screen
    const sc = Math.max(0, Math.min(1, scrollY / (H || 1)));
    const R = Math.min(W, H) * (0.38 - sc * 0.08) * (1 + m.near * 0.04), cx = W / 2 + m.x * 18, cy = H / 2 + m.y * 14 - sc * 40;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H); ctx.globalAlpha = 1 - sc * 0.6;
    const proj = (x, y, z) => {
      const cx1 = x * Math.cos(yaw) + z * Math.sin(yaw), cz = -x * Math.sin(yaw) + z * Math.cos(yaw);
      const ty = y * Math.cos(tilt) - cz * Math.sin(tilt), tz = y * Math.sin(tilt) + cz * Math.cos(tilt);
      return [cx1 * Math.cos(tiltZ) - ty * Math.sin(tiltZ), cx1 * Math.sin(tiltZ) + ty * Math.cos(tiltZ), tz];
    };
    const g = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 1.5);
    g.addColorStop(0, `rgba(61,123,255,${0.12 + m.near * 0.08})`); g.addColorStop(.5, 'rgba(61,123,255,.035)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';
    const ring = (fn, col, w) => { ctx.beginPath(); for (let k = 0; k <= 96; k++) { const u = k / 96 * Math.PI * 2, [x, y, z] = fn(u), [px, py] = proj(x, y, z); k ? ctx.lineTo(cx + px * R, cy - py * R) : ctx.moveTo(cx + px * R, cy - py * R); } ctx.strokeStyle = col; ctx.lineWidth = w; ctx.stroke(); };
    ring((u) => [Math.cos(u), 0, Math.sin(u)], 'rgba(143,193,255,.35)', 1.2);
    ring((u) => [Math.cos(u), Math.sin(u), 0], 'rgba(143,193,255,.14)', 1);
    ring((u) => [0, Math.sin(u), Math.cos(u)], 'rgba(143,193,255,.14)', 1);
    // pointer in canvas pixels, for qubits to notice
    const mx = W / 2 + m.tx * W / 2, my = H / 2 + m.ty * H / 2, aware = m.near;
    for (const q of P) {
      const [px, py, pz] = proj(q.x, q.y, q.z), d = (pz + 1) / 2;
      let sx = cx + px * R, sy = cy - py * R;
      // qubits near the pointer light up and lean away from it, like they've noticed you
      const dx = sx - mx, dy = sy - my, dist = Math.hypot(dx, dy), near = aware * Math.max(0, 1 - dist / 140) * d;
      q.push += (near - q.push) * 0.15;
      if (q.push > 0.001) { const k = q.push * 14 / (dist || 1); sx += dx * k; sy += dy * k; }
      const tw = 0.6 + 0.4 * Math.sin(t * 2 + q.s * 40);
      const a = Math.min(1, (0.12 + 0.75 * d) * tw + q.push * 1.2);
      ctx.fillStyle = q.push > 0.05 ? `rgba(220,240,255,${a})` : `rgba(${150 + 80 * q.s | 0},${190 + 50 * d | 0},255,${a})`;
      const r = 0.6 + 1.5 * d + q.push * 2.2; ctx.beginPath(); ctx.arc(sx, sy, r, 0, 7); ctx.fill();
    }
    // the state vector: precesses on its own, and turns to point at you when you're close
    const th0 = 0.9 + 0.25 * Math.sin(t * 0.7), ph0 = t * 0.9;
    let vx0 = Math.sin(th0) * Math.cos(ph0), vy0 = Math.cos(th0), vz0 = Math.sin(th0) * Math.sin(ph0);
    let [vx, vy] = proj(vx0, vy0, vz0);
    if (aware > 0.01) { const tx = m.tx * 0.9, ty = -m.ty * 0.9, l = Math.hypot(tx, ty) || 1, f = Math.min(1, l) / l; vx += (tx * f - vx) * aware; vy += (ty * f - vy) * aware; }
    const ex = cx + vx * R, ey = cy - vy * R;
    const lg = ctx.createLinearGradient(cx, cy, ex, ey); lg.addColorStop(0, 'rgba(143,193,255,.1)'); lg.addColorStop(1, 'rgba(220,240,255,.95)');
    ctx.strokeStyle = lg; ctx.lineWidth = 2.2; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(ex, ey); ctx.stroke();
    const hr = 16 + aware * 6 + Math.sin(t * 3) * 2, hg = ctx.createRadialGradient(ex, ey, 0, ex, ey, hr);
    hg.addColorStop(0, 'rgba(255,255,255,.95)'); hg.addColorStop(.3, 'rgba(143,193,255,.6)'); hg.addColorStop(1, 'rgba(61,123,255,0)');
    ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(ex, ey, hr, 0, 7); ctx.fill();
    sphere.pulses = sphere.pulses.filter((p) => now - p.at < 2600);
    for (const p of sphere.pulses) {
      const k = (now - p.at) / 2600, lat = Math.PI * k, yy = Math.cos(lat), rr = Math.sin(lat);
      ring((u) => [rr * Math.cos(u), yy, rr * Math.sin(u)], `rgba(${p.buy ? '127,231,196' : '255,160,190'},${(1 - k) * 0.9})`, 2.4);
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.font = '500 12px Oxanium, sans-serif'; ctx.fillStyle = 'rgba(166,182,214,.7)'; ctx.textAlign = 'center';
    const [nx, ny] = proj(0, 1, 0), [sx2, sy2] = proj(0, -1, 0);
    ctx.fillText('|0⟩', cx + nx * R, cy - ny * R - 12); ctx.fillText('|1⟩', cx + sx2 * R, cy - sy2 * R + 22);
    ctx.globalAlpha = 1;
  }
  sphere.raf = requestAnimationFrame(frame);
}
// Cards lean towards the pointer with a moving highlight, like glass under a light.
function tiltCards(root) {
  if (matchMedia('(prefers-reduced-motion: reduce), (hover: none)').matches) return;
  root.addEventListener('pointermove', (e) => {
    const c = e.target.closest?.('.tc'); if (!c) return;
    const b = c.getBoundingClientRect(), x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
    c.style.setProperty('--rx', ((0.5 - y) * 10).toFixed(2) + 'deg'); c.style.setProperty('--ry', ((x - 0.5) * 12).toFixed(2) + 'deg');
    c.style.setProperty('--lx', (x * 100).toFixed(1) + '%'); c.style.setProperty('--ly', (y * 100).toFixed(1) + '%'); c.classList.add('lit');
  }, { passive: true });
  root.addEventListener('pointerout', (e) => { const c = e.target.closest?.('.tc'); if (c && !c.contains(e.relatedTarget)) { c.classList.remove('lit'); c.style.removeProperty('--rx'); c.style.removeProperty('--ry'); } });
}
// A soft light follows the pointer across the background, catching the falling symbols.
function spotlight() {
  const bg = $('#bg'); if (!bg || bg.querySelector('.spot') || matchMedia('(hover: none)').matches) return;
  const s = document.createElement('div'); s.className = 'spot'; bg.append(s);
  let x = innerWidth / 2, y = innerHeight / 3, tx = x, ty = y;
  addEventListener('pointermove', (e) => { tx = e.clientX; ty = e.clientY; }, { passive: true });
  (function loop() { x += (tx - x) * 0.08; y += (ty - y) * 0.08; s.style.transform = `translate(${x - 300}px,${y - 300}px)`; requestAnimationFrame(loop); })();
}
function pulseSphere(buy = true) { SPACE?.pulse(buy, 0.7); const o = $('#qorb'); if (o) { o.classList.remove('ping'); void o.offsetWidth; o.classList.add('ping'); } }
// counters roll up to their value once, then ease to new values
function roll(el, to, fmt) {
  if (!el) return; const from = el._v ?? 0; el._v = to;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || from === to) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), d = from ? 600 : 1400;
  const step = (n) => { const k = Math.min(1, (n - t0) / d), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(from + (to - from) * e); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}

// Big photos are resized in the browser to 1200 px (WebP, or JPEG where WebP isn't supported) so every coin loads fast.
// GIFs are kept as they are so they stay animated.
async function shrink(f) {
  if (f.type === 'image/gif') return f;
  const bmp = await createImageBitmap(f);
  const k = Math.min(1, 1200 / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  if (k === 1 && f.size < 600 * 1024) return f;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h; cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
  let blob = await new Promise((r) => cv.toBlob(r, 'image/webp', 0.9));
  if (!blob || blob.type !== 'image/webp') blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
  const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
  return new File([blob], f.name.replace(/\.[^.]+$/, '') + '.' + ext, { type: blob.type });
}
async function pageExplore() {
  view().innerHTML = `<section class="journey" id="journey"><div class="jstage">
            <div class="jp jp0 wrap herow" data-from="0" data-to="0.16">
        <div class="hcopy"><h1 class="htl">An ace up your sleeve for when the curves break.</h1>
        <p class="hsub">A backup key that doesn't rely on elliptic curves, built into every coin. Quantum or not, if wallet keys fall, yours still holds.</p>
        <div class="hcta"><a class="btn" href="#/launch">Launch a coin</a><button type="button" class="lnk2" id="qday">Simulate a break</button></div>
        <p class="qstat" id="qstat" role="status">Alarm armed.</p>
        <dl class="hstats" aria-live="polite">
          <div><dt>All-time volume</dt><dd><b id="hVol">0</b><span id="hVolU"></span></dd></div>
          <div><dt>Coins launched</dt><dd><b id="hN">0</b></dd></div>
          <div><dt>For quantum research</dt><dd><b id="hRes">0</b><span> ETH</span></dd></div>
          <div><dt>Break bounty</dt><dd><b id="hPot">0</b><span> ETH</span></dd></div>
        </dl></div>
        <div class="hviz"><div class="qorb" id="qorb" aria-hidden="true"><div class="qbox">
          <div class="orb"><i class="ring"></i><i class="ring" style="transform:rotateY(36deg)"></i><i class="ring" style="transform:rotateY(72deg)"></i><i class="ring" style="transform:rotateY(108deg)"></i><i class="ring" style="transform:rotateY(144deg)"></i><i class="ring eq"></i><i class="vec"></i></div>
          <i class="axis"></i><span class="k0">|0⟩</span><span class="k1">|1⟩</span><i class="core"></i></div>
          <div class="qline"><i class="half l"></i><i class="half r"></i><i class="spark"></i></div></div>
          <div class="hlog" id="hlog" aria-live="polite"></div></div>
      </div>
      <div class="jp jpc" data-from="0.24" data-to="0.42"><p class="jk">01</p><h2 class="jh">Every wallet key has a weak spot</h2><p class="jt">Wallet keys sit on elliptic curves. A big enough quantum computer, or a new piece of maths, could break them.</p></div>
      <div class="jp jpc jpd" data-from="0.52" data-to="0.7"><p class="jk">02</p><h2 class="jh">When keys break, the alarm trips</h2><p class="jt">A bounty sits behind a key nobody holds. The moment someone claims it, registered coins move only with their hash-based backup key.</p></div>
      <div class="jp jpc jpd" data-from="0.8" data-to="1.01"><p class="jk">03</p><h2 class="jh">Coins built for that day</h2><p class="jt">Every coin on Sleeve ships with the alarm and the backup key. Here's what's trading.</p></div>
      <div class="jbar" aria-hidden="true"><i id="jbar"></i></div>
    </div></section>
  <section class="wrap ex" id="explore">
    <div class="exhead"><div class="exttl"><h2 class="ttl2">Trending</h2><span class="alarm" id="alarm"><span class="dot"></span>Alarm armed</span></div>
      <label class="gf search"><svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5.2" fill="none" stroke="#7F90B0" stroke-width="1.2"/><path d="M11 11l3.5 3.5" stroke="#7F90B0" stroke-width="1.2"/></svg><input class="val" id="q" placeholder="Name, ticker or 0x" aria-label="Search coins"></label></div>
    <div class="strip" aria-label="Trending coins"><div class="track" id="track"></div></div>
    <div class="exbar"><div class="tg big" id="filt" role="group" aria-label="Show">
      <button type="button" class="val" data-v="all" aria-pressed="true">All</button><button type="button" class="val" data-v="new" aria-pressed="false">New</button><button type="button" class="val" data-v="live" aria-pressed="false">Live</button></div>
      <div class="sortw"><button type="button" class="srt" id="srt" aria-haspopup="listbox" aria-expanded="false"><span id="srtL">Trending</span><svg width="11" height="7" viewBox="0 0 12 8" aria-hidden="true"><path d="M1 1.5l5 5 5-5" fill="none" stroke="#8C9BB8" stroke-width="1.3"/></svg></button>
      <div class="menu2" id="srtM" role="listbox" hidden><button type="button" role="option" data-v="trend" aria-selected="true">Trending</button><button type="button" role="option" data-v="mc" aria-selected="false">Market cap</button><button type="button" role="option" data-v="new" aria-selected="false">Newest</button></div></div></div>
    <div class="xlist"><div class="xrow xhead"><span>Coin</span><span>Market cap</span><span>Volume</span><span class="hide-s">Age</span><span class="hide-s">Shielded</span><span></span></div><div id="list" aria-live="polite"><p class="dim pad">Loading coins…</p></div></div></section>`;
  const root = view(); glowCells(root); toggles(root);
  tiltCards(root); spotlight();
  // The WebGL journey when the device can run it; otherwise the flat hero with the 2D sphere.
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const flat = () => { $('#journey')?.classList.add('flat'); };
  let three = null, lastPanel = 0;
  if (reduce) flat();
  // Simulate a break: the circle collapses, the line snaps orange, and the starfield breaks apart
  $('#qday').onclick = () => {
    const on = !$('#qorb').classList.contains('snap');
    $('#qorb').classList.toggle('snap', on);
    $('#qday').textContent = on ? 'Reset' : 'Simulate a break';
    const st = $('#qstat'); st.textContent = on ? 'Alarm tripped. Registered coins now answer only to their backup keys.' : 'Alarm armed.'; st.classList.toggle('warm', on);
    if (on) starWarp();
  };
  if (false) {
    import(__HERO3D__).then((m) => { if (!$('#j3d')) return; three = m.mount($('#j3d')); sphere.three = three; const off = () => { if ($('#j3d')) return; three?.destroy(); if (sphere.three === three) sphere.three = null; three = null; removeEventListener('hashchange', off); }; addEventListener('hashchange', off); $('#journey').classList.add('live3d'); onScroll(); }).catch(flat);
  } else flat();
  const panels = $$('#journey .jp');
  const onScroll = () => {
    const jn = $('#journey'); if (!jn) return removeEventListener('scroll', onScroll);
    if (jn.classList.contains('flat')) return;
    const b = jn.getBoundingClientRect(), span = b.height - innerHeight, p = Math.min(1, Math.max(0, -b.top / span));
    three?.setProgress(p); $('#jbar').style.transform = `scaleX(${p})`;
    const pi = p < 0.2 ? 0 : p < 0.47 ? 1 : p < 0.75 ? 2 : 3;
    if (pi !== lastPanel) { lastPanel = pi; starWarp(); }
    for (const el of panels) {
      const f = +el.dataset.from, t = +el.dataset.to, w = 0.05;
      const o = p < f - w || p > t + w ? 0 : p < f ? (p - (f - w)) / w : p > t ? 1 - (p - t) / w : 1;
      el.style.opacity = o.toFixed(3); el.style.transform = `translateY(${((1 - o) * (p < f ? 30 : -30)).toFixed(1)}px)`; el.style.pointerEvents = o > 0.5 ? 'auto' : 'none';
    }
  };
  addEventListener('scroll', onScroll, { passive: true }); onScroll();
  function heroStats(d) {
    const s = d.stats; if (!s) return;
    const v = Number(s.allVol) / 1e18;
    roll($('#hVol'), v, (x) => x.toFixed(2)); $('#hVolU').textContent = ethUsd ? ` ETH · $${Math.round(v * ethUsd).toLocaleString('en-GB')}` : ' ETH';
    roll($('#hN'), s.coins, (x) => String(Math.round(x)));
    roll($('#hRes'), Number(s.research) / 1e18, (x) => x.toFixed(3));
    roll($('#hPot'), Number(s.alarm) / 1e18, (x) => x.toFixed(3));
  }
  function heroLog(t) { const l = $('#hlog'); if (!l) return; const e = document.createElement('div'); e.textContent = t; l.prepend(e); while (l.children.length > 3) l.lastChild.remove(); }
  let coins = [];
  // A new coin's address stays off the site until its launch tax is over (5 blocks, about a minute),
  // so only chain-reading bots pay the 25%. Coins whose launch time isn't known yet wait too.
  const HIDE_SECS = 75;
  const shown = (c, now) => c.ts && now - c.ts >= HIDE_SECS;
  let tick = null;
  const launching = (now) => {
    const w = coins.filter((c) => c.ts && now - c.ts < HIDE_SECS);
    if (!w.length) { clearInterval(tick); tick = null; return ''; }
    if (!tick) tick = setInterval(() => { if (!$('#list')) { clearInterval(tick); tick = null; return; } draw(); drawStrip(); }, 1000);
    const left = Math.max(0, Math.ceil(HIDE_SECS - (now - Math.max(...w.map((c) => c.ts)))));
    return `<div class="xrow launching"><span class="xc"><span class="cn"><b>${w.length === 1 ? 'A new coin is launching' : w.length + ' new coins launching'}</b><span>Address shows in 0:${String(left).padStart(2, '0')}</span></span></span><span></span><span></span><span class="hide-s"></span><span class="hide-s"></span><span></span></div>`;
  };
  const draw = () => {
    const q = exploreState.q.toLowerCase(), now = Date.now() / 1000;
    let list = coins.filter((c) => shown(c, now)).filter((c) => !q || c.name.toLowerCase().includes(q) || c.symbol.toLowerCase().includes(q) || c.coin.toLowerCase() === q);
    if (exploreState.filter === 'new') list = list.filter((c) => c.ts && now - c.ts < 86400);
    if (exploreState.filter === 'live') list = list.filter((c) => c.live);
    const by = { trend: (a, b) => (b.vol > a.vol ? 1 : b.vol < a.vol ? -1 : b.mc > a.mc ? 1 : -1), mc: (a, b) => (b.mc > a.mc ? 1 : -1), new: (a, b) => b.n - a.n }[exploreState.sort];
    list.sort(by);
    $('#list').innerHTML = launching(now) + (list.length ? list.map((c) => `<a class="xrow" href="#/coin/${c.coin}"><span class="xc"><span class="xl" data-av="${c.coin}" style="${logoBg(c)}">${c.meta?.image ? `<img src="${esc(c.meta.image)}" alt="">` : esc(c.symbol.slice(0, 1).toUpperCase())}</span>
        <span class="cn"><b>${esc(c.name)}</b><span>$${esc(c.symbol)}${c.live ? '' : ' · quiet'}</span></span></span>
        <span class="num">${mcap(c.mc)}</span><span class="num dim2">${c.allVol ? eth(c.allVol, 2) + ' ETH' : '–'}</span><span class="num dim2 hide-s">${c.ts ? ago(now - c.ts) : '–'}</span><span class="shw hide-s">${c.shielded == null ? '<span class="dim2">–</span>' : `<i class="shb"><i style="width:${Math.min(100, c.shielded)}%"></i></i><span>${Math.round(c.shielded)}%</span>`}</span><span class="qbw"><span class="qb">Buy</span></span></a>`).join('')
      : `<p class="dim pad">${coins.length ? (coins.some((c) => !c.ts) ? 'Loading coins…' : 'No coins match. <button type="button" class="lnk" id="clr">Clear search</button>') : 'No coins yet. <a href="#/launch">Launch the first one</a>.'}</p>`);
    $('#clr')?.addEventListener('click', () => { exploreState.q = ''; $('#q').value = ''; draw(); });
  };
  const usdK = (v) => !ethUsd || !isFinite(v) ? '–' : v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(v >= 1e5 ? 0 : 1) + 'K' : '$' + Math.round(v);
  const lastBuyCells = (c) => { const b = c.lastBuy; if (!b) return '<span><i>BUY</i><b>–</b></span><span><i>GOT</i><b>–</b></span>';
    return `<span><i>BUY</i><b>${usdK(Number(b.eth) / 1e18 * ethUsd)}</b></span><span><i>GOT</i><b>${big(Number(b.coins) / 1e18).toUpperCase()}</b></span>`; };
  // the buybot's emoji line: the coin's own picture, one chip per ~$25 of its latest buy, popping in a wave
  const emojiRow = (c) => { const img = c.meta?.image; const usd = c.lastBuy ? Number(c.lastBuy.eth) / 1e18 * ethUsd : 0;
    const n = Math.max(6, Math.min(26, Math.round(usd / 25) || 6));
    return `<div class="emo" aria-hidden="true">${Array.from({ length: n }, (_, k) => `<i style="--k:${k}${img ? `;background-image:url('${esc(img)}')` : ''}">${img ? '' : esc(c.symbol[0] || 'S')}</i>`).join('')}</div>`; };
  const drawStrip = () => {
    const nowS = Date.now() / 1000;
    const top = [...coins].filter((c) => shown(c, nowS) && c.uri !== '' && (c.meta ? c.meta.image : true)).sort((a, b) => (b.vol > a.vol ? 1 : b.vol < a.vol ? -1 : b.mc > a.mc ? 1 : -1)).slice(0, 12), now = Date.now() / 1000;
    if (!top.length) { $('.strip').hidden = true; return; }
    const card = (c, i) => `<a href="#/coin/${c.coin}" class="tc" data-img="${c.meta?.image ? esc(c.meta.image) : ''}" style="--h:${hue(c.coin)};--d:${(i * 0.9).toFixed(1)}s" aria-label="${esc(c.name)}, number ${i + 1}"><i class="tbg" style="${c.meta?.image ? `background-image:url('${esc(c.meta.image)}')` : banner(c)}"></i>${c.meta?.image ? `<div class="tb ti"><i style="background-image:url('${esc(c.meta.image)}')"></i><img src="${esc(c.meta.image)}" alt=""></div>` : `<div class="tb" style="${banner(c)}"></div>`}
      <div class="tp"><div class="tk"><span>${esc(c.symbol.toUpperCase())}<i>MARKET CAP</i></span><i>SLEEVE TRENDING</i></div>
      <div class="tmr"><div class="tm">${mcap(c.mc).toUpperCase()}</div><div class="tr"><i class="tlogo" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M16.5 7.2c-1-1.2-2.6-1.9-4.4-1.9-2.6 0-4.3 1.3-4.3 3.2 0 4.3 8.9 2.4 8.9 6.9 0 2-1.9 3.4-4.6 3.4-2 0-3.7-.8-4.8-2.1" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg></i>#${i + 1}</div></div>
      <div class="ts">${lastBuyCells(c)}<span><i>24H VOL</i><b>${usdK(Number(formatEther(c.vol || 0n)) * ethUsd)}</b></span><em>SLEEVE</em></div>
      ${emojiRow(c)}</div></a>`;
    const html = top.map(card).join('');
    $('#track').innerHTML = html + (top.length >= 4 ? html.replace(/class="tc"/g, 'class="tc" aria-hidden="true" tabindex="-1"') : '');
    $('#track').classList.toggle('still', top.length < 4);
    tintCards();
  };
  $('#q').addEventListener('input', (e) => { exploreState.q = e.target.value.trim(); draw(); });
  $('#filt').addEventListener('pick', (e) => { exploreState.filter = e.detail; draw(); });
  const menu = $('#srtM'), sb = $('#srt');
  sb.addEventListener('click', () => { menu.hidden = !menu.hidden; sb.setAttribute('aria-expanded', String(!menu.hidden)); });
  menu.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; exploreState.sort = b.dataset.v; $('#srtL').textContent = b.textContent;
    menu.querySelectorAll('button').forEach((o) => o.setAttribute('aria-selected', String(o === b))); menu.hidden = true; sb.setAttribute('aria-expanded', 'false'); draw(); });
  document.addEventListener('click', (e) => { if (!e.target.closest('.sortw')) { menu.hidden = true; sb.setAttribute('aria-expanded', 'false'); } });
  // the break alarm: armed with its bounty, or tripped
  if (NET.alarm) Promise.all([pub.getBalance({ address: NET.alarm }), pub.readContract({ address: NET.alarm, abi: parseAbi(['function tripped() view returns (bool)']), functionName: 'tripped' })])
    .then(([b, t]) => { $('#alarm') && ($('#alarm').innerHTML = t ? '<span class="dot red"></span>Alarm tripped' : `<span class="dot"></span>Alarm armed<span class="sl">/</span><b>${eth(b, 3)} ETH</b>`); }).catch(() => {});
  // Fast path: the server keeps the coin list, prices, volume and launch times; one request draws the page.
  try {
    if (NET_KEY !== 'mainnet') throw 0;
    const r = await fetch('/api/coins', { signal: AbortSignal.timeout(6000) }); if (!r.ok) throw 0;
    const d = await r.json(); await ethUsdP;
    coins = d.coins.map((c) => {
      const info = cache.get(c.coin) || { coin: c.coin, name: c.name, symbol: c.symbol, supply: BigInt(c.supply), uri: c.uri, meta: null };
      if (!cache.has(c.coin)) { cache.set(c.coin, info); if (c.uri) info.metaP = loadMeta(c.uri).then((m) => (info.meta = m)).catch(() => null); }
      return Object.assign(info, { mc: mcWei(info.supply, BigInt(c.sqrtP)), vol: BigInt(c.vol), allVol: BigInt(c.allVol || 0), ts: c.ts, live: c.live, n: c.n, shielded: c.shielded, lastBuy: c.lastBuy });
    });
    draw(); drawStrip(); heroStats(d);
    // keep the hero live: refresh every 20 s and fire a pulse for every coin whose volume moved
    const prev = new Map(coins.map((c) => [c.coin, c.allVol]));
    const iv = setInterval(async () => {
      if (!$('#qorb')) return clearInterval(iv);
      try {
        const d2 = await (await fetch('/api/coins')).json();
        for (const c of d2.coins) {
          const before = prev.get(c.coin), after = BigInt(c.allVol || 0);
          if (before !== undefined && after > before) { pulseSphere(true); heroLog(`${eth(after - before, 3)} ETH traded on $${c.symbol}`); }
          prev.set(c.coin, after);
          const info = cache.get(c.coin); if (info) Object.assign(info, { mc: mcWei(info.supply, BigInt(c.sqrtP)), vol: BigInt(c.vol), allVol: after, live: c.live, shielded: c.shielded, lastBuy: c.lastBuy });
        }
        heroStats(d2); draw(); drawStrip();
      } catch {}
    }, 20000);
    Promise.all(coins.map((c) => c.metaP)).then(() => { if ($('#list')) { draw(); drawStrip(); } });
    return;
  } catch {}
  try {
    await ethUsdP; coins = await latestCoins(200);
    draw(); drawStrip();
    // volume (from each trade's fee) and launch times come from the launchpad's own events
    const [fees, launches] = await Promise.all([logsSince(0n, EV_FEE, 1), logsSince(NET.fromBlock || 0n, EV_LAUNCH)]);
    const cutoff = fees.head - 7200n, feeSum = {};
    for (const l of fees.logs) if (l.blockNumber >= cutoff) feeSum[l.args.coin.toLowerCase()] = (feeSum[l.args.coin.toLowerCase()] || 0n) + l.args.amount;
    const blocks = [...new Set(launches.logs.map((l) => l.blockNumber))].slice(0, 200);
    const times = Object.fromEntries(await Promise.all(blocks.map(async (b) => [b, Number((await pub.getBlock({ blockNumber: b })).timestamp)])));
    const when = Object.fromEntries(launches.logs.map((l) => [l.args.coin.toLowerCase(), times[l.blockNumber]]));
    const bps = await Promise.all(coins.map((c) => pub.readContract({ address: NET.launchpad, abi: parseAbi(['function fees() view returns (address)']), functionName: 'fees' })
      .then((f) => pub.readContract({ address: f, abi: FEES, functionName: 'feeBps', args: [c.coin] })).catch(() => 0n)));
    coins.forEach((c, i) => { const f = feeSum[c.coin.toLowerCase()] || 0n; c.vol = bps[i] ? f * 10000n / bps[i] : 0n; c.ts = when[c.coin.toLowerCase()]; });
    draw(); drawStrip();
    Promise.all(coins.map((c) => c.metaP)).then(() => { if ($('#list')) { draw(); drawStrip(); } });
  } catch (e) { $('#list').innerHTML = `<p class="bad pad">Couldn't load coins: ${esc(errText(e))}</p>`; }
}

async function pageLaunch() {
  view().innerHTML = `<section class="wrap two"><div class="col">
    <h1 class="ttl">Launch a coin</h1>
    <p class="lede">One transaction. The liquidity is locked for good and the coin ships with the break switch.</p>
    <form class="grid" id="f" autocomplete="off" novalidate>
      <label class="gf c3"><span class="lbl">Name</span><input class="val" id="name" maxlength="32" placeholder="Canary" required></label>
      <label class="gf c3"><span class="lbl">Ticker</span><span class="row1"><span class="u">$</span><input class="val" id="tick" maxlength="10" placeholder="CANARY" required></span><span class="hint" id="tickHint">Letters and numbers</span></label>
      <div class="gf c2" role="group" aria-labelledby="mcL"><span class="lbl" id="mcL">Starting market cap</span><span class="row1 tg" id="mc">
        <button type="button" class="val" data-v="2" aria-pressed="true">2</button><button type="button" class="val" data-v="3" aria-pressed="false">3</button><button type="button" class="val" data-v="4" aria-pressed="false">4</button><button type="button" class="val" data-v="5" aria-pressed="false">5</button><span class="u sm">ETH</span></span><span class="hint" id="mcHint"></span></div>
      <label class="gf c2"><span class="lbl">Dev buy</span><span class="row1"><input class="val hug" id="buy" inputmode="decimal" value="0.1"><span class="u sm">ETH</span></span><span class="hint" id="buyHint"></span></label>
      <div class="gf c2" role="group" aria-labelledby="feeL"><span class="lbl" id="feeL">Creator fee</span><span class="row1 tg" id="fee">
        <button type="button" class="val" data-v="0" aria-pressed="false">0</button><button type="button" class="val" data-v="1" aria-pressed="true">1</button><button type="button" class="val" data-v="2" aria-pressed="false">2</button><span class="u sm">%</span></span><span class="hint" id="feeHint">2.3% per trade in total</span></div>
      <div class="gf c6" role="group" aria-labelledby="ftL" id="feeToBox"><span class="lbl" id="ftL">Creator fees go to</span>
        <span class="row1 tg" id="feeTo"><button type="button" class="val sm" data-v="me" aria-pressed="true">Me</button><button type="button" class="val sm" data-v="wallet" aria-pressed="false">Another wallet</button><button type="button" class="val sm" data-v="x" aria-pressed="false">An account</button>${NET.buyback ? '<button type="button" class="val sm" data-v="holders" aria-pressed="false">Holders</button>' : ''}</span>
        <input class="val sm" id="feeAddr" placeholder="0x…" hidden><span class="row1 acct" id="feeXw" hidden><span class="sortw"><button type="button" class="srt sm" id="feeP" data-v="x" aria-haspopup="listbox" aria-expanded="false" aria-label="Platform"><span id="feePL">X</span><svg width="11" height="7" viewBox="0 0 12 8" aria-hidden="true"><path d="M1 1.5l5 5 5-5" fill="none" stroke="#8C9BB8" stroke-width="1.3"/></svg></button><span class="menu2 lft" id="feePM" role="listbox" hidden><button type="button" role="option" data-v="x" aria-selected="true">X</button><button type="button" role="option" data-v="github" aria-selected="false">GitHub</button><button type="button" role="option" data-v="tiktok" aria-selected="false">TikTok</button><button type="button" role="option" data-v="fomo" aria-selected="false">Fomo</button></span></span><span class="u sm" style="margin:0" id="feeAt">@</span><input class="val sm" id="feeX" placeholder="handle"></span>
        <span class="hint" id="feeToHint">Your connected wallet</span></div>
      <label class="gf c2 file img"><span class="lbl">Image</span><span class="pic" id="pic"><span>+</span></span><span class="hint" id="picHint">Required. PNG, JPG, WebP or GIF</span><input type="file" id="imgFile" accept="image/png,image/jpeg,image/gif,image/webp"></label>
      <label class="gf c4"><span class="lbl">About</span><textarea class="val sm" id="about" maxlength="280" rows="3" placeholder="One line people read first"></textarea></label>
      <details class="c6 more"><summary>Links</summary><div class="grid">
        <label class="gf c2"><span class="lbl">X</span><input class="val sm" id="lx" placeholder="@yourcoin" data-k="x"><span class="hint" id="lxH"></span></label>
        <label class="gf c2"><span class="lbl">Telegram</span><input class="val sm" id="ltg" placeholder="yourcoin" data-k="tg"><span class="hint" id="ltgH"></span></label>
        <label class="gf c2"><span class="lbl">Website</span><input class="val sm" id="lweb" placeholder="yourcoin.xyz" data-k="web"><span class="hint" id="lwebH"></span></label></div></details>
      <label class="gf c6 file"><span class="lbl">Vault key</span><span class="val sm" id="keyState">None, dev buy goes to your wallet</span><span class="hint">Optional. Load a backup from the <a href="./key.html" target="_blank" rel="noopener">key page</a> to lock the dev buy in a vault that opens with a hash key, not a curve key.</span><input type="file" id="keyFile" accept=".json,application/json"></label>
    </form>
    <div class="outs" aria-live="polite">
      <div class="gf out"><span class="lbl">You get about</span><span class="v" id="oGet">0</span></div>
      <div class="gf out"><span class="lbl">Of supply</span><span class="v" id="oPct">0%</span></div>
      <div class="gf out"><span class="lbl">You pay</span><span class="v" id="oPay">0 ETH</span></div>
    </div>
    <div id="pvp" hidden role="alertdialog" aria-labelledby="pvpT" class="pvp"><div id="pvpT" class="warm">PvP fee</div><p id="pvpText"></p><p class="dim">We don't encourage PvPs.</p>
      <div class="acts"><button type="button" class="btn warmb" id="pvpGo">Proceed</button><button type="button" class="lnk" id="pvpBack">Change ticker</button></div></div>
    <div class="acts"><button type="button" class="btn" id="go">Launch</button><span role="status" id="note" class="dim"></span></div>
    ${NET.test ? '' : `<p class="dim small">Launching a hot ticker? Send it privately with <a href="https://protect.flashbots.net/" target="_blank" rel="noopener">Flashbots Protect</a> so nobody sees it before it's live.</p>`}
  </div>
  <aside class="col side"><details><summary>What happens when you launch</summary>
    <p>Your wallet signs one transaction and the coin goes live on Uniswap, paired with ETH.</p>
    <p>All the supply goes into the pool and stays there for good. Nobody can pull it, including you.</p>
    <p>Each ticker can have three live coins at once. A second costs 0.05 ETH and a third 0.1 ETH, paid to Sleeve. Coins that stop trading free their spot after seven days.</p>
    <p class="strong">Holders can register a hash-based backup key, so their coins stay safe if wallet keys are ever broken — classically or by a quantum computer.</p></details></aside></section>`;
  const root = view(); glowCells(root); toggles(root);
  ['lx', 'ltg', 'lweb'].forEach((id) => $('#' + id).addEventListener('input', (e) => {
    const out = normLink(e.target.dataset.k, e.target.value), h = $('#' + id + 'H');
    h.textContent = out === null ? (id === 'lweb' ? 'Check the address' : 'Letters, numbers and _ only') : out ? out.replace('https://', '') : '';
    h.className = 'hint' + (out === null ? ' bad' : '');
  }));
  let image = null;
  $('#imgFile').addEventListener('change', (e) => {
    const f = e.target.files[0]; image = null; const ph = $('#picHint');
    if (!f) return;
    const gif = f.type === 'image/gif';
    if (f.size > (gif ? 4 : 15) * 1024 * 1024) { ph.textContent = gif ? 'GIFs up to 4 MB' : 'Images up to 15 MB'; ph.className = 'hint bad'; return; }
    ph.textContent = 'Preparing…'; ph.className = 'hint';
    shrink(f).then((out) => {
      image = out; ph.textContent = `${f.name.slice(0, 22)} · ${Math.max(1, Math.round(out.size / 1024))} KB`; $('#pic').classList.remove('need');
    }).catch(() => { ph.textContent = "Couldn't read that image"; ph.className = 'hint bad'; });
    const url = URL.createObjectURL(f); $('#pic').innerHTML = ''; const im = new Image(); im.src = url; im.alt = ''; $('#pic').append(im);
  });
  let vault = null, status = { live: 0n, fee: 0n, full: false }, seq = 0;
  const vals = () => ({ name: $('#name').value.trim(), tick: $('#tick').value.trim(), mc: Number(picked($('#mc'))), fee: Number(picked($('#fee'))), buy: $('#buy').value.trim() });
  const hug = (el) => { el.style.width = `calc(${Math.max(1, el.value.length)}ch + 3px)`; };
  hug($('#buy'));
  function render() {
    const v = vals(); let buy = 0; try { buy = Number(v.buy) || 0; } catch {}
    const net = buy * (1 - (1.3 + v.fee) / 100), pct = net > 0 ? net / (v.mc + net) : 0;
    setOut($('#oGet'), big(pct * 1e9));
    setOut($('#oPct'), (pct * 100).toFixed(pct && pct < 0.01 ? 2 : 1) + '%');
    setOut($('#oPay'), `${eth(parseEther(String(buy || 0)) + status.fee, 4)} ETH`);
    $('#buyHint').textContent = vault ? 'Goes into your vault' : 'Goes to your wallet';
    $('#mcHint').textContent = ethUsd ? `About ${mcap(parseEther(String(v.mc)))}` : '';
    $('#feeToBox').hidden = v.fee === 0;
    $('#feeHint').textContent = `${(1.3 + v.fee).toFixed(1)}% per trade in total`;
  }
  async function checkTicker() {
    const t = $('#tick').value.trim(), h = $('#tickHint'), my = ++seq;
    status = { live: 0n, fee: 0n, full: false };
    if (!t) { h.textContent = 'Letters and numbers'; h.className = 'hint'; return render(); }
    if (!/^[A-Za-z0-9]{1,10}$/.test(t)) { h.textContent = 'Letters and numbers only'; h.className = 'hint bad'; return render(); }
    try {
      const [live, fee, full] = await pub.readContract({ address: NET.launchpad, abi: LP, functionName: 'tickerStatus', args: [t] });
      if (my !== seq) return;
      status = { live, fee, full };
      h.textContent = full ? `3 live $${t.toUpperCase()} coins. Pick another ticker.` : live ? `${live} live · ${formatEther(fee)} ETH PvP fee` : 'Free';
      h.className = 'hint' + (full ? ' bad' : live ? ' warm' : ' good');
    } catch { if (my === seq) { h.textContent = 'Couldn\'t check the ticker'; h.className = 'hint bad'; } }
    render();
  }
  let t0; $('#tick').addEventListener('input', () => { clearTimeout(t0); t0 = setTimeout(checkTicker, 250); });
  $('#buy').addEventListener('input', (e) => { hug(e.target); render(); });
  $('#mc').addEventListener('pick', render); $('#fee').addEventListener('pick', render);
  const feeToHints = { me: 'Your connected wallet', wallet: 'Fees build up for this wallet to claim', x: 'Held for this account. They claim it on the Fees page after signing in', holders: 'Buys the coin back and burns it, so every holder owns more of a smaller supply' };
  $('#feeTo').addEventListener('pick', (e) => {
    $('#feeAddr').hidden = e.detail !== 'wallet'; $('#feeXw').hidden = e.detail !== 'x';
    $('#feeToHint').textContent = feeToHints[e.detail]; $('#feeToHint').className = 'hint';
    (e.detail === 'wallet' ? $('#feeAddr') : e.detail === 'x' ? $('#feeX') : null)?.focus();
  });
  { // platform menu, in the site's own style. GitHub takes a user or owner/repo; the rest take a handle
    const pb = $('#feeP'), pm = $('#feePM'), close = () => { pm.hidden = true; pb.setAttribute('aria-expanded', 'false'); };
    pb.addEventListener('click', (e) => { e.preventDefault(); pm.hidden = !pm.hidden; pb.setAttribute('aria-expanded', String(!pm.hidden)); });
    pm.addEventListener('click', (e) => {
      const o = e.target.closest('[role=option]'); if (!o) return; e.preventDefault();
      pm.querySelectorAll('[role=option]').forEach((b) => b.setAttribute('aria-selected', String(b === o)));
      pb.dataset.v = o.dataset.v; $('#feePL').textContent = o.textContent; close();
      const gh = o.dataset.v === 'github';
      $('#feeAt').hidden = gh; $('#feeX').placeholder = gh ? 'user or owner/repo' : 'handle'; $('#feeX').focus();
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('#feeXw .sortw')) close(); });
    pb.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }
  $('#keyFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const b = JSON.parse(await f.text());
      if (b.sleeve !== 'backup-key-v1' || !/^0x[0-9a-f]{64}$/i.test(b.pubSeed) || !/^0x[0-9a-f]{64}$/i.test(b.root)) throw 0;
      vault = { pubSeed: b.pubSeed, root: b.root }; $('#keyState').textContent = 'Loaded · ' + b.root.slice(0, 10);
    } catch { vault = null; $('#keyState').textContent = 'That isn\'t a Sleeve backup file'; }
    render();
  });
  render(); ethUsdP.then(render);

  const note = (t, cls = 'dim') => { const n = $('#note'); n.textContent = t; n.className = cls; };
  async function doLaunch() {
    const v = vals();
    if (!v.name) return note('Give it a name.', 'bad');
    if (!/^[A-Za-z0-9]{1,10}$/.test(v.tick)) return note('Tickers are 1 to 10 letters or numbers.', 'bad');
    if (!image) { const ph = $('#picHint'); ph.textContent = 'Add an image to launch'; ph.className = 'hint bad'; $('#pic').classList.add('need'); $('#imgFile').focus(); return note('Every coin needs an image.', 'bad'); }
    let buy; try { buy = parseEther(v.buy || '0'); } catch { return note('Check the dev buy amount.', 'bad'); }
    const go = $('#go'); go.disabled = true;
    try {
      await connect();
      const [live, fee, full] = await pub.readContract({ address: NET.launchpad, abi: LP, functionName: 'tickerStatus', args: [v.tick] });
      if (full) throw new Error(`There are already 3 live $${v.tick.toUpperCase()} coins.`);
      if (fee > 0n && !(await pvpAsk(live, fee))) { go.disabled = false; return note(''); }
      let uri = '';
      const about = $('#about').value.trim(), lx = normLink('x', $('#lx').value), ltg = normLink('tg', $('#ltg').value), lweb = normLink('web', $('#lweb').value);
      const badL = [[lx, 'X'], [ltg, 'Telegram'], [lweb, 'Website']].find((x) => x[0] === null);
      if (badL) { $('details.more').open = true; throw new Error(`Check the ${badL[1]} link.`); }
      let feeTo = '';
      if (v.fee && picked($('#feeTo')) === 'x') {
        const pf = $('#feeP').dataset.v, h = $('#feeX').value.trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\/+$/, '').toLowerCase();
        feeTo = pf + ':' + h;
      }
      if (image || about || lx || ltg || lweb || feeTo) {
        note('Saving the image and links…');
        const fd = new FormData(); if (feeTo) fd.append('feeTo', feeTo);
        fd.append('name', v.name); fd.append('symbol', v.tick); fd.append('description', about);
        fd.append('twitter', lx); fd.append('telegram', ltg); fd.append('website', lweb);
        if (image) fd.append('image', image);
        const r = await fetch('/api/pin', { method: 'POST', body: fd });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.uri) throw new Error(j.error || 'Couldn\'t save the image. Try again.');
        uri = j.uri;
      }
      // who the creator fee goes to: this wallet, another wallet, or an X account (stored as a hash of the handle)
      let creator = ZERO, handle = Z32;
      if (v.fee) {
        const to = picked($('#feeTo'));
        if (to === 'me') creator = me;
        else if (to === 'holders') creator = NET.buyback;
        else if (to === 'wallet') { const a = $('#feeAddr').value.trim(); if (!isAddress(a)) throw new Error('Check the wallet address for creator fees.'); creator = getAddress(a); }
        else {
          // X handles hash as they are (the research shares use the same form); other platforms carry a prefix
          const pf = $('#feeP').dataset.v, h = $('#feeX').value.trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\/+$/, '').toLowerCase();
          const ok = { x: /^[a-z0-9_]{1,15}$/, github: /^[a-z0-9-]{1,39}(\/[a-z0-9._-]{1,100})?$/, tiktok: /^[a-z0-9._]{2,24}$/, fomo: /^[a-z0-9_.]{1,32}$/ }[pf];
          if (!ok.test(h)) throw new Error('Check the account for creator fees.');
          handle = keccak256(new TextEncoder().encode(pf === 'x' ? h : `${pf}:${h}`));
        }
      }
      const p = { name: v.name, symbol: v.tick, creatorBps: v.fee * 100, creator, handle,
        vaultPubSeed: vault?.pubSeed || Z32, vaultRoot: vault?.root || Z32, startTick: START_TICKS[v.mc], maxLaunchFee: fee, uri };
      note('Confirm in your wallet…');
      const { request } = await pub.simulateContract({ address: NET.launchpad, abi: LP, functionName: 'launch', args: [p], value: buy + fee, account: me });
      const hash = await wallet.writeContract({ ...request, account: me, chain });
      note('Launching…');
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error('The launch failed onchain.');
      const ev = rc.logs.map((l) => { try { return decodeEventLog({ abi: LP, ...l }); } catch { return null; } }).find((e) => e?.eventName === 'Launched');
      const nc = getAddress(ev.args.coin);
      if (uri) { // show the image and links straight away, before any IPFS read
        const meta = { image: image ? URL.createObjectURL(image) : '', description: about, website: lweb || '', twitter: lx || '', telegram: ltg || '' };
        cache.set(nc, { coin: nc, name: v.name, symbol: v.tick, supply: 10n ** 27n, uri, meta, metaP: Promise.resolve(meta) });
      }
      location.hash = '#/coin/' + nc + '?new';
    } catch (e) { note(errText(e), 'bad'); }
    go.disabled = false;
  }
  function pvpAsk(live, fee) {
    return new Promise((res) => {
      const box = $('#pvp'), t = vals().tick.toUpperCase();
      $('#pvpText').textContent = `There ${live === 1n ? 'is already 1 live' : `are already ${live} live`} $${t} coin${live === 1n ? '' : 's'}. Launching another adds a ${formatEther(fee)} ETH launch fee. Proceed?`;
      $('#pvpGo').textContent = `Proceed for ${formatEther(fee)} ETH`;
      box.hidden = false; $('#pvpGo').focus();
      const done = (ok) => { box.hidden = true; $('#pvpGo').onclick = $('#pvpBack').onclick = null; if (!ok) $('#tick').focus(); res(ok); };
      $('#pvpGo').onclick = () => done(true); $('#pvpBack').onclick = () => done(false);
    });
  }
  $('#go').addEventListener('click', doLaunch);
}

const COIN_LABEL = () => ({ [getAddress(PM)]: 'Pool', ...(NET.ladder ? { [getAddress(NET.ladder)]: 'Sell range' } : {}), '0x000000000000000000000000000000000000dEaD': 'Burned', [ZERO]: 'Burned', ...(NET.launchpad ? { [getAddress(NET.launchpad)]: 'Launchpad' } : {}) });
const coinUi = { tf: 900, unit: 'usd', kind: 'mc', src: 'own', tab: 'trades', slip: 5 };
// ---------- coin page backdrop: volumetric light beams (one fragment shader, no libraries) ----------
const BEAMS_FS = `#version 300 es
precision highp float;uniform vec2 R,M;uniform float T,P,B,K,S;uniform vec3 C;out vec4 o;
float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float n2(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),f.x),mix(h21(i+vec2(0,1)),h21(i+1.),f.x),f.y);}
float fbm(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*n2(p);p=p*2.03+17.;a*=.5;}return s;}
void main(){
  vec2 p=(gl_FragCoord.xy-vec2(.5*R.x+M.x*R.x*.06,R.y*1.32))/R.y;float a=atan(p.x,-p.y)+S,r=length(p);
  float pul=P<4.?exp(-P*1.1)*K:0.;vec3 pc=mix(vec3(1.,.42,.22),vec3(.3,1.,.68),B);
  float ry=pow(fbm(vec2(a*7.,T*.08)),2.2)*1.8+pow(fbm(vec2(a*19.+3.,T*.13)),3.)*1.2;
  float fall=exp(-r*.8)*smoothstep(.2,.7,r)*.75;
  float dust=pow(h21(floor(gl_FragCoord.xy*.5)+floor(T*6.)),40.)*fall;
  vec3 col=C*ry*fall*(1.+pul*1.6)*.9+vec3(1)*ry*ry*fall*.15+C*dust*.7+pc*pul*ry*fall*.5+C*.25*exp(-r*r*3.);
  col=1.-exp(-col*.75);o=vec4(col,max(col.r,max(col.g,col.b))*.85);}`;
function hslRgb(h, s = 0.85, l = 0.6) { const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l); return [0, 8, 4].map((n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))); }
function mountBeams(host, h0) {
  const cv = document.createElement('canvas'), gl = cv.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: true });
  if (!gl) return null;
  const sh = (t, src) => { const x = gl.createShader(t); gl.shaderSource(x, src); gl.compileShader(x); return x; };
  const pr = gl.createProgram();
  gl.attachShader(pr, sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 p;void main(){gl_Position=vec4(p,0,1);}')); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, BEAMS_FS));
  gl.linkProgram(pr); if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return null;
  gl.useProgram(pr);
  const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const U = {}; ['R', 'M', 'T', 'P', 'B', 'K', 'S', 'C'].forEach((n) => (U[n] = gl.getUniformLocation(pr, n)));
  host.append(cv);
  let col = hslRgb(h0), P = 99, B = 1, K = 1, mx = 0, mt = 0, vis = true, raf = 0, last = performance.now();
  const t0 = last, io = new IntersectionObserver(([e]) => (vis = e.isIntersecting)); io.observe(host);
  const onMove = (e) => { const b = host.getBoundingClientRect(); mt = Math.max(-1, Math.min(1, ((e.clientX - b.left) / b.width) * 2 - 1)); };
  addEventListener('pointermove', onMove, { passive: true });
  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now; P += dt; mx += (mt - mx) * 0.04;
    if (!vis || document.hidden) return;
    const d = 1, w = Math.round(host.clientWidth * d), h = Math.round(host.clientHeight * d);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.uniform2f(U.R, w, h); gl.uniform2f(U.M, mx, 0); gl.uniform1f(U.T, (now - t0) / 1000);
    gl.uniform1f(U.P, P); gl.uniform1f(U.B, B); gl.uniform1f(U.K, K); gl.uniform1f(U.S, scrollY * 0.00022); gl.uniform3f(U.C, ...col); gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  raf = requestAnimationFrame(frame);
  return {
    pulse(buy = true, amp = 1) { P = 0; B = buy ? 1 : 0; K = amp; },
    setHue(h) { if (h != null) col = hslRgb(h); },
    destroy() { cancelAnimationFrame(raf); io.disconnect(); removeEventListener('pointermove', onMove); gl.getExtension('WEBGL_lose_context')?.loseContext(); cv.remove(); },
  };
}
async function pageCoin(addr, fresh = false) {
  if (!isAddress(addr)) { view().innerHTML = `<section class="wrap"><p class="bad">That isn't a coin address.</p></section>`; return; }
  const coin = getAddress(addr);
  view().innerHTML = `<section class="wrap"><p class="dim">Loading…</p></section>`;
  let info; // a coin launched seconds ago may not have reached every RPC node yet, so try a few times
  for (let i = 0; i < 6 && !info; i++) { try { info = await coinInfo(coin); } catch { await new Promise((r) => setTimeout(r, 1500)); } }
  if (!info) { view().innerHTML = `<section class="wrap"><p class="bad">Couldn't find that coin on ${NET.name}.</p></section>`; return; }
  const fees = await pub.readContract({ address: NET.launchpad, abi: parseAbi(['function fees() view returns (address)']), functionName: 'fees' }).catch(() => null);
  const feeBps = fees ? await pub.readContract({ address: fees, abi: FEES, functionName: 'feeBps', args: [coin] }).catch(() => null) : null;
  const ICON = {
    X: '<path d="M5 5l14 14M19 5L5 19"/>',
    Telegram: '<path d="M21 4L3 11l6 2 2 6 3-4 5 4z"/><path d="M9 13l12-9"/>',
    Website: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17"/>' };
  const share = `https://x.com/intent/post?text=${encodeURIComponent(`$${info.symbol} is live on Sleeve. Liquidity locked, break switch from day one.\n\n${coin}\n\nhttps://q-sleeve.fun/#/coin/${coin}`)}`;
  const ext = NET.test ? `<a href="${NET.explorer}/token/${coin}" target="_blank" rel="noopener">Etherscan</a>`
    : `<a href="https://dexscreener.com/ethereum/${coin}" target="_blank" rel="noopener">DexScreener</a><a href="https://gmgn.ai/eth/token/${coin}" target="_blank" rel="noopener">GMGN</a><a href="${NET.explorer}/token/${coin}" target="_blank" rel="noopener">Etherscan</a>`;
  const livePanel = fresh ? `<div class="live" role="status"><div class="lvt">$${esc(info.symbol.toUpperCase())} is live</div><p class="lvd" id="lvd"></p>
      <div class="links">${ext}<a href="${share}" target="_blank" rel="noopener" class="btn sm">Share on X</a></div></div>` : '';
  const seg = (id, opts, cur) => `<span class="seg" id="${id}" role="group">${opts.map(([v, t]) => `<button type="button" data-v="${v}" aria-pressed="${String(v) === String(cur)}">${t}</button>`).join('')}</span>`;
  view().innerHTML = `<section class="wrap">${livePanel}</section><section class="wrap cp">
  <header class="cph">
    <div class="cpl"><div class="cpid">${avatar(info.symbol, info)}<div class="cpn"><div class="cpt"><h1>${esc(info.name)}</h1><span class="socials" id="socials"></span></div>
      <span class="tick cptk"><i>$</i>${esc(info.symbol.toUpperCase())}</span><div class="cpa"><button type="button" class="chip" id="copy" title="Copy the contract address">${short(coin)}<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg></button><a class="chip" href="${share}" target="_blank" rel="noopener">Share</a></div></div></div><div class="feecard" id="feeCard" hidden></div></div>
    <div class="cps" aria-live="polite">
      <div><span class="lbl">Market cap</span><b id="sMc">…</b></div>
      <div><span class="lbl">24h</span><b id="sCh">…</b></div>
      <div><span class="lbl">24h volume</span><b id="sVol">…</b></div>
      <div><span class="lbl">Creator fees</span><b id="sFee">…</b></div>
      <div><span class="lbl">Holders</span><b id="sHold">…</b></div>
    </div>
  </header>
  <div class="cpg">
    <div class="cpl">
      <div class="chcard">
        <div class="chbar">${seg('cKind', [['mc', 'Market cap'], ['price', 'Price']], coinUi.kind)}${seg('cUnit', [['usd', 'USD'], ['eth', 'ETH']], coinUi.unit)}
          <span class="sp"></span>${seg('cTf', [[1, '1s'], [60, '1m'], [300, '5m'], [900, '15m'], [3600, '1h'], [14400, '4h'], [86400, 'D']], coinUi.tf)}${NET.test ? '' : seg('cSrc', [['own', 'Sleeve'], ['dex', `<img class="srcl" src="${LOGO_DEX}" alt="DexScreener" title="DexScreener">`]], coinUi.src) + `<a class="srcx" href="https://gmgn.ai/eth/token/${coin}" target="_blank" rel="noopener" title="Open on GMGN"><img class="srcl" src="${LOGO_GMGN}" alt="GMGN"></a>`}</div>
        <div class="chbody" id="chbody"><div id="lwc" class="lwc" aria-label="Chart"></div><div class="chtip" id="chtip"></div><p class="dim small chn" id="chnote">Loading trades…</p></div>
      </div>
      <div class="tabs" role="tablist" id="ctabs">
        <button type="button" role="tab" data-v="trades">Trades</button><button type="button" role="tab" data-v="holders">Holders <i id="hN"></i></button>
        <button type="button" role="tab" data-v="mine">Your trades</button><button type="button" role="tab" data-v="top">Top traders</button></div>
      <div id="tabv" class="tabv"></div>
    </div>
    <aside class="cpr">
      <div class="tpanel">
        <div class="tph">${seg('side', [['buy', 'Buy'], ['sell', 'Sell']], 'buy')}<span class="sp"></span>
          <div class="sortw"><button type="button" class="chip" id="slipB" aria-haspopup="true" aria-expanded="false" title="Slippage">Slippage <b id="slipV">${coinUi.slip}%</b></button>
          <div class="menu2" id="slipM" hidden>${[1, 3, 5, 10, 20].map((v) => `<button type="button" data-v="${v}">${v}%</button>`).join('')}</div></div></div>
        <label class="gf tbox"><span class="lbl" id="amtL">You pay</span><span class="row1"><input class="val" id="amt" inputmode="decimal" value="0.05" aria-labelledby="amtL"><span class="u sm" id="amtU">ETH</span></span>
          <span class="hint" id="balL">Balance –</span></label>
        <div class="qk" id="qk"></div>
        <div class="gf tbox out"><span class="lbl">You receive</span><span class="v" id="get">–</span></div>
        <dl class="tdl"><div><dt>Minimum received</dt><dd id="minR">–</dd></div><div><dt>Price impact</dt><dd id="imp">–</dd></div><div><dt>Fee</dt><dd>${feeBps != null ? (Number(feeBps) / 100).toFixed(1) + '%' : '–'}</dd></div></dl>
        <button type="button" class="btn wide" id="trade">Buy</button><p role="status" id="tnote" class="dim small"></p>
      </div>
      <div class="prot" id="prot">
        <div class="prh"><span class="lbl">Protected if curves break</span><b id="pPct">–</b></div>
        <i class="pbar"><i id="pBar"></i></i>
        <p class="hint">Share of coins in wallets that have a backup key.</p>
        <div class="pme"><div><span class="lbl">Your wallet</span><b id="pMe" class="dim2">Connect to check</b></div><a class="lnk" id="pAdd" href="./key.html" target="_blank" rel="noopener">Add backup key</a></div>
      </div>
      <div class="cinfo">
        <p class="about" id="about"></p>
        <div class="charts">${ext}</div>
        <dl class="tdl"><div hidden><dt>Uncollected fees</dt><dd><span id="cPend">–</span> <button type="button" class="lnk" id="cCol" hidden>Collect</button></dd></div><div><dt>You hold</dt><dd id="cBal">–</dd></div><div><dt>Contract</dt><dd><a href="${NET.explorer}/token/${coin}" target="_blank" rel="noopener">${short(coin)}</a></dd></div></dl>
        <div class="bb" id="bb" hidden><span class="lbl">Holder buyback</span><span id="bbv"></span><button type="button" class="lnk" id="bbGo" hidden>Burn now</button></div>
      </div>
    </aside>
  </div></section>`;
  const root = view(); glowCells(root);
  const segPick = (id, fn) => $(id)?.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; $(id).querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); fn(b.dataset.v); });
  const segVal = (id) => $(id).querySelector('[aria-pressed="true"]').dataset.v;
  let trades = [], loaded = false;
  const redraw = () => drawCandles(info, trades);
  segPick('#cKind', (v) => { coinUi.kind = v; redraw(); });
  segPick('#cUnit', (v) => { coinUi.unit = v; redraw(); });
  segPick('#cTf', (v) => { coinUi.tf = +v; redraw(); });
  segPick('#cSrc', (v) => { coinUi.src = v; showSrc(); });
  function showSrc() {
    const dex = coinUi.src !== 'own', body = $('#chbody');
    $$('#cKind,#cUnit,#cTf').forEach((x) => (x.style.visibility = dex ? 'hidden' : ''));
    body.querySelector('iframe')?.remove(); $('#lwc').style.display = dex ? 'none' : ''; $('#chtip').style.display = dex ? 'none' : '';
    if (dex) body.insertAdjacentHTML('afterbegin', coinUi.src === 'gmgn'
      ? '' : `<iframe class="chart" title="DexScreener chart" src="https://dexscreener.com/ethereum/${coin}?embed=1&theme=dark&info=0&trades=0"></iframe>`);
    else redraw();
  }
  if (coinUi.src !== 'own' && !NET.test) showSrc();
  // tabs
  const setTab = (v) => { coinUi.tab = v; $$('#ctabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.v === v))); drawTab(); };
  $('#ctabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.v); });
  let holders = null;
  async function drawTab() {
    const v = $('#tabv'); if (!v) return; const now = Date.now() / 1000;
    if (coinUi.tab === 'holders') {
      if (!holders) { v.innerHTML = '<p class="dim small pad">Loading holders…</p>'; return; }
      const lab = COIN_LABEL(), sup = Number(formatEther(info.supply));
      v.innerHTML = `<div class="lrow lh"><span>#</span><span>Wallet</span><span>Share</span><span>Amount</span></div>` + holders.slice(0, 50).map(([a, b], i) => {
        const p = Number(formatEther(b)) / sup * 100;
        return `<a class="lrow" href="${NET.explorer}/token/${coin}?a=${a}" target="_blank" rel="noopener"><span class="dim2">${i + 1}</span><span>${lab[a] ? `<i class="tag">${lab[a]}</i>` : short(a)}${me && a === me ? ' <i class="tag you">You</i>' : ''}</span>
          <span><i class="bar"><i style="width:${Math.min(100, p).toFixed(2)}%"></i></i>${p.toFixed(2)}%</span><span>${big(coinsOf(b))}</span></a>`;
      }).join('');
      return;
    }
    const withWho = trades.filter((t) => t.who !== undefined);
    if (coinUi.tab === 'top') {
      const by = new Map();
      for (const t of withWho) { if (!t.who) continue; const r = by.get(t.who) || { buy: 0n, sell: 0n, n: 0 }; t.buy ? (r.buy += t.eth) : (r.sell += t.eth); r.n++; by.set(t.who, r); }
      const rows = [...by].map(([w, r]) => ({ w, ...r, pnl: r.sell - r.buy })).sort((a, b) => (b.buy + b.sell > a.buy + a.sell ? 1 : -1)).slice(0, 25);
      v.innerHTML = rows.length ? `<div class="lrow lt lh"><span>Wallet</span><span>Bought</span><span>Sold</span><span>Net ETH</span><span class="hide-s">Trades</span></div>` + rows.map((r) =>
        `<a class="lrow lt" href="${NET.explorer}/address/${r.w}" target="_blank" rel="noopener"><span>${short(r.w)}${me && r.w === me ? ' <i class="tag you">You</i>' : ''}</span><span>${eth(r.buy, 3)}</span><span>${eth(r.sell, 3)}</span>
         <span class="${r.pnl >= 0n ? 'good' : 'bad'}">${r.pnl >= 0n ? '+' : '−'}${eth(r.pnl < 0n ? -r.pnl : r.pnl, 3)}</span><span class="hide-s dim2">${r.n}</span></a>`).join('') : '<p class="dim small pad">Loading traders…</p>';
      return;
    }
    let list = trades.slice().reverse();
    if (coinUi.tab === 'mine') { if (!me) { v.innerHTML = '<p class="dim small pad"><button type="button" class="lnk" id="tcon">Connect</button> to see your trades.</p>'; $('#tcon').onclick = () => connect().then(drawTab).catch((e) => alertNote(errText(e))); return; } list = list.filter((t) => t.who === me); }
    list = list.slice(0, 80);
    const usdOf = (t) => Number(formatEther(t.eth)) * ethUsd, maxU = Math.max(...list.map(usdOf), 1);
    const when = (ts) => new Date(ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const arrow = (b) => `<i class="tx-ic ${b ? 'up' : 'dn'}"><svg viewBox="0 0 16 16" width="12" height="12"><path d="${b ? 'M8 13V3M3.5 7.5 8 3l4.5 4.5' : 'M8 3v10M3.5 8.5 8 13l4.5-4.5'}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></i>`;
    const ext = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M9 3h4v4M13 3 7 9M11 9.5V13H3V5h3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    v.innerHTML = list.length ? `<div class="trw th"><span>Date</span><span>Type</span><span>USD</span><span>${esc(info.symbol.toUpperCase())}</span><span>ETH</span><span>Price</span><span>Trader</span><span></span></div>` + list.map((t) => {
      const u = usdOf(t), px = u / Number(formatEther(t.coins)), k = t.buy ? 'b' : 's';
      return `<div class="trw ${k}"><span class="tdt">${when(t.ts)}</span><span class="tty">${arrow(t.buy)}${t.buy ? 'Buy' : 'Sell'}</span>
        <span class="tus"><i class="tbar" style="width:${Math.max(2, u / maxU * 100).toFixed(1)}%"></i><em>${ethUsd ? u.toLocaleString('en-GB', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) : '–'}</em></span>
        <span>${big(coinsOf(t.coins))}</span><span>${Number(formatEther(t.eth)).toFixed(4)}</span><span>${ethUsd ? '$' + tinyNum(px) : '–'}</span>
        <span class="ttr">${t.who ? `<a href="${NET.explorer}/address/${t.who}" target="_blank" rel="noopener">${t.who.slice(2, 8)}</a>${me && t.who === me ? ' <i class="tag you">You</i>' : ''}` : '…'}</span>
        <a class="txl" href="${NET.explorer}/tx/${t.tx}" target="_blank" rel="noopener" title="View transaction">${ext}</a></div>`;
    }).join('') : `<p class="dim small pad">${!loaded ? 'Loading trades…' : coinUi.tab === 'mine' ? 'No trades from this wallet yet.' : 'No trades yet.'}</p>`;
  }
  setTab(coinUi.tab === 'holders' || coinUi.tab === 'top' || coinUi.tab === 'mine' ? coinUi.tab : 'trades');
  // copy + metadata
  $('#copy').addEventListener('click', () => { navigator.clipboard?.writeText(coin); const c = $('#copy'); c.classList.add('ok'); setTimeout(() => c.classList.remove('ok'), 1200); alertNote('Contract address copied'); });
  info.metaP?.then((m) => {
    if (!m || !$('#about')) return;
    $('#about').textContent = m.description; if ($('#lvd')) $('#lvd').textContent = m.description;
    if (m.image) document.querySelectorAll(`[data-av="${coin}"]`).forEach((el) => { el.innerHTML = `<img src="${esc(m.image)}" alt="">`; });
    const L = [['X', m.twitter], ['Telegram', m.telegram], ['Website', m.website]].filter((x) => x[1]);
    $('#socials').innerHTML = L.map(([t, u], i) => `<a class="soc" href="${esc(u)}" target="_blank" rel="noopener nofollow" aria-label="${t}" title="${t}" style="--d:${i * 0.15}s"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">${ICON[t]}</svg></a>`).join('');
  });
  // trade panel
  const amt = $('#amt');
  let bal = 0n, ethBal = 0n, quoteOut = 0n, qseq = 0, spot = 0n;
  const side = () => segVal('#side');
  const slipB = $('#slipB'), slipM = $('#slipM');
  slipB.addEventListener('click', () => { slipM.hidden = !slipM.hidden; slipB.setAttribute('aria-expanded', String(!slipM.hidden)); });
  slipM.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; coinUi.slip = +b.dataset.v; $('#slipV').textContent = coinUi.slip + '%'; slipM.hidden = true; slipB.setAttribute('aria-expanded', 'false'); quote(); });
  function paintBal() {
    const buy = side() === 'buy';
    $('#balL').textContent = me ? `Balance ${buy ? eth(ethBal, 4) + ' ETH' : big(coinsOf(bal)) + ' $' + info.symbol.toUpperCase()}` : 'Balance: connect a wallet';
  }
  function paintSide() {
    const buy = side() === 'buy';
    $('#amtL').textContent = buy ? 'You pay' : 'You sell'; $('#amtU').textContent = buy ? 'ETH' : '$' + info.symbol.toUpperCase();
    $('#trade').textContent = buy ? 'Buy' : 'Sell'; $('#trade').classList.toggle('sellb', !buy);
    $('#qk').innerHTML = (buy ? ['0.01', '0.05', '0.1', '0.5'].map((v) => `<button type="button" data-v="${v}">${v} ETH</button>`) : ['25%', '50%', '75%', '100%'].map((v) => `<button type="button" data-v="${v}">${v === '100%' ? 'Max' : v}</button>`)).join('');
    amt.value = buy ? '0.05' : '50%'; paintBal(); quote();
  }
  $('#qk').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { amt.value = b.dataset.v; quote(); } });
  segPick('#side', paintSide);
  function amountIn() {
    const s = amt.value.trim();
    if (side() === 'sell' && s.endsWith('%')) return bal * BigInt(Math.round(Math.min(100, parseFloat(s) || 0) * 100)) / 10000n;
    try { return parseEther(s || '0'); } catch { return 0n; }
  }
  async function quote() {
    const my = ++qseq, a = amountIn(), buy = side() === 'buy';
    const clear = (t) => { quoteOut = 0n; setOut($('#get'), t); $('#minR').textContent = '–'; $('#imp').textContent = '–'; };
    if (!a) return clear('–');
    try {
      const { result } = await pub.simulateContract({ address: NET.quoter, abi: QT, functionName: 'quoteExactInputSingle',
        args: [{ poolKey: keyOf(coin), zeroForOne: buy, exactAmount: a, hookData: '0x' }], account: me || ZERO });
      if (my !== qseq) return;
      quoteOut = result[0];
      const min = quoteOut * BigInt(100 * (100 - coinUi.slip)) / 10000n, sym = ' $' + info.symbol.toUpperCase();
      setOut($('#get'), buy ? big(coinsOf(quoteOut)) + sym : eth(quoteOut, 5) + ' ETH');
      $('#minR').textContent = buy ? big(coinsOf(min)) + sym : eth(min, 5) + ' ETH';
      if (spot) { // spot = market cap in wei for the whole supply; compare what you get with the price before the trade
        const fair = buy ? Number(a) * Number(info.supply) / Number(spot) : Number(a) * Number(spot) / Number(info.supply);
        const imp = Math.max(0, 1 - Number(quoteOut) / fair) * 100; const el = $('#imp');
        el.textContent = imp < 0.01 ? '<0.01%' : imp.toFixed(2) + '%'; el.className = imp > 15 ? 'bad' : imp > 5 ? 'warm' : '';
      }
    } catch { if (my === qseq) clear('Too big for the pool'); }
  }
  let qt; amt.addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(quote, 200); });
  const tn = (t, cls = 'dim small') => { const n = $('#tnote'); n.textContent = t; n.className = cls; };
  async function protFill() {
    const p = tradeCache.get(coin)?.shielded;
    if ($('#pPct') && p != null) { $('#pPct').textContent = Math.round(p) + '%'; $('#pBar').style.width = Math.min(100, p) + '%'; }
    if (me && NET.registry && $('#pMe')) {
      const [reg, lock] = await Promise.all(['isRegistered', 'isLocked'].map((f) => pub.readContract({ address: NET.registry, abi: REGV, functionName: f, args: [me] }).catch(() => false)));
      $('#pMe').textContent = lock ? 'Locked to your key' : reg ? 'Protected' : 'Not protected';
      $('#pMe').className = reg || lock ? 'good' : 'warm'; $('#pAdd').hidden = reg || lock;
    }
  }
  async function refresh() {
    protFill().catch(() => {});
    if (!$('#sMc')) return;
    try { await ethUsdP; spot = await mcOf(info); setOut($('#sMc'), mcap(spot)); } catch {}
    if (me) {
      [bal, ethBal] = await Promise.all([pub.readContract({ address: coin, abi: ERC20, functionName: 'balanceOf', args: [me] }), pub.getBalance({ address: me })]);
      if ($('#cBal')) $('#cBal').textContent = big(coinsOf(bal)) + (spot ? ` · ${mcap(bal * spot / info.supply)}` : '');
      paintBal();
    }
    try { // fees this coin has earned but nobody has passed on yet; anyone can collect them
      const pend = await pub.readContract({ address: NET.launchpad, abi: LPF, functionName: 'pending', args: [coin] });
      // only people the fees go to (and the Sleeve team) see the uncollected amount and can push it out
      const mine = me && (TEAM.includes(me) || await (async () => {
        const [, , cr, hd, ln] = await pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'coins', args: [coin] });
        if (getAddress(cr) === me || getAddress(ln) === me) return true;
        return hd !== Z32 && getAddress(await pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'boundTo', args: [hd] })) === me;
      })().catch(() => false));
      const row = $('#cPend')?.closest('div'); if (row) row.hidden = !mine;
      if (mine && $('#cPend')) { $('#cPend').textContent = eth(pend, 4) + ' ETH'; $('#cCol').hidden = pend < 1000000000000000n; }
    } catch {}
    if (NET.buyback && $('#bb')) try {
      const [pot, burned, last] = await Promise.all(['pot', 'burned', 'lastBurn'].map((f) => pub.readContract({ address: NET.buyback, abi: BB, functionName: f, args: [coin] })));
      if (pot || burned) {
        $('#bb').hidden = false;
        $('#bbv').textContent = `${big(coinsOf(burned))} burned${pot ? ` · ${(Number(pot) / 1e18).toFixed(4)} ETH waiting` : ''}`;
        $('#bbGo').hidden = pot < 2000000000000000n || Date.now() / 1000 < Number(last) + 3 * 86400;
      }
    } catch {}
  }
  $('#cCol')?.addEventListener('click', async () => {
    const b = $('#cCol'); b.disabled = true; b.textContent = 'Collecting…';
    try { await connect(); await send({ address: NET.launchpad, abi: LPF, functionName: 'distribute', args: [coin] }); b.textContent = 'Collected'; refresh(); }
    catch (e) { b.textContent = 'Collect'; b.disabled = false; alertNote(errText(e)); }
  });
  $('#bbGo')?.addEventListener('click', async () => {
    const b = $('#bbGo'); b.disabled = true; b.textContent = 'Burning…';
    try {
      const { result } = await pub.simulateContract({ address: NET.buyback, abi: BB, functionName: 'burn', args: [coin, 0n], account: me });
      await send({ address: NET.buyback, abi: BB, functionName: 'burn', args: [coin, result * 99n / 100n] }); b.textContent = 'Burned'; refresh();
    } catch { b.textContent = 'Burn now'; b.disabled = false; }
  });
  $('#trade').addEventListener('click', async () => {
    const b = $('#trade'); b.disabled = true; tn('');
    try {
      await connect(); await refresh();
      const buy = side() === 'buy', a = amountIn();
      if (!a) throw new Error('Enter an amount.');
      if (buy && a > ethBal) throw new Error('Not enough ETH in this wallet.');
      await quote(); if (!quoteOut) throw new Error('No quote for that amount.');
      if (!buy && a > bal) throw new Error('You don\'t hold that many.');
      if (!buy) {
        if ((await pub.readContract({ address: coin, abi: ERC20, functionName: 'allowance', args: [me, PERMIT2] })) < a) { tn('Approve the coin in your wallet…'); await send({ address: coin, abi: ERC20, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] }); }
        const [al, exp] = await pub.readContract({ address: PERMIT2, abi: P2, functionName: 'allowance', args: [me, coin, NET.router] });
        if (al < a || exp < Date.now() / 1000 + 600) { tn('Approve the router in your wallet…'); await send({ address: PERMIT2, abi: P2, functionName: 'approve', args: [coin, NET.router, maxUint160, Math.floor(Date.now() / 1000) + 30 * 86400] }); }
      }
      const min = quoteOut * BigInt(100 * (100 - coinUi.slip)) / 10000n;
      const swap = encodeAbiParameters([{ type: 'tuple', components: [{ ...KEY_T, name: 'poolKey' }, { name: 'zeroForOne', type: 'bool' }, { name: 'amountIn', type: 'uint128' }, { name: 'amountOutMinimum', type: 'uint128' }, { name: 'hookData', type: 'bytes' }] }],
        [{ poolKey: keyOf(coin), zeroForOne: buy, amountIn: a, amountOutMinimum: min, hookData: '0x' }]);
      const [payC, getC] = buy ? [ZERO, coin] : [coin, ZERO];
      const settle = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [payC, a]);
      const take = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getC, min]);
      const input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], ['0x060c0f', [swap, settle, take]]);
      tn('Confirm in your wallet…');
      await send({ address: NET.router, abi: UR, functionName: 'execute', args: ['0x10', [input], BigInt(Math.floor(Date.now() / 1000) + 600)], value: buy ? a : 0n });
      tn('Done.', 'good small'); await refresh(); quote(); load();
    } catch (e) { tn(errText(e), 'bad small'); }
    b.disabled = false;
  });
  // data
  async function stats() {
    const cut = Date.now() / 1000 - 86400, recent = trades.filter((t) => t.ts >= cut);
    const before = [...trades].reverse().find((t) => t.ts < cut), base = before ? before.mc : trades[0]?.mc;
    if (spot && base) { const ch = (Number(spot) / Number(base) - 1) * 100; const el = $('#sCh'); el.textContent = `${ch >= 0 ? '+' : ''}${ch.toFixed(1)}%`; el.className = ch >= 0 ? 'good' : 'bad'; }
    else $('#sCh').textContent = '–';
    const vol = recent.reduce((s, t) => s + t.eth, 0n); $('#sVol').textContent = ethUsd ? '$' + Math.round(Number(formatEther(vol)) * ethUsd).toLocaleString('en-GB') : eth(vol, 3) + ' ETH';
  }
  async function creatorFees() {
    if (!NET.fees) return $('#sFee').textContent = '–';
    try {
      const ev = parseAbi(['event Collected(address indexed coin, uint256 total, uint256 platform, uint256 research, uint256 alarm, uint256 creator)'])[0];
      const from = trades.length ? trades[0].block : NET.fromBlock || 0n, head = await pub.getBlockNumber(); let sum = 0n;
      for (let lo = from; lo <= head; lo += 9001n) { const hi = lo + 9000n < head ? lo + 9000n : head; const got = await pub.getLogs({ address: NET.fees, event: ev, args: { coin }, fromBlock: lo, toBlock: hi }); for (const l of got) sum += l.args.creator; }
      const [, bps] = await pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'coins', args: [coin] });
      const pend = await pub.readContract({ address: NET.launchpad, abi: LPF, functionName: 'pending', args: [coin] });
      sum += pend * BigInt(bps) / BigInt(100 + 30 + Number(bps));
      $('#sFee').textContent = ethUsd ? '$' + Math.round(Number(formatEther(sum)) * ethUsd).toLocaleString('en-GB') : eth(sum, 3) + ' ETH';
      $('#sFee').title = eth(sum, 4) + ' ETH';
    } catch { $('#sFee').textContent = '–'; }
  }
  // Who this coin's creator fees go to. An account is stored onchain only as a hash, so the name shown is one that
  // hashes to it: the account the creator named at launch (saved with the coin's links), the coin's own X, or a known one.
  async function feeRecipient() {
    if (!NET.fees) return;
    const PL = { ...PLAT, fomo: 'Fomo' };
    const card = $('#feeCard'); if (!card) return;
    const XLOGO = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.68l7.73-8.84L1.25 2.25h6.83l4.71 6.23zm-1.16 17.52h1.83L7.08 4.13H5.12z"/></svg>';
    try {
      const [, bps, creator, handle] = await pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'coins', args: [coin] });
      if (!bps) { card.hidden = true; return; }
      const pend = await pub.readContract({ address: NET.launchpad, abi: LPF, functionName: 'pending', args: [coin] }).catch(() => 0n);
      const share = pend * BigInt(bps) / BigInt(100 + 30 + Number(bps));   // this coin's creator share still in the pool
      let ico, who, sub, amt = null, cta = '', xh = '';
      if (handle !== Z32) {
        const m = (await info.metaP?.catch(() => null)) || info.meta || {};
        const own = /(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/i.exec(m.twitter || '')?.[1];
        const tries = [m.feeTo, own && 'x:' + own, 'x:vitalikbuterin', 'x:ethereum', 'x:projecteleven'].filter(Boolean).map((t) => String(t).toLowerCase());
        const hit = tries.map((t) => { const [pf, ...h] = t.split(':'); return { pf, h: h.join(':') }; }).find((t) => PL[t.pf] && handleHash(t.pf, t.h) === handle);
        const [owed, bound] = await Promise.all([
          pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'owedToHandle', args: [handle] }).catch(() => 0n),
          pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'boundTo', args: [handle] }).catch(() => ZERO)]);
        amt = owed + (bound === ZERO ? share : 0n);
        const url = hit ? { x: 'https://x.com/', github: 'https://github.com/', tiktok: 'https://www.tiktok.com/@', fomo: 'https://fomo.family/' }[hit.pf] + hit.h : '';
        ico = !hit || hit.pf === 'x' ? XLOGO : `<b>${PL[hit.pf][0]}</b>`; if (hit?.pf === 'x') xh = hit.h;
        who = hit ? `<a href="${url}" target="_blank" rel="noopener">${hit.pf === 'github' ? '' : '@'}${esc(hit.h)}</a>` : 'an account';
        sub = bound !== ZERO ? `Linked to ${short(bound)}` : '';
        if (bound === ZERO || owed) cta = `<a class="fcta" href="#/fees">${bound === ZERO ? 'Claim' : 'Withdraw'}</a>`;
      } else if (creator === NET.buyback) {
        ico = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 3v18M5 10l7-7 7 7" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
        who = 'Holders'; sub = 'Bought back and burnt';
      } else {
        ico = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M16 12.5h2" stroke="currentColor" stroke-width="1.8"/></svg>';
        who = `<a href="${NET.explorer}/address/${creator}" target="_blank" rel="noopener">${short(creator)}</a>`;
        const owedW = await pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'owedToWallet', args: [creator] }).catch(() => 0n);
        amt = owedW + share; sub = 'Creator wallet';
      }
      let head;
      if (xh) {   // an X account: show it the way X does, picture, name, handle
        const p = await fetch('/api/x/' + xh).then((r) => r.json()).catch(() => ({ handle: xh, avatar: '' }));
        head = `<a class="xc-top" href="https://x.com/${esc(p.handle || xh)}" target="_blank" rel="noopener">
          <span class="xc-av"><i>${esc((p.name || p.handle || xh)[0].toUpperCase())}</i><img src="/api/x/${esc(xh)}/pic" alt="" onerror="this.remove()"></span>
          <span class="xc-id"><b>${esc(p.name || p.handle || xh)}</b><span>@${esc(p.handle || xh)}</span>${p.followers ? `<span class="xc-f"><b>${big(p.followers)}</b> Followers</span>` : ''}</span>
          <span class="xc-x">${XLOGO}</span></a>`;
      } else head = `<span class="xc-top"><span class="fico">${ico}</span><span class="xc-id"><b>${who}</b><span>${sub}</span></span></span>`;
      card.innerHTML = head + `<span class="xc-foot"><span class="xc-l">Creator fees${xh && sub ? ` · ${sub}` : ''}</span>`
        + (amt != null ? `<span class="xc-amt"><b>${eth(amt, 4)}</b> ETH waiting</span>` : '<span></span>') + cta + `</span>`;
      card.hidden = false;
    } catch {}
  }
  async function loadHolders() {
    try { holders = await holdersOf(info, trades[0]?.block); $('#sHold').textContent = String(holders.length); $('#hN').textContent = holders.length; if (coinUi.tab === 'holders') drawTab(); } catch { $('#sHold').textContent = '–'; }
  }
  async function load() {
    try {
      await ethUsdP; trades = await loadTrades(info); loaded = true; redraw(); stats(); drawTab();
      await whoOf(trades, () => { if (coinUi.tab !== 'holders') drawTab(); });
    } catch { if ($('#chnote')) $('#chnote').textContent = "Couldn't load trades right now."; }
  }
  // Living backdrop: light beams falling from above the header in the coin's colour; every new trade flashes them.
  let fx = null, seenN = -1;
  document.getElementById('cpfx')?.remove();
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const host = document.createElement('div');
    fx = SPACE ? { pulse: (b, a) => SPACE?.pulse(b, a), setHue: (h) => SPACE?.setHue(h), destroy: () => SPACE?.setHue(null) } : null;
    if (fx) {
      fx.setHue(hue(coin));
      imgHue(info.meta?.image).then((h) => fx?.setHue(h));
      setTimeout(() => { const last = trades[trades.length - 1]; fx?.pulse(last ? last.buy : true, 0.8); }, 700);
      const off = () => { if (location.hash.includes(coin)) return; fx?.destroy(); fx = null; host.remove(); removeEventListener('hashchange', off); };
      addEventListener('hashchange', off);
    }
  }
  const waves = () => {
    if (seenN >= 0 && trades.length > seenN) trades.slice(seenN).slice(-4).forEach((t, i) => setTimeout(() => {
      const e = Number(formatEther(t.eth)); fx?.pulse(t.buy, Math.min(1.8, Math.max(0.6, 0.9 + Math.log10(Math.max(e, 0.001) / 0.05) * 0.4)));
    }, i * 1100));
    seenN = trades.length;
  };
  paintSide();
  await refresh(); quote(); await load(); waves(); creatorFees(); feeRecipient(); loadHolders();
  const iv = setInterval(async () => { if (!location.hash.includes(coin)) return clearInterval(iv); refresh(); await load(); waves(); }, 15000);
  const hv = setInterval(() => { if (!location.hash.includes(coin)) return clearInterval(hv); loadHolders(); creatorFees(); }, 120000);
}

// ---------- trades: the pool's own Swap events from Uniswap's PoolManager ----------
const PM = { sepolia: '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543', mainnet: '0x000000000004444c5dc75cB358380D2e3dE08A90' }[NET_KEY];
const EV_SWAP = parseAbi(['event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'])[0];
const tradeCache = new Map(); // coin -> { from, trades: [] , head }
const blockTime = new Map();
async function timeOf(b) { if (!blockTime.has(b)) blockTime.set(b, pub.getBlock({ blockNumber: b }).then((x) => Number(x.timestamp))); return blockTime.get(b); }
async function launchBlock(coin) {
  const head = await pub.getBlockNumber(); const from = NET.fromBlock || 0n;
  for (let to = head, n = 0; to >= from && n < 60; n++) {
    const lo = to - 9000n > from ? to - 9000n : from;
    const got = await pub.getLogs({ address: NET.launchpad, event: EV_LAUNCH, args: { coin }, fromBlock: lo, toBlock: to }).catch(() => null);
    if (got?.length) return got[0].blockNumber;
    to = lo - 1n;
  }
  return head - 50000n;
}
// Block times: one real timestamp per load, then 12 s per block back from it (close enough for candles and "ago").
let headTs = null;
async function tsOfBlock(b) {
  const now = Date.now();
  if (!headTs || now - headTs.at > 30000) { const blk = await pub.getBlock(); headTs = { n: blk.number, ts: Number(blk.timestamp), at: now }; }
  return headTs.ts - Number(headTs.n - b) * 12;
}
async function loadTrades(info) {
  const coin = info.coin, id = poolId(coin);
  let st = tradeCache.get(coin);
  if (!st) {
    // The server keeps every coin's trades and holders: start from its copy, then only read the blocks since.
    st = { from: null, trades: [] };
    try {
      const r = await fetch('/api/coin/' + coin);
      if (r.ok) {
        const d = await r.json();
        st.trades = d.trades.map((t) => ({ buy: t.buy, eth: BigInt(t.eth), coins: BigInt(t.coins), mc: mcWei(info.supply, BigInt(t.sqrtP)), block: BigInt(t.block),
          tx: t.tx, idx: t.idx, ts: t.ts || undefined, who: t.who ? getAddress(t.who) : undefined }));
        st.from = st.srvFrom = BigInt(d.head) + 1n; st.srvHolders = d.holders; st.shielded = d.shielded;
      }
    } catch {}
    if (st.from == null) st.from = await launchBlock(coin);
    tradeCache.set(coin, st);
  }
  const head = await pub.getBlockNumber();
  for (let lo = st.from; lo <= head; lo += 9001n) {
    const hi = lo + 9000n < head ? lo + 9000n : head;
    let got; for (let i = 0; i < 3 && !got; i++) got = await pub.getLogs({ address: PM, event: EV_SWAP, args: { id }, fromBlock: lo, toBlock: hi }).catch(() => null);
    if (!got) break;
    for (const l of got) {
      const a0 = l.args.amount0, a1 = l.args.amount1, buy = a0 < 0n;
      st.trades.push({ buy, eth: buy ? -a0 : a0, coins: buy ? a1 : -a1, mc: mcWei(info.supply, l.args.sqrtPriceX96), block: l.blockNumber, tx: l.transactionHash, idx: l.logIndex });
    }
    st.from = hi + 1n;
  }
  for (const t of st.trades) t.ts ??= await tsOfBlock(t.block);
  return st.trades;
}
// Who made each trade: the transaction's sender. Looked up a few at a time, newest first, and kept.
const whoCache = new Map();
async function whoOf(trades, onBatch) {
  const todo = [...trades].reverse().filter((t) => t.who === undefined);
  for (let i = 0; i < todo.length; i += 12) {
    await Promise.all(todo.slice(i, i + 12).map(async (t) => {
      if (!whoCache.has(t.tx)) whoCache.set(t.tx, pub.getTransaction({ hash: t.tx }).then((x) => getAddress(x.from)).catch(() => null));
      t.who = await whoCache.get(t.tx);
    }));
    onBatch?.();
  }
}
// Holders from the coin's own Transfer events since launch.
const EV_XFER = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])[0];
const holderCache = new Map();
async function holdersOf(info, fromBlock) {
  let st = holderCache.get(info.coin);
  if (!st) {
    const srv = tradeCache.get(info.coin);
    st = srv?.srvHolders ? { from: srv.srvFrom, bal: new Map(srv.srvHolders.map(([a, v]) => [getAddress(a), BigInt(v)])) }
      : { from: fromBlock ?? await launchBlock(info.coin), bal: new Map() };
    holderCache.set(info.coin, st);
  }
  const head = await pub.getBlockNumber();
  for (let lo = st.from; lo <= head; lo += 9001n) {
    const hi = lo + 9000n < head ? lo + 9000n : head;
    let got; for (let i = 0; i < 3 && !got; i++) got = await pub.getLogs({ address: info.coin, event: EV_XFER, fromBlock: lo, toBlock: hi }).catch(() => null);
    if (!got) break;
    for (const l of got) {
      const f = getAddress(l.args.from), t = getAddress(l.args.to), v = l.args.value;
      if (f !== ZERO) st.bal.set(f, (st.bal.get(f) || 0n) - v);
      st.bal.set(t, (st.bal.get(t) || 0n) + v);
    }
    st.from = hi + 1n;
  }
  return [...st.bal].filter(([a, b]) => b > 0n && a !== ZERO).sort((a, b) => (b[1] > a[1] ? 1 : -1));
}
// Candles from the pool's own trades (each bucket opens where the last one closed), drawn with TradingView's
// open-source Lightweight Charts: crosshair, zoom and pan, volume, and an OHLC legend like DexScreener's.
let LW = null;
const TFL = { 1: '1s', 60: '1m', 300: '5m', 900: '15m', 3600: '1h', 14400: '4h', 86400: 'D' };
function chartFmt(usd) {
  return (v) => {
    const p = usd ? '$' : '', sfx = usd ? '' : ' Ξ', a = Math.abs(v);
    if (coinUi.kind === 'price') return a && a < 0.001 ? p + tinyNum(a) + sfx : p + a.toPrecision(4) + sfx;
    return p + (a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(2) + 'K' : a.toFixed(usd ? 2 : 4)) + sfx;
  };
}
// 0.00006279 -> 0.0₄6279 (subscript = zeros after the point), as DexScreener writes tiny prices
function tinyNum(v) {
  const e = Math.floor(Math.log10(v)), z = -e - 1;
  return z < 3 ? v.toPrecision(4) : `0.0${String(z).split('').map((d) => '₀₁₂₃₄₅₆₇₈₉'[d]).join('')}${Math.round(v / 10 ** (e - 3))}`;
}
function drawCandles(info, trades) {
  const el = $('#lwc'); if (!el || el.style.display === 'none') return;
  const note = $('#chnote');
  if (!trades.length) { note.textContent = 'No trades yet'; return; }
  note.textContent = '';
  if (!LW || LW.el !== el) {
    try { LW?.chart.remove(); } catch {}
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#7F90B0', fontFamily: 'Oxanium, system-ui, sans-serif', fontSize: 11, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(143,193,255,0.035)' }, horzLines: { color: 'rgba(143,193,255,0.05)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.24 } },
      timeScale: { borderVisible: false, timeVisible: true, rightOffset: 6, barSpacing: 9, minBarSpacing: 2, maxBarSpacing: 22 },
      crosshair: { mode: CrosshairMode.Normal,
        vertLine: { color: 'rgba(207,230,255,0.3)', style: 3, labelBackgroundColor: '#1C2747' },
        horzLine: { color: 'rgba(207,230,255,0.3)', style: 3, labelBackgroundColor: '#1C2747' } },
      localization: { timeFormatter: (t) => new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...(coinUi.tf < 60 ? { second: '2-digit' } : {}) }) },
    });
    const candles = chart.addSeries(CandlestickSeries, { upColor: '#2EBD85', downColor: '#F6465D', borderVisible: false, wickUpColor: '#2EBD85', wickDownColor: '#F6465D', priceLineStyle: 2 });
    const vol = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    LW = { chart, candles, vol, el, key: '', sym: info.symbol.toUpperCase() };
    chart.subscribeCrosshairMove((p) => chartLegend(p?.time));
  }
  const usd = coinUi.unit === 'usd' && ethUsd, sup = Number(formatEther(info.supply));
  const val = (mc) => { let v = Number(formatEther(mc)); if (coinUi.kind === 'price') v /= sup; return usd ? v * ethUsd : v; };
  const tf = coinUi.tf, B = [];
  let prev = val(trades[0].mc);
  for (const t of trades) {
    if (!t.ts) continue;
    const k = Math.floor(t.ts / tf) * tf, v = val(t.mc), e = Number(formatEther(t.eth)) * (usd ? ethUsd : 1);
    let c = B[B.length - 1];
    if (!c || c.t !== k) { c = { t: k, o: prev, h: Math.max(prev, v), l: Math.min(prev, v), c: v, vol: 0, buys: 0, sells: 0 }; B.push(c); }
    c.h = Math.max(c.h, v); c.l = Math.min(c.l, v); c.c = v; c.vol += e; t.buy ? c.buys++ : c.sells++; prev = v;
  }
  const fmt = chartFmt(usd);
  LW.fmt = fmt; LW.B = B; LW.usd = usd;
  LW.candles.applyOptions({ priceFormat: { type: 'custom', formatter: fmt, minMove: 1e-12 } });
  LW.chart.applyOptions({ timeScale: { secondsVisible: tf < 60 } });
  LW.candles.setData(B.map((c) => ({ time: c.t, open: c.o, high: c.h, low: c.l, close: c.c })));
  LW.vol.setData(B.map((c) => ({ time: c.t, value: c.vol, color: c.c >= c.o ? 'rgba(46,189,133,0.42)' : 'rgba(246,70,93,0.42)' })));
  const key = tf + coinUi.kind + coinUi.unit;
  if (LW.key !== key) { LW.key = key; const n = B.length; n > 140 ? LW.chart.timeScale().setVisibleLogicalRange({ from: n - 140, to: n + 6 }) : LW.chart.timeScale().fitContent(); }
  chartLegend();
}
function chartLegend(time) {
  const tip = $('#chtip'); if (!tip || !LW?.B?.length) return;
  const B = LW.B, i = time == null ? B.length - 1 : B.findIndex((c) => c.t === time);
  const c = B[i < 0 ? B.length - 1 : i], f = LW.fmt, up = c.c >= c.o, d = c.c - c.o, pc = c.o ? d / c.o * 100 : 0, k = up ? 'good' : 'bad';
  const volS = (LW.usd ? '$' : '') + (c.vol >= 1e3 ? (c.vol / 1e3).toFixed(2) + 'K' : c.vol.toFixed(LW.usd ? 2 : 4)) + (LW.usd ? '' : ' Ξ');
  tip.innerHTML = `<div class="lg1"><b>$${esc(LW.sym)}</b> / ${LW.usd ? 'USD' : 'ETH'} <span>· ${coinUi.kind === 'price' ? 'Price' : 'Market cap'} · ${TFL[coinUi.tf]} · Sleeve</span></div>
    <div class="lg2">O <b class="${k}">${f(c.o)}</b> H <b class="${k}">${f(c.h)}</b> L <b class="${k}">${f(c.l)}</b> C <b class="${k}">${f(c.c)}</b> <b class="${k}">${d >= 0 ? '+' : '−'}${f(Math.abs(d))} (${d >= 0 ? '+' : '−'}${Math.abs(pc).toFixed(2)}%)</b></div>
    <div class="lg3">Volume <b class="${k}">${volS}</b> <span>· ${c.buys} buys / ${c.sells} sells</span></div>`;
}

// ---------- fees: what a wallet and its linked accounts are owed ----------
// wallets that see the treasury row on the Fees page (anyone can call flush onchain; it only ever pays the treasury)
const TEAM = ['0x1cf4Af2510e3998935EE7Fe476554EeEF560C675', '0x88c6839cdBdDBDE06a71a3f1Be2C60dDC9E6CFE6'];
const LOGO_DEX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAY1BMVEUAAAD////Pz8/e3t7V1dXo6Oj4+Pj19fXw8PAvLy/8/Pw+Pj69vb2kpKQVFRVcXFxFRUW0tLRnZ2dOTk42NjaZmZmNjY0eHh4LCwt9fX2tra3ExMSDg4MjIyMpKSlXV1dxcXE/SCvdAAACvUlEQVRYhe1X2ZKqQAxNs8giyCqKuP3/V06SbqAZ6aAzVbfuw+RBCumE5JzkRAH+7D+3ps+zLO+bn3mX1U4Zi7LyY/fWUwvz9p/5H9WLHT/xD179lQrecDzoS7jmr1S4OLRq14I+/XV/pXx6+uikFKIngOfyRygBnqmUAVxVvoKfhWSuxAQc8H0EZSz7R1v+cIvEAMlmALgLOaSbY3HCEhNnhAj7ObiLAXpiytUI8Y04vooBLhrmYc2fHmCPVGIAYpGIXmmGnBM07eg0moISzgDFNzJ2NeDXrZomQgjQwgWTOC/K8LD8Lof7ZoCYAxzVANT1mG+eE6IEXIZFJATlZoAnlMhYQ0kw4v1wQnnEJw3UxOVZ8D+QDOLbc7xc+JuHbp2LRpHKSk9CgDsXjHg9/TgivipN2yWK/R44Abmb97phi/G+U4ZWtkIDKslrbUCvWiDWDinf3fhZUpmHtRBg7p/YD5Px9giH0J8HRJLnzG6dSV2CpUoMQgD7HLKgK1CpZmFKzu1fWqeodccbBKG2YrtFYYaAmuAxrYeQaJmTyJ0BQpXqhUqicLeyZur0cOAJZw0FSo5xiLCCdvZHVutxV7eRKhwBgvhU2EXs0/n9cwH1KXRIQpMt0M60fqD1C36xtR0/F2hIbB6PZst5S4EiBJzbrVC27fVsmMtkLgTIlns14NSz7/tOWG4NvS+y39VSAlZeTNPDGcAnn2HxriBY5DVQNKcudyxkvZVtCX2/QKBncXNs+FYNjC6z3+0MZaxKOJusLSnpIep1uxpgMEpBDr4Wo5Tud5pTUudMn6i9Nf9JK/ecu/6ldTUlhXpUk5fD66kwU+UII11pgr0xgU1LtOxx+yUH+uQBrt/5daHNDDxV3V3VtM3cOuAwWjM+VSBXLNhju/k3rNMM/sIqWcXfsFDe5tvWfv5f5c/+vX0BuFQaktTVJCMAAAAASUVORK5CYII=', LOGO_GMGN = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAulBMVEUNDQ2j4FDfyFVdoEAFAAr///8AAABGgCxDfSsMCQw8bidXmz9Ceiqe4lDX+Wyn5FGw5lcYJhNrkja/7V/T+GI7dint/Mee30Lx9u5OmSmc2k4+VR5IhS7Zy1UwViBoqkIWIRGGwUVRjDhQnT4HDAUwMDA2YSOu1VqV0UorTB0udAATGxAbLRSt7lUdRhl5tD9zqj0xdBZ1uDuHiYaOi48kJCQoIC+cw1HC6ZODsUXC6GNakDVDXyI0SBq/1DtmAAAChUlEQVRYhe2Wa5eTMBCGF4kkkHRp1XjBSK8iK66sdtW2q///bzkzIWxboLB7/KL2+dDTziEP7xCS9OLizJkz/zjM4Qpho3J6/DPiKk2r68OVq1wNMgReDFwLbpyguMZKooweIGAsSDwg1orbzPARYyXXIurvgqXp5+dEWc6pizBNU1e56e+CQc5LAkJr7IIZbmzFixNhol4B1y8I7IJzFAheVeJE8wGCLy+JV7WAc1v5Oi/FEMHHp8SeQFDh9RtfPkLAMMHDBGa9XteCNMs4F7fr24cIgiCoBYQKgm99AvuqhyRY1QKFCAGC9z0CBlGBItwXeHNiIRcDBBE8Km5mhwJ6pT3pyz4BhI+E1loUjClRP4MKKUHwHQVSti8HzP/jAxJl2Z2U2+3NZrOJnSDP8+12CxX4Mp+XWZYeGyC/3tHbfse570tazvV4+GULVIxz1VwOLOKVwGgNgb1u4jhvWQ4oyMdjEEAXu92ue3wyLaeqQ+B5l44TAtk6EX9KMHY8VjCAU4L4gNbhsDF3CsQUKX++tfxqvT1c4XcKpI8UQUVHfr9LYAyNn94LGl1QfsQ038Rw8mmiDRJF0YKAtIeGKj83Gi4OL44NIXYBwO7lVxy90Hv5w8Z47MImMIbXgnou7LS4/B3HYzibWArhNHUXNEGQ3+dGFZNZ2/2pCwvsSNhLFYIE0oXqzH/Qi7hvRI4IWOD+6fyHvSArjjvL8h2RJPgEYXNfzbryN3phAqdj+YQYUReC6/78rg0WKKGWSyegLpTQwdD/SHCe1LcHXBdSqb5zrRKovfyui0TaWfgvBHYKpGwIcCKi/omAs1HRUhwdCqoNseVQaM3fJRjQxWnBsL84f5PgN5HxUMmyAqoJAAAAAElFTkSuQmCC';
const FEEV = parseAbi([
  'function owedToWallet(address) view returns (uint256)', 'function owedToHandle(bytes32) view returns (uint256)',
  'function boundTo(bytes32) view returns (address)', 'function boundBatch(bytes32) view returns (uint256)', 'function batchCount() view returns (uint256)',
  'function withdraw(address to)', 'function bind(bytes32 handle, address wallet, uint256 batch, bytes32[] path)',
  'function coins(address) view returns (bool registered, uint16 creatorBps, address creator, bytes32 handle, address launcher)',
  'function treasuryDue() view returns (uint256)', 'function treasury() view returns (address)', 'function flush()',
]);
const LADV = parseAbi(['function owed(address) view returns (uint256)', 'function withdraw(address who)']);
const LPF = parseAbi(['function coinCount() view returns (uint256)', 'function coins(uint256) view returns (address)', 'function pending(address) view returns (uint256)', 'function distribute(address)']);
// coins whose creator fees (or launcher share) come to this wallet, with fees still waiting in the launchpad
async function waitingFor(addr) {
  const n = Number(await pub.readContract({ address: NET.launchpad, abi: LPF, functionName: 'coinCount' }));
  const ids = Array.from({ length: Math.min(n, 300) }, (_, i) => BigInt(n - 1 - i));
  const list = await Promise.all(ids.map((i) => pub.readContract({ address: NET.launchpad, abi: LPF, functionName: 'coins', args: [i] })));
  const out = [];
  await Promise.all(list.map(async (c) => {
    const [reg, bps, creator, , launcher] = await pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'coins', args: [c] });
    if (!reg || !(getAddress(creator) === addr || getAddress(launcher) === addr)) return;
    const pend = await pub.readContract({ address: NET.launchpad, abi: LPF, functionName: 'pending', args: [c] });
    if (pend === 0n) return;
    const share = pend * BigInt(bps) / BigInt(100 + 30 + bps);           // creator part of the waiting fees
    out.push({ coin: c, amt: getAddress(creator) === addr ? share * 95n / 100n : share * 5n / 100n });
  }));
  return out;
}
const REGV = parseAbi(['function isLocked(address) view returns (bool)', 'function isRegistered(address) view returns (bool)']);
const PLAT = { x: 'X', github: 'GitHub', tiktok: 'TikTok' };
const handleHash = (pf, h) => keccak256(toHex(pf === 'x' ? h : `${pf}:${h}`));
// the same tree the attester builds: leaves in batch order, sorted pairs, an odd node moves up as it is
const leafOf = (p) => keccak256(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [handleHash(p.platform, p.handle), getAddress(p.wallet)])));
function pathFor(pairs, i) {
  let level = pairs.map(leafOf); const path = [];
  while (level.length > 1) {
    const sib = i ^ 1; if (sib < level.length) path.push(level[sib]);
    const next = [];
    for (let j = 0; j < level.length; j += 2) next.push(j + 1 < level.length ? keccak256(concat(level[j] < level[j + 1] ? [level[j], level[j + 1]] : [level[j + 1], level[j]])) : level[j]);
    level = next; i >>= 1;
  }
  return path;
}
const keyLink = (q) => './key.html?' + new URLSearchParams(q);
async function pageFees(q) {
  view().innerHTML = `<section class="wrap two"><div class="col">
    <h1 class="ttl">Fees</h1>
    <p class="lede">Creator fees owed to your wallet and to the accounts you link to it.</p>
    <div id="fwrap"><button type="button" class="btn" id="fconn">Connect wallet</button></div>
  </div></section>`;
  const linked = q.get('linked');
  if (linked) history.replaceState(null, '', location.pathname + location.search + '#/fees');
  if (!NET.fees) { $('#fwrap').innerHTML = `<p class="dim">Fees go live with Sleeve on ${NET.name}.</p>`; return; }
  const go = async () => {
    try { await connect(); } catch (e) { return alertNote(errText(e)); }
    await drawFees(linked);
  };
  $('#fconn').onclick = go;
  if (me || linked) go();
}
async function drawFees(linked) {
  const box = $('#fwrap'); if (!box) return;
  const waiting = await waitingFor(me).catch(() => []);
  const ladderOwed = NET.ladder ? await pub.readContract({ address: NET.ladder, abi: LADV, functionName: 'owed', args: [me] }).catch(() => 0n) : 0n;
  const waitSum = waiting.reduce((a, w) => a + w.amt, 0n);
  const [tDue, tAddr] = await Promise.all(['treasuryDue', 'treasury'].map((f) => pub.readContract({ address: NET.fees, abi: FEEV, functionName: f }).catch(() => null)));
  const [owed, locked, registered, allBatches, on] = await Promise.all([
    pub.readContract({ address: NET.fees, abi: FEEV, functionName: 'owedToWallet', args: [me] }),
    pub.readContract({ address: NET.registry, abi: REGV, functionName: 'isLocked', args: [me] }),
    pub.readContract({ address: NET.registry, abi: REGV, functionName: 'isRegistered', args: [me] }),
    fetch('/api/attest/batches').then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch('/api/attest/platforms').then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
  ]);
  // accounts this wallet signed in with: the newest batch that has each one, plus one just signed in
  const mine = new Map();
  for (const b of allBatches) b.pairs.forEach((p, i) => { if (getAddress(p.wallet) === me) mine.set(`${p.platform}:${p.handle}`, { ...p, batch: b.index, i, pairs: b.pairs }); });
  if (linked) { const [pf, ...h] = linked.split(':'); const k = `${pf}:${h.join(':')}`; if (PLAT[pf] && !mine.has(k)) mine.set(k, { platform: pf, handle: h.join(':'), wallet: me, batch: null }); }
  const rows = await Promise.all([...mine.values()].map(async (a) => {
    const hh = handleHash(a.platform, a.handle);
    const [amt, to, bb] = await Promise.all(['owedToHandle', 'boundTo', 'boundBatch'].map((f) => pub.readContract({ address: NET.fees, abi: FEEV, functionName: f, args: [hh] })));
    return { ...a, hh, amt, to: getAddress(to), bb: Number(bb) };
  }));
  const act = (a) => {
    if (a.batch === null) return '<span class="dim small">Linking in the next batch, within the hour</span>';
    if (a.to !== me || a.bb < a.batch + 1) return `<button type="button" class="btn sm" data-bind="${a.platform}:${esc(a.handle)}">Link</button>`;
    if (a.amt === 0n) return '<span class="dim small">Linked</span>';
    if (!registered) return `<a class="lnk" href="${keyLink({ act: 'make' })}" target="_blank" rel="noopener">Make a key to claim</a>`;
    return `<a class="btn sm" href="${keyLink({ act: 'claim', p: a.platform, h: a.handle })}" target="_blank" rel="noopener">Claim</a>`;
  };
  const avail = Object.keys(PLAT).filter((k) => on[k]);
  const pair = (label, value, action) => `<div class="gf"><span class="lbl">${label}</span><span class="val">${value}</span></div>
      <div class="gf"><span class="lbl">&nbsp;</span><span class="row1">${action}</span></div>`;
  box.innerHTML = `<div class="outs" style="grid-template-columns:repeat(2,minmax(0,1fr));margin-top:0">
      ${pair('Ready to withdraw', `${eth(owed, 5)} <span class="u sm">ETH</span>`, owed === 0n ? '<span class="dim small">Nothing yet</span>'
        : locked ? `<a class="btn sm" href="${keyLink({ act: 'fees' })}" target="_blank" rel="noopener">Withdraw with key</a>`
        : '<button type="button" class="btn sm" id="wd">Withdraw</button>')}
      ${waitSum > 0n ? pair('Fees to collect', `~${eth(waitSum, 5)} <span class="u sm">ETH</span>`, '<button type="button" class="btn sm" id="collect">Collect</button>') : ''}
      ${tDue > 0n && TEAM.includes(me) ? pair('Sleeve treasury', `${eth(tDue, 5)} <span class="u sm">ETH</span>`, '<button type="button" class="btn sm" id="flush">Send to treasury</button>') : ''}
      ${ladderOwed > 0n ? pair('Sell range', `${eth(ladderOwed, 5)} <span class="u sm">ETH</span>`, '<button type="button" class="btn sm" id="ladderWd">Withdraw</button>') : ''}
    </div>
    <h2 class="lbl" style="margin:56px 0 12px">Accounts</h2>
    <div class="ledger">${rows.length ? rows.map((a) => `<div class="row"><span><span class="dim small">${PLAT[a.platform]}</span><br>${a.platform === 'github' ? '' : '@'}${esc(a.handle)}</span>
      <span class="num">${eth(a.amt, 5)} <span class="dim small">ETH</span></span><span style="min-width:150px;text-align:right">${act(a)}</span></div>`).join('')
      : '<p class="dim small" style="padding:14px 4px">No accounts linked to this wallet.</p>'}</div>
    ${avail.length ? `<div class="grid" style="margin-top:40px">
      <div class="gf c6" role="group" aria-labelledby="apL"><span class="lbl" id="apL">Link an account</span><span class="row1 tg" id="ap">
        ${avail.map((k, i) => `<button type="button" class="val sm" data-v="${k}" aria-pressed="${i === 0}">${PLAT[k]}</button>`).join('')}</span>
        <span class="hint">Sign in once. Fees sent to that account come to this wallet. The link is public onchain.</span></div>
      <label class="gf c6" id="repoBox" hidden><span class="lbl">Repo</span><input class="val sm" id="repo" placeholder="owner/repo, or leave empty for your user" spellcheck="false"></label></div>
      <div class="acts" style="margin-top:20px"><button type="button" class="btn" id="signIn">Sign in with ${PLAT[avail[0]]}</button></div>`
      : '<p class="dim small" style="margin-top:40px">Account sign-in opens soon. Fees for accounts are kept safe until then.</p>'}
    <p class="small" id="fst" aria-live="polite"></p>`;
  glowCells(box); toggles(box);
  const st = (t, c = '') => { const e = $('#fst'); e.textContent = t; e.className = 'small ' + c; };
  if ($('#ap')) {
    $('#ap').addEventListener('pick', (e) => { $('#signIn').textContent = 'Sign in with ' + PLAT[e.detail]; $('#repoBox').hidden = e.detail !== 'github'; });
    $('#signIn').onclick = () => {
      const pf = picked($('#ap')), repo = pf === 'github' ? $('#repo').value.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\/+$/, '').toLowerCase() : '';
      $('#signIn').disabled = true;
      fetch(`/auth/${pf}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: me, ...(repo.includes('/') ? { repo } : {}) }) })
        .then((r) => r.json()).then((j) => { if (!j.url) throw new Error(j.error || 'Sign-in failed'); location.href = j.url; })
        .catch((x) => { st(x.message, 'bad'); $('#signIn').disabled = false; });
    };
  }
  $('#flush')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      st('Confirm in your wallet…');
      const rc = await send({ address: NET.fees, abi: FEEV, functionName: 'flush' });
      const bal = await pub.getBalance({ address: tAddr });
      const fx = $('#fst');
      fx.className = 'small good';
      fx.innerHTML = `Sent ${eth(tDue, 5)} ETH to the treasury. <a href="${NET.explorer}/tx/${rc.transactionHash}" target="_blank" rel="noopener">Transaction</a> · `
        + `<a href="${NET.explorer}/address/${tAddr}" target="_blank" rel="noopener">Treasury now holds ${eth(bal, 5)} ETH</a>`;
      e.target.closest('.gf').previousElementSibling.querySelector('.val').innerHTML = '0 <span class="u sm">ETH</span>'; e.target.remove();
    } catch (x) { st(errText(x), 'bad'); e.target.disabled = false; }
  });
  $('#ladderWd')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { st('Confirm in your wallet…'); await send({ address: NET.ladder, abi: LADV, functionName: 'withdraw', args: [me] }); st('Sent to your wallet.', 'good'); drawFees(); }
    catch (x) { st(errText(x), 'bad'); e.target.disabled = false; }
  });
  $('#collect')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      for (const w of waiting) { st(`Confirm in your wallet (${waiting.indexOf(w) + 1} of ${waiting.length})…`); await send({ address: NET.launchpad, abi: LPF, functionName: 'distribute', args: [w.coin] }); }
      st('Collected. Now withdraw it to your wallet.', 'good'); drawFees();
    } catch (x) { st(errText(x), 'bad'); e.target.disabled = false; }
  });
  $('#wd')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { st('Confirm in your wallet…'); await send({ address: NET.fees, abi: FEEV, functionName: 'withdraw', args: [me] }); st('Sent to your wallet.', 'good'); drawFees(); }
    catch (x) { st(errText(x), 'bad'); e.target.disabled = false; }
  });
  box.querySelectorAll('[data-bind]').forEach((b) => b.addEventListener('click', async () => {
    const a = rows.find((r) => `${r.platform}:${r.handle}` === b.dataset.bind); b.disabled = true;
    try {
      st('Confirm in your wallet…');
      await send({ address: NET.fees, abi: FEEV, functionName: 'bind', args: [a.hh, me, BigInt(a.batch), pathFor(a.pairs, a.i)] });
      st('Linked.', 'good'); drawFees();
    } catch (x) { st(errText(x), 'bad'); b.disabled = false; }
  }));
}

// ---------- router ----------
// ---------- upgrades log ----------
// Newest first. Each line is one change, in plain words. Add to the top as things ship.
const LOG = [
  ['9 Dec', 'live', [
    'Alarm and switch renamed: they cover any break of the curve now, classical or quantum, not just a quantum one.',
    'New home page: the Bloch sphere reacts to live trades, with platform counters and all-time volume.',
    'Trending cards rebuilt in glass.',
  ]],
  ['9 Dec', 'built, not deployed', [
    'Canary ladder: three more canaries at 80, 96 and 112 bits, below the 128-bit one the alarm already watches. The cheap ones break first, so the warning comes earlier.',
  ]],
  ['7 Dec', 'live', [
    'Platform fees can be moved into the Sleeve vault and withdrawn with the hash key.',
    'Every coin page shows the fees waiting for you, with a Collect button.',
    'Explore loads in one request instead of many, so it opens fast.',
  ]],
  ['6 Dec', 'live', [
    'Coin pages rebuilt: candle chart, trades, holders, top traders, and a trade panel with slippage, quick amounts and price impact.',
    'Trending cards went wide and short with the light sweep, tinted per coin, images shown whole.',
    'Wallet menu for copy, switch and disconnect.',
  ]],
  ['5 Dec', 'live', [
    'Sleeve went live on Ethereum mainnet, and $SLEEVE launched on it.',
    'Backup key page: make a key in your browser, save it, register it to your wallet.',
    'Fees page: collect creator fees, withdraw sell-range ETH.',
    'Holder option: creator fees buy the coin back and burn it.',
    'Launch tax of 25% for the first two blocks, down to normal by the fifth, so snipers pay and holders do not.',
    'Quantum S logo and banners.',
  ]],
  ['4 Dec', 'live', [
    'First build: contracts, the launch page, Explore, coin pages and the deploy kit.',
    'Three coins per ticker, 0.05 ETH for the second and 0.1 for the third. A slot frees up after seven days without trading.',
    'Creator fees can go to you, another wallet, an X, GitHub, TikTok or Fomo account, or to holders.',
  ]],
];

const NEXT = [
  'Deploy the canary ladder and fund its rungs.',
  'Every coin needs an image to launch, so the pages stay sharp.',
  'Coin pages to match the depth of options on Launchy.',
  'Move the backup key onto leanSPHINCS once the 144-bit spec clears its audit.',
];

function pageLog() {
  const entry = ([date, state, items]) => `<div class="lgrow">
    <div class="lgwhen"><b>${date}</b>${state === 'live' ? '' : `<i class="lgtag">${esc(state)}</i>`}</div>
    <ul class="lglist">${items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
  </div>`;
  view().innerHTML = `<section class="wrap">
    <h1 class="ttl">Upgrades</h1>
    <p class="lede">Everything that has changed on Sleeve since it went live, newest first.</p>
    <div class="lg">${LOG.map(entry).join('')}</div>
    <details class="lgnext"><summary>What's next</summary>
      <ul class="lglist">${NEXT.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    </details>
  </section>`;
}

function route() {
  const h = location.hash.replace(/^#/, '') || '/';
  if (h.startsWith('/log')) return pageLog();
  document.querySelectorAll('nav [data-r]').forEach((a) => a.setAttribute('aria-current', h.startsWith(a.dataset.r) && (a.dataset.r !== '/' || h === '/') ? 'page' : 'false'));
  if (h.startsWith('/launch')) return pageLaunch();
  if (h.startsWith('/flagship')) return pageFlagship();
  if (h.startsWith('/fees')) return pageFees(new URLSearchParams(h.split('?')[1] || ''));
  if (h.startsWith('/coin/')) { const [a, q] = h.slice(6).split('?'); return pageCoin(a, q === 'new'); }
  return pageExplore();
}
function rain() {
  let seed = 41; const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const g = ['|0⟩', '|1⟩', '|+⟩', '|−⟩', '|ψ⟩', '⟨ψ|', 'H', 'X', 'Z', 'T', '⊗', '√½', 'π/4', 'e^iθ', 'α', 'β', 'ρ', 'Σ', 'QFT', 'CNOT', 'U', '0', '1', 'λ', 'ħ'];
  const cols = innerWidth < 640 ? 12 : 24, bg = $('#bg');
  for (let c = 0; c < cols; c++) {
    const d = rnd(), col = document.createElement('div'), r = document.createElement('div');
    col.className = 'col'; col.style.left = ((c + rnd() * 0.6) / cols * 100).toFixed(2) + '%'; col.style.opacity = (0.4 + d * 0.6).toFixed(2);
    r.className = 'rain'; r.style.fontSize = (6.5 + d * 3.5).toFixed(1) + 'px';
    r.style.animationDuration = `${Math.round(70 - d * 25)}s, 7s`; r.style.animationDelay = `-${Math.round(rnd() * 70)}s, 0s`;
    r.textContent = Array.from({ length: 64 }, () => g[Math.floor(rnd() * g.length)]).join('\n');
    col.append(r); bg.insertBefore(col, bg.lastChild);
  }
}
// One starfield, shown only while changing page: it lights up for the warp, then fades out.
let SPACE = null;
function startSpace() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || typeof __HERO3D__ !== 'string') return;
  try { if (!document.createElement('canvas').getContext('webgl2')) return; } catch { return; }
  const host = document.createElement('div'); host.id = 'space'; host.setAttribute('aria-hidden', 'true'); document.body.prepend(host);
  import(__HERO3D__).then((m) => { SPACE = m.space(host); host.classList.add('on'); }).catch(() => host.remove());
}
// light the stars for one dissolve outside page changes (break button, home panels)
let starT = 0;
function starWarp() {
  if (!SPACE) return;
  document.body.classList.add('warping'); clearTimeout(starT);
  SPACE.warp().then(() => { starT = setTimeout(() => { if (!navBusy) document.body.classList.remove('warping'); }, 900); });
}
let navBusy = false;
let navN = 0;
async function navigate() {
  const n = ++navN, v = view();
  const home = !(location.hash.replace(/^#/, '') || '/').match(/^\/(launch|flagship|fees|coin|log)/);
  if (!SPACE) { document.body.classList.toggle('on-home', home); return route(); }
  document.body.classList.add('warping'); navBusy = true; clearTimeout(starT);
  v.classList.add('leaving');
  await SPACE.warp();
  if (n !== navN) return;
  document.body.classList.toggle('on-home', home);
  route(); scrollTo(0, 0);
  v.classList.remove('leaving'); v.classList.add('arriving');
  setTimeout(() => { if (n === navN) { v.classList.remove('arriving'); document.body.classList.remove('warping'); navBusy = false; } }, 900);
}
document.addEventListener('DOMContentLoaded', () => {
  rain(); startSpace();
  $('#wallet').addEventListener('click', () => (me ? walletMenu() : connect().catch((e) => alertNote(errText(e)))));
  if (NET.test) $('#netTag').textContent = NET.name + ' test';
  window.addEventListener('hashchange', navigate);
  document.body.classList.toggle('on-home', !(location.hash.replace(/^#/, '') || '/').match(/^\/(launch|flagship|fees|coin|log)/)); route();
});
function alertNote(t) { const n = $('#gnote'); n.textContent = t; n.hidden = false; setTimeout(() => (n.hidden = true), 5000); }

// ---------- flagship (only the flagship wallet ever sees this) ----------
const FLAG = parseAbi([
  'function flagshipLauncher() view returns (address)',
  'function flagshipUsed() view returns (bool)',
  'function launchFlagship((string name,string symbol,uint16 creatorBps,address creator,bytes32 handle,bytes32 vaultPubSeed,bytes32 vaultRoot,int24 startTick,uint256 maxLaunchFee,string uri) p,(address[] to,uint256[] amounts,uint256 ladderCoins,int24 ladderLower,int24 ladderUpper,uint256 ladderSteps,address ladderTo) plan) payable returns (address coin, address vault)',
]);
let flagshipP = null;
const flagshipWallet = () => (flagshipP ||= pub.readContract({ address: NET.launchpad, abi: FLAG, functionName: 'flagshipLauncher' }).then(getAddress).catch(() => null));
async function showFlagshipLink() {
  if (!me || !NET.launchpad || $('#flagLink')) return;
  if ((await flagshipWallet()) !== me) return;
  const a = document.createElement('a'); a.href = '#/flagship'; a.dataset.r = '/flagship'; a.id = 'flagLink'; a.textContent = 'Flagship';
  $('.links-top a[data-r="/launch"]').after(a);
}
const SUPPLY_W = 10n ** 27n;
const tickForMc = (mcEth) => Math.round(Math.log(1e9 / mcEth) / Math.log(1.0001) / 200) * 200;
const mcAtTick = (t) => 1e9 / Math.pow(1.0001, t);
const pctOf = (w, dp = 6) => (Number(w * 10n ** 8n / SUPPLY_W) / 1e6).toFixed(dp).replace(/\.?0+$/, '') + '%';
const exactCoins = (w) => formatUnits(w, 18).replace(/\.0$/, '');
// one airdrop per line: address, then coins (exact) or a % of supply, then an optional note
function parseDrops(text) {
  const out = [], bad = [];
  text.split('\n').map((l) => l.trim()).filter(Boolean).forEach((l, i) => {
    const [addr, amt, ...note] = l.split(/[\s,]+/);
    let raw = null;
    try {
      if (/%$/.test(amt)) { const [w, f = ''] = amt.slice(0, -1).split('.'); raw = SUPPLY_W * BigInt(w + f.padEnd(18, '0').slice(0, 18)) / (100n * 10n ** 18n); }
      else raw = parseEther(amt.replace(/_/g, ''));
    } catch { raw = null; }
    if (!isAddress(addr || '') || !raw) bad.push(i + 1); else out.push({ to: getAddress(addr), raw, note: note.join(' ') });
  });
  return { drops: out, bad };
}

async function pageFlagship() {
  try { await connect(); } catch (e) { location.hash = '#/'; return alertNote(errText(e)); }
  if ((await flagshipWallet()) !== me) { location.hash = '#/'; return; }
  const used = await pub.readContract({ address: NET.launchpad, abi: FLAG, functionName: 'flagshipUsed' }).catch(() => false);
  view().innerHTML = `<section class="wrap two"><div class="col">
    <h1 class="ttl">Flagship launch</h1>
    <p class="lede">Only your flagship wallet sees this page, and only it can launch from it.</p>
    ${used ? '<p class="bad">This launchpad allowed one flagship launch and it has been used.</p>' : ''}
    <div class="acts plan"><label class="lnk filebtn">Load plan<input type="file" id="planIn" accept=".json,application/json" hidden></label><button type="button" class="lnk" id="planOut">Save plan</button></div>
    <form class="grid" id="ff" autocomplete="off" novalidate>
      <label class="gf c3"><span class="lbl">Name</span><input class="val" id="fName" maxlength="32" placeholder="Sleeve"></label>
      <label class="gf c3"><span class="lbl">Ticker</span><span class="row1"><span class="u">$</span><input class="val" id="fTick" maxlength="10" placeholder="SLEEVE"></span></label>
      <div class="gf c3" role="group" aria-labelledby="fMcL"><span class="lbl" id="fMcL">Starting market cap</span><span class="row1 tg" id="fMc">${[2, 3, 4, 5].map((m) => `<button type="button" class="val" data-v="${m}" aria-pressed="${m === 3}">${m}</button>`).join('')}<span class="u sm">ETH</span></span><span class="hint" id="fMcH"></span></div>
      <div class="gf c3" role="group" aria-labelledby="fFeeL"><span class="lbl" id="fFeeL">Creator fee</span><span class="row1 tg" id="fFee">${[0, 1, 2].map((m) => `<button type="button" class="val" data-v="${m}" aria-pressed="${m === 2}">${m}</button>`).join('')}<span class="u sm">%</span></span><span class="hint" id="fFeeH"></span></div>
      <label class="gf c4"><span class="lbl">Creator fees to</span><input class="val sm" id="fTo" placeholder="0x…"></label>
      <label class="gf c2"><span class="lbl">Dev buy</span><span class="row1"><input class="val hug" id="fBuy" inputmode="decimal" value="0"><span class="u sm">ETH</span></span></label>
      <label class="gf c2 file img"><span class="lbl">Image</span><span class="pic" id="fPic"><span>+</span></span><input type="file" id="fImg" accept="image/png,image/jpeg,image/gif,image/webp"></label>
      <label class="gf c4"><span class="lbl">About</span><textarea class="val sm" id="fAbout" maxlength="280" rows="3"></textarea></label>
      <details class="c6 more"><summary>Links</summary><div class="grid">
        <label class="gf c2"><span class="lbl">X</span><input class="val sm" id="fx" placeholder="@yourcoin" value="@sleeveETH"></label>
        <label class="gf c2"><span class="lbl">Telegram</span><input class="val sm" id="ftg" placeholder="yourcoin"></label>
        <label class="gf c2"><span class="lbl">Website</span><input class="val sm" id="fweb" placeholder="yourcoin.xyz"></label></div></details>
      <h2 class="sub c6">Sell range</h2>
      <label class="gf c2"><span class="lbl">Of supply</span><span class="row1"><input class="val hug" id="lPct" inputmode="decimal" value="20"><span class="u sm">%</span></span></label>
      <label class="gf c2"><span class="lbl">From</span><span class="row1"><span class="u sm">$</span><input class="val hug" id="lFrom" inputmode="decimal" value="30000"></span></label>
      <label class="gf c2"><span class="lbl">To</span><span class="row1"><span class="u sm">$</span><input class="val hug" id="lTo" inputmode="decimal" value="400000"></span></label>
      <label class="gf c2"><span class="lbl">Steps</span><input class="val hug" id="lSteps" inputmode="numeric" value="20"></label>
      <label class="gf c4"><span class="lbl">ETH goes to</span><input class="val sm" id="lWho" placeholder="0x…"></label>
      <h2 class="sub c6">Airdrops</h2>
      <label class="gf c6"><span class="lbl">One per line: address, coins or %, note</span><textarea class="val sm mono" id="drops" rows="8" placeholder="0xd8dA…6045 2% vitalik.eth"></textarea><span class="hint" id="dropsH"></span></label>
    </form>
    <div class="outs four" aria-live="polite">
      <div class="gf out"><span class="lbl">Airdropped</span><span class="v" id="oAir">0%</span></div>
      <div class="gf out"><span class="lbl">Sell range</span><span class="v" id="oLad">0%</span></div>
      <div class="gf out"><span class="lbl">Pool</span><span class="v" id="oPool">100%</span></div>
      <div class="gf out"><span class="lbl">Range</span><span class="v sm" id="oRange">–</span></div>
    </div>
    <div class="acts"><button type="button" class="btn" id="fGo"${used ? ' disabled' : ''}>Launch flagship</button><span role="status" id="fNote" class="dim"></span></div>
  </div>
  <aside class="col side"><details open><summary>How it works</summary>
    <p>Airdrops leave the coin's supply at launch. Nothing is minted later; the coin has no mint function.</p>
    <p>The sell range sells part of the supply into ETH as the price climbs, in steps. If the price falls back, it never buys back.</p>
    <p>Limits: up to 40% airdropped, up to 25% in the range, and together under 50%. The rest is the pool.</p>
    <p>Save plan keeps everything on this page as a file you can load next time.</p>
  </details></aside></section>`;
  const root = view(); glowCells(root); toggles(root);
  $('#fTo').value = me; $('#lWho').value = me;
  let image = null;
  $('#fImg').addEventListener('change', (e) => { const f = e.target.files[0]; if (!f || f.size > 1024 * 1024) return; image = f; $('#fPic').innerHTML = `<img src="${URL.createObjectURL(f)}" alt="">`; });

  const state = () => {
    const { drops, bad } = parseDrops($('#drops').value);
    const air = drops.reduce((s, d) => s + d.raw, 0n);
    let lad = 0n; try { const [w, f = ''] = ($('#lPct').value || '0').split('.'); lad = SUPPLY_W * BigInt(w + f.padEnd(18, '0').slice(0, 18)) / (100n * 10n ** 18n); } catch {}
    const mc = +picked($('#fMc')), from = +$('#lFrom').value, to = +$('#lTo').value, steps = parseInt($('#lSteps').value, 10);
    return { drops, bad, air, lad, mc, from, to, steps, fee: +picked($('#fFee')) };
  };
  function render() {
    const s = state();
    setOut($('#oAir'), pctOf(s.air, 2)); setOut($('#oLad'), pctOf(s.lad, 2)); setOut($('#oPool'), pctOf(SUPPLY_W - s.air - s.lad, 2));
    root.querySelectorAll('input.hug').forEach((el) => { el.style.width = `calc(${Math.max(1, el.value.length)}ch + 3px)`; });
    const startUsd = ethUsd ? s.mc * ethUsd : 0;
    $('#fMcH').textContent = startUsd ? `About $${Math.round(startUsd).toLocaleString('en-GB')}` : '';
    $('#fFeeH').textContent = `${(s.fee + 1.3).toFixed(1)}% per trade in total`;
    if (ethUsd && s.from > 0 && s.to > s.from) {
      const up = tickForMc(s.from / ethUsd), lo = tickForMc(s.to / ethUsd);
      setOut($('#oRange'), `$${Math.round(mcAtTick(up) * ethUsd / 1000)}k–$${Math.round(mcAtTick(lo) * ethUsd / 1000)}k`);
    } else setOut($('#oRange'), '–');
    const h = $('#dropsH');
    const problems = [];
    if (s.bad.length) problems.push(`Line ${s.bad.join(', ')} isn't an address and amount`);
    if (s.air > SUPPLY_W * 40n / 100n) problems.push('Over 40% airdropped');
    if (s.lad > SUPPLY_W * 25n / 100n) problems.push('Sell range over 25%');
    if (s.air + s.lad >= SUPPLY_W / 2n) problems.push('Airdrops and range together must stay under 50%');
    if (startUsd && s.from && s.from <= startUsd) problems.push('The range has to start above the starting market cap');
    h.textContent = problems.join(' · ') || (s.drops.length ? `${s.drops.length} wallets · ${pctOf(s.air)} exactly` : '');
    h.className = 'hint' + (problems.length ? ' bad' : '');
    return problems;
  }
  root.querySelectorAll('input,textarea').forEach((el) => el.addEventListener('input', render));
  $('#fMc').addEventListener('pick', render); $('#fFee').addEventListener('pick', render);
  render(); ethUsdP.then(render);

  // plan files: the same format as the kit's sleeve-plan.json
  $('#planIn').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const p = JSON.parse(await f.text());
      $('#fName').value = p.name || ''; $('#fTick').value = p.symbol || '';
      $('#fMc').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.v === +p.startEth)));
      $('#fFee').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.v === +p.creatorFeePct)));
      if (p.creator) $('#fTo').value = p.creator;
      if (p.ladder) { $('#lPct').value = p.ladder.pct; $('#lFrom').value = p.ladder.fromUsd; $('#lTo').value = p.ladder.toUsd; $('#lSteps').value = p.ladder.steps; $('#lWho').value = p.ladder.to; }
      $('#drops').value = (p.airdrops || []).map((a) => `${a.to} ${exactCoins(BigInt(a.raw))}${a.note ? ' ' + a.note : ''}`).join('\n');
      if (p.about) $('#fAbout').value = p.about;
      if (p.x) $('#fx').value = p.x; if (p.telegram) $('#ftg').value = p.telegram; if (p.website) $('#fweb').value = p.website;
      render(); $('#fNote').textContent = `Loaded ${f.name}`;
    } catch { $('#fNote').textContent = "That isn't a plan file."; }
  });
  $('#planOut').addEventListener('click', () => {
    const s = state();
    const plan = { name: $('#fName').value.trim(), symbol: $('#fTick').value.trim(), uri: '', startEth: s.mc, creatorFeePct: s.fee, creator: $('#fTo').value.trim(),
      about: $('#fAbout').value.trim(), x: $('#fx').value.trim(), telegram: $('#ftg').value.trim(), website: $('#fweb').value.trim(),
      ladder: { pct: +$('#lPct').value, fromUsd: s.from, toUsd: s.to, steps: s.steps, to: $('#lWho').value.trim() },
      airdrops: s.drops.map((d) => ({ to: d.to, note: d.note, raw: d.raw.toString() })) };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(plan, null, 1)], { type: 'application/json' }));
    a.download = `${(plan.symbol || 'flagship').toLowerCase()}-plan.json`; a.click();
  });

  const note = (t, cls = 'dim') => { const n = $('#fNote'); n.textContent = t; n.className = cls; };
  $('#fGo').addEventListener('click', async () => {
    const s = state(), problems = render();
    const name = $('#fName').value.trim(), tick = $('#fTick').value.trim();
    if (!name) return note('Give it a name.', 'bad');
    if (!/^[A-Za-z0-9]{1,10}$/.test(tick)) return note('Tickers are 1 to 10 letters or numbers.', 'bad');
    if (problems.length) return note(problems[0] + '.', 'bad');
    if (!ethUsd) return note("Couldn't read the ETH price for the range. Try again.", 'bad');
    const creator = $('#fTo').value.trim(), ladTo = $('#lWho').value.trim();
    if (s.fee && !isAddress(creator)) return note('Check the creator fee address.', 'bad');
    if (s.lad && !isAddress(ladTo)) return note('Check where the range ETH goes.', 'bad');
    if (s.lad && !(s.steps >= 1 && s.steps <= 100)) return note('Steps must be 1 to 100.', 'bad');
    let buy; try { buy = parseEther($('#fBuy').value || '0'); } catch { return note('Check the dev buy.', 'bad'); }
    const go = $('#fGo'); go.disabled = true;
    try {
      let uri = '';
      const about = $('#fAbout').value.trim(), lx = normLink('x', $('#fx').value), ltg = normLink('tg', $('#ftg').value), lweb = normLink('web', $('#fweb').value);
      if ([lx, ltg, lweb].includes(null)) throw new Error('Check the links.');
      if (image || about || lx || ltg || lweb) {
        note('Saving the image and links…');
        const fd = new FormData();
        fd.append('name', name); fd.append('symbol', tick); fd.append('description', about);
        fd.append('twitter', lx); fd.append('telegram', ltg); fd.append('website', lweb);
        if (image) fd.append('image', image);
        const r = await fetch('/api/pin', { method: 'POST', body: fd });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.uri) throw new Error(j.error || "Couldn't save the image. Try again.");
        uri = j.uri;
      }
      const p = { name, symbol: tick, creatorBps: s.fee * 100, creator: s.fee ? getAddress(creator) : ZERO, handle: Z32,
        vaultPubSeed: Z32, vaultRoot: Z32, startTick: START_TICKS[s.mc], maxLaunchFee: 0n, uri };
      const pl = { to: s.drops.map((d) => d.to), amounts: s.drops.map((d) => d.raw), ladderCoins: s.lad,
        ladderLower: s.lad ? tickForMc(s.to / ethUsd) : 0, ladderUpper: s.lad ? tickForMc(s.from / ethUsd) : 0,
        ladderSteps: BigInt(s.lad ? s.steps : 0), ladderTo: s.lad ? getAddress(ladTo) : ZERO };
      note('Confirm in your wallet…');
      const { request } = await pub.simulateContract({ address: NET.launchpad, abi: [...FLAG, ...LP], functionName: 'launchFlagship', args: [p, pl], value: buy, account: me });
      const hash = await wallet.writeContract({ ...request, account: me, chain });
      note('Launching…');
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error('The launch failed onchain.');
      const ev = rc.logs.map((l) => { try { return decodeEventLog({ abi: LP, ...l }); } catch { return null; } }).find((e) => e?.eventName === 'Launched');
      location.hash = '#/coin/' + getAddress(ev.args.coin) + '?new';
    } catch (e) { note(errText(e), 'bad'); go.disabled = false; }
  });
}
