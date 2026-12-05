import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { createEVM } from '@ethereumjs/evm';
import { createZeroAddress } from '@ethereumjs/util';
import { createAddressFromString, bytesToHex, hexToBytes } from '@ethereumjs/util';
import { keccak_256 } from '@noble/hashes/sha3.js';

const solc = createRequire(import.meta.url)('solc');
const ROOT = new URL('../contracts/', import.meta.url).pathname;

function sources(dir = ROOT, out = {}) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (name.endsWith('.sol') && relative(ROOT, p) !== 'v4/PoolManager.sol') out[relative(ROOT, p)] = { content: readFileSync(p, 'utf8') };
  }
  return out;
}

let compiled;
export function compile() {
  if (compiled) return compiled;
  const input = {
    language: 'Solidity',
    sources: sources(),
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      outputSelection: { '*': { '*': ['evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  compiled = { out, warnings: (out.errors || []).filter((e) => e.severity !== 'error') };
  return compiled;
}

// Uniswap's PoolManager is pinned to solc 0.8.26, so it is compiled on its own with that exact compiler.
let pmCompiled;
export function poolManagerBytecode() {
  if (pmCompiled) return pmCompiled;
  const solc26 = createRequire(import.meta.url)('solc0826');
  const src = {};
  const walk = (dir) => { for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith('.sol')) src[relative(ROOT, p)] = { content: readFileSync(p, 'utf8') }; } };
  walk(join(ROOT, 'v4'));
  walk(join(ROOT, 'solmate'));
  const out = JSON.parse(solc26.compile(JSON.stringify({ language: 'Solidity', sources: src,
    settings: { evmVersion: 'cancun', viaIR: true, optimizer: { enabled: true, runs: 200 },
      outputSelection: { 'v4/PoolManager.sol': { PoolManager: ['evm.bytecode.object'] } } } })));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  pmCompiled = out.contracts['v4/PoolManager.sol'].PoolManager.evm.bytecode.object;
  return pmCompiled;
}

export const runtimeSize = (file, name) => compile().out.contracts[file][name].evm.deployedBytecode.object.length / 2;

export const bytecode = (file, name) => compile().out.contracts[file][name].evm.bytecode.object;

// --- tiny ABI helpers: every argument we use is a static 32-byte word or a fixed array of them ---
export const hex = (b) => bytesToHex(b).slice(2);
export const w = (v) => {
  if (v instanceof Uint8Array) return hex(v).padStart(64, '0');
  if (typeof v === 'string') return v.replace(/^0x/, '').padStart(64, '0');
  return BigInt(v).toString(16).padStart(64, '0');
};
export const selector = (sig) => hex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8);
export const call = (sig, ...args) => '0x' + selector(sig) + args.flat().map(w).join('');

export const CALLER = createAddressFromString('0x00000000000000000000000000000000000000c1');

export async function newChain() {
  const evm = await createEVM();
  let now = 1_800_000_000n, blockNo = 1n;
  const block = () => ({
    header: {
      number: blockNo, coinbase: createZeroAddress(), timestamp: now, difficulty: 0n,
      prevRandao: new Uint8Array(32), gasLimit: 30_000_000n, baseFeePerGas: undefined,
      slotNumber: 0n, getBlobGasPrice: () => undefined,
    },
  });
  const run = async (opts) => {
    const res = await evm.runCall({ caller: CALLER, gasLimit: 30_000_000n, skipBalance: true, block: block(), ...opts });
    return {
      ok: !res.execResult.exceptionError,
      ret: hex(res.execResult.returnValue),
      gas: res.execResult.executionGasUsed,
      address: res.createdAddress,
    };
  };
  return {
    evm,
    warp: (seconds) => { now += BigInt(seconds); blockNo += BigInt(seconds) / 12n; },
    mine: (n = 1) => { blockNo += BigInt(n); now += 12n * BigInt(n); },
    now: () => now,
    deploy: async (file, name, ctorArgs = []) => {
      const r = await run({ data: hexToBytes('0x' + bytecode(file, name) + ctorArgs.map(w).join('')) });
      if (!r.ok) throw new Error('deploy failed: ' + name);
      return r.address;
    },
    send: (to, data, value = 0n, caller = CALLER) => run({ to, data: hexToBytes(data), value, caller }),
    balance: async (addr) => (await evm.stateManager.getAccount(addr))?.balance ?? 0n,
  };
}

/** Cost of sending this calldata in a real transaction, on top of execution gas. */
export function txOverheadGas(data) {
  const bytes = hexToBytes(data);
  let zero = 0;
  for (const b of bytes) if (b === 0) zero++;
  const standard = 21000 + zero * 4 + (bytes.length - zero) * 16;
  const floor = 21000 + (zero + (bytes.length - zero) * 4) * 10; // EIP-7623 calldata floor
  return { standard, floor, bytes: bytes.length };
}
