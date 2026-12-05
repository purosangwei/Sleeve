// Closes Sleeve's launchpad list for good: after this, no other launchpad can ever be added to the fee contract.
// Run it once, after the flagship launch, from the deploy wallet (DEPLOYER_KEY in .env). It can't be undone.
//   node lock.mjs --dry     shows what it would do        node lock.mjs     locks
import { parseAbi } from 'viem';
import { clients, deployments } from './common.mjs';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const DRY = process.argv.includes('--dry');
const { net, pub, wallet, account } = clients(DRY ? '__none__' : 'DEPLOYER_KEY');
const dep = deployments(net.name);
const abi = parseAbi(['function launchersLocked() view returns (bool)', 'function isLauncher(address) view returns (bool)', 'function deployer() view returns (address)', 'function lockLaunchers()']);
const read = (f, args = []) => pub.readContract({ address: dep.fees, abi, functionName: f, args });

if (await read('launchersLocked')) { console.log('Already locked. Nothing to do.'); process.exit(0); }
if (!(await read('isLauncher', [dep.launchpad]))) throw new Error('The Sleeve launchpad is not on the list yet. Locking now would leave no launchpad at all.');
console.log(`Locking the launchpad list on ${net.name}. The only launchpad stays ${dep.launchpad}.`);
if (DRY) process.exit(0);
if (account.address !== (await read('deployer'))) throw new Error(`DEPLOYER_KEY is ${account.address}, but only ${await read('deployer')} can lock.`);
const { request } = await pub.simulateContract({ address: dep.fees, abi, functionName: 'lockLaunchers', account });
const hash = await wallet.writeContract(request);
const rc = await pub.waitForTransactionReceipt({ hash, timeout: 15 * 60_000, pollingInterval: 4_000 });
if (rc.status !== 'success') throw new Error(`Failed: ${net.explorer}/tx/${hash}`);
console.log(`Locked for good. ${net.explorer}/tx/${hash}`);
