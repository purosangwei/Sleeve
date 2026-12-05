// Adds a plain Uniswap v2 pool for a Sleeve coin, so apps that only trade standard pools (Fomo, pump.fun, most bots)
// can buy it. It prices the v2 pool at the Sleeve pool's current price and sends the LP tokens straight to the dead
// address in the same transaction: the liquidity can never be pulled, by anyone.
//   node v2pool.mjs --coins 15000000 --dry      shows the amounts, sends nothing
//   node v2pool.mjs --coins 15000000            approves the coin, then adds the pool and burns the LP
// Uses CREATOR_KEY from .env: the wallet holding the coins and the ETH.
import { parseAbi, parseEther, formatEther, encodeAbiParameters, keccak256, getAddress } from 'viem';
import { clients, deployments } from './common.mjs';
process.on('uncaughtException', (e) => { console.error('\n' + (e.shortMessage || e.message)); process.exit(1); });

const args = Object.fromEntries(process.argv.slice(2).join(' ').split(/\s--/).map((s) => s.replace(/^--/, '').trim()).filter(Boolean)
  .map((s) => { const [k, ...v] = s.split(' '); return [k, v.join(' ') || true]; }));
const DRY = !!args.dry;
const { net, pub, wallet, account } = clients(DRY ? '__none__' : 'CREATOR_KEY');
if (!DRY && !account) throw new Error('Set CREATOR_KEY in .env (the wallet with the coins and the ETH).');
const dep = deployments(net.name);
const coin = getAddress(args.coin || '0x7B0A08104E9bf8D5dE204599Ac70ae221AD93390');
const coins = parseEther(String(args.coins || '0').replace(/_/g, ''));
if (coins === 0n) throw new Error('Say how many coins: --coins 15000000');

const ROUTER = '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D', FACTORY = '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f';
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', DEAD = '0x000000000000000000000000000000000000dEaD';
const T = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function symbol() view returns (string)']);
const R = parseAbi(['function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) payable returns (uint256, uint256, uint256)']);
const F = parseAbi(['function getPair(address,address) view returns (address)']);
const P = parseAbi(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);

// The Sleeve pool's price right now
const KEY_T = { type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] };
const id = keccak256(encodeAbiParameters([KEY_T], [{ currency0: '0x0000000000000000000000000000000000000000', currency1: coin, fee: 0, tickSpacing: 200, hooks: dep.launchpad }]));
const [sqrtP] = await pub.readContract({ address: '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227', abi: parseAbi(['function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)']), functionName: 'getSlot0', args: [id] });
if (sqrtP === 0n) throw new Error('That coin has no Sleeve pool.');
let eth = coins * (1n << 192n) / (sqrtP * sqrtP);   // coins are currency1, ETH currency0: ETH = coins / price

// If a v2 pool already exists, add at its own ratio instead (otherwise the router would reject the amounts)
const pair = await pub.readContract({ address: FACTORY, abi: F, functionName: 'getPair', args: [coin, WETH] });
if (pair !== '0x0000000000000000000000000000000000000000') {
  const [r0, r1] = await pub.readContract({ address: pair, abi: P, functionName: 'getReserves' });
  const t0 = await pub.readContract({ address: pair, abi: P, functionName: 'token0' });
  const [rc, re] = getAddress(t0) === coin ? [r0, r1] : [r1, r0];
  if (rc > 0n) eth = coins * re / rc;
}
const sym = await pub.readContract({ address: coin, abi: T, functionName: 'symbol' });
const from = account?.address;
console.log(`v2 pool for $${sym} on ${net.name}${pair !== '0x0000000000000000000000000000000000000000' ? ' (adding to the existing pool)' : ' (new pool)'}
  coins   ${formatEther(coins)}
  ETH     ${formatEther(eth)}
  LP to   ${DEAD} (burned, nobody can remove it)`);
if (from) {
  const [cb, eb] = await Promise.all([pub.readContract({ address: coin, abi: T, functionName: 'balanceOf', args: [from] }), pub.getBalance({ address: from })]);
  console.log(`  wallet  ${from}: ${formatEther(cb)} coins, ${formatEther(eb)} ETH`);
  if (cb < coins) throw new Error('Not enough coins in this wallet.');
  if (eb < eth + parseEther('0.005')) throw new Error(`Not enough ETH: needs about ${formatEther(eth + parseEther('0.005'))} with gas.`);
}
if (DRY) process.exit(0);

const send = async (req) => {
  const { request } = await pub.simulateContract({ ...req, account });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 15 * 60_000, pollingInterval: 4_000 });
  if (rc.status !== 'success') throw new Error('Failed: ' + net.explorer + '/tx/' + hash);
  return hash;
};
if ((await pub.readContract({ address: coin, abi: T, functionName: 'allowance', args: [from, ROUTER] })) < coins) {
  console.log('Approving the coin for the Uniswap v2 router…');
  await send({ address: coin, abi: T, functionName: 'approve', args: [ROUTER, coins] });
}
console.log('Adding the pool and burning the LP…');
const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
const hash = await send({ address: ROUTER, abi: R, functionName: 'addLiquidityETH', args: [coin, coins, coins * 97n / 100n, eth * 97n / 100n, DEAD, deadline], value: eth });
const newPair = await pub.readContract({ address: FACTORY, abi: F, functionName: 'getPair', args: [coin, WETH] });
console.log(`Done. v2 pool ${newPair}
  ${net.explorer}/tx/${hash}
  LP burned to ${DEAD}. Fomo, pump.fun and other apps can trade $${sym} through it now.`);
