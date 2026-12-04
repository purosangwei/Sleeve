// A pretend Sepolia with Sleeve deployed, for testing the key tool page end to end in a real browser.
// Serves web/key.html at / and a tiny JSON-RPC at /rpc backed by the in-memory EVM. POST /trip trips the alarm.
// The connected wallet is HOLDER, which already holds some of a launched coin.
import http from 'node:http';
import fs from 'node:fs';
import { hexToBytes, createAddressFromString } from '@ethereumjs/util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { newChain, call, hex, bytecode, poolManagerBytecode, selector } from './harness.js';

const at = (a) => createAddressFromString(a);
const U = 1n << 256n;
const word = (v) => ((BigInt(v) % U + U) % U).toString(16).padStart(64, '0');
const E = 10n ** 18n;
export const HOLDER = '0x00000000000000000000000000000000000000c1';
const canaryPriv = new Uint8Array(32).fill(7);
const canaryAddr = '0x' + hex(keccak_256(secp256k1.getPublicKey(canaryPriv, false).slice(1))).slice(24);
const handle = (h) => '0x' + hex(keccak_256(new TextEncoder().encode(h)));

export async function startSim(port = 8546) {
  const c = await newChain();
  const owner = await c.deploy('test/Mocks.sol', 'OwnerProxy');
  const meter = await c.deploy('ActivityMeter.sol', 'ActivityMeter');
  const alarm = await c.deploy('test/Mocks.sol', 'QAlarmTest', [canaryAddr, owner.toString(), meter.toString()]);
  const reg = await c.deploy('KeyRegistry.sol', 'KeyRegistry', [alarm.toString()]);
  const pm = (await c.send(undefined, '0x' + poolManagerBytecode() + word(HOLDER))).address;
  const fees = await c.deploy('SleeveFees.sol', 'SleeveFees', [reg.toString(), meter.toString(), alarm.toString(), '0x' + '7e'.repeat(20), '0x' + 'a7'.repeat(20), handle('ethereumfdn'), handle('projecteleven')]);
  await c.send(meter, call('setRecorder(address)', fees.toString()));
  const d2 = await c.deploy('test/V4Mocks.sol', 'Create2Deployer');
  const init = bytecode('SleeveLaunchpad.sol', 'SleeveLaunchpad') + [pm.toString(), fees.toString(), reg.toString(), 200200n, 191200n].map(word).join('');
  const initHash = keccak_256(hexToBytes('0x' + init)), pre = hexToBytes('0xff' + d2.toString().slice(2));
  let salt = 0n, addr;
  for (;; salt++) {
    const h = keccak_256(new Uint8Array([...pre, ...hexToBytes('0x' + word(salt)), ...initHash]));
    if (((h[30] << 8) | h[31]) % 16384 === 0x20cc) { addr = '0x' + hex(h.slice(12)); break; }
  }
  const len = init.length / 2;
  await c.send(d2, '0x' + selector('deploy(bytes32,bytes)') + word(salt) + word(0x40) + word(len) + init.padEnd(Math.ceil(len / 32) * 64, '0'));
  await c.send(fees, call('setLauncher(address)', addr));
  // launch a coin and give HOLDER a bag (bought as the first buy, so it lands in HOLDER's wallet)
  const str = (s) => { const b = Buffer.from(s); return word(b.length) + b.toString('hex').padEnd(64, '0'); };
  const n = str('Canary');
  const tuple = [word(0x120), word(0x120 + n.length / 2), word(100), word(HOLDER), word(0), word(0), word(0), word(0), word(0)].join('') + n + str('CANARY');
  const L = await c.send(at(addr), '0x' + selector('launch((string,string,uint16,address,bytes32,bytes32,bytes32,int24,uint256))') + word(0x20) + tuple, E);
  const coin = '0x' + L.ret.slice(24, 64);

  const txs = new Map();
  const handlers = {
    eth_chainId: () => '0xaa36a7',
    eth_requestAccounts: () => [HOLDER], eth_accounts: () => [HOLDER],
    eth_call: async ([tx]) => { // read-only: run it, then roll the state back
      await c.evm.stateManager.checkpoint();
      try { const r = await c.send(at(tx.to), tx.data, 0n, at(tx.from || HOLDER)); if (!r.ok) throw Object.assign(new Error('execution reverted'), { code: 3 }); return '0x' + r.ret; }
      finally { await c.evm.stateManager.revert(); }
    },
    eth_sendTransaction: async ([tx]) => {
      const r = await c.send(at(tx.to), tx.data, BigInt(tx.value || 0), at(tx.from));
      const hash = '0x' + hex(keccak_256(new TextEncoder().encode(tx.data + txs.size)));
      txs.set(hash, { status: r.ok ? '0x1' : '0x0', gasUsed: '0x' + r.gas.toString(16) });
      return hash;
    },
    eth_getTransactionReceipt: ([h]) => txs.get(h) || null,
    eth_getBlockByNumber: () => ({ number: '0x1', timestamp: '0x' + c.now().toString(16) }),
  };
  const server = http.createServer(async (q, r) => {
    if (q.method === 'GET') { r.setHeader('content-type', 'text/html'); return r.end(fs.readFileSync(new URL('../web/key.html', import.meta.url))); }
    let body = ''; for await (const ch of q) body += ch;
    if (q.url === '/trip') {
      const d = hexToBytes('0x' + (await c.send(alarm, call('tripDigest(address)', HOLDER))).ret);
      const s = secp256k1.sign(d, canaryPriv, { prehash: false, format: 'recovered' });
      const t = await c.send(alarm, call('trip(address,uint8,bytes32,bytes32)', HOLDER, s[0] + 27, hex(s.slice(1, 33)), hex(s.slice(33))));
      return r.end(JSON.stringify({ ok: t.ok }));
    }
    if (q.url === '/state') {
      const bal = async (a) => BigInt('0x' + (await c.send(at(coin), call('balanceOf(address)', a))).ret);
      return r.end(JSON.stringify({ coin, registry: reg.toString(), holderCoins: String(await bal(HOLDER)),
        bobEth: String(await c.balance(at('0x' + 'b0'.repeat(20)))),
        registered: (await c.send(reg, call('isRegistered(address)', HOLDER))).ret.endsWith('1') }));
    }
    const { id, method, params } = JSON.parse(body);
    try { r.end(JSON.stringify({ jsonrpc: '2.0', id, result: await handlers[method](params) })); }
    catch (e) { r.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: e.code || -32000, message: e.message } })); }
  });
  await new Promise((res) => server.listen(port, res));
  return { server, coin, registry: reg.toString(), port };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const s = await startSim(Number(process.env.PORT || 8546));
  console.log(JSON.stringify({ coin: s.coin, registry: s.registry, port: s.port }));
}
