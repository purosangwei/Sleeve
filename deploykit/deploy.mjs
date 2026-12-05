// Deploys Sleeve in order and wires it up. `node deploy.mjs --dry` plans everything without sending.
// Needs in .env: DEPLOYER_KEY, TREASURY_BACKUP (path to the Sleeve vault's backup file), ATTESTER (address),
// FLAGSHIP (the wallet allowed to make the one-time flagship launch; optional, none if left out).
// Optional: CHAIN (sepolia), RPC_URL.
import fs from 'node:fs';
import { encodeAbiParameters, parseAbiParameters, getContractAddress, keccak256, concat, toHex, pad, parseAbi,
  encodeFunctionData, isAddress, formatEther } from 'viem';
import { env, clients, read, backupKey, CREATE2 } from './common.mjs';
import { privateKeyToAccount } from 'viem/accounts';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const DRY = process.argv.includes('--dry');
const art = read('./artifacts.json');
const { net, pub, wallet, account } = clients(DRY ? '__none__' : 'DEPLOYER_KEY');
if (!DRY && !account) throw new Error('Set DEPLOYER_KEY in .env (a wallet with a little ETH for gas).');
const deployer = account?.address || env.DEPLOYER || (env.DEPLOYER_KEY ? privateKeyToAccount(env.DEPLOYER_KEY).address : null);
if (!deployer) throw new Error('Set DEPLOYER_KEY (or DEPLOYER, its address) in .env.');
if (!env.TREASURY_BACKUP) throw new Error('Set TREASURY_BACKUP to the backup file of the Sleeve vault key (make it on the key page).');
const treasury = backupKey(env.TREASURY_BACKUP);
const attester = env.ATTESTER;
if (!isAddress(attester || '')) throw new Error(`ATTESTER is not an address: ${attester}`);
const flagship = env.FLAGSHIP || '0x0000000000000000000000000000000000000000';
if (!isAddress(flagship)) throw new Error(`FLAGSHIP is not an address: ${flagship}`);
const handle = (h) => keccak256(toHex(h));
const enc = (types, vals) => encodeAbiParameters(parseAbiParameters(types), vals).slice(2);

if (!(await pub.getBytecode({ address: net.poolManager }))) throw new Error(`No Uniswap PoolManager at ${net.poolManager} on ${net.name}`);
if (!(await pub.getBytecode({ address: CREATE2 }))) throw new Error('No CREATE2 deployer on this chain');
const out = fs.existsSync(new URL(`./deployments/${net.name}.json`, import.meta.url)) && !env.FORCE ? null : {};
if (!out) throw new Error(`deployments/${net.name}.json already exists. Sleeve is already deployed there (set FORCE=1 to deploy a fresh copy).`);

let nonce = await pub.getTransactionCount({ address: deployer });
const plan = [];
const create = (name, contract, ctor = '') => {
  const address = getContractAddress({ from: deployer, nonce: BigInt(nonce++) });
  plan.push({ name, data: art.bytecode[contract] + ctor, address });
  return (out[name] = address);
};
const call = (name, to, sig, args) => { nonce++; plan.push({ name, to, data: encodeFunctionData({ abi: parseAbi([`function ${sig}`]), args }) }); };

const vault = create('treasury', 'QuantumVault', enc('bytes32,bytes32', [treasury.pubSeed, treasury.root]));
const meter = create('meter', 'ActivityMeter');
// An unclaimed bounty can only ever go back to the vault; no wallet key controls it.
const alarm = create('alarm', 'QAlarm', enc('uint256,uint256,address,address', [BigInt(art.canary.counter), BigInt(art.canary.y), vault, meter]));
const registry = create('registry', 'KeyRegistry', enc('address', [alarm]));
// Creator fees set to "holders" go here and buy the coin back to burn it.
// The keeper is the only wallet that burns holder pots at first (with a fair minimum); anyone can after 3 quiet days.
const keeperAddr = env.KEEPER || (env.KEEPER_KEY ? privateKeyToAccount(env.KEEPER_KEY).address : null);
if (!isAddress(keeperAddr || '')) throw new Error('Set KEEPER_KEY (or KEEPER, its address) in .env: the keeper burns holder buybacks.');
const buyback = create('buyback', 'SleeveBuyback', enc('address,address', [net.poolManager, keeperAddr]));
const fees = create('fees', 'SleeveFees', enc('address,address,address,address,address,bytes32,bytes32,address',
  [registry, meter, alarm, vault, attester, handle('ethereumfdn'), handle('projecteleven'), buyback]));
