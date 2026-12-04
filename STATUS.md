# Sleeve contracts: status (4 Dec 2026, after the security review)

Ethereum only. 52 tests pass (research share now 10% of Sleeve's 1%, split 5/5), plus an end-to-end browser test of the key tool (`node --test test/*.test.js`, solc 0.8.39 via IR, @ethereumjs/evm).

## Built
- **HashSig.sol**: WOTS+ (w=16, 67 chains) under a height-8 Merkle root. keccak only.
- **QuantumVault.sol**: no owner. Sends ETH or tokens only with a hash-based signature. Holds dev funds, fees and liquidity.
- **QAlarm.sol**: Q-day alarm. Canary key nobody holds (derived from a hash, checked onchain). Whoever breaks it trips the alarm and takes the bounty. Bounty reclaimable only when the platform is quiet.
- **ActivityMeter.sol**: quiet = no day with 0.05 ETH+ in Sleeve fees for 14 days straight.
- **KeyRegistry.sol** (new): one hash-based backup key per wallet, shared by every Sleeve coin and claim. Register once, lock early, unlock (before Q-day), rotate (last one-time key kept for it). Signatures name the contract that checks them, so they can't be reused elsewhere.
- **QToken.sol** (now uses the registry): ERC-20 with the Q-day switch. qTransfer for locked holders.
- **SleeveFees.sol** (new): splits each trade fee. 1% Sleeve (a tenth to research: 5% to the EF, 5% to Project Eleven), 0.3% bounty, creator 0/1/2% to a wallet or an X account. X sign-ins are posted as Merkle batches signed with the attester's hash key. Every claim from an X account, and any withdrawal from a locked wallet, needs the hash key. No owner. Unclaimed money goes to the vault only when quiet (era reset kills old claim signatures). After Q-day the bounty share goes to the vault so nothing is stuck.

- **SleeveLaunchpad.sol** (new): the launch contract and the Uniswap v4 hook in one. One transaction makes the coin, opens an ETH pool with the whole supply as liquidity (no withdraw function, so it can never be pulled), and puts the creator's first buy into a new QuantumVault under their hash key. Every swap pays the coin's fee in ETH (exact in or out, buy or sell); the creator's first buy pays it too. Fees build up as pool claims and anyone can call distribute() to pass them to SleeveFees. Only the launchpad can open pools on its hook. 15.2 KB of the 24.6 KB limit.
- Tested against Uniswap's real v4-core 1.0.2 PoolManager (compiled with its pinned solc 0.8.26). Only the Solidity sources were taken from the package; its bundled dev scripts (the $SNIFF red flags) were never installed or run.

- **Sell after Q-day** (new): QToken.qSell. A locked holder signs amount, least ETH accepted, who gets paid and a deadline; anyone can relay it. The launchpad sells straight into the pool, takes the usual fee and pays out; if the pool runs dry the unsold coins go to the same payee.
- **scripts/deploy.mjs** (new): deploys everything in order (meter, alarm with the nothing-up-our-sleeve canary, registry, Sleeve vault, fees, launchpad on a mined hook address via the standard CREATE2 deployer) and wires it. `DRY=1` plans the whole thing with no key; dry-run checked against live Sepolia and mainnet. Run it yourself with your own key.
- **scripts/keeper.mjs** (new): passes fees on every 30 minutes (0.01 ETH minimum) and sweeps everything once a day so the quiet clock stays accurate. Needs a small gas-only hot wallet.
- **web/key.html** (new, built by scripts/build-key.mjs): the backup-key page. Make the key in the browser, download an encrypted backup (password, AES-GCM), register it. After Q-day: load the backup, then Sell / Send / Withdraw fees, signed in the browser and sent from any wallet. It remembers used one-time keys locally as well as reading the chain, so a key is never signed twice. Tested end to end in headless Chrome against test/rpc-sim.mjs (a simulated chain with Sleeve deployed): make, back up, register, trip the alarm, sell half a bag from the locked wallet to a fresh one.
- Checked live: Uniswap v4 PoolManager 0x000000000004444c5dc75cB358380D2e3dE08A90 (mainnet) and 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543 (Sepolia), and the CREATE2 deployer, all have code.

- **Starting market cap** (new): creators choose it at launch, from about 2 ETH (default, tick 200200) up to about 5 ETH (tick 191200, roughly $7.7k at $1,549 ETH). Anything else is refused. At 2 ETH a 1 ETH first buy gets about 33% of supply; at 5 ETH about 17%.

- **Ticker spam limit** (new): at most 3 live coins per ticker (live = traded in the last 7 days; dead ones free their slot). First launch free, then 0.05 ETH, then 0.1 ETH (the site shows a PvP fee warning first), paid to the platform as Sleeve revenue (a tenth to research, the rest to the vault, counts for the activity meter). Tickers are 1 to 10 characters, letters (either case) and digits only; $pepe and $PEPE share one quota, and look-alike letters are refused. tickerStatus(symbol) tells the launch page the live count and fee.

- **Security review** done (see SECURITY.md): 7 issues fixed, including the key page loading code from a CDN (now built in, with a strict no-network policy), the alarm bounty owner (removed; an unclaimed bounty only goes back to the vault), and ticker front-running (launches carry maxLaunchFee). Professional audit still needed before mainnet.
- **Deploy kit** (deploykit/, copied to AI-Handoff/sleeve/kit): precompiled contracts, deploy, launch and keeper scripts, tested end to end on a local chain with real signed transactions.

- **Coin metadata** (new, 4 Dec evening): each coin stores an ipfs:// link (`tokenURI()`) to a JSON file with its image, description, website, X and Telegram (pump.fun-style keys), set at launch and never changeable. The launchpad also emits `Metadata(coin, uri)`. Only ipfs:// links, up to 128 characters, no spaces or quotes. 53 tests pass.
- **Sepolia (v2, with metadata)**: launchpad 0x944cFB670fc23959a6f4E70042E1F8f49288A0cC (deployments/sepolia.json; the first deploy without metadata is in sepolia-v1.json). Launches, PvP fees, buys and sells through Uniswap's Universal Router and the fee keeper all checked live.
- **Site** (sleeve-app): Explore with trending strip, Launch (image, about, links, PvP warning, vault key), coin pages with buy/sell through the Universal Router, DexScreener chart and GMGN link on mainnet. server.mjs serves it and pins images to IPFS through Pinata (PINATA_JWT on the server only). Tested end to end in headless Chrome on Sepolia.

## Gas (test EVM)
- qSell about 234k.
- Launch about 0.96M gas, or 1.67M with a first buy into a new vault. Swaps through the hook: buy about 144k, sell about 56k.
- qTransfer about 161k. collect about 186k on a coin's first trade; later trades are much cheaper (the test EVM under-reports warm storage, expect roughly 40k).

## Next
1. Testnet deploy on Sepolia (you run deploy.mjs; needs a treasury key from the key page and a little Sepolia ETH).
2. Ondo stock pairs (TSLAon etc.): fee side, and whether Ondo's freeze controls affect pools. Legal check (Ondo excludes UK and US).
3. Key swap (rotation) and X-fee claims in the key page.
4. X sign-in attester service.
5. Audit.
7. Test v4 pool support in Banana Gun, Maestro and Sigma on Sepolia; add a v2 option only if a major bot can't trade the pools.

## Open
- Starting bounty: seed it, or build it from the 0.3% only.
- Project Eleven's X handle: @projecteleven (confirmed).
- Fee on a swap that stops early at its price limit is charged on the full amount asked for (normal routers don't set limits that do this).
