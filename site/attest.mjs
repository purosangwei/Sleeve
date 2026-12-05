// Account sign-in for creator fees (X, GitHub, TikTok). Someone proves they own an account here; the pair
// (account, wallet) is kept on IPFS through Pinata until Sleeve's keeper posts it on-chain as part of a signed batch
// and links the account to the wallet. No dependencies: plain fetch. Secrets stay in this server's environment.
//
// Env: X_CLIENT_ID, X_CLIENT_SECRET · GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET · TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET
//      ATTEST_TOKEN (shared with the keeper) · SITE_URL (https://…, for the OAuth return address)
//      ATTEST_DEV=1 allows /auth/dev on testnets only (links without a real sign-in, for testing).
import crypto from 'node:crypto';

const JWT = () => process.env.PINATA_JWT || '';
const SITE = () => (process.env.SITE_URL || '').replace(/\/$/, '');
const TOKEN = () => process.env.ATTEST_TOKEN || '';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
// same rules as the launch form, so a linked account hashes to the same value the coin stores
const RULES = { x: /^[a-z0-9_]{1,15}$/, github: /^[a-z0-9-]{1,39}(\/[a-z0-9._-]{1,100})?$/, tiktok: /^[a-z0-9._]{2,24}$/ };
const okHandle = (p, h) => !!RULES[p]?.test(h);

export const PLATFORMS = {
  x: {
    name: 'X', id: () => process.env.X_CLIENT_ID, secret: () => process.env.X_CLIENT_SECRET,
    authorize: (s) => `https://x.com/i/oauth2/authorize?${new URLSearchParams({ response_type: 'code', client_id: s.id, redirect_uri: s.ret,
      scope: 'users.read tweet.read', state: s.state, code_challenge: s.challenge, code_challenge_method: 'S256' })}`,
    async user(code, s) {
      const r = await fetch('https://api.x.com/2/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(`${s.id}:${s.secret}`).toString('base64') },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: s.ret, code_verifier: s.verifier }) });
      const t = await r.json(); if (!t.access_token) throw new Error('X refused the sign-in');
      const me = await (await fetch('https://api.x.com/2/users/me', { headers: { authorization: 'Bearer ' + t.access_token } })).json();
      return me?.data?.username;
    },
  },
  github: {
    name: 'GitHub', id: () => process.env.GITHUB_CLIENT_ID, secret: () => process.env.GITHUB_CLIENT_SECRET,
    authorize: (s) => `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: s.id, redirect_uri: s.ret, state: s.state, scope: '' })}`,
    async user(code, s, f) {
      const r = await fetch('https://github.com/login/oauth/access_token', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: s.id, client_secret: s.secret, code, redirect_uri: s.ret }) });
      const t = await r.json(); if (!t.access_token) throw new Error('GitHub refused the sign-in');
      const gh = (u) => fetch('https://api.github.com' + u, { headers: { authorization: 'Bearer ' + t.access_token, 'user-agent': 'sleeve', accept: 'application/vnd.github+json' } }).then((x) => x.json());
      const me = await gh('/user');
      if (!f.repo) return me?.login;
      // a repo is linked only by someone with admin rights on it
      const repo = await gh('/repos/' + f.repo);
      if (!repo?.permissions?.admin) throw new Error(`@${me?.login} isn't an admin of ${f.repo}`);
      return repo.full_name;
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
      const me = await (await fetch('https://open.tiktokapis.com/v2/user/info/?fields=username', { headers: { authorization: 'Bearer ' + t.access_token } })).json();
      return me?.data?.user?.username;
    },
  },
};

// sign-ins in progress: state -> { platform, wallet, verifier, t } (10 minutes)
const flows = new Map();
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function sweepFlows() { const now = Date.now(); for (const [k, v] of flows) if (now - v.t > 600e3) flows.delete(k); }

