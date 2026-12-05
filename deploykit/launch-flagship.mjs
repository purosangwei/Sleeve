// A flagship launch, from a plan file. Run it from the FLAGSHIP wallet set at deploy (only that wallet can).
//   node launch-flagship.mjs sleeve-plan.json --dry     shows every number, sends nothing
//   node launch-flagship.mjs sleeve-plan.json           launches
// Uses CREATOR_KEY (or DEPLOYER_KEY) from .env. The ladder's $ bounds are turned into fixed prices using the
// ETH price at the moment you run it (Chainlink ETH/USD on mainnet).
import fs from 'node:fs';
import { parseAbi, formatEther, decodeEventLog, createPublicClient, http, isAddress } from 'viem';
import { mainnet } from 'viem/chains';
import { env, clients, read, deployments } from './common.mjs';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const file = process.argv[2], DRY = process.argv.includes('--dry');
if (!file) throw new Error('Usage: node launch-flagship.mjs sleeve-plan.json [--dry]');
const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
const art = read('./artifacts.json');
const { net, pub, wallet, account } = clients(env.CREATOR_KEY ? 'CREATOR_KEY' : 'DEPLOYER_KEY');
if (!account) throw new Error('Set CREATOR_KEY (the flagship wallet) in .env.');
const dep = deployments(net.name);
const SUPPLY = 10n ** 27n, SPACING = 200;

const abi = parseAbi([
  'function flagshipLauncher() view returns (address)',
  'function flagshipUsed() view returns (bool)',
  'function launchFlagship((string name,string symbol,uint16 creatorBps,address creator,bytes32 handle,bytes32 vaultPubSeed,bytes32 vaultRoot,int24 startTick,uint256 maxLaunchFee,string uri) p,(address[] to,uint256[] amounts,uint256 ladderCoins,int24 ladderLower,int24 ladderUpper,uint256 ladderSteps,address ladderTo) plan) payable returns (address coin, address vault)',
  'event Launched(address indexed coin, address indexed by, address vault, uint256 devBuy, uint256 tokensOut)',
]);
const fl = await pub.readContract({ address: dep.launchpad, abi, functionName: 'flagshipLauncher' });
if (fl.toLowerCase() !== account.address.toLowerCase()) throw new Error(`Only ${fl} can make the flagship launch; this key is ${account.address}.`);
// Older launchpads allowed one flagship launch only; newer ones let the flagship wallet use it again.
if (await pub.readContract({ address: dep.launchpad, abi, functionName: 'flagshipUsed' }).catch(() => false)) throw new Error('This launchpad only allowed one flagship launch, and it has been used.');

// ETH price now, to fix the ladder's $ bounds as ticks (coins per ETH, rounded to the pool's tick spacing).
const cl = createPublicClient({ chain: mainnet, transport: http(env.MAINNET_RPC || 'https://ethereum-rpc.publicnode.com') });
const [, answer] = await cl.readContract({ address: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', abi: parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']), functionName: 'latestRoundData' });
const ethUsd = Number(answer) / 1e8;
const tickFor = (mcEth) => Math.round(Math.log(1e9 / mcEth) / Math.log(1.0001) / SPACING) * SPACING;
const start = art.startTicks[plan.startEth];
if (!start) throw new Error('startEth must be 2, 3, 4 or 5');
const upper = tickFor(plan.ladder.fromUsd / ethUsd), lower = tickFor(plan.ladder.toUsd / ethUsd);
const mcAt = (t) => 1e9 / Math.pow(1.0001, t);
const ladderCoins = SUPPLY * BigInt(Math.round(plan.ladder.pct * 1e6)) / 100_000_000n;

const to = plan.airdrops.map((a) => a.to), amounts = plan.airdrops.map((a) => BigInt(a.raw));
for (const a of to) if (!isAddress(a)) throw new Error(`Not an address: ${a}`);
const allocated = amounts.reduce((x, y) => x + y, 0n);
const pct = (v) => (Number(v * 10n ** 8n / SUPPLY) / 1e6).toFixed(6) + '%';
const coins = (v) => { const w = v / 10n ** 18n, f = v % 10n ** 18n; return w.toLocaleString('en-GB') + (f ? '.' + f.toString().padStart(18, '0').replace(/0+$/, '') : ''); };

console.log(`Flagship launch on ${net.name} from ${account.address}
  ${plan.name} ($${plan.symbol}), start ${plan.startEth} ETH (~$${Math.round(plan.startEth * ethUsd).toLocaleString('en-GB')}), creator fee ${plan.creatorFeePct}% (+1.3%)
  ETH price ${ethUsd.toFixed(2)} USD
  sell ladder ${pct(ladderCoins)} in ${plan.ladder.steps} steps, $${Math.round(mcAt(upper) * ethUsd).toLocaleString('en-GB')} to $${Math.round(mcAt(lower) * ethUsd).toLocaleString('en-GB')} (ticks ${upper} to ${lower}), ETH to ${plan.ladder.to}
  airdrops ${pct(allocated)} to ${to.length} wallets:`);
plan.airdrops.forEach((a, i) => console.log(`    ${a.to}  ${coins(amounts[i]).padStart(36)}  ${pct(amounts[i]).padStart(11)}  ${a.note || ''}`));
console.log(`  pool ${pct(SUPPLY - allocated - ladderCoins)}`);
if (DRY) process.exit(0);

const p = { name: plan.name, symbol: plan.symbol, creatorBps: plan.creatorFeePct * 100, creator: plan.creator, handle: '0x' + '0'.repeat(64),
  vaultPubSeed: '0x' + '0'.repeat(64), vaultRoot: '0x' + '0'.repeat(64), startTick: start, maxLaunchFee: 0n, uri: plan.uri || '' };
const pl = { to, amounts, ladderCoins, ladderLower: lower, ladderUpper: upper, ladderSteps: BigInt(plan.ladder.steps), ladderTo: plan.ladder.to };
const { request } = await pub.simulateContract({ address: dep.launchpad, abi, functionName: 'launchFlagship', args: [p, pl], account });
// Ethereum refuses any transaction over 2^24 gas (EIP-7825): stop here rather than send a launch that can't land.
const gas = await pub.estimateContractGas({ address: dep.launchpad, abi, functionName: 'launchFlagship', args: [p, pl], account });
console.log(`  gas ${(Number(gas) / 1e6).toFixed(2)}M of the 16.78M per-transaction limit`);
if (gas > 16_000_000n) throw new Error('Too big for one transaction. Use fewer ladder steps (about 360k gas each) or airdrops (about 120k each).');
request.gas = gas * 105n / 100n > 16_777_216n ? 16_777_216n : gas * 105n / 100n;
const hash = await wallet.writeContract(request);
const rc = await pub.waitForTransactionReceipt({ hash });
if (rc.status !== 'success') throw new Error(`Launch failed: ${net.explorer}/tx/${hash}`);
const ev = rc.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).find((e) => e?.eventName === 'Launched');
console.log(`\n✓ $${plan.symbol} is live: ${ev.args.coin}\n  tx    ${net.explorer}/tx/${hash}\n  coin  ${net.explorer}/token/${ev.args.coin}\n  gas   ${rc.gasUsed}`);
