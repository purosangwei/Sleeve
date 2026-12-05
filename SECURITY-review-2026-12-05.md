# Sleeve security review: Fees page, account sign-in, attester, key page (5 Dec 2026)

Scope: site/attest.mjs, site/server.mjs, site/src/app.js (Fees page, flagship send), web/key.src.html (claim, key swap),
deploykit/attester.mjs, and how they drive SleeveFees (postBatch, bind, claim, withdraw, qWithdraw) and KeyRegistry
(consume, rotate). Method: Trail of Bits differential review + adversarial modelling. Fixes are in commit cc73dd5,
tested on Sepolia and with a local stand-in for X and Pinata.

## Critical

**C1. (WITHDRAWN, corrected 5 Dec 12:20.)** The 18.4M gas came from Sepolia, which has run Glamsterdam since
6 Oct 2026. Its EIP-8037 meters new state (contract code, new storage) as a separate gas dimension that is much larger
and isn't bound by the 2^24 per-transaction cap. On mainnet today the flagship launch (22 airdrops, 20 steps) is
4.0M gas and a normal launch 1.3M. After Glamsterdam reaches mainnet the numbers will rise, still outside the cap.
The hard block added for this was removed (it would wrongly stop valid launches after the upgrade); the launch script
now just prints the gas. No change to the plan is needed.

## High

**H1. Account link hijack through a sent sign-in link (FIXED).**
An attacker could start a sign-in with their own wallet, send the sign-in link to a creator, and when the creator
approved the X/GitHub/TikTok screen, the creator's account was linked to the attacker's wallet. The attacker could then
claim that creator's fees with their own hash key.
Fix: sign-in starts only by POST from the site (Origin check), is tied to the starting browser by an HttpOnly cookie,
and ends on a confirm page showing the full wallet. Tested: start from another site 403, start by plain link 404,
callback in a different browser rejected.

## Medium

**M1. Pinata access alone could link any account (FIXED).** Pending sign-ins were stored in Pinata unsigned, and the
attester signed whatever it found. Now each sign-in is sealed (HMAC with ATTEST_TOKEN) and the attester drops unsealed
records. Tested with a forged record: ignored.

**M2. Reused handles (FIXED as far as the contracts allow).** Coins store a hash of the handle, not the account id, so
someone who takes over a released handle could sign in as it. The attester now records the platform's own account id
and holds any sign-in whose id differs from the account previously linked under that handle (tested: held). Not
coverable: a handle that changed owner before its first link ever happened.

**M3. Race to bind an older link (FIXED).** Anyone may send bind(). The attester now binds every account right after
posting its batch, so a newer link is in place at once.

**M4. Dev-only link route sent the token in the URL (REMOVED).**

## Low

- Error pages now escaped and served with a strict CSP; token checks are timing-safe.
- Rate limits used the first X-Forwarded-For entry, which the client can set; now the proxy-added one.
- Key page kept the old key loaded after a swap; it now clears it.

## Checked and fine

- Merkle: leaves double-hashed (64-byte nodes vs 32-byte leaves, no second-preimage mix-up); sorted pairs; site,
  attester and contract agree (proven on Sepolia with 3 accounts).
- Claim signature covers handle, recipient, era, chain, registry, holder, epoch, leaf and app: no replay or redirect.
  A front-runner can only send the same claim to the same recipient.
- Attester key: one leaf per batch, the last leaf kept for rotation, rotation automatic; epoch keys derived from ATTEST_SEED.
- Fees page renders only escaped data; a lying server or gateway can only make bind fail, never move funds.
- Withdraw pays only the caller (or, when locked, the hash-key holder's chosen address).

## Remaining risks (by design)

- Whoever holds ATTEST_SEED + ATTEST_TOKEN (or controls the site server) can link accounts to their own wallet. Keep
  ATTEST_SEED like the vault key; the site server is trusted for sign-in.
- One-time keys: if a signed action reverts onchain and the same key is then used on another device, that one-time key
  has signed two messages. Use one device per backup, and the page checks conditions before signing.
- Linking an account to a wallet is public onchain.
- Not covered: the contracts themselves (reviewed earlier, unchanged), Render/Pinata/X account security, an outside audit.
