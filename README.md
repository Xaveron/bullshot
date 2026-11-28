# Bullshot Gem Bot

Bot for [Bullshot Gem](https://gem.bullshot.io): mining, reward claiming, quests, upgrades and shop — for one or many wallets, run manually or 24/7.

Fork of [madsilx10/bullshot](https://github.com/madsilx10/bullshot). Config moved to `.env`, bugs fixed, and added an auto mode, GEMS spending protection and smarter mining location choice.

## Modes

| # | Mode | What it does |
|---|------|--------------|
| 1 | Mining + Quests | Starts mining and runs quests |
| 2 | Mining | Starts positions while energy lasts |
| 3 | Claim all | Finished positions, achievements, referral commission, clan chests, staking rewards |
| 4 | Quests | All / Daily / Weekly / One-time |
| 5 | Auto 24/7 | Claim all → mining → quests in a loop, wakes up when a position finishes or energy is enough for the next run |
| 6 | Upgrades | Mining Power / Energy Capacity / Mining Speed, N times |
| 7 | Shop | Buy equipment or gear (1 item per account) |
| 8 | Auto 24/7 + buying | Mode 5 plus automatic upgrades/shop purchases with a GEMS reserve |
| 9 | **MAX GEMS** | Mode 5 plus selling surplus ores for GEMS, Mining Power upgrades when the level already opens a better mine, and Mine Cart Mk I once — never below the GEMS reserve |

### How the bot maximises GEMS

Energy is the real limit (1 point every 2 minutes, ~720 a day), so everything is about loot per energy point:

- **Strategy `deep`**: 2.8x loot for 1.8x energy — about +55% GEMS per energy compared to `standard`
- **Best mine**: the highest tier the level and Mining Power allow (Frozen Depths pays ~5.5 GEMS per energy, Void Rift ~8.7, Molten Core ~11.5)
- **Richest free vein** (rich vein: x1.35 yield) and the **best owned gear** on every run
- **Mining multiplier**: every quest adds to it (+0.1x daily, +0.2x weekly, +0.1x permanent per one-time quest), and it multiplies all mining GEMS
- **Free rewards**: achievements, referral commission, clan chests and staking rewards are claimed every cycle
- **No expired runs**: unclaimed runs older than 3 days are lost, the 24/7 mode claims them as soon as they finish

## Installation

Requires [Node.js](https://nodejs.org) 18+.

```bash
git clone https://github.com/Xaveron/bullshot.git
cd bullshot
npm install
cp .env.example .env
```

Fill in `.env` and run:

```bash
node bullshot.js
```

On Windows you can just double-click `start.bat`.

## Running on a server (Linux VPS)

On a server there is nobody to answer the menu, so the mode is set in `.env` (or with flags).

1. Install Node.js 18+ (Ubuntu/Debian):
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt install -y nodejs git
   ```
2. Get the bot and its config:
   ```bash
   git clone https://github.com/Xaveron/bullshot.git && cd bullshot
   npm install
   cp .env.example .env && nano .env   # PRIVATE_KEYS, RUN_MODE=5 (or 8), etc.
   chmod 600 .env                      # only your user can read the keys
   ```
3. Check it once in the foreground (Ctrl+C to stop):
   ```bash
   node bullshot.js --mode=5
   ```
4. Run it 24/7 with [pm2](https://pm2.keymetrics.io) — restarts after crashes and server reboots:
   ```bash
   sudo npm install -g pm2
   pm2 start ecosystem.config.js
   pm2 save && pm2 startup             # run the command it prints
   pm2 logs bullshot                   # watch the log
   ```

Flags override `.env`: `--mode=8 --accounts=2- --upgrades=energyCapacity --upgrade-count=1 --shop-item=energy-pack`.
In this mode there is no "yes" confirmation — setting `RUN_MODE` is the confirmation, `AUTO_GEMS_RESERVE` still applies.

The `User-Agent` header comes from `USER_AGENT` in `.env`, so requests look the same from your PC and from the server.

## `.env` settings

| Key | Description |
|-----|-------------|
| `PRIVATE_KEYS` | Private keys, comma-separated (with or without `0x`) |
| `TWITTER_USERNAMES` | X/Twitter usernames, comma-separated, same order as keys |
| `REF_CODE` | Your referral code (empty = none) |
| `DELAY_MS` | Delay between actions, ms, range `[min,max]` |
| `ACCOUNT_DELAY_MS` | Delay between accounts, ms, `[min,max]` |
| `FACEBOOK_USERNAMES` / `INSTAGRAM_USERNAMES` / `TIKTOK_USERNAMES` | Optional, same order as keys: linked for the one-time follow quests |
| `MINING_LOCATIONS` | Empty = auto (most loot per energy the account qualifies for); or a manual priority, e.g. `crystal-cavern,greenstone-quarry` |
| `MINING_STRATEGY` | `auto` (= `deep`), `quick`, `standard` or `deep` |
| `MINING_SPOTS` / `MINING_GEAR` | `1` = richest free vein / best owned gear on every run, `0` = off |
| `AUTO_SELL` | Mode 9: `asset:keep` pairs swapped to GEMS every cycle, `off` = sell nothing |
| `AUTO_BUY_GEAR` | Mode 9: `1` = buy Mine Cart Mk I once |
| `STAKE_CLAIM_MIN` | Claim staking rewards once at least this much has accrued |
| `REQUEST_TIMEOUT_MS` / `REQUEST_RETRIES` | Timeout and retries on network errors / 429 / 5xx |
| `AUTO_*_WAIT_SEC` | Auto mode wait times, seconds |
| `AUTO_GEMS_RESERVE` | Modes 8 and 9: GEMS balance that is never spent |
| `AUTO_CYCLES` | Number of auto cycles (0 = infinite) |
| `USER_AGENT` | Browser User-Agent sent with every request |
| `RUN_MODE` | 1-9 = run without the menu (server); empty = show the menu |
| `RUN_ACCOUNTS` | `all`, `N` (one account) or `N-` (from N to the end) |
| `RUN_QUESTS` | `all`, `daily`, `weekly` or `oneTime` (modes 1 and 4) |
| `RUN_UPGRADES` / `RUN_UPGRADE_COUNT` | Modes 6 and 8: upgrade types and how many of each |
| `RUN_SHOP_ITEM` | Modes 7 and 8: shop item id, e.g. `energy-pack` |
| `LOG_TIMESTAMPS` | `1` = always add timestamps to logs, `0` = never (default: only when not in a terminal) |

## Changes compared to upstream

- **Config in `.env`** instead of `wallet.txt` / `usn.txt` / `akun.txt`; no hardcoded referral code
- **24/7 mode** (5, 8 and 9): sleeps until the next position finishes or there is energy for the next run
- **Full site coverage**: dig strategies, veins, gear, all quest types, achievements, referral, chests, staking, ore selling
- **Location choice by real requirements** (level and Mining Power) instead of the `isLocked` flag, which the server reports incorrectly. The bot always mines the highest tier available (Crystal → Ember → Frozen → Void) and moves up automatically as the account levels; energy is saved for it instead of being spent on a cheaper location
- **GEMS protection**: confirmation before buying, balance reserve, per-account price checks
- **Server mode**: run without the menu (`RUN_MODE` / `--mode`), pm2 config, timestamped logs, clean stop on SIGTERM
- **Reliable networking**: 60s timeout, retries on drops, 429 and 5xx
- **Input fixes**: an invalid menu number no longer crashes the script, piped answers are not lost
- **No fabricated tweet URLs** — tweet-verification quests must be done manually

## Security

- Use **separate empty wallets**. A private key gives full access to the wallet.
- `.env` is in `.gitignore` — never commit it or share it.
- Keys are only used to sign the login message locally; requests go only to `gemapi.bullshot.io`.
- Automation may violate the platform's rules and accounts can be banned. Use at your own risk.
