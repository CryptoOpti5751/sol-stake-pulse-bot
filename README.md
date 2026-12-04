# SolStakePulseBot

Telegram bot that tracks **Solana native staking rewards** for one or more wallets. Built for the [Long Tail](https://superteam.fun/earn/hackathon/long-tail) hackathon (Consumer Apps track) by CoinGecko API × Superteam.

> **Status:** `/start` and `/price` show live SOL/USD from CoinGecko Pro. Per-user wallet tracking, `/stakes` discovery, `/rewards` inflation reports, and background `/notify` alerts for new epoch rewards and stake activate/deactivate are live.

## Setup

1. **Node.js 20+**
2. Create a Telegram bot with [@BotFather](https://t.me/BotFather) and copy the token.
3. Claim a CoinGecko Analyst / Pro key via the [Long Tail access form](https://tally.so/r/4arjxO) (requires a Superteam Earn profile).
4. Clone and install:

```bash
git clone https://github.com/CryptoOpti5751/sol-stake-pulse-bot.git
cd sol-stake-pulse-bot
npm install
```

5. Copy env and fill secrets (never commit `.env`):

```bash
cp env.example .env
```

| Variable | Required | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | yes | BotFather token |
| `COINGECKO_API_KEY` | yes | CoinGecko Pro / Analyst key (`x-cg-pro-api-key`) |
| `SOLANA_RPC_URL` | no | Solana JSON-RPC URL for stake discovery, rewards, and notification polls (default `https://api.mainnet-beta.solana.com`) |
| `WALLET_DATA_DIR` | no | Directory for `wallets.json` + `notifications.json` (default `./data`) |
| `NOTIFY_POLL_INTERVAL_MS` | no | Background notification poll interval in ms (default `300000` = 5 minutes) |

## Run

```bash
# development (tsx)
npm run dev

# production
npm run build
npm start
```

Open the bot in Telegram and send `/start` or `/price`. You should see the current SOL/USD quote with CoinGecko attribution.

## Commands

| Command | Behavior |
| --- | --- |
| `/start` | Welcome, short help, live SOL/USD |
| `/price` | Live SOL/USD from CoinGecko Pro |
| `/addwallet <solana_address>` | Validate base58 pubkey and store for this Telegram user |
| `/removewallet <solana_address>` | Remove a tracked wallet for this Telegram user |
| `/wallets` | List wallets tracked for this Telegram user |
| `/stakes [solana_address]` | Discover stake accounts (all states) for tracked wallets, or one address |
| `/rewards [solana_address]` | Inflation rewards across recent epochs with SOL + USD then/now |
| `/notify [on\|off\|status]` | Enable, disable, or show staking notification status |
| `/help` | Short command list |

Wallet state is stored in `data/wallets.json` (gitignored), keyed by Telegram user id. Notification prefs and last-seen stake/reward state live in `data/notifications.json` (same directory).

`/stakes` queries `SOLANA_RPC_URL` with `@solana/web3.js`, aggregates account counts and SOL balances per wallet by state (`active`, `activating`, `deactivating`, `inactive`), and returns a clear error if the RPC call fails.

`/rewards` discovers those stake accounts, calls `getInflationReward` across the last ~15 completed epochs, and prices each epoch’s SOL in USD at epoch time and at current time — every USD figure from CoinGecko Pro.

`/notify on` starts a background poll of your saved wallets. The first poll baselines silently; later polls Telegram you for new epoch inflation rewards (SOL + CoinGecko USD now), stake activated, and stake deactivated / unstaked.

## How Coingecko API is used

- **Now:** CoinGecko Pro via `@coingecko/coingecko-typescript` (`environment: "pro"`, coin id `solana`):
  - `GET /simple/price` — current SOL/USD for `/start`, `/price`, “USD now” on `/rewards`, and reward notification USD
  - `GET /coins/solana/market_chart/range` (daily) plus `/coins/solana/history` fallback — historical SOL/USD for “USD then” on `/rewards`
- **Base URL:** `https://pro-api.coingecko.com/api/v3`
- **Auth:** header `x-cg-pro-api-key` (from `COINGECKO_API_KEY` in `.env`)

Wherever a price is shown, the bot attributes: **Data by CoinGecko API**. Guide: https://brand.coingecko.com/resources/attribution-guide

## How Solana is used

- Addresses are validated as base58 32-byte pubkeys before storage.
- `/stakes` uses `@solana/web3.js` against `SOLANA_RPC_URL` to discover stake accounts where the wallet is staker or withdrawer (active / activating / deactivating / inactive) and aggregates balances per wallet.
- `/rewards` uses the same discovery path, then `getInflationReward` per completed epoch (with block times for epoch dates).
- Background notifications re-use stake discovery + `getInflationReward` for newly completed epochs, comparing last-seen stake activation state to detect activate / deactivate / unstake.

## Screenshots

Screenshots of `/start` and `/price` will be added once the live bot is demoed (KIT asks for 2–4 screenshots before submission).

## Project layout

```
src/
  index.ts          # entrypoint, graceful shutdown, notification poller
  bot.ts            # Telegraf handlers
  wallets.ts        # per-user wallet JSON store + pubkey validation
  stakes.ts         # Solana stake account discovery + formatting
  rewards.ts        # inflation rewards report (getInflationReward + CoinGecko USD)
  notifications.ts  # notify prefs, last-seen state, background poller
  coingecko.ts      # Pro SOL/USD (current + historical)
  config.ts         # env loading
env.example
```

## License

MIT
