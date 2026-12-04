# Sleeve security review (4 Dec 2026)

Internal review using Trail of Bits methods (entry-point mapping, known bug classes, sharp edges, differential review of fixes), Slither 0.11.6, hand review of every contract, and attack tests. **Not a substitute for a professional audit before mainnet.**

Scope: HashSig, KeyRegistry, QToken, QuantumVault, QAlarm, ActivityMeter, SleeveFees, SleeveLaunchpad (Uniswap v4 hook), the deploy kit, and the backup-key page. 52 tests pass, including attack tests for every fix below.

## Fixed

| # | Severity | Issue | Fix |
|---|---|---|---|
| 1 | High (site) | The backup-key page loaded its hashing code from a public CDN. A hacked CDN could have stolen every backup seed made on it. | Hashing library built into the page. Strict security policy: only that exact script may run, and the page can't make any network request. Tested end to end: no requests other than the page and its fonts. |
| 2 | Medium | The alarm bounty could be reclaimed by one wallet (the deployer). A cracked deployer key could take it during a quiet spell instead of tripping the alarm. If set to a vault, it could never come out (vaults can't call contracts). | No owner. When the platform is quiet, anyone can send the bounty back, and it can only go to the Sleeve vault. Never after a trip. |
| 3 | Medium | Front-running a launch: someone seeing a $PEPE launch waiting could launch $PEPE first, and the creator's launch would quietly pay a PvP fee out of their first buy. | Launches carry `maxLaunchFee`, the fee the creator agreed to. More than that and the launch is refused, nothing charged. |
| 4 | Low | A 1-wei trade every 3 days kept a coin "live", so three junk coins could hold a ticker forever for almost nothing. | Only trades of 0.01 ETH or more keep a coin live. |
| 5 | Low | Coin names had no length limit. | 1 to 32 characters. |
| 6 | Low | If someone else pushed the launchpad's CREATE2 deploy first (same contract, same address), the deploy script would fail. | The script sees it's already there and carries on. |
| 7 | Info | PvP fee was paid out before the launchpad recorded the new coin. | Paid after (checks, then effects, then calls). |

## Checked and fine

- **Hash-based signatures:** every hash is tied to its key, position and purpose, so values can't be reused elsewhere. The checksum stops forgers raising digits. Signatures are bound to the chain, the contract that checks them, the key's epoch and the one-time key. Used keys can't be replayed. The last key is reserved for rotation, so funds can't get stranded.
- **Reentrancy:** every function that sends ETH is guarded or updates state first. Slither's reentrancy flags are on calls to Sleeve's own contracts or Uniswap's PoolManager.
- **The hook's fee maths, all four swap directions:** the hook never owes the pool. Each fee it mints as a claim is balanced by the amount it returns. Oversized amounts revert inside Uniswap's own safe casts.
- **Pools:** only the launchpad can open pools on its hook. The launch liquidity has no withdraw path. Others adding liquidity, or donating to the pool, can't touch it.
- **Launch:** pool creation, liquidity and the first buy all happen in one transaction, so nobody can trade in between or sandwich the first buy.
- **Fees:** no owner, and a one-time launcher setting. Withdrawals and claims follow checks, then effects, then calls. The quiet-platform sweep can only send to the vault. A sweep kills old claim signatures.
- **Slither's remaining flags are false positives:**
  - "Arbitrary send" in the vault: the send needs a valid hash-based signature.
  - "Unchecked transfer": our own token reverts on failure.
  - "Uninitialised locals": zero is intended.
  - "Unused returns": Uniswap deltas the code checks another way.

## Trust assumptions and limits (by design, say them openly)

1. **Only registered holders are protected,** and only Sleeve coins, not ETH.
2. **The alarm needs whoever cracks the curve to claim the bounty.** A quiet attacker could stay hidden, but holders can lock early at any time.
3. **The X sign-in service (attester) decides which wallet an X account is linked to.** Its key is hash-based, but whoever controls that service could link a handle to their own wallet and claim its fees. That includes the research shares. Run it from a secure machine and move to zkTLS proofs (roadmap).
4. **Anyone can open a separate pool for a Sleeve coin elsewhere** and trade there without Sleeve's fee, if they supply liquidity. That's normal for any token.
5. **Frontends must treat coin names and tickers as untrusted text** and escape them (Explore page, buybot cards, etc.).
6. **Real launches should go through a private RPC** (e.g. Flashbots Protect), so tickers can't be front-run, and early buys aren't seen before they land.
7. **Wiring the website's launch page** must pass the fee shown to the creator as `maxLaunchFee`.
8. **Compiler:** solc 0.8.39 with via-IR. Solidity's official bug list has one entry for 0.8.39 (ABIDecodeStaticArrayMemoryAliasing, very low severity). It only affects code built without via-IR on the old ABI coder, so not Sleeve. Uniswap's PoolManager is their deployed, audited contract. Re-check the list before mainnet.

## Before mainnet

- Professional audit (Sleeve holds user funds), plus a public bug bounty.
- Sepolia run with real wallets and the big trading bots (Banana Gun, Maestro, Sigma).
- Deploy from a fresh wallet. Keep the treasury key's backup offline and its password separate.
