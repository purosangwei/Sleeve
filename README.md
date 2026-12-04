# Sleeve

Quantum-safe memecoin launchpad on Ethereum. One transaction launches a coin on Uniswap v4 with its liquidity locked for good, a Q-day switch for holders, and a Q-day alarm (a canary key nobody holds, with a bounty for whoever breaks it).

- `contracts/` the Solidity contracts (launchpad and Uniswap v4 hook, fees, alarm, backup-key registry, vault, coin). Built against Uniswap v4-core 1.0.2 and solmate, which are not copied here.
- `test/` the test suite (`node --test test/*.test.js`).
- `deploykit/` deploy, launch, trade and keeper scripts. Keys stay in your own `.env`.
- `site/` the website. `server.mjs` serves `site/dist` and pins coin images to IPFS through Pinata (`PINATA_JWT`). `node build.mjs` rebuilds `dist/index.html` from `src/`.
- `web/` the backup-key page.

See STATUS.md for where things stand and SECURITY.md for the security review.