const page = (res, code, title, body) => {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="background:#02040b;color:#E8F1FF;font:300 16px/1.6 Oxanium,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0"><main style="max-width:34em;padding:2em"><h1 style="font-weight:300">${title}</h1><p>${body}</p><p><a style="color:#8FC1FF" href="/#/fees">Back to Sleeve</a></p></main>`);
};
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const authed = (req) => TOKEN() && (req.headers.authorization || '') === 'Bearer ' + TOKEN();
const clean = (h) => String(h || '').trim().replace(/^@/, '').toLowerCase();

async function save(platform, handle, wallet) {
  const r = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', { method: 'POST', headers: { authorization: 'Bearer ' + JWT(), 'content-type': 'application/json' },
    body: JSON.stringify({ pinataContent: { platform, handle, wallet, at: new Date().toISOString() },
      pinataMetadata: { name: 'sleeve-attest', keyvalues: { platform, handle, wallet: wallet.toLowerCase(), status: 'pending' } } }) });
  if (!r.ok) throw new Error('Could not save the link (' + r.status + ')');
}

async function pending() {
  const q = new URLSearchParams({ status: 'pinned', 'metadata[name]': 'sleeve-attest', pageLimit: '1000',
    'metadata[keyvalues]': JSON.stringify({ status: { value: 'pending', op: 'eq' } }) });
  const r = await fetch('https://api.pinata.cloud/data/pinList?' + q, { headers: { authorization: 'Bearer ' + JWT() } });
  const j = await r.json();
  return (j.rows || []).map((p) => ({ id: p.ipfs_pin_hash, at: p.date_pinned, ...(p.metadata?.keyvalues || {}) }))
    .filter((p) => okHandle(p.platform, p.handle) && ADDR.test(p.wallet))
    .sort((a, b) => (a.at < b.at ? -1 : 1));
}

// Posted batches, kept on IPFS so anyone can rebuild the Merkle proofs. Cached here for a minute.
let batchCache = { t: 0, rows: null };
async function pinBatch(b) {
  const r = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', { method: 'POST', headers: { authorization: 'Bearer ' + JWT(), 'content-type': 'application/json' },
    body: JSON.stringify({ pinataContent: b, pinataMetadata: { name: 'sleeve-batch', keyvalues: { index: String(b.index), root: b.root } } }) });
  if (!r.ok) throw new Error('Could not pin the batch (' + r.status + ')');
  batchCache.t = 0;
}
async function batches() {
  if (batchCache.rows && Date.now() - batchCache.t < 60e3) return batchCache.rows;
  const q = new URLSearchParams({ status: 'pinned', 'metadata[name]': 'sleeve-batch', pageLimit: '1000' });
  const j = await (await fetch('https://api.pinata.cloud/data/pinList?' + q, { headers: { authorization: 'Bearer ' + JWT() } })).json();
  const rows = [];
  for (const p of j.rows || []) {
    const cid = p.ipfs_pin_hash, f = getBatch.get(cid) || await fetch('https://gateway.pinata.cloud/ipfs/' + cid, { signal: AbortSignal.timeout(8000) }).then((x) => x.json()).catch(() => null);
    if (f && Number.isInteger(f.index) && Array.isArray(f.pairs)) { getBatch.set(cid, f); rows.push(f); }
  }
  rows.sort((a, b) => a.index - b.index);
  batchCache = { t: Date.now(), rows }; return rows;
}
const getBatch = new Map();

async function markDone(ids, batch) {
  for (const id of ids) {
    await fetch('https://api.pinata.cloud/pinning/hashMetadata', { method: 'PUT', headers: { authorization: 'Bearer ' + JWT(), 'content-type': 'application/json' },
      body: JSON.stringify({ ipfsPinHash: id, keyvalues: { status: 'done', batch: String(batch) } }) });
  }
}

/** Returns true if it handled the request. */
export function attestRoutes(req, res, url) {
  const m = /^\/auth\/(x|github|tiktok)\/(start|callback)$/.exec(url.pathname);
  if (req.method === 'GET' && m) {
    const P = PLATFORMS[m[1]], cfg = { id: P.id(), secret: P.secret(), ret: `${SITE()}/auth/${m[1]}/callback` };
    if (!cfg.id || !cfg.secret || !SITE() || !JWT()) { page(res, 503, `${P.name} sign-in isn't switched on yet`, 'Fees for this account are kept safe until it is.'); return true; }
    if (m[2] === 'start') {
      const wallet = url.searchParams.get('wallet') || '', repo = clean(url.searchParams.get('repo'));
      if (!ADDR.test(wallet)) { page(res, 400, 'Connect your wallet first', 'Open the Fees page with your wallet connected, then sign in.'); return true; }
      if (repo && (m[1] !== 'github' || !okHandle('github', repo) || !repo.includes('/'))) { page(res, 400, 'Check the repo', 'Use owner/repo.'); return true; }
      sweepFlows(); if (flows.size > 5000) { page(res, 429, 'Too busy', 'Try again in a minute.'); return true; }
      const state = b64url(crypto.randomBytes(18)), verifier = b64url(crypto.randomBytes(32));
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      flows.set(state, { platform: m[1], wallet, repo, verifier, t: Date.now() });
      res.writeHead(302, { location: P.authorize({ ...cfg, state, challenge }), 'cache-control': 'no-store' }); res.end(); return true;
    }
    const f = flows.get(url.searchParams.get('state') || ''); flows.delete(url.searchParams.get('state') || '');
    if (!f || f.platform !== m[1] || !url.searchParams.get('code')) { page(res, 400, 'That sign-in expired', 'Start again from the Fees page.'); return true; }
    P.user(url.searchParams.get('code'), { ...cfg, verifier: f.verifier }, f)
      .then(async (name) => {
        const handle = clean(name); if (!okHandle(m[1], handle)) throw new Error('Could not read your username');
        await save(m[1], handle, f.wallet);
        res.writeHead(302, { location: `/#/fees?linked=${m[1]}:${encodeURIComponent(handle)}`, 'cache-control': 'no-store' }); res.end();
      })
      .catch((e) => page(res, 502, 'Sign-in failed', String(e.message || e).slice(0, 160)));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/auth/dev') {   // testnets only, never on mainnet
    if (process.env.ATTEST_DEV !== '1' || url.searchParams.get('token') !== TOKEN() || !TOKEN()) { json(res, 404, { error: 'off' }); return true; }
    const platform = url.searchParams.get('platform'), handle = clean(url.searchParams.get('handle')), wallet = url.searchParams.get('wallet') || '';
    if (!okHandle(platform, handle) || !ADDR.test(wallet)) { json(res, 400, { error: 'bad input' }); return true; }
    save(platform, handle, wallet).then(() => json(res, 200, { ok: true })).catch((e) => json(res, 502, { error: e.message }));
    return true;
  }
  if (url.pathname === '/api/attest/pending' && req.method === 'GET') {
    if (!authed(req)) { json(res, 401, { error: 'no' }); return true; }
    pending().then((rows) => json(res, 200, rows)).catch((e) => json(res, 502, { error: e.message })); return true;
  }
  if (url.pathname === '/api/attest/done' && req.method === 'POST') {
    if (!authed(req)) { json(res, 401, { error: 'no' }); return true; }
    let body = ''; req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      try {
        const { ids, batch } = JSON.parse(body);
        if (!batch || !Number.isInteger(batch.index) || !/^0x[0-9a-f]{64}$/i.test(batch.root) || !Array.isArray(batch.pairs)) throw new Error('bad body');
        await pinBatch({ index: batch.index, root: batch.root, tx: batch.tx, pairs: batch.pairs.map(({ platform, handle, wallet }) => ({ platform, handle, wallet })) });
        await markDone(ids || [], batch.index); json(res, 200, { ok: true });
      } catch (e) { json(res, 400, { error: e.message }); }
    });
    return true;
  }
  if (url.pathname === '/api/attest/batches' && req.method === 'GET') {
    if (!JWT()) { json(res, 200, []); return true; }
    batches().then((rows) => json(res, 200, rows)).catch((e) => json(res, 502, { error: e.message })); return true;
  }
  if (url.pathname === '/api/attest/platforms' && req.method === 'GET') {
    json(res, 200, Object.fromEntries(Object.entries(PLATFORMS).map(([k, P]) => [k, !!(P.id() && P.secret() && SITE() && JWT())]))); return true;
  }
  return false;
}
