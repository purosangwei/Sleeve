// Builds web/key.html from web/key.src.html: inlines the hash-based signer (lib/hashsig.js, the same code the tests
// check against the contracts) and fills in live contract addresses from deployments/*.json when they exist.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const lib = read('lib/hashsig.js').replace(/^import .*\n/m, '').replace(/^export /gm, '');
// The hashing library is built into the page (not loaded from a CDN), so a hacked CDN can't steal anyone's seed.
// noble-hashes is the exact version pinned in package-lock.json and scanned with $SNIFF.
const strip = (src) => src.replace(/^import .*;\s*$/gm, '').replace(/^export \{[^}]*\};?\s*$/gm, '').replace(/^export (?=(async )?function|const|class|let)/gm, '');
const nobleVer = JSON.parse(read('node_modules/@noble/hashes/package.json')).version;
const noble = `// @noble/hashes ${nobleVer} (MIT, Paul Miller): utils.js, _u64.js, sha3.js, inlined\nconst { keccak_256 } = (() => {\n` +
  ['utils.js', '_u64.js', 'sha3.js'].map((f) => strip(read('node_modules/@noble/hashes/' + f))).join('\n') + '\nreturn { keccak_256 };\n})();';
const nets = { '0x1': { name: 'Ethereum', registry: null, fees: null }, '0xaa36a7': { name: 'Sepolia', registry: null, fees: null } };
for (const [id, file] of [['0x1', 'mainnet'], ['0xaa36a7', 'sepolia']]) {
  try { const d = JSON.parse(read(`deploykit/deployments/${file}.json`)); nets[id].registry = d.registry; nets[id].fees = d.fees; nets[id].treasury = d.treasury; } catch {}
}
let html = read('web/key.src.html')
  .replace("import { keccak_256 } from 'https://cdn.jsdelivr.net/npm/@noble/hashes@2.4.0/sha3.js/+esm';", noble)
  .replace('/*HASHSIG*/', lib).replace(/\/\*NETS\*\/\{[^\n]*\};/, `${JSON.stringify(nets)};`);
if (html.includes('cdn.jsdelivr.net')) throw new Error('the page still loads code from a CDN');
// Content-Security-Policy: only this exact script may run, and the page may not send anything over the network
// (connect-src 'none'). The wallet extension talks to the page without the network, so it still works.
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
const sha = createHash('sha256').update(script).digest('base64');
const csp = `default-src 'none'; script-src 'sha256-${sha}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'none'; img-src 'none'; form-action 'none'; base-uri 'none'`;
html = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${csp}">`);
fs.writeFileSync(new URL('web/key.html', root), html);
console.log('web/key.html', (html.length / 1024).toFixed(1), 'KB', JSON.stringify(nets));
