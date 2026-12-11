// Account sign-in for creator fees (X, GitHub, TikTok). Someone proves they own an account here; the pair
// (account, wallet) is kept on IPFS through Pinata until Sleeve's attester posts it on-chain as part of a signed batch.
// No dependencies: plain fetch. Secrets stay in this server's environment.
//
// Env: X_CLIENT_ID, X_CLIENT_SECRET · GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET · TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET
//      ATTEST_TOKEN (shared with the attester; also seals each sign-in) · SITE_URL (https://…, the OAuth return address)
//
// Linking moves money (an account's fees go to the linked wallet), so a sign-in only counts when:
//  1. it was started from this site's own page (Origin check), not a link or another site,
//  2. it finishes in the same browser that started it (a cookie only this site can set),
//  3. the person confirms the exact wallet on a page that shows it in full.
// Each saved sign-in is sealed (HMAC with ATTEST_TOKEN), so records added to Pinata by anyone else are ignored.
import crypto from 'node:crypto';

const JWT = () => process.env.PINATA_JWT || '';
const SITE = () => (process.env.SITE_URL || '').replace(/\/$/, '');
const TOKEN = () => process.env.ATTEST_TOKEN || '';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
// same rules as the launch form, so a linked account hashes to the same value the coin stores
const RULES = { x: /^[a-z0-9_]{1,15}$/, github: /^[a-z0-9-]{1,39}(\/[a-z0-9._-]{1,100})?$/, tiktok: /^[a-z0-9._]{2,24}$/ };
const okHandle = (p, h) => !!RULES[p]?.test(h);
const UID = /^[A-Za-z0-9_.:-]{1,80}$/;

/** The seal on a sign-in. The attester checks it with the same ATTEST_TOKEN. */
export const seal = (r, key = TOKEN()) => crypto.createHmac('sha256', key).update(['sleeve-attest-v1', r.platform, r.handle, r.wallet.toLowerCase(), r.uid].join('\n')).digest('hex');

