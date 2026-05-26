# 🎯 Solana Memecoin Sniper Bot

Stack: **Helius RPC** · **Jupiter v6** · **Phantom Wallet** · **Telegram Alerts** · **Fly.io**

---

## ⚠️ SECURITY — READ FIRST

Your secrets NEVER go in code or GitHub. They live **only** in Fly.io's secret manager.

```bash
fly secrets set PRIVATE_KEY="your_base58_wallet_private_key"
fly secrets set HELIUS_API_KEY="your_helius_api_key"
fly secrets set TELEGRAM_BOT_TOKEN="your_telegram_bot_token"
fly secrets set TELEGRAM_CHAT_ID="your_chat_id"
```

Your GitHub repo will only contain: `sniper-bot.js`, `package.json`, `fly.toml`, `Dockerfile`, `README.md`
No `.env` file — never commit one.

---

## 📦 Local Setup (VS Code)

```bash
# 1. Install dependencies
npm install

# 2. Create a LOCAL .env for testing only (never commit this file)
# Add to .gitignore: .env
echo ".env" >> .gitignore

# .env contents for local testing:
PRIVATE_KEY=your_base58_key
HELIUS_API_KEY=your_helius_key
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=your_chat_id

# 3. Run locally
node sniper-bot.js
```

---

## 🚀 Fly.io Deployment

```bash
# Install flyctl if you haven't
brew install flyctl        # macOS
# or: curl -L https://fly.io/install.sh | sh

# Login
fly auth login

# Launch app (first time only)
fly launch --name solana-sniper-bot --region ord --no-deploy

# Set secrets
fly secrets set PRIVATE_KEY="..."
fly secrets set HELIUS_API_KEY="..."
fly secrets set TELEGRAM_BOT_TOKEN="..."
fly secrets set TELEGRAM_CHAT_ID="..."

# Deploy
fly deploy

# Watch live logs
fly logs
```

---

## 🤖 Telegram Bot Setup

1. Message `@BotFather` on Telegram → `/newbot`
2. Copy the token → `TELEGRAM_BOT_TOKEN`
3. Start your bot, then visit:
   `https://api.telegram.org/bot<TOKEN>/getUpdates`
4. Send yourself a message and grab the `chat.id` → `TELEGRAM_CHAT_ID`

### Alerts you'll receive:
- 🟢 **Bot Online** — startup summary
- 🟢 **BUY** — token, SOL spent, tokens received, slippage, TX, balance after
- 🔴/🟢 **SELL** — reason (TP/SL/Trailing), PnL%, SOL in/out, net, balance, active positions, errors
- 📡 **Heartbeat** — every 5 min: status, balance %, positions, errors, uptime
- ⚠️ **Low Balance** — when balance drops below your threshold
- ⚠️ **Error Spikes** — when the same error type fires 5+ times
- 🔴 **Bot Offline** — graceful shutdown summary

---

## ⚙️ Tuning the CONFIG

All settings are in the `CONFIG` object at the top of `sniper-bot.js`:

| Setting | Default | What it does |
|---|---|---|
| `buyPercent` | 2% | % of available SOL per buy |
| `reservePercent` | 20% | SOL kept for gas, never traded |
| `maxPositionPercent` | 10% | Max % of portfolio in one token |
| `slippageBps` | 300 (3%) | Slippage tolerance — raise for ultra-new pools |
| `priorityFeeLamports` | 50000 | Priority fee for fast tx landing |
| `takeProfitPct` | 80% | Sell when up 80% |
| `stopLossPct` | -30% | Sell when down 30% |
| `trailingStop` | true | Activates 15%-from-peak stop after TP hit |
| `filter.minLiquidityUSD` | $5,000 | Skip thin pools |
| `filter.maxTopHolderPct` | 30% | Skip whale-concentrated tokens |
| `filter.maxMintAuthority` | true | Skip if mint authority not revoked |
| `filter.maxFreezeAuthority` | true | Skip if freeze authority not revoked |
| `heartbeatIntervalMs` | 5 min | Status ping interval |

### Long-term holds
Add mint addresses to `longTermHoldMints` array — those positions bypass TP/SL entirely
while the sniper stays active for new tokens simultaneously.

---

## 🔍 How the Filter Works

1. **Duplicate guard** — ignores the same mint seen within 60s
2. **Mint authority** — must be revoked (common rug vector)
3. **Freeze authority** — must be revoked
4. **Top holder %** — rejects if any wallet holds >30% of supply
5. **Liquidity** — rejects if Jupiter has no price (no real liquidity)
6. **Metadata** — rejects tokens with no on-chain metadata

---

## 📁 Files for GitHub (safe to push)

```
sniper-bot.js     ← main bot (no secrets inside)
package.json
fly.toml
Dockerfile
README.md
.gitignore        ← must include: .env, node_modules/
```

---

## 🛑 Risk Disclaimer

Memecoin trading is extremely high risk. This bot executes real on-chain transactions.
Test with a small funded wallet first. The filters reduce but do not eliminate rug risk.
You are responsible for all trades and outcomes.
# files
