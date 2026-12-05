# Sleeve kit

Deploy Sleeve, launch coins and run the fee keeper from your own machine. Your keys stay in a `.env` file here and never leave it. The contracts are already compiled (`artifacts.json`), so all you need is Node 20+ and one library.

## 1. Set up (once)

```
cd ~/AI-Handoff/sleeve/kit
npm ci --ignore-scripts
cp .env.example .env
```

`npm ci` installs viem 2.58.8 exactly as pinned in `package-lock.json` (scanned with $SNIFF, install scripts off).

## 2. Make the Sleeve vault key

Open `key.html` in your browser → Make key → Download backup. Put the backup file in this folder and set `TREASURY_BACKUP` in `.env` to it. That's the vault Sleeve's fees go to. Keep the password safe.

## 3. Fill in `.env`

- `DEPLOYER_KEY`: a wallet with ETH for gas. The deploy is 12 transactions and about 85M gas in all: about 0.025 ETH at 0.3 gwei, about 0.17 ETH at 2 gwei. Deploy when gas is low.
- `ATTESTER`: the wallet of the X sign-in service. For now any address of yours.
- `FLAGSHIP`: the only wallet that can make flagship launches (airdrops and a sell range). It can use it as often as it likes.
- `KEEPER_KEY` (or just `KEEPER`, its address): a small hot wallet with gas money only. It passes fees on and is the only wallet that burns holder buybacks (with a fair minimum). Anyone can burn a pot that has gone 3 days without one.
- `CHAIN`: `sepolia` for testing, `mainnet` later.

## 4. Deploy

```
node deploy.mjs --dry     # shows every address it will create, sends nothing
node deploy.mjs           # deploys and saves deployments/sepolia.json
```

## 5. Launch sample coins

```
node launch.mjs --name "Canary" --ticker CANARY --start 2 --fee 1 --buy 0.05
node launch.mjs --name "Photon" --ticker PHOTON --start 4 --fee 2 --x photonlabs --buy 0.02 --vault ./my-backup.json
```

- `--start` 2, 3, 4 or 5 (ETH starting market cap). Default 2.
- `--fee` 0, 1 or 2 (% creator fee). Default 1.
- `--buy` first buy in ETH. Optional.
- `--uri ipfs://…` the coin's image and links (a JSON file on IPFS: name, symbol, description, image, website, x, telegram). Optional.
- `--x handle` sends creator fees to an X account instead of you.
- `--vault backup.json` puts the first buy in a quantum-safe vault under that key.
- A ticker that's already live asks you to confirm the PvP fee (0.05, then 0.1 ETH). `--yes` skips the question.
- The launch only pays the PvP fee you saw. If someone launches the same ticker in the meantime, it's refused rather than charging you more.
- For real launches, send through a private RPC such as Flashbots Protect (`RPC_URL=https://rpc.flashbots.net`) so nobody sees your ticker before it's live.

## 6. Keeper (optional for tests)

```
node keeper.mjs --once    # one round: pass fees on, push vault and bounty shares
node keeper.mjs           # keeps running every 30 minutes
```

Use a separate small wallet for `KEEPER_KEY`. On mainnet keep it running (a small server or the GodLauncher box), and give it a private RPC (`RPC_URL=https://rpc.flashbots.net`) so its buyback burns aren't front-run.

## 7. Account sign-ins (fees sent to X, GitHub and TikTok accounts)

People sign in on the site's Fees page; the attester posts those sign-ins on-chain in batches, then people link and claim there.

1. On the site (Render), set `SITE_URL`, `ATTEST_TOKEN` (any long random string) and the sign-in apps you have:
   `X_CLIENT_ID`/`X_CLIENT_SECRET`, `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`, `TIKTOK_CLIENT_KEY`/`TIKTOK_CLIENT_SECRET`.
   Each app's return address is `https://<site>/auth/<x|github|tiktok>/callback`. A platform shows on the Fees page once its two values are set.
2. Here: `node attester.mjs --new` and put the line it prints in `.env`. Keep `ATTEST_SEED` as safe as the vault key.
3. `ATTESTER_KEY=<the ATTESTER wallet's key> node attester.mjs --setup` once, to register its hash key.
4. Keep `node attester.mjs` running next to the keeper (uses `KEEPER_KEY` for gas: about 515k per batch plus 245k per account it links).
   It moves to a fresh hash key by itself every 255 batches.
5. Accounts it holds (a handle now owned by a different underlying account) show as "held" in the log and in Pinata. Check them by hand;
   the old link stays until you decide. To let one through, set its status back to "pending" in Pinata after checking.

## 8. After the mainnet deploy

- Call `lockLaunchers()` on the fee contract from the deployer wallet once no more launchpads will be added (the stock-pair one, later). Until then the deployer can add one; say so openly.
- Tell Claude the addresses. Verification on Sourcify needs no key, and the site's mainnet config gets filled in.

## Notes

- Sepolia isn't on DEXScreener; check coins on sepolia.etherscan.io or the Uniswap app on Sepolia.
- Run `deploy.mjs` once per chain. A second run refuses unless you set `FORCE=1` (a fresh copy).
