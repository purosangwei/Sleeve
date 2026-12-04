// Shared bits for the Sleeve kit: network settings, clients and a tiny .env reader. Keys are read from your own
// .env file on your own machine and never sent anywhere except as signed transactions to your RPC.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, sepolia } from 'viem/chains';

// .env next to this file: KEY=VALUE lines. Real environment variables win.
const envFile = new URL('./.env', import.meta.url);
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
export const env = process.env;

export const NETS = {
  mainnet: { chain: mainnet, rpc: 'https://ethereum-rpc.publicnode.com', poolManager: '0x000000000004444c5dc75cB358380D2e3dE08A90', explorer: 'https://etherscan.io' },
  sepolia: { chain: sepolia, rpc: 'https://ethereum-sepolia-rpc.publicnode.com', poolManager: '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543', explorer: 'https://sepolia.etherscan.io' },
};
export const CREATE2 = '0x4e59b44847b379578588920ca78fbf26c0b4956c'; // the standard deterministic deployer

export function network() {
  const name = env.CHAIN || 'sepolia';
  const net = NETS[name];
  if (!net) throw new Error('CHAIN must be sepolia or mainnet');
  const rpc = env.RPC_URL || net.rpc;
  const chain = env.CHAIN_ID ? defineChain({ ...net.chain, id: Number(env.CHAIN_ID) }) : net.chain;
  return { name, ...net, chain, rpc, poolManager: env.POOL_MANAGER || net.poolManager };
}

export function clients(keyVar) {
  const net = network();
  const pub = createPublicClient({ chain: net.chain, transport: http(net.rpc) });
  const key = env[keyVar];
  if (!key) return { net, pub };
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${keyVar} doesn't look like a private key (0x + 64 hex characters)`);
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ chain: net.chain, transport: http(net.rpc), account });
  return { net, pub, wallet, account };
}

export const read = (file) => JSON.parse(fs.readFileSync(new URL(file, import.meta.url), 'utf8'));
export const deployments = (name) => {
  const f = new URL(`./deployments/${name}.json`, import.meta.url);
  if (!fs.existsSync(f)) throw new Error(`No deployment for ${name} yet. Run: node deploy.mjs`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
};

// A backup file from the Sleeve key page holds the key's public parts in the clear (pubSeed, root).
export function backupKey(path) {
  const b = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (b.sleeve !== 'backup-key-v1' || !b.pubSeed || !b.root) throw new Error(`${path} isn't a Sleeve backup file from the current key page`);
  return { pubSeed: b.pubSeed, root: b.root };
}
