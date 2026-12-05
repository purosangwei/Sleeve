// Packs deploykit/artifacts.json: compiled bytecode for every contract the deploy and launch scripts need, plus the
// alarm's canary values, so the kit runs on any machine with just Node and viem (no compiler, nothing else).
import fs from 'node:fs';
import { bytecode } from '../test/harness.js';
import { deriveCanary } from '../lib/canary.js';
const c = deriveCanary();
const art = {
  built: new Date().toISOString(),
  canary: { counter: c.counter.toString(), y: c.y.toString(), address: c.address },
  startTicks: { 2: 200200, 3: 196200, 4: 193400, 5: 191200 },
  bytecode: Object.fromEntries([
    ['ActivityMeter', 'ActivityMeter.sol'], ['QAlarm', 'QAlarm.sol'], ['KeyRegistry', 'KeyRegistry.sol'],
    ['QuantumVault', 'QuantumVault.sol'], ['SleeveFees', 'SleeveFees.sol'], ['SleeveLaunchpad', 'SleeveLaunchpad.sol'], ['SleeveLadder', 'SleeveLadder.sol'], ['SleeveBuyback', 'SleeveBuyback.sol'],
  ].map(([n, f]) => [n, '0x' + bytecode(f, n)])),
};
fs.writeFileSync(new URL('../deploykit/artifacts.json', import.meta.url), JSON.stringify(art, null, 1));
console.log('deploykit/artifacts.json', Object.keys(art.bytecode).join(', '));
// the kit's copy of the hash signer, for the attester (same code, keccak from viem)
fs.writeFileSync(new URL('../deploykit/hashsig.mjs', import.meta.url), fs.readFileSync(new URL('../lib/hashsig.js', import.meta.url), 'utf8')
  .replace("import { keccak_256 } from '@noble/hashes/sha3.js';", "// Made from lib/hashsig.js by scripts/build-kit.mjs. Do not edit.\nimport { keccak256 } from 'viem';\nconst keccak_256 = (b) => keccak256(b, 'bytes');"));
console.log('deploykit/hashsig.mjs');
