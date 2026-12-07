// Moves the platform's share of fees (and the Q-day alarm's share) out of SleeveFees into the Sleeve vault and the alarm.
// Anyone may call it; it costs only gas. Uses DEPLOYER_KEY from .env.   node flush.mjs   (add --dry to only show what's waiting)
import { parseAbi, formatEther } from 'viem';
import { env, clients, deployments } from './common.mjs';
const { net, pub, wallet, account } = clients('DEPLOYER_KEY');
const d = deployments(net.name);
const fees = parseAbi(['function treasuryDue() view returns (uint256)', 'function alarmDue() view returns (uint256)', 'function flush()']);
const [t, a] = await Promise.all(['treasuryDue', 'alarmDue'].map((f) => pub.readContract({ address: d.fees, abi: fees, functionName: f })));
console.log(`Waiting: ${formatEther(t)} ETH for the vault, ${formatEther(a)} ETH for the alarm`);
if (t + a === 0n) process.exit(0);
if (process.argv.includes('--dry')) process.exit(0);
const hash = await wallet.writeContract({ address: d.fees, abi: fees, functionName: 'flush', account });
const r = await pub.waitForTransactionReceipt({ hash });
console.log(r.status === 'success' ? `Done. Vault now holds ${formatEther(await pub.getBalance({ address: d.treasury }))} ETH` : 'Failed', hash);
