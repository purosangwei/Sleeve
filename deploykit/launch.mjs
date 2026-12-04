// Launches a coin on Sleeve from your wallet (CREATOR_KEY in .env, or DEPLOYER_KEY if that's not set).
//
//   node launch.mjs --name "Canary" --ticker CANARY --start 2 --fee 1 --buy 0.05
//   options: --start 2|3|4|5 (ETH)  --fee 0|1|2 (%)  --buy ETH  --x handle (fees to an X account instead of you)
//            --to 0x… (fees to another wallet)  --to holders (fees buy the coin back and burn it)
//            --vault path/to/backup.json (first buy goes into a quantum-safe vault under that key)  --yes (skip the PvP prompt)
import readline from 'node:readline/promises';
import { parseAbi, parseEther, formatEther, keccak256, toHex, decodeEventLog , getAddress } from 'viem';
import { env, clients, read, deployments, backupKey } from './common.mjs';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const args = Object.fromEntries(process.argv.slice(2).join(' ').split(/\s--/).map((s) => s.replace(/^--/, '').trim()).filter(Boolean)
  .map((s) => { const i = s.indexOf(' '); return i < 0 ? [s, true] : [s.slice(0, i), s.slice(i + 1).replace(/^["']|["']$/g, '')]; }));
const art = read('./artifacts.json');
const { net, pub, wallet, account } = clients(env.CREATOR_KEY ? 'CREATOR_KEY' : 'DEPLOYER_KEY');
if (!account) throw new Error('Set CREATOR_KEY (or DEPLOYER_KEY) in .env.');
const dep = deployments(net.name);

const name = args.name, ticker = args.ticker;
if (!name || !ticker) throw new Error('Usage: node launch.mjs --name "Canary" --ticker CANARY [--start 2] [--fee 1] [--buy 0.05]');
if (!/^[A-Za-z0-9]{1,10}$/.test(ticker)) throw new Error('Tickers are 1 to 10 letters or numbers, nothing else.');
if (name.length > 32) throw new Error('Keep the name to 32 characters.');
if (args.uri && !/^ipfs:\/\/[!-~]{1,121}$/.test(args.uri)) throw new Error('--uri must be an ipfs:// link (up to 128 characters).');
const start = Number(args.start || 2), feePct = Number(args.fee ?? 1);
if (!art.startTicks[start]) throw new Error('--start must be 2, 3, 4 or 5');
if (![0, 1, 2].includes(feePct)) throw new Error('--fee must be 0, 1 or 2');
const buy = parseEther(String(args.buy || '0'));
const handle = args.x ? keccak256(toHex(String(args.x).replace(/^@/, '').toLowerCase())) : '0x' + '0'.repeat(64);
const vault = args.vault ? backupKey(args.vault) : { pubSeed: '0x' + '0'.repeat(64), root: '0x' + '0'.repeat(64) };

const abi = parseAbi([
  'function tickerStatus(string) view returns (uint256 live, uint256 fee, bool full)',
  'function launch((string name,string symbol,uint16 creatorBps,address creator,bytes32 handle,bytes32 vaultPubSeed,bytes32 vaultRoot,int24 startTick,uint256 maxLaunchFee,string uri)) payable returns (address coin, address vault)',
  'event Launched(address indexed coin, address indexed by, address vault, uint256 devBuy, uint256 tokensOut)',
]);
const [live, fee, full] = await pub.readContract({ address: dep.launchpad, abi, functionName: 'tickerStatus', args: [ticker] });
if (full) throw new Error(`There are already 3 live $${ticker.toUpperCase()} coins. Pick another ticker, or wait for one to go quiet.`);
if (fee > 0n && !args.yes) {
  console.log(`\nPvP fee\nThere ${live === 1n ? 'is already 1 live' : `are already ${live} live`} $${ticker.toUpperCase()} coin${live === 1n ? '' : 's'}. Launching another adds a ${formatEther(fee)} ETH launch fee. Proceed?\nWe don't encourage PvPs.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ok = /^y/i.test(await rl.question('Proceed? (y/n) ')); rl.close();
  if (!ok) process.exit(0);
}

const p = {
  name, symbol: ticker, creatorBps: feePct * 100,
  // --to holders: the creator fee buys the coin back and burns it. --to 0x…: fees build up for that wallet.
  creator: feePct === 0 || args.x ? '0x0000000000000000000000000000000000000000'
    : args.to === 'holders' ? dep.buyback : args.to ? getAddress(args.to) : account.address,
  handle: feePct === 0 ? '0x' + '0'.repeat(64) : handle,
  vaultPubSeed: vault.pubSeed, vaultRoot: vault.root, startTick: art.startTicks[start],
  uri: args.uri || '',
  maxLaunchFee: fee, // exactly the PvP fee you agreed to; if someone launches this ticker first, the launch is refused instead
};
console.log(`Launching $${ticker} "${name}" on ${net.name}: starts at ${start} ETH, creator fee ${feePct}%${args.x ? ' to @' + args.x : ''}, first buy ${formatEther(buy)} ETH${fee ? `, PvP fee ${formatEther(fee)} ETH` : ''}`);
const { request } = await pub.simulateContract({ address: dep.launchpad, abi, functionName: 'launch', args: [p], value: buy + fee, account });
const hash = await wallet.writeContract(request);
const rc = await pub.waitForTransactionReceipt({ hash });
if (rc.status !== 'success') throw new Error(`Launch failed: ${net.explorer}/tx/${hash}`);
const ev = rc.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).find((e) => e?.eventName === 'Launched');
const coin = ev.args.coin;
console.log(`\n✓ $${ticker} is live: ${coin}
  tx        ${net.explorer}/tx/${hash}
  coin      ${net.explorer}/token/${coin}
  first buy ${ev.args.tokensOut ? (Number(ev.args.tokensOut) / 1e18).toLocaleString('en-GB', { maximumFractionDigits: 0 }) + ' coins' : 'none'}${ev.args.vault !== '0x0000000000000000000000000000000000000000' ? ' → vault ' + ev.args.vault : ''}
${net.name === 'mainnet' ? `  chart     https://dexscreener.com/ethereum/${coin}` : ''}`);
