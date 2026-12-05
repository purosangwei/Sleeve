// Sleeve keeper: passes each coin's collected fees on to SleeveFees and pushes the vault and bounty shares out.
// Anyone can do this; the keeper only pays gas. Fees count towards the 14-day quiet clock once passed on, so it also
// does a full pass once a day. Use a small hot wallet with gas money only (KEEPER_KEY in .env).
//   node keeper.mjs            keep running (every EVERY_MIN minutes, default 30)
//   node keeper.mjs --once     one round, then stop        node keeper.mjs --dry   show what it would do
import { parseAbi, formatEther, parseEther } from 'viem';
import { env, clients, deployments } from './common.mjs';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const DRY = process.argv.includes('--dry'), ONCE = process.argv.includes('--once') || DRY;
const { net, pub, wallet, account } = clients(DRY ? '__none__' : 'KEEPER_KEY');
if (!DRY && !account) throw new Error('Set KEEPER_KEY in .env (a small wallet with gas money only).');
const dep = deployments(net.name);
const MIN = parseEther(env.MIN_ETH || '0.01'), EVERY = Number(env.EVERY_MIN || 30) * 60e3;
const pad = parseAbi(['function coinCount() view returns (uint256)', 'function coins(uint256) view returns (address)',
  'function pending(address) view returns (uint256)', 'function distribute(address)']);
const fees = parseAbi(['function treasuryDue() view returns (uint256)', 'function alarmDue() view returns (uint256)', 'function flush()']);
const bb = parseAbi(['function pot(address) view returns (uint256)', 'function burn(address coin, uint256 minOut) returns (uint256)']);
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
let lastDay = -1;

async function send(address, abi, functionName, args = []) {
  if (DRY) return console.log(`  would call ${functionName}(${args.join(', ')})`);
  const { request } = await pub.simulateContract({ address, abi, functionName, args, account });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log(`  ${functionName} ${rc.status} ${net.explorer}/tx/${hash}`);
}
async function round() {
  const day = Math.floor(Date.now() / 86400e3), dayEnd = day !== lastDay;
  const n = Number(await read(dep.launchpad, pad, 'coinCount'));
  let moved = 0n;
  for (let i = 0; i < n; i++) {
    const coin = await read(dep.launchpad, pad, 'coins', [BigInt(i)]);
    const amt = await read(dep.launchpad, pad, 'pending', [coin]);
    if (amt === 0n || (amt < MIN && !dayEnd)) continue;
    console.log(`${coin}: ${formatEther(amt)} ETH`); await send(dep.launchpad, pad, 'distribute', [coin]); moved += amt;
  }
  // holder buybacks: burn each pot with a fair minimum (what the burn gets right now, less 1%)
  if (dep.buyback) for (let i = 0; i < n; i++) {
    const coin = await read(dep.launchpad, pad, 'coins', [BigInt(i)]);
    const pot = await read(dep.buyback, bb, 'pot', [coin]);
    if (pot < parseEther('0.002')) continue;
    if (DRY) { console.log(`  would burn ${formatEther(pot)} ETH of ${coin}`); continue; }
    const { result } = await pub.simulateContract({ address: dep.buyback, abi: bb, functionName: 'burn', args: [coin, 0n], account });
    console.log(`${coin}: buyback ${formatEther(pot)} ETH`); await send(dep.buyback, bb, 'burn', [coin, result * 99n / 100n]);
  }
  const due = (await read(dep.fees, fees, 'treasuryDue')) + (await read(dep.fees, fees, 'alarmDue'));
  if (due >= MIN || (dayEnd && due > 0n)) { console.log(`flush ${formatEther(due)} ETH`); await send(dep.fees, fees, 'flush'); }
  lastDay = day;
  console.log(`${new Date().toISOString()} round done: ${n} coins, ${formatEther(moved)} ETH passed on`);
}
for (;;) {
  await round().catch((e) => console.log('round failed:', e.shortMessage || e.message));
  if (ONCE) break;
  await new Promise((r) => setTimeout(r, EVERY));
}
