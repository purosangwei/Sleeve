// Trade a Sleeve coin through Uniswap's own Universal Router, the same path the Uniswap app and most bots use.
//   node swap.mjs buy  <coin> <eth>          e.g. node swap.mjs buy 0x2DDa... 0.01
//   node swap.mjs sell <coin> <coins|50%>    e.g. node swap.mjs sell 0x2DDa... 50%
// Uses CREATOR_KEY (or DEPLOYER_KEY) from .env.
import { encodeAbiParameters, encodeFunctionData, parseEther, formatEther, formatUnits, parseAbi, maxUint160 } from 'viem';
import { env, clients, deployments } from './common.mjs';

const ROUTER = { sepolia: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b', mainnet: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af' };
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const [side, coin, amt] = process.argv.slice(2);
if (!['buy', 'sell'].includes(side) || !/^0x[0-9a-fA-F]{40}$/.test(coin || '') || !amt) throw new Error('Usage: node swap.mjs buy|sell <coin> <amount>');

const { net, pub, wallet, account } = clients(env.CREATOR_KEY ? 'CREATOR_KEY' : 'DEPLOYER_KEY');
const d = deployments(net.name), router = env.ROUTER || ROUTER[net.name];
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)']);
const p2 = parseAbi(['function approve(address,address,uint160,uint48)', 'function allowance(address,address,address) view returns (uint160,uint48,uint48)']);
const ur = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const key = { currency0: '0x0000000000000000000000000000000000000000', currency1: coin, fee: 0, tickSpacing: 200, hooks: d.launchpad };

const ethBefore = await pub.getBalance({ address: account.address });
const coinBefore = await pub.readContract({ address: coin, abi: erc20, functionName: 'balanceOf', args: [account.address] });
const buy = side === 'buy';
const amountIn = buy ? parseEther(amt) : amt.endsWith('%') ? coinBefore * BigInt(Math.round(parseFloat(amt) * 100)) / 10000n : parseEther(amt);
if (amountIn === 0n) throw new Error('Nothing to trade');

async function send(req) { const hash = await wallet.writeContract(req); const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('Reverted: ' + hash); return r; }
if (!buy) { // sells pay through Permit2, as the Uniswap app does
  if ((await pub.readContract({ address: coin, abi: erc20, functionName: 'allowance', args: [account.address, PERMIT2] })) < amountIn)
    await send({ address: coin, abi: erc20, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] });
  const [allowed, exp] = await pub.readContract({ address: PERMIT2, abi: p2, functionName: 'allowance', args: [account.address, coin, router] });
  if (allowed < amountIn || exp < Math.floor(Date.now() / 1000) + 600)
    await send({ address: PERMIT2, abi: p2, functionName: 'approve', args: [coin, router, maxUint160, Math.floor(Date.now() / 1000) + 30 * 86400] });
}

// V4_SWAP with three actions: SWAP_EXACT_IN_SINGLE, SETTLE_ALL (pay), TAKE_ALL (receive)
const KEY = { name: 'poolKey', type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] };
const swap = encodeAbiParameters([{ type: 'tuple', components: [KEY, { name: 'zeroForOne', type: 'bool' }, { name: 'amountIn', type: 'uint128' },
  { name: 'amountOutMinimum', type: 'uint128' }, { name: 'hookData', type: 'bytes' }] }],
  [{ poolKey: key, zeroForOne: buy, amountIn, amountOutMinimum: 0n, hookData: '0x' }]);
const [payC, getC] = buy ? [key.currency0, coin] : [coin, key.currency0];
const settle = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [payC, amountIn]);
const take = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getC, 0n]);
const input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], ['0x060c0f', [swap, settle, take]]);
const r = await send({ address: router, abi: ur, functionName: 'execute', args: ['0x10', [input], BigInt(Math.floor(Date.now() / 1000) + 600)], value: buy ? amountIn : 0n });   // gas estimated: crossing sell-range steps can need 600k+

const ethAfter = await pub.getBalance({ address: account.address });
const coinAfter = await pub.readContract({ address: coin, abi: erc20, functionName: 'balanceOf', args: [account.address] });
const gasCost = r.gasUsed * r.effectiveGasPrice;
console.log(`✓ ${side} done, gas ${r.gasUsed}  ${net.explorer}/tx/${r.transactionHash}`);
console.log(`  ETH   ${buy ? '-' : '+'}${formatEther(buy ? ethBefore - ethAfter - gasCost : ethAfter - ethBefore + gasCost)}`);
console.log(`  coins ${buy ? '+' : '-'}${Number(formatUnits(buy ? coinAfter - coinBefore : coinBefore - coinAfter, 18)).toLocaleString()}`);
