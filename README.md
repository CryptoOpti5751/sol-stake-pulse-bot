# SolStakePulseBot

Telegram bot that tracks **Solana native staking rewards** for one or more wallets. Built for the [Long Tail](https://superteam.fun/earn/hackathon/long-tail) hackathon (Consumer Apps track) by CoinGecko API × Superteam.

> **Status:** `/start` and `/price` show live SOL quotes from CoinGecko Pro in each user’s preferred fiat (default USD). Per-user wallet tracking, `/stakes` discovery, `/rewards` lifetime inflation reports (Vortex, incl. inactive/closed stake accounts), and background `/notify` alerts for new epoch rewards and stake activate/deactivate are live.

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
| `SOLANA_RPC_URL` | no | Solana JSON-RPC URL for stake discovery and notification polls (default `https://api.mainnet-beta.solana.com`) |
| `WALLET_DATA_DIR` | no | Directory for `wallets.json`, `notifications.json`, `currency.json`, and rewards session cache (default `./data`) |
| `NOTIFY_POLL_INTERVAL_MS` | no | Background notification poll interval in ms (default `60000` = 1 minute) |

## Run

```bash
# development (tsx)
npm run dev

# production
npm run build
npm start
```

Open the bot in Telegram and send `/start` or `/price`. You should see the current SOL quote (USD by default) with CoinGecko attribution. Change fiat with `/currency eur`.

## Public testing (Railway + Telegram)

The bot is safe to share widely (e.g. an X post) as long as deploy secrets stay in Railway env vars and user data is persisted on a volume.

### Per-user privacy (already in code)

- Tracked wallets, fiat preference, and `/notify` state are keyed by Telegram user id.
- User A cannot list or manage user B’s wallets through bot commands.
- Wallet/staking commands (`/addwallet`, `/wallets`, `/stakes`, `/rewards`, `/notify`, `/currency`, rewards buttons) only work in a **private DM**. Groups get a short redirect so addresses are not echoed in shared chats.
- Solana addresses are still public on-chain; privacy here means other bot users (and group members) do not see your tracked list.

### Railway checklist before posting the bot link

1. Set `TELEGRAM_BOT_TOKEN` and `COINGECKO_API_KEY` as Railway variables (never commit `.env`).
2. Attach a **persistent volume** and set `WALLET_DATA_DIR` to the mount path (for example `/data`). Without this, redeploys wipe everyone’s `wallets.json` / notify state.
3. Optionally set a dedicated `SOLANA_RPC_URL` if the public mainnet endpoint rate-limits under load.
4. Redeploy so the DM-only privacy build is live, then smoke-test: private `/addwallet` works; the same command in a group is refused.
5. Share only the Telegram bot link (`https://t.me/SolStakePulseBot`). Ask followers to open a **private chat** and run `/start` — never paste seed phrases or private keys.

### Suggested tester instructions (paste into X / Discord)

```text
Try SolStakePulseBot (private DM only):
1. Open https://t.me/SolStakePulseBot
2. /start
3. /addwallet <your_solana_address>
4. /stakes · /rewards · /notify on
Do not share seed phrases. Each Telegram account has its own wallet list.
```

## Commands

| Command | Behavior |
| --- | --- |
| `/start` | Getting-started walkthrough (4 steps) + live SOL price + topic buttons |
| `/guide` | Same getting-started walkthrough as `/start` (without the price block) |
| `/help` | Topic menu (Getting started, Wallets, Stakes, Rewards, Alerts, …) + full grouped command list |
| `/price` | Live SOL price from CoinGecko Pro in your fiat |
| `/currency` | Show preferred fiat (default USD) |
| `/currency list` | List CoinGecko Pro `/simple/supported_vs_currencies` |
| `/currency <code>` | Persist preferred fiat for this Telegram user |
| `/addwallet <solana_address>` | Validate base58 pubkey and store for this Telegram user |
| `/removewallet <solana_address>` | Remove a tracked wallet for this Telegram user |
| `/wallets` | List wallets tracked for this Telegram user |
| `/summary` | Snapshot: wallets, total stake, fiat, notify on/off, last reward epoch checked |
| `/validators` | Aggregated validators you stake to (Vortex name + SOL + account count) |
| `/epoch` | Current Solana epoch, progress, and approximate ETA to the next epoch |
| `/stakes [solana_address] [options]` | Discover stake accounts; Vortex names on rows; inline state/sort filters + **Export CSV**. Options: `state:<...>`, `validator:<text>` (name with light typo tolerance, or vote address), `sort:<highest\|lowest\|validator\|validator_desc>` (validator sorts by display name). `/stakes help` prints the full guide |
| `/rewards [solana_address]` | Lifetime inflation rewards (incl. inactive/closed stake accounts) with SOL + fiat then/now; **Filters**, **Expand epoch**, **Show older/newer**, **Export CSV** |
| `/notify [on\|off\|status]` | Enable, disable, or show staking notification status |
| `/notify quiet <start> <end>` | UTC quiet hours that suppress Telegram alerts (state still updates); `/notify quiet off` |
| `/notify alerts …` | Show or toggle alert types: `reward`, `activated`, `deactivated`, `withdrawable`, `withdrawn` |
| `/forget` | Explain wipe; `/forget confirm` deletes this Telegram user’s wallets, fiat prefs, notify state, and short-lived sessions |
| `/cancel` | Cancel an in-progress `/rewards` filter prompt |

Telegram’s `/` menu is registered on launch via `setMyCommands`.

Wallet state is stored in `data/wallets.json` (gitignored), keyed by Telegram user id. Notification prefs and last-seen stake/reward state live in `data/notifications.json`. Fiat preference lives in `data/currency.json`. Rewards paging/CSV sessions live in `data/rewards-sessions.json` with detail caches in `data/rewards-cache/` (same directory; default USD when unset).

`/stakes` queries `SOLANA_RPC_URL` with `@solana/web3.js`, aggregates account counts and SOL balances per wallet by state (`active`, `activating`, `deactivating`, `inactive`), lists up to 12 account rows per wallet with Vortex validator display names when known (`Name (shortVote)`), and returns a clear error if the RPC call fails.

### `/stakes` filter + sort examples

- Backward-compatible default (all tracked wallets):  
  `/stakes`
- Single wallet (backward-compatible):  
  `/stakes <solana_address>`
- Active stake only, highest stake first:  
  `/stakes state:active sort:highest`
- Inactive + deactivating stakes only, lowest stake first:  
  `/stakes state:inactive,deactivating sort:lowest`
- Validator filter by **display name** (Vortex) or vote-address substring, A→Z by validator:  
  `/stakes validator:Jito sort:validator`
- Same filter with a vote-address fragment:  
  `/stakes validator:5oW3 sort:validator`
- Single wallet + validator filter + validator Z→A:  
  `/stakes <solana_address> validator:vote sort:validator_desc`
- Full option guide in chat:  
  `/stakes help`

`/rewards` pulls **lifetime** authority rewards from the free [Vortex](https://api.vx.tools/llms.txt) API (`/stake/authority/rewards`, role `withdrawer`, falling back to `staker`). That stream includes stake accounts that are now inactive or closed. The bot aggregates every epoch’s SOL and shows a **statement-style** report: bold lifetime SOL total, then date-first epoch entries (`Mar 4, 2026 · epoch N`, `+SOL`, quieter was/now fiat) so new stakers can read it like a bank receipt. When more epochs exist, an inline **Show older** button pages backward in ~15-epoch batches (**Show newer** walks back toward the latest). **Filters** supports from→to ranges for date, epoch, and SOL earned, plus wallet and validator pickers (from the session’s Vortex history); the statement shows filtered totals and keeps the unfiltered lifetime SOL noted when filters are on. **Expand epoch** opens a picker for epochs in the (filtered) history and replies with validator name, truncated wallet, and stake accounts for that epoch—kept off the main list to avoid phone clutter. **Export CSV** always appears and sends a beginner-friendly Telegram document of the full history (newest epoch first): `Epoch`, `Date`, `Staking Reward`, `Reward value when earned (FIAT)`, `Reward value now (FIAT)`, `Wallet Address`, `Stake Account Address`, `Validator Name`, `Stake State`, and `Active stake (SOL)` (Vortex effective stake, else delegated). Fiat reward values use the user’s `/currency` CoinGecko vs-code (reward SOL × spot). Paging/filters/CSV use short opaque callback tokens with a server-side session under `data/rewards-sessions.json` (detail cache in `data/rewards-cache/`). Every fiat figure is still from CoinGecko Pro. No Vortex API key is required.

`/notify on` starts a background poll of your saved wallets. The first poll baselines steady `active` stakes (and old inactive ones) silently, but still sends a one-shot catch-up for in-flight `activating` / `deactivating` stakes and for stakes that just finished cooldown this epoch; later polls Telegram you for new epoch inflation rewards (SOL + CoinGecko fiat now), stake activate/deactivate, a dedicated **Ready to withdraw** alert when cooldown finishes, and a **Stake withdrawn** confirmation after the account is closed. Alerts use a compact HTML card layout (emoji title, amount + validator first, monospace wallet / staking account ids). Activate and deactivate alerts include the validator display name (from Vortex when known, else the short vote address). Activate alerts also include wait info while `activating` (epochs remaining until active, plus an approximate hours/minutes ETA from live slot timing). Deactivate alerts lead with wallet-style remaining cooldown (`Withdrawable in ~N hours`) while cooling; same-epoch undelegate (inactive on-chain) still follows that countdown for alerts so they match wallet UIs, and **Ready to withdraw** waits until the deactivation epoch has actually ended. Ready-to-withdraw alerts are scheduled near the estimated epoch boundary (not only on the next poll) so withdrawing quickly after cooldown does not skip the notice.

## How Coingecko API is used

- **Now:** CoinGecko Pro via `@coingecko/coingecko-typescript` (`environment: "pro"`, coin id `solana`):
  - `GET /simple/supported_vs_currencies` — powers `/currency list` and validates `/currency <code>`
  - `GET /simple/price` — current SOL in the user’s fiat for `/start`, `/price`, “fiat now” on `/rewards`, and reward notification amounts
  - `GET /coins/solana/market_chart/range` (daily) plus `/coins/solana/history` fallback — historical SOL in the user’s fiat for “fiat then” on `/rewards`
- **Base URL:** `https://pro-api.coingecko.com/api/v3`
- **Auth:** header `x-cg-pro-api-key` (from `COINGECKO_API_KEY` in `.env`)

## Attribution

Wherever a CoinGecko price is shown (`/start`, `/price`, `/currency`, `/rewards`, reward notifications), the bot attributes: **[Data by CoinGecko API](https://www.coingecko.com/)** (Telegram HTML hyperlink). Guide: https://brand.coingecko.com/resources/attribution-guide

Wherever Vortex rewards history is shown (`/rewards`), or Vortex validator names/filters appear on `/stakes`, the bot also attributes: **Rewards data by Vortex**.

## How Solana is used

- Addresses are validated as base58 32-byte pubkeys before storage.
- `/stakes` uses `@solana/web3.js` against `SOLANA_RPC_URL` to discover stake accounts where the wallet is staker or withdrawer (active / activating / deactivating / inactive) and aggregates balances per wallet. Account rows resolve validator display names via free Vortex `/validators` (cached). Same-epoch activate+deactivate is classified as `inactive` (Solana stake semantics), not `activating`.
- `/rewards` uses free Vortex `/stake/authority/rewards` (jsonl, lamports) for lifetime withdrawer/staker reward history, plus Vortex `/epoch` for epoch dates; CoinGecko Pro prices the displayed rows.
- Background notifications still re-use stake discovery + RPC `getInflationReward` for newly completed epochs, comparing last-seen stake activation state to detect activate / deactivate / unstake. Activate wait ETAs use `activationEpoch` with the same slot-timing path; validator names on activate and deactivate alerts come from free Vortex `/validators` (cached; vote pubkey is remembered in notify snapshots so closed/withdrawn stakes can still be labeled). Deactivate wait ETAs use `deactivationEpoch` with live slot timing from `getEpochInfo` / `getEpochSchedule` / `getRecentPerformanceSamples`, phrased like wallets (`Withdrawable in ~N hours`). Same-epoch undelegate stays on the cooldown alert path until `currentEpoch > deactivationEpoch` so “Ready to withdraw” does not disagree with wallet countdowns.

## Screenshots

Screenshots of `/start` and `/price` will be added once the live bot is demoed (KIT asks for 2–4 screenshots before submission).

## Project layout

```
src/
  index.ts          # entrypoint, setMyCommands, graceful shutdown, notification poller
  bot.ts            # Telegraf handlers + BOT_COMMANDS /stakes help
  help-guide.ts     # Getting-started + topic /help HTML + inline keyboards
  privacy.ts        # private-DM guard for wallet/staking commands
  wallets.ts        # per-user wallet JSON store + pubkey validation
  currency.ts       # per-user fiat preference JSON store (default usd)
  stakes.ts         # Solana stake account discovery + formatting + CSV/keyboard
  stakes-session.ts # short-lived /stakes filter + CSV session JSON store
  rewards.ts         # lifetime Vortex rewards report + CSV (CoinGecko fiat on shown pages)
  rewards-session.ts # short-lived /rewards paging + filters + CSV session JSON store
  rewards-query.ts   # filter/expand helpers over Vortex detail JSONL
  notifications.ts  # notify prefs (quiet hours / alert types), epoch timing, poller
  validators.ts     # Vortex validator directory names + fuzzy name match
  coingecko.ts      # Pro SOL fiat helpers (current + historical + supported list)
  attribution.ts    # CoinGecko + Vortex user-facing attribution helpers
  config.ts         # env loading
docs/
  validator-name-filter-plan.md  # /stakes validator: name matching notes
env.example
```

## License

MIT
