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

- `DEPLOYER_KEY`: a wallet with a little ETH for gas (Sepolia ETH for the test).
- `ATTESTER`: the wallet of the X sign-in service. For now any address of yours.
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

Use a separate small wallet for `KEEPER_KEY`.

## Notes

- Sepolia isn't on DEXScreener; check coins on sepolia.etherscan.io or the Uniswap app on Sepolia.
- Run `deploy.mjs` once per chain. A second run refuses unless you set `FORCE=1` (a fresh copy).