const ladder = create('ladder', 'SleeveLadder', enc('address', [net.poolManager]));
// The launchpad is also the pool hook, so its address must carry exactly its permission bits: find a CREATE2 salt.
const init = art.bytecode.SleeveLaunchpad + enc('address,address,address,address,address,int24,int24',
  [net.poolManager, fees, ladder, registry, flagship, art.startTicks[2], art.startTicks[5]]);
const initHash = keccak256(init);
let salt, launchpad;
for (let i = 0n; ; i++) {
  salt = pad(toHex(i), { size: 32 });
  launchpad = getContractAddress({ from: CREATE2, salt, bytecodeHash: initHash, opcode: 'CREATE2' });
  if ((parseInt(launchpad.slice(-4), 16) & 0x3fff) === 0x20cc) break;
}
nonce++; plan.push({ name: 'launchpad', to: CREATE2, data: concat([salt, init]), address: launchpad }); out.launchpad = launchpad;
call('meter.setRecorder', meter, 'setRecorder(address)', [fees]);
call('fees.addLauncher', fees, 'addLauncher(address)', [launchpad]);
call('buyback.setFees', buyback, 'setFees(address)', [fees]);
call('ladder.setLaunchpad', ladder, 'setLaunchpad(address)', [launchpad]);
Object.assign(out, { chain: net.name, poolManager: net.poolManager, deployer, attester, flagship, keeper: keeperAddr, canary: art.canary.address, deployedAt: new Date().toISOString() });

console.log(`${DRY ? 'Plan' : 'Deploying Sleeve'} on ${net.name} from ${deployer}`);
for (const p of plan) console.log(`  ${p.name.padEnd(18)} ${p.address || '→ ' + p.to}`);
console.log(`  flagship wallet    ${flagship}`);
console.log(`  alarm canary       ${art.canary.address} (nobody holds its key)`);
if (DRY) process.exit(0);
console.log(`  balance            ${formatEther(await pub.getBalance({ address: deployer }))} ETH\n`);

for (const p of plan) {
  // Anyone can push the same CREATE2 deploy first; the result is the same contract, so just carry on.
  if (p.to === CREATE2 && (await pub.getBytecode({ address: p.address }))) { console.log(`  ✓ ${p.name.padEnd(18)} already deployed at ${p.address}`); continue; }
  // Public RPCs can serve the next estimate from a node a block behind: retry a few times before giving up.
  let hash;
  for (let i = 0; ; i++) {
    try { hash = await wallet.sendTransaction({ to: p.to ?? null, data: p.data }); break; }
    catch (e) { if (i >= 6) throw e; await new Promise((r) => setTimeout(r, 4000)); }
  }
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 15 * 60_000, pollingInterval: 4_000, retryCount: 10 }); // public RPCs can be slow to report; be patient
  if (rc.status !== 'success') throw new Error(`${p.name} failed: ${net.explorer}/tx/${hash}`);
  // Public RPCs can lag a block behind the receipt, so give the code a few seconds to show up.
  let code; for (let i = 0; p.address && i < 10 && !(code = await pub.getBytecode({ address: p.address })); i++) await new Promise((r) => setTimeout(r, 1500));
  if (p.address && !code) throw new Error(`${p.name}: nothing deployed at ${p.address}`);
  console.log(`  ✓ ${p.name.padEnd(18)} ${net.explorer}/tx/${hash}`);
}
fs.mkdirSync(new URL('./deployments/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL(`./deployments/${net.name}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(`\nSleeve is live on ${net.name}. Saved deployments/${net.name}.json\nLaunchpad: ${net.explorer}/address/${launchpad}`);
