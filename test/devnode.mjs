// A small local test chain for running the deploy kit end to end: real signed transactions, real Uniswap v4
// PoolManager, the standard CREATE2 deployer, receipts with logs. In-memory, throwaway, never touches a real network.
import http from 'node:http';
import { hexToBytes, createAddressFromString, bytesToHex, Account } from '@ethereumjs/util';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { parseTransaction, recoverTransactionAddress, keccak256 } from 'viem';
import { newChain, poolManagerBytecode, hex } from './harness.js';

const at = (a) => createAddressFromString(a);
const qh = (n) => '0x' + BigInt(n).toString(16);
const CREATE2 = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const CREATE2_CODE = '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';

export async function startDevnode(port = 8547) {
  const c = await newChain();
  const evm = c.evm, sm = evm.stateManager;
  await sm.putCode(at(CREATE2), hexToBytes(CREATE2_CODE));
  const pm = (await c.send(undefined, '0x' + poolManagerBytecode() + '00'.repeat(32))).address.toString();
  let block = 1n;
  const receipts = new Map(), txs = new Map();
  const nonceOf = async (a) => (await sm.getAccount(at(a)))?.nonce ?? 0n;
  const setNonce = async (a, n) => { const acc = (await sm.getAccount(at(a))) ?? new Account(); acc.nonce = n; await sm.putAccount(at(a), acc); };
  const run = (opts) => evm.runCall({ gasLimit: 30_000_000n, skipBalance: true, block: { header: { number: block, timestamp: c.now(), coinbase: at('0x' + '00'.repeat(20)), difficulty: 0n, prevRandao: new Uint8Array(32), gasLimit: 30_000_000n, baseFeePerGas: undefined, slotNumber: 0n, getBlobGasPrice: () => undefined } }, ...opts });

  const handlers = {
    eth_chainId: () => '0xaa36a7', net_version: () => '11155111',
    eth_blockNumber: () => qh(block),
    eth_gasPrice: () => qh(1e9), eth_maxPriorityFeePerGas: () => qh(1e8),
    eth_feeHistory: () => ({ oldestBlock: qh(block), baseFeePerGas: [qh(1e9), qh(1e9)], gasUsedRatio: [0.5], reward: [[qh(1e8)]] }),
    eth_getBlockByNumber: () => ({ number: qh(block), hash: '0x' + hex(keccak_256(new TextEncoder().encode('b' + block))), timestamp: qh(c.now()), baseFeePerGas: qh(1e9), gasLimit: qh(30e6), gasUsed: '0x0', transactions: [] }),
    eth_getBalance: async ([a]) => qh((await sm.getAccount(at(a)))?.balance ?? 10n ** 21n),
    eth_getTransactionCount: async ([a]) => qh(await nonceOf(a)),
    eth_getCode: async ([a]) => bytesToHex(await sm.getCode(at(a))),
    eth_estimateGas: () => qh(15_000_000),
    eth_call: async ([tx]) => {
      await sm.checkpoint();
      try {
        const r = await run({ caller: at(tx.from || '0x' + '00'.repeat(20)), to: tx.to ? at(tx.to) : undefined, data: hexToBytes(tx.data || tx.input || '0x'), value: BigInt(tx.value || 0) });
        if (r.execResult.exceptionError) throw Object.assign(new Error('execution reverted'), { code: 3, data: bytesToHex(r.execResult.returnValue) });
        return bytesToHex(r.execResult.returnValue);
      } finally { await sm.revert(); }
    },
    eth_sendRawTransaction: async ([raw]) => {
      const tx = parseTransaction(raw), from = (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase();
      if (tx.chainId !== 11155111) throw new Error('wrong chain id');
      const expected = await nonceOf(from);
      if (BigInt(tx.nonce) !== expected) throw new Error(`nonce ${tx.nonce}, expected ${expected}`);
      const hash = keccak256(raw);
      const r = await run({ caller: at(from), to: tx.to ? at(tx.to) : undefined, data: hexToBytes(tx.data || '0x'), value: tx.value || 0n });
      await setNonce(from, expected + 1n);
      const logs = (r.execResult.logs || []).map(([addr, topics, data], i) => ({ address: bytesToHex(addr), topics: topics.map(bytesToHex), data: bytesToHex(data),
        blockNumber: qh(block), blockHash: '0x' + '11'.repeat(32), transactionHash: hash, transactionIndex: '0x0', logIndex: qh(i), removed: false }));
      receipts.set(hash, { transactionHash: hash, transactionIndex: '0x0', blockHash: '0x' + '11'.repeat(32), blockNumber: qh(block), from, to: tx.to ?? null,
        cumulativeGasUsed: qh(r.execResult.executionGasUsed), gasUsed: qh(r.execResult.executionGasUsed), effectiveGasPrice: qh(1e9),
        contractAddress: r.createdAddress ? r.createdAddress.toString() : null, logs, logsBloom: '0x' + '00'.repeat(256), status: r.execResult.exceptionError ? '0x0' : '0x1', type: '0x2' });
      txs.set(hash, { hash, from, to: tx.to ?? null, nonce: qh(tx.nonce), blockNumber: qh(block), input: tx.data || '0x', value: qh(tx.value || 0n) });
      block++;
      return hash;
    },
    eth_getTransactionReceipt: ([h]) => receipts.get(h) || null,
    eth_getTransactionByHash: ([h]) => txs.get(h) || null,
  };
  const server = http.createServer(async (q, r) => {
    let body = ''; for await (const ch of q) body += ch;
    if (q.url === '/warp') { c.warp(Number(JSON.parse(body).seconds)); return r.end('{}'); }
    const one = async ({ id, method, params }) => {
      try {
        if (!handlers[method]) throw Object.assign(new Error('method not found: ' + method), { code: -32601 });
        return { jsonrpc: '2.0', id, result: await handlers[method](params || []) };
      } catch (e) { return { jsonrpc: '2.0', id, error: { code: e.code || -32000, message: e.message, data: e.data } }; }
    };
    const req = JSON.parse(body);
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify(Array.isArray(req) ? await Promise.all(req.map(one)) : await one(req)));
  });
  await new Promise((res) => server.listen(port, res));
  return { server, pm, port };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const s = await startDevnode(Number(process.env.PORT || 8547));
  console.log(JSON.stringify({ poolManager: s.pm, port: s.port }));
}
