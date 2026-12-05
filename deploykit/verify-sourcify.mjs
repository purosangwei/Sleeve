const CHAIN_ID = process.env.CHAIN === 'mainnet' ? '1' : '11155111';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createRequire } from 'node:module';
const solc = createRequire(import.meta.url)('solc');
const ROOT = new URL('../contracts/', import.meta.url).pathname;
function sources(dir = ROOT, out = {}) {
  for (const name of readdirSync(dir)) { const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (name.endsWith('.sol') && relative(ROOT, p) !== 'v4/PoolManager.sol') out[relative(ROOT, p)] = { content: readFileSync(p, 'utf8') }; }
  return out;
}
const src = sources();
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: src,
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, outputSelection: { '*': { '*': ['metadata', 'evm.bytecode.object'] } } } })));
const dep = JSON.parse(readFileSync(new URL('./deployments/' + (process.env.CHAIN || 'sepolia') + '.json', import.meta.url), 'utf8'));
const art = JSON.parse(readFileSync(new URL('./artifacts.json', import.meta.url), 'utf8'));
const map = { treasury: 'QuantumVault', meter: 'ActivityMeter', alarm: 'QAlarm', registry: 'KeyRegistry', buyback: 'SleeveBuyback', fees: 'SleeveFees', ladder: 'SleeveLadder', launchpad: 'SleeveLaunchpad' };
for (const [key, name] of Object.entries(map)) {
  const file = Object.keys(out.contracts).find((f) => out.contracts[f][name]);
  const c = out.contracts[file][name];
  const same = ('0x' + c.evm.bytecode.object) === art.bytecode[name];
  const meta = JSON.parse(c.metadata);
  const files = { 'metadata.json': c.metadata };
  for (const p of Object.keys(meta.sources)) files[p] = src[p].content;
  const srcs = Object.fromEntries(Object.keys(meta.sources).map((p) => [p, src[p].content]));
  const r = await fetch(`https://sourcify.dev/server/v2/verify/metadata/${CHAIN_ID}/${dep[key]}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sources: srcs, metadata: meta }) });
  const j = await r.json().catch(() => ({}));
  let st = j;
  if (j.verificationId) {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      const q = await (await fetch(`https://sourcify.dev/server/v2/verify/${j.verificationId}`)).json();
      if (q.isJobCompleted) { st = q.contract?.match || q.error?.customCode || q; break; }
    }
  }
  console.log(key.padEnd(10), name.padEnd(16), dep[key], 'bytecode match:', same, '→', r.status, JSON.stringify(st).slice(0, 140));
}
