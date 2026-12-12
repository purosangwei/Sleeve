// Sleeve site server: serves the built pages and pins a coin's image and links to IPFS (through Pinata) so the
// coin can carry a permanent ipfs:// link. No dependencies. The Pinata key stays here, never in the browser.
// Env: PINATA_JWT (required for /api/pin), PORT.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attestRoutes } from './attest.mjs';
import { startCoinIndex, coinsRoute, coinRoute } from './coins-index.bundle.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const PORT = Number(process.env.PORT || 10000);
const JWT = process.env.PINATA_JWT || '';
const MAX_BODY = 4.5 * 1024 * 1024, MAX_IMG = 4 * 1024 * 1024; // GIFs as sent; other images arrive resized by the page
const IMG_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
// IPFS reads go through here: files pinned by this server are kept, others are fetched once from public gateways and kept.
const CACHE_DIR = path.join(process.env.TMPDIR || '/tmp', 'sleeve-ipfs'); fs.mkdirSync(CACHE_DIR, { recursive: true });
const GATEWAYS = ['https://gateway.pinata.cloud/ipfs/', 'https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/', 'https://w3s.link/ipfs/', 'https://4everland.io/ipfs/'];
const CID = /^[A-Za-z0-9]{46,100}$/;
function keep(cid, type, buf) { try { fs.writeFileSync(path.join(CACHE_DIR, cid), buf); fs.writeFileSync(path.join(CACHE_DIR, cid + '.type'), type); } catch {} }
async function ipfs(cid) {
  const f = path.join(CACHE_DIR, cid);
  if (fs.existsSync(f)) return { type: fs.readFileSync(f + '.type', 'utf8'), buf: fs.readFileSync(f) };
  for (const g of GATEWAYS) {
    try {
      const r = await fetch(g + cid, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > MAX_IMG * 1.2) return null;
      const type = (r.headers.get('content-type') || '').split(';')[0];
      keep(cid, type, buf); return { type, buf };
    } catch {}
  }
  return null;
}
const SAFE_TYPES = new Set(['application/json', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const PAGES = { '/': 'index.html', '/index.html': 'index.html', '/key.html': 'key.html' };

// 12 pins per address per hour, so the key can't be drained.
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  h.push(now); hits.set(ip, h);
  if (hits.size > 50000) hits.clear();
  return h.length > 12;
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
function link(v, hosts) { // the site sends full https links; anything else is refused
  const s = clean(v, 200); if (!s) return '';
  try { const u = new URL(s); if (u.protocol !== 'https:' || /\s/.test(s)) return null; if (hosts && !hosts.includes(u.hostname.replace(/^www\./, ''))) return null; return u.href; } catch { return null; }
}

async function pin(blob, name) {
  const fd = new FormData(); fd.append('file', blob, name); fd.append('network', 'public');
  const r = await fetch('https://uploads.pinata.cloud/v3/files', { method: 'POST', headers: { Authorization: 'Bearer ' + JWT }, body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.data?.cid) throw new Error('Pinning failed (' + r.status + ')');
  return j.data.cid;
}

async function handlePin(req, res) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim(); // the last hop is added by Render; earlier ones can be faked
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (!JWT) return send(503, { error: 'Image uploads are switched off right now.' });
  if (limited(ip)) return send(429, { error: 'Too many uploads. Try again in a while.' });
  if (Number(req.headers['content-length'] || 0) > MAX_BODY) return send(413, { error: 'Keep the image under 4 MB.' });
  let fd;
  try { fd = await new Request('http://x/', { method: 'POST', headers: req.headers, body: req, duplex: 'half' }).formData(); }
  catch { return send(400, { error: 'Bad upload.' }); }
  const img = fd.get('image');
  const name = clean(fd.get('name'), 32), symbol = clean(fd.get('symbol'), 10);
  if (!name || !/^[A-Za-z0-9]{1,10}$/.test(symbol)) return send(400, { error: 'Name and ticker first.' });
  const website = link(fd.get('website')), twitter = link(fd.get('twitter'), ['x.com', 'twitter.com']), telegram = link(fd.get('telegram'), ['t.me', 'telegram.me']);
  if (website === null || twitter === null || telegram === null) return send(400, { error: `Check the ${website === null ? 'website' : twitter === null ? 'X' : 'Telegram'} link.` });
  try {
    let image = '';
    if (img && typeof img === 'object' && img.size) {
      if (img.size > MAX_IMG) return send(413, { error: 'Keep the image under 4 MB.' });
      const ext = IMG_TYPES[img.type]; if (!ext) return send(400, { error: 'PNG, JPG, GIF or WebP only.' });
      const head = new Uint8Array(await img.slice(0, 12).arrayBuffer()); // check the file really is that kind of image
      const ok = ext === 'png' ? head[0] === 0x89 && head[1] === 0x50 : ext === 'jpg' ? head[0] === 0xff && head[1] === 0xd8 : ext === 'gif' ? head[0] === 0x47 && head[1] === 0x49 : head[8] === 0x57 && head[9] === 0x45;
      if (!ok) return send(400, { error: 'That file isn\'t a real image.' });
      const icid = await pin(img, `${symbol}.${ext}`); image = 'ipfs://' + icid;
      keep(icid, img.type, Buffer.from(await img.arrayBuffer()));
    }
    const fee = String(fd.get('feeTo') || '').toLowerCase(), feeTo = /^(x|github|tiktok|fomo):[a-z0-9_.\/-]{1,140}$/.test(fee) ? fee : undefined;
    const meta = { name, symbol, description: clean(fd.get('description'), 280), image, website, twitter, telegram, feeTo, showName: true, createdOn: 'Sleeve' };
    const body = JSON.stringify(meta), cid = await pin(new Blob([body], { type: 'application/json' }), `${symbol}.json`);
    keep(cid, 'application/json', Buffer.from(body));
    send(200, { uri: 'ipfs://' + cid, image });
  } catch (e) { send(502, { error: e.message }); }
}

// X profile for the creator-fee card: name and picture. fxtwitter when it knows the account, else the picture alone.
const xprof = new Map();
async function xProfile(req, res, h) {
  const out = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' }); res.end(JSON.stringify(body)); };
  const hit = xprof.get(h);
  if (hit && Date.now() - hit.t < 6 * 3600e3) return out(200, hit.v);
  let v = { handle: h, name: null, avatar: `https://unavatar.io/x/${h}`, followers: null, pic: `/api/x/${h}/pic` };
  try {
    const r = await fetch(`https://api.fxtwitter.com/${h}`, { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'sleeve' } });
    const u = (await r.json())?.user;
    if (u?.screen_name) v = { handle: u.screen_name, name: String(u.name || '').slice(0, 60), avatar: String(u.avatar_url || v.avatar).replace('_normal.', '_200x200.'), followers: Number(u.followers) || null, pic: `/api/x/${h}/pic` };
  } catch {}
  xprof.set(h, { t: Date.now(), v }); if (xprof.size > 2000) xprof.clear();
  out(200, v);
}

const xpics = new Map();
async function xPic(req, res, h) {
  let hit = xpics.get(h);
  if (!hit || Date.now() - hit.t > 12 * 3600e3) {
    hit = { t: Date.now(), type: null, buf: null };
    try {
      const prof = xprof.get(h)?.v;
      const src = prof?.avatar && !prof.avatar.includes('unavatar') ? prof.avatar : `https://unavatar.io/x/${h}?fallback=false`;
      const r = await fetch(src, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0 sleeve' } });
      const type = r.headers.get('content-type') || '';
      if (r.ok && type.startsWith('image/')) { hit.type = type; hit.buf = Buffer.from(await r.arrayBuffer()); }
    } catch {}
    xpics.set(h, hit); if (xpics.size > 500) xpics.clear();
  }
  if (!hit.buf) { res.writeHead(404, { 'cache-control': 'public, max-age=600' }); return void res.end(); }
  res.writeHead(200, { 'content-type': hit.type, 'cache-control': 'public, max-age=43200' }); res.end(hit.buf);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/api/pin') return void handlePin(req, res);
  if (req.method === 'GET' && url.pathname === '/api/coins') return void coinsRoute(req, res);
  { const m = req.method === 'GET' && url.pathname.match(/^\/api\/coin\/(0x[0-9a-fA-F]{40})$/); if (m) return void coinRoute(req, res, m[1]); }
  { const m = req.method === 'GET' && url.pathname.match(/^\/api\/x\/([A-Za-z0-9_]{1,15})$/); if (m) return void xProfile(req, res, m[1].toLowerCase()); }
  { const m = req.method === 'GET' && url.pathname.match(/^\/api\/x\/([A-Za-z0-9_]{1,15})\/pic$/); if (m) return void xPic(req, res, m[1].toLowerCase()); }
  if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/api/attest/')) { if (attestRoutes(req, res, url)) return; }
  const m = /^\/ipfs\/([A-Za-z0-9]+)$/.exec(url.pathname);
  if (req.method === 'GET' && m && CID.test(m[1])) {
    return void ipfs(m[1]).then((got) => {
      if (!got) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
      // only images and JSON, never served as a page, so nothing pinned can run script on this site
      const type = SAFE_TYPES.has(got.type) ? got.type : 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" });
      res.end(got.buf);
    });
  }
  // the WebGL landing bundle: content-addressed name, so it can be cached for good
  if (req.method === 'GET' && /^\/hero3d\.[0-9a-f]{12}\.js$/.test(url.pathname) && fs.existsSync(path.join(DIR, url.pathname.slice(1)))) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=31536000, immutable' });
    return void fs.createReadStream(path.join(DIR, url.pathname.slice(1))).pipe(res);
  }
  const file = PAGES[url.pathname];
  if (req.method !== 'GET' || !file) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer', 'strict-transport-security': 'max-age=31536000', 'cache-control': 'no-cache' });
  fs.createReadStream(path.join(DIR, file)).pipe(res);
}).listen(PORT, () => console.log('Sleeve site on', PORT));
startCoinIndex();
