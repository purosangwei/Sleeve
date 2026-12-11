// Verifies every Sleeve contract on Etherscan, copying the exact source and settings Sourcify already matched.
// Covers the core contracts in deployments/mainnet.json and every coin the launchpad has made.
// Needs ETHERSCAN_KEY=... in the .env next to this file (free key: etherscan.io > your account > API Keys).
// Run: node verify-all-etherscan.mjs        (no packages needed; reads only, sends source code to Etherscan)
import fs from 'node:fs';

const envFile = new URL('./.env', import.meta.url);
const env = fs.existsSync(envFile) ? Object.fromEntries(fs.readFileSync(envFile, 'utf8').split('\n')
  .filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()])) : {};
const KEY = env.ETHERSCAN_KEY || process.env.ETHERSCAN_KEY;
if (!KEY) { console.log('Add ETHERSCAN_KEY=yourkey to .env first'); process.exit(1); }

const API = 'https://api.etherscan.io/v2/api?chainid=1';
const RPC = 'https://ethereum-rpc.publicnode.com';
const dep = JSON.parse(fs.readFileSync(new URL('./deployments/mainnet.json', import.meta.url), 'utf8'));
const CORE = ['treasury', 'meter', 'alarm', 'registry', 'buyback', 'fees', 'ladder', 'launchpad'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(to, data) {
  const r = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }) })).json();
  return r.result;
}
async function coins() {
  const n = Number(BigInt(await call(dep.launchpad, '0x678fd289')));
  const out = [];
  for (let i = 0; i < n; i++) out.push('0x' + (await call(dep.launchpad, '0xc6610657' + i.toString(16).padStart(64, '0'))).slice(-40));
  return out;
}
async function onEtherscan(addr) {
  const r = await (await fetch(`${API}&module=contract&action=getsourcecode&address=${addr}&apikey=${KEY}`)).json();
  return !!r.result?.[0]?.SourceCode;
}
async function fromSourcify(addr) {
  const r = await fetch(`https://sourcify.dev/server/v2/contract/1/${addr}?fields=compilation,stdJsonInput,creationBytecode.transformationValues`);
  if (!r.ok) return null;
  const d = await r.json();
  const input = d.stdJsonInput;
  input.settings.outputSelection = { '*': { '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata'] } };
  return { input, name: d.compilation.fullyQualifiedName, compiler: 'v' + d.compilation.compilerVersion,
    args: (d.creationBytecode?.transformationValues?.constructorArguments || '0x').slice(2) };
}
async function verify(label, addr) {
  if (await onEtherscan(addr)) return console.log(`${label}: already verified`);
  const s = await fromSourcify(addr);
  if (!s) return console.log(`${label}: not on Sourcify, skipped`);
  const body = new URLSearchParams({ apikey: KEY, module: 'contract', action: 'verifysourcecode', contractaddress: addr,
    sourceCode: JSON.stringify(s.input), codeformat: 'solidity-standard-json-input', contractname: s.name,
    compilerversion: s.compiler, constructorArguements: s.args, licenseType: '3' });
  const r = await (await fetch(API, { method: 'POST', body })).json();
  if (r.status !== '1') return console.log(`${label}: not sent: ${r.result}`);
  for (let i = 0; i < 24; i++) {
    await sleep(5000);
    const st = await (await fetch(`${API}&module=contract&action=checkverifystatus&guid=${r.result}&apikey=${KEY}`)).json();
    if (!/pending|queue/i.test(st.result)) return console.log(`${label}: ${st.result}`);
  }
  console.log(`${label}: still pending on Etherscan; run again later to check`);
}

for (const k of CORE) { await verify(k, dep[k]); await sleep(600); }
for (const c of await coins()) { await verify('coin ' + c, c); await sleep(600); }
console.log('Done.');