export const PLATFORMS = {
  x: {
    name: 'X', id: () => (process.env.X_CLIENT_ID || '').trim(), secret: () => (process.env.X_CLIENT_SECRET || '').trim(),
    authorize: (s) => `https://x.com/i/oauth2/authorize?${new URLSearchParams({ response_type: 'code', client_id: s.id, redirect_uri: s.ret,
      scope: 'users.read tweet.read', state: s.state, code_challenge: s.challenge, code_challenge_method: 'S256' })}`,
    async user(code, s) {
      const r = await fetch('https://api.x.com/2/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(`${s.id}:${s.secret}`).toString('base64') },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: s.ret, code_verifier: s.verifier }) });
      const t = await r.json().catch(() => ({})); if (!t.access_token) { console.error('x token', r.status, t.error, t.error_description, 'idLen', s.id.length, 'secretLen', s.secret.length); throw new Error('X refused the sign-in'); }
      const me = await (await fetch('https://api.x.com/2/users/me', { headers: { authorization: 'Bearer ' + t.access_token } })).json();
      return { name: me?.data?.username, uid: me?.data?.id };
    },
  },
  github: {
    name: 'GitHub', id: () => process.env.GITHUB_CLIENT_ID, secret: () => process.env.GITHUB_CLIENT_SECRET,
    authorize: (s) => `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: s.id, redirect_uri: s.ret, state: s.state, scope: '', allow_signup: 'false' })}`,
    async user(code, s, f) {
      const r = await fetch('https://github.com/login/oauth/access_token', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: s.id, client_secret: s.secret, code, redirect_uri: s.ret }) });
      const t = await r.json(); if (!t.access_token) throw new Error('GitHub refused the sign-in');
      const gh = (u) => fetch('https://api.github.com' + u, { headers: { authorization: 'Bearer ' + t.access_token, 'user-agent': 'sleeve', accept: 'application/vnd.github+json' } }).then((x) => x.json());
      const me = await gh('/user');
      if (!f.repo) return { name: me?.login, uid: me?.id != null ? 'u' + me.id : '' };
      // a repo is linked only by someone with admin rights on it
      const repo = await gh('/repos/' + f.repo);
      if (!repo?.permissions?.admin) throw new Error(`@${me?.login} isn't an admin of ${f.repo}`);
      return { name: repo.full_name, uid: repo.id != null ? 'r' + repo.id : '' };
    },
  },
  tiktok: {
    name: 'TikTok', id: () => process.env.TIKTOK_CLIENT_KEY, secret: () => process.env.TIKTOK_CLIENT_SECRET,
    authorize: (s) => `https://www.tiktok.com/v2/auth/authorize/?${new URLSearchParams({ client_key: s.id, response_type: 'code', scope: 'user.info.basic,user.info.profile',
      redirect_uri: s.ret, state: s.state, code_challenge: s.challenge, code_challenge_method: 'S256' })}`,
    async user(code, s) {
      const r = await fetch('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_key: s.id, client_secret: s.secret, code, grant_type: 'authorization_code', redirect_uri: s.ret, code_verifier: s.verifier }) });
      const t = await r.json(); if (!t.access_token) throw new Error('TikTok refused the sign-in');
      const me = await (await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,username', { headers: { authorization: 'Bearer ' + t.access_token } })).json();
      return { name: me?.data?.user?.username, uid: me?.data?.user?.open_id };
    },
  },
};
const ready = (P) => !!(P.id() && P.secret() && SITE() && JWT() && TOKEN());

// sign-ins in progress, 10 minutes each. state -> { platform, wallet, repo, verifier, browser, t, done? }
const flows = new Map();
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n) => b64url(crypto.randomBytes(n));
function sweepFlows() { const now = Date.now(); for (const [k, v] of flows) if (now - v.t > 600e3) flows.delete(k); }
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const cookie = (req, name) => (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.[1] || '';
// requests made by this site's own page, never by another site or a plain link
const fromSite = (req) => req.headers.origin === SITE() && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (res, code, title, body, extra = '') => {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><body style="background:#02040b;color:#E8F1FF;font:300 16px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0"><main style="max-width:36em;padding:2em"><h1 style="font-weight:300">${esc(title)}</h1><p>${body}</p>${extra}<p><a style="color:#8FC1FF" href="/#/fees">Back to Sleeve</a></p></main>`);
};
const json = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)); };
const authed = (req) => !!TOKEN() && same(req.headers.authorization || '', 'Bearer ' + TOKEN());
const clean = (h) => String(h || '').trim().replace(/^@/, '').toLowerCase();
function body(req, max = 1e6) {
  return new Promise((ok, bad) => {
    let s = ''; req.on('data', (c) => { s += c; if (s.length > max) { bad(new Error('too big')); req.destroy(); } });
    req.on('end', () => ok(s)); req.on('error', bad);
  });
}
// 20 sign-in starts per address per hour
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  h.push(now); hits.set(ip, h); if (hits.size > 20000) hits.clear(); return h.length > 20;
}

async function save(r) {
  const res = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', { method: 'POST', headers: { authorization: 'Bearer ' + JWT(), 'content-type': 'application/json' },
    body: JSON.stringify({ pinataContent: { ...r, at: new Date().toISOString() },
      pinataMetadata: { name: 'sleeve-attest', keyvalues: { platform: r.platform, handle: r.handle, wallet: r.wallet.toLowerCase(), uid: r.uid, mac: seal(r), status: 'pending' } } }) });
  if (!res.ok) throw new Error('Could not save the link (' + res.status + ')');
}

async function pending() {
  const q = new URLSearchParams({ status: 'pinned', 'metadata[name]': 'sleeve-attest', pageLimit: '1000',
    'metadata[keyvalues]': JSON.stringify({ status: { value: 'pending', op: 'eq' } }) });
  const j = await (await fetch('https://api.pinata.cloud/data/pinList?' + q, { headers: { authorization: 'Bearer ' + JWT() } })).json();
  return (j.rows || []).map((p) => ({ id: p.ipfs_pin_hash, at: p.date_pinned, ...(p.metadata?.keyvalues || {}) }))
    .filter((p) => okHandle(p.platform, p.handle) && ADDR.test(p.wallet) && UID.test(p.uid || '') && same(p.mac || '', seal(p)))
    .sort((a, b) => (a.at < b.at ? -1 : 1));
}

// Posted batches, kept on IPFS so anyone can rebuild the Merkle proofs. Cached here for a minute.
let batchCache = { t: 0, rows: null };
const batchFiles = new Map();
async function pinBatch(b) {
  const r = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', { method: 'POST', headers: { authorization: 'Bearer ' + JWT(), 'content-type': 'application/json' },
    body: JSON.stringify({ pinataContent: b, pinataMetadata: { name: 'sleeve-batch', keyvalues: { index: String(b.index), root: b.root, mac: seal({ platform: 'batch', handle: b.root, wallet: '0x', uid: String(b.index) }) } } }) });
  if (!r.ok) throw new Error('Could not pin the batch (' + r.status + ')');
  batchCache.t = 0;
}
async function batches() {
  if (batchCache.rows && Date.now() - batchCache.t < 60e3) return batchCache.rows;
  const q = new URLSearchParams({ status: 'pinned', 'metadata[name]': 'sleeve-batch', pageLimit: '1000' });
  const j = await (await fetch('https://api.pinata.cloud/data/pinList?' + q, { headers: { authorization: 'Bearer ' + JWT() } })).json();
  const rows = [];
  for (const p of j.rows || []) {
    const kv = p.metadata?.keyvalues || {};
    if (!same(kv.mac || '', seal({ platform: 'batch', handle: kv.root || '', wallet: '0x', uid: String(kv.index) }))) continue; // only batches this server pinned
    const cid = p.ipfs_pin_hash;
    const f = batchFiles.get(cid) || await fetch('https://gateway.pinata.cloud/ipfs/' + cid, { signal: AbortSignal.timeout(8000) }).then((x) => x.json()).catch(() => null);
    if (f && Number.isInteger(f.index) && String(f.index) === kv.index && f.root === kv.root && Array.isArray(f.pairs)) { batchFiles.set(cid, f); rows.push(f); }
  }
  rows.sort((a, b) => a.index - b.index);
  batchCache = { t: Date.now(), rows }; return rows;
}

async function mark(ids, keyvalues) {
  for (const id of ids) {
    await fetch('https://api.pinata.cloud/pinning/hashMetadata', { method: 'PUT', headers: { authorization: 'Bearer ' + JWT(), 'content-type': 'application/json' },
      body: JSON.stringify({ ipfsPinHash: id, keyvalues }) });
  }
}

/** Returns true if it handled the request. */
export function attestRoutes(req, res, url) {
  // 1. start: a POST from the Fees page. Returns where to sign in, and ties the sign-in to this browser.
  const st = /^\/auth\/(x|github|tiktok)\/start$/.exec(url.pathname);
  if (st && req.method === 'POST') {
    const P = PLATFORMS[st[1]];
    if (!ready(P)) { json(res, 503, { error: `${P.name} sign-in isn't switched on yet.` }); return true; }
    if (!fromSite(req)) { json(res, 403, { error: 'Start from the Fees page.' }); return true; }
    if (limited((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim())) { json(res, 429, { error: 'Too many tries. Wait an hour.' }); return true; }
    body(req, 2000).then((s) => {
      const { wallet, repo: r } = JSON.parse(s || '{}'), repo = clean(r);
      if (!ADDR.test(wallet || '')) return json(res, 400, { error: 'Connect your wallet first.' });
      if (repo && (st[1] !== 'github' || !okHandle('github', repo) || !repo.includes('/'))) return json(res, 400, { error: 'Use owner/repo.' });
      sweepFlows(); if (flows.size > 5000) return json(res, 429, { error: 'Too busy, try again in a minute.' });
      const state = rand(18), verifier = rand(32), browser = rand(24);
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      flows.set(state, { platform: st[1], wallet, repo, verifier, browser, t: Date.now() });
      json(res, 200, { url: P.authorize({ id: P.id(), ret: `${SITE()}/auth/${st[1]}/callback`, state, challenge }) },
        { 'set-cookie': `sv_link=${browser}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax` });
    }).catch(() => json(res, 400, { error: 'Bad request' }));
    return true;
  }
  // 2. back from the platform: read the account, then ask the person to confirm the wallet.
  const cb = /^\/auth\/(x|github|tiktok)\/callback$/.exec(url.pathname);
  if (cb && req.method === 'GET') {
    const P = PLATFORMS[cb[1]], state = url.searchParams.get('state') || '', f = flows.get(state);
    if (!ready(P)) { page(res, 503, `${P.name} sign-in isn't switched on yet`, 'Fees for this account are kept safe until it is.'); return true; }
    if (!f || f.done || f.platform !== cb[1] || !url.searchParams.get('code')) { flows.delete(state); page(res, 400, 'That sign-in expired', 'Start again from the Fees page.'); return true; }
    if (!same(cookie(req, 'sv_link'), f.browser)) { flows.delete(state); page(res, 400, 'Finish in the same browser', 'This sign-in was started somewhere else. If someone sent you a link to sign in, don\'t use it. Open the Fees page yourself.'); return true; }
    f.done = true;
    P.user(url.searchParams.get('code'), { id: P.id(), secret: P.secret(), ret: `${SITE()}/auth/${cb[1]}/callback`, verifier: f.verifier }, f)
      .then(({ name, uid }) => {
        const handle = clean(name); if (!okHandle(cb[1], handle) || !UID.test(String(uid || ''))) throw new Error('Could not read your account');
        f.link = { platform: cb[1], handle, wallet: f.wallet, uid: String(uid) }; f.confirm = rand(18); f.t = Date.now();
        const shown = cb[1] === 'github' ? handle : '@' + handle;
        page(res, 200, 'Check the wallet', `Fees sent to <b>${esc(shown)}</b> on ${esc(P.name)} will go to this wallet:</p>
          <p style="font:15px/1.5 ui-monospace,monospace;word-break:break-all;color:#8FC1FF">${esc(f.wallet)}</p>
          <p>Only confirm if this is your own wallet. Anyone holding it can claim these fees.`,
          `<form method="post" action="/auth/confirm"><input type="hidden" name="state" value="${esc(state)}"><input type="hidden" name="confirm" value="${esc(f.confirm)}">
          <button style="font:500 15px system-ui;background:#CFE6FF;color:#000;border:0;padding:12px 24px;border-radius:999px;cursor:pointer">Link this wallet</button></form>`);
      })
      .catch((e) => { flows.delete(state); page(res, 502, 'Sign-in failed', esc(String(e.message || e).slice(0, 160))); });
    return true;
  }
  // 3. confirmed: same browser, from the page above, then saved for the next batch.
  if (url.pathname === '/auth/confirm' && req.method === 'POST') {
    body(req, 2000).then(async (s) => {
      const p = new URLSearchParams(s), state = p.get('state') || '', f = flows.get(state);
      if (!f?.link || !same(p.get('confirm') || '', f.confirm) || !same(cookie(req, 'sv_link'), f.browser) || !fromSite(req)) {
        flows.delete(state); return page(res, 400, 'That sign-in expired', 'Start again from the Fees page.');
      }
      flows.delete(state);
      await save(f.link);
      res.writeHead(303, { location: `/#/fees?linked=${f.link.platform}:${encodeURIComponent(f.link.handle)}`, 'cache-control': 'no-store',
        'set-cookie': 'sv_link=; Path=/auth; Max-Age=0; HttpOnly; Secure; SameSite=Lax' }); res.end();
    }).catch((e) => page(res, 502, 'Could not save', esc(String(e.message || e).slice(0, 160))));
    return true;
  }
  if (url.pathname === '/api/attest/pending' && req.method === 'GET') {
    if (!authed(req)) { json(res, 401, { error: 'no' }); return true; }
    pending().then((rows) => json(res, 200, rows)).catch((e) => json(res, 502, { error: e.message })); return true;
  }
  if (url.pathname === '/api/attest/done' && req.method === 'POST') {
    if (!authed(req)) { json(res, 401, { error: 'no' }); return true; }
    body(req).then(async (s) => {
      const { ids, held, batch } = JSON.parse(s);
      if (Array.isArray(held) && held.length) await mark(held, { status: 'held' });
      if (batch) {
        if (!Number.isInteger(batch.index) || !/^0x[0-9a-f]{64}$/i.test(batch.root) || !Array.isArray(batch.pairs)) throw new Error('bad body');
        await pinBatch({ index: batch.index, root: batch.root, tx: batch.tx, pairs: batch.pairs.map(({ platform, handle, wallet, uid }) => ({ platform, handle, wallet, uid })) });
        await mark(ids || [], { status: 'done', batch: String(batch.index) });
      }
      json(res, 200, { ok: true });
    }).catch((e) => json(res, 400, { error: e.message }));
    return true;
  }
  if (url.pathname === '/api/attest/batches' && req.method === 'GET') {
    if (!JWT() || !TOKEN()) { json(res, 200, []); return true; }
    batches().then((rows) => json(res, 200, rows)).catch((e) => json(res, 502, { error: e.message })); return true;
  }
  if (url.pathname === '/api/attest/platforms' && req.method === 'GET') {
    json(res, 200, Object.fromEntries(Object.entries(PLATFORMS).map(([k, P]) => [k, ready(P)]))); return true;
  }
  return false;
}
