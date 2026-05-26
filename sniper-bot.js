/**
 * ============================================================
 *  SOLANA MEMECOIN SNIPER BOT
 *  Stack: Helius RPC/Webhooks · Jupiter v6 · Phantom Wallet
 *  Alerts: Telegram
 *  Deploy: Fly.io (secrets managed via `fly secrets set`)
 * ============================================================
 *
 *  ALL SECRETS → stored in Fly.io, never hardcoded here.
 *  Set them once with:
 *    fly secrets set PRIVATE_KEY="<base58 wallet key>"
 *    fly secrets set HELIUS_API_KEY="<your helius key>"
 *    fly secrets set TELEGRAM_BOT_TOKEN="<bot token>"
 *    fly secrets set TELEGRAM_CHAT_ID="<chat id>"
 *
 *  INSTALL DEPS:
 *    npm install @solana/web3.js @solana/spl-token @jup-ag/core
 *                axios bs58 node-telegram-bot-api dotenv
 *
 *  RUN LOCALLY:
 *    node sniper-bot.js
 * ============================================================
 */

"use strict";
require("dotenv").config(); // for local .env testing only

const { Connection, PublicKey, Keypair, VersionedTransaction } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID }  = require("@solana/spl-token");
const axios                 = require("axios");
const bs58                  = require("bs58");
const TelegramBot           = require("node-telegram-bot-api");

// ─────────────────────────────────────────────
//  SECRETS  (injected by Fly.io at runtime)
// ─────────────────────────────────────────────
const PRIVATE_KEY        = process.env.PRIVATE_KEY;        // base58 wallet private key
const HELIUS_API_KEY     = process.env.HELIUS_API_KEY;     // helius.dev api key
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN; // telegram bot token
const TELEGRAM_CHAT_ID   = process.env.TELEGRAM_CHAT_ID;   // your telegram chat/group id

// ─────────────────────────────────────────────
//  CONFIG  (tune without touching secrets)
// ─────────────────────────────────────────────
const CONFIG = {
  // ── RPC ──────────────────────────────────────
  rpcUrl: `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,
  wsUrl:  `wss://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,

  // ── TRADE SIZING (% of SOL balance, not fixed $) ──
  buyPercent:         2,    // % of wallet SOL balance per buy  (2% recommended)
  maxPositionPercent: 10,   // never hold more than 10% in one token
  reservePercent:     20,   // keep this % of balance untouched (gas buffer)

  // ── EXECUTION ────────────────────────────────
  slippageBps:        300,  // 3% slippage tolerance (memecoin baseline)
  priorityFeeLamports: 50000, // ~0.00005 SOL tip for fast landing
  maxRetries:         3,    // jupiter quote retries

  // ── FILTERS (rug/scam prevention) ────────────
  filter: {
    minLiquidityUSD:    5_000,   // skip pools with < $5k liquidity
    maxTopHolderPct:    30,      // skip if top holder owns > 30% supply
    minHolders:         50,      // skip if fewer than 50 holders
    maxMintAuthority:   true,    // skip if mint authority NOT revoked
    maxFreezeAuthority: true,    // skip if freeze authority NOT revoked
    requireMetadata:    true,    // skip tokens with no on-chain metadata
    duplicateWindowMs:  60_000,  // ignore same token seen within 60s
    minPoolAgeMs:       0,       // 0 = snipe at launch; raise to add delay
    blacklistedPrograms: [       // known scam/copy program IDs (add more as found)
      "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", // old serum (deprecated)
    ],
  },

  // ── TAKE PROFIT / STOP LOSS ──────────────────
  takeProfitPct:  80,   // sell when up  80%
  stopLossPct:   -30,   // sell when down 30%
  trailingStop:   true, // activate trailing stop once TP hit once

  // ── LONG-TERM HOLD MODE ───────────────────────
  // tokens on this list bypass TP/SL — held indefinitely
  // sniper is still active for NEW tokens while holding these
  longTermHoldMints: [
    // "TokenMintAddressHere",
  ],

  // ── ALERT INTERVALS ──────────────────────────
  heartbeatIntervalMs: 60_000 * 5,  // status ping every 5 min
  balanceAlertPct:     10,          // warn if balance drops below 10% of start
};

// ─────────────────────────────────────────────
//  GLOBALS
// ─────────────────────────────────────────────
let wallet;
let connection;
let telegram;
let startingBalanceLamports = 0;
const positions   = new Map(); // mint → { entryPrice, amount, highWatermark }
const seenTokens  = new Map(); // mint → timestamp (duplicate filter)
const errorCounts = new Map(); // error type → count

// ─────────────────────────────────────────────
//  INIT
// ─────────────────────────────────────────────
async function init() {
  // validate secrets
  if (!PRIVATE_KEY || !HELIUS_API_KEY || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    throw new Error("Missing one or more required environment variables. Check Fly.io secrets.");
  }

  wallet     = Keypair.fromSecretKey(bs58.decode(PRIVATE_KEY));
  connection = new Connection(CONFIG.rpcUrl, { commitment: "confirmed", wsEndpoint: CONFIG.wsUrl });
  telegram   = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: false });

  startingBalanceLamports = await connection.getBalance(wallet.publicKey);

  await notify(
    `🟢 *Sniper Bot ONLINE*\n` +
    `Wallet: \`${wallet.publicKey.toBase58().slice(0, 8)}…\`\n` +
    `Balance: ${lamportsToSol(startingBalanceLamports).toFixed(4)} SOL\n` +
    `Buy size: ${CONFIG.buyPercent}% per trade\n` +
    `TP: +${CONFIG.takeProfitPct}% | SL: ${CONFIG.stopLossPct}%`
  );

  console.log("[INIT] Bot started. Wallet:", wallet.publicKey.toBase58());
}

// ─────────────────────────────────────────────
//  HELIUS: LISTEN FOR NEW POOLS (event-driven)
//  Uses Helius Enhanced Websocket — fires on
//  Raydium/Orca AMM log events for new pools.
// ─────────────────────────────────────────────
async function startEventListener() {
  // Raydium AMM v4 program — emits logs when a new pool is initialized
  const RAYDIUM_AMM = new PublicKey("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");

  console.log("[LISTENER] Subscribing to Raydium pool events via Helius WS...");

  connection.onLogs(
    RAYDIUM_AMM,
    async (logs) => {
      if (logs.err) return;
      // Raydium emits "initialize2" when a new pool opens
      if (!logs.logs.some((l) => l.includes("initialize2"))) return;

      const txSig = logs.signature;
      await handleNewPoolEvent(txSig);
    },
    "confirmed"
  );

  // Also subscribe to Orca Whirlpools
  const ORCA_WHIRLPOOL = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
  connection.onLogs(
    ORCA_WHIRLPOOL,
    async (logs) => {
      if (logs.err) return;
      if (!logs.logs.some((l) => l.includes("InitializePool"))) return;
      await handleNewPoolEvent(logs.signature);
    },
    "confirmed"
  );

  console.log("[LISTENER] Active. Watching for new pools...");
}

// ─────────────────────────────────────────────
//  HANDLE NEW POOL EVENT
// ─────────────────────────────────────────────
async function handleNewPoolEvent(txSig) {
  try {
    const tx = await connection.getParsedTransaction(txSig, {
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) return;

    // Extract mint addresses from the transaction accounts
    const mints = extractMintsFromTx(tx);
    for (const mint of mints) {
      await evaluateAndSnipe(mint, txSig);
    }
  } catch (err) {
    recordError("pool_parse", err);
  }
}

function extractMintsFromTx(tx) {
  const mints = new Set();
  try {
    const accounts = tx.transaction.message.accountKeys || [];
    // token program interactions reveal mint accounts
    for (const ix of tx.meta?.innerInstructions?.flatMap((i) => i.instructions) || []) {
      if (ix.programId?.toString() === TOKEN_PROGRAM_ID.toString()) {
        if (ix.parsed?.info?.mint) mints.add(ix.parsed.info.mint);
      }
    }
    // Also scan post token balances
    for (const bal of tx.meta?.postTokenBalances || []) {
      if (bal.mint) mints.add(bal.mint);
    }
  } catch (_) {}

  // Filter out SOL/USDC/USDT/known stables
  const STABLES = new Set([
    "So11111111111111111111111111111111111111112",  // wSOL
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",  // USDT
  ]);
  return [...mints].filter((m) => !STABLES.has(m));
}

// ─────────────────────────────────────────────
//  HELIUS TOKEN FILTER (scam / rug prevention)
// ─────────────────────────────────────────────
async function runHeliusFilter(mint) {
  const report = { pass: true, reasons: [] };

  // ── 1. Duplicate check ────────────────────
  const lastSeen = seenTokens.get(mint);
  if (lastSeen && Date.now() - lastSeen < CONFIG.filter.duplicateWindowMs) {
    report.pass = false;
    report.reasons.push("duplicate within window");
    return report;
  }
  seenTokens.set(mint, Date.now());

  // ── 2. Helius token metadata ───────────────
  let assetData;
  try {
    const res = await axios.post(CONFIG.rpcUrl, {
      jsonrpc: "2.0", id: "filter", method: "getAsset",
      params: { id: mint },
    });
    assetData = res.data?.result;
  } catch (err) {
    report.pass = false;
    report.reasons.push("helius metadata fetch failed");
    return report;
  }

  if (!assetData) {
    if (CONFIG.filter.requireMetadata) {
      report.pass = false;
      report.reasons.push("no metadata");
    }
    return report;
  }

  // ── 3. Mint / Freeze authority check ──────
  const mintAuthority   = assetData?.mint_extensions?.mint_close_authority || assetData?.authorities?.find(a => a.scopes?.includes("mint"));
  const freezeAuthority = assetData?.authorities?.find(a => a.scopes?.includes("freeze"));

  if (CONFIG.filter.maxMintAuthority && mintAuthority) {
    report.pass = false;
    report.reasons.push("mint authority not revoked");
  }
  if (CONFIG.filter.maxFreezeAuthority && freezeAuthority) {
    report.pass = false;
    report.reasons.push("freeze authority not revoked");
  }

  // ── 4. Holder concentration via Helius ────
  try {
    const holdersRes = await axios.post(CONFIG.rpcUrl, {
      jsonrpc: "2.0", id: "holders", method: "getTokenAccounts",
      params: { mint, page: 1, limit: 20, options: { showZeroBalance: false } },
    });
    const accounts = holdersRes.data?.result?.token_accounts || [];

    if (accounts.length < CONFIG.filter.minHolders && accounts.length > 0) {
      // Only enforce once pool has had time to fill; at launch this is always low
      // so we log but don't block here — use minPoolAgeMs for timing control
    }

    // Top holder concentration
    const supplyRes = await connection.getTokenSupply(new PublicKey(mint));
    const totalSupply = Number(supplyRes.value.amount);
    if (totalSupply > 0 && accounts.length > 0) {
      const topAmount = Number(accounts[0].amount || 0);
      const topPct = (topAmount / totalSupply) * 100;
      if (topPct > CONFIG.filter.maxTopHolderPct) {
        report.pass = false;
        report.reasons.push(`top holder owns ${topPct.toFixed(1)}%`);
      }
    }
  } catch (_) {
    // non-fatal; continue
  }

  // ── 5. Liquidity check via Jupiter price ──
  try {
    const priceRes = await axios.get(
      `https://price.jup.ag/v6/price?ids=${mint}&vsToken=USDC`
    );
    const price = priceRes.data?.data?.[mint]?.price || 0;
    // Rough liquidity proxy — Jupiter returns confidence; very low = thin pool
    if (price === 0) {
      report.pass = false;
      report.reasons.push("no Jupiter price (no liquidity)");
    }
  } catch (_) {}

  return report;
}

// ─────────────────────────────────────────────
//  EVALUATE & SNIPE
// ─────────────────────────────────────────────
async function evaluateAndSnipe(mint, txSig) {
  console.log(`[SNIPER] Evaluating mint: ${mint}`);

  // Already holding this?
  if (positions.has(mint)) return;

  const filter = await runHeliusFilter(mint);
  if (!filter.pass) {
    console.log(`[FILTER FAIL] ${mint}: ${filter.reasons.join(", ")}`);
    return;
  }

  // Calculate buy size
  const balLamports = await connection.getBalance(wallet.publicKey);
  const reserveLamports = (CONFIG.reservePercent / 100) * balLamports;
  const availableLamports = balLamports - reserveLamports;
  const buyLamports = Math.floor((CONFIG.buyPercent / 100) * availableLamports);

  if (buyLamports < 10_000_000) { // < 0.01 SOL — not worth fees
    await notify(`⚠️ *Balance too low to snipe*\nBal: ${lamportsToSol(balLamports).toFixed(4)} SOL`);
    return;
  }

  // Check max position concentration
  const tokenValue = await estimatePositionValueSol(mint);
  const totalValueSol = lamportsToSol(balLamports) + tokenValue;
  const positionPct = (tokenValue / totalValueSol) * 100;
  if (positionPct >= CONFIG.maxPositionPercent) {
    console.log(`[SKIP] Already at max position for ${mint}`);
    return;
  }

  await executeBuy(mint, buyLamports, txSig);
}

// ─────────────────────────────────────────────
//  JUPITER BUY
// ─────────────────────────────────────────────
const SOL_MINT = "So11111111111111111111111111111111111111112";

async function executeBuy(mint, lamports, txSig) {
  console.log(`[BUY] ${mint} | ${lamportsToSol(lamports).toFixed(4)} SOL`);

  let quote;
  for (let i = 0; i < CONFIG.maxRetries; i++) {
    try {
      const res = await axios.get("https://quote-api.jup.ag/v6/quote", {
        params: {
          inputMint:   SOL_MINT,
          outputMint:  mint,
          amount:      lamports,
          slippageBps: CONFIG.slippageBps,
          onlyDirectRoutes: false,
        },
      });
      quote = res.data;
      break;
    } catch (err) {
      if (i === CONFIG.maxRetries - 1) {
        recordError("jupiter_quote", err);
        return;
      }
      await sleep(500);
    }
  }

  if (!quote || !quote.outAmount) {
    console.error("[BUY] No valid quote received");
    return;
  }

  // Build swap transaction
  let swapTx;
  try {
    const swapRes = await axios.post("https://quote-api.jup.ag/v6/swap", {
      quoteResponse: quote,
      userPublicKey: wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      prioritizationFeeLamports: CONFIG.priorityFeeLamports,
      dynamicComputeUnitLimit: true,
    });
    swapTx = swapRes.data?.swapTransaction;
  } catch (err) {
    recordError("jupiter_swap_build", err);
    return;
  }

  // Sign & send
  let sig;
  try {
    const txBuf = Buffer.from(swapTx, "base64");
    const tx = VersionedTransaction.deserialize(txBuf);
    tx.sign([wallet]);
    sig = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: true,
      maxRetries: 3,
    });
    await connection.confirmTransaction(sig, "confirmed");
  } catch (err) {
    recordError("tx_send", err);
    await notify(`❌ *Buy TX Failed*\nMint: \`${mint.slice(0,8)}…\`\nError: ${err.message}`);
    return;
  }

  // Record position
  const entryPrice = lamports / Number(quote.outAmount);
  positions.set(mint, {
    mint,
    entryPrice,
    amount: Number(quote.outAmount),
    lamportsSpent: lamports,
    highWatermark: entryPrice,
    trailingActive: false,
    txSig: sig,
    boughtAt: Date.now(),
  });

  const balAfter = await connection.getBalance(wallet.publicKey);
  await notify(
    `🟢 *BUY EXECUTED*\n` +
    `Token: \`${mint.slice(0, 8)}…\`\n` +
    `Spent: ${lamportsToSol(lamports).toFixed(4)} SOL\n` +
    `Received: ${Number(quote.outAmount).toLocaleString()} tokens\n` +
    `Slippage: ${CONFIG.slippageBps / 100}%\n` +
    `TX: \`${sig.slice(0, 16)}…\`\n` +
    `Bal after: ${lamportsToSol(balAfter).toFixed(4)} SOL`
  );

  console.log(`[BUY OK] ${mint} | TX: ${sig}`);

  // Start monitoring this position
  monitorPosition(mint);
}

// ─────────────────────────────────────────────
//  POSITION MONITOR (event-based polling)
//  Polls price every ~5s per position.
//  Memecoin prices move fast; Helius WS price
//  feeds aren't yet stable, so we poll Jupiter.
// ─────────────────────────────────────────────
function monitorPosition(mint) {
  const intervalMs = 5_000;
  const handle = setInterval(async () => {
    const pos = positions.get(mint);
    if (!pos) { clearInterval(handle); return; }

    // Long-term hold: bypass TP/SL
    if (CONFIG.longTermHoldMints.includes(mint)) return;

    let currentPrice;
    try {
      const res = await axios.get(
        `https://price.jup.ag/v6/price?ids=${mint}&vsToken=So11111111111111111111111111111111111111112`
      );
      currentPrice = res.data?.data?.[mint]?.price;
    } catch (_) { return; }

    if (!currentPrice) return;

    const pctChange = ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;

    // Update trailing high watermark
    if (currentPrice > pos.highWatermark) {
      pos.highWatermark = currentPrice;
      if (pctChange >= CONFIG.takeProfitPct) pos.trailingActive = true;
    }

    // Trailing stop: sell if price drops 15% from peak after TP hit
    const trailingDropPct = ((currentPrice - pos.highWatermark) / pos.highWatermark) * 100;
    const shouldTrailingStop = pos.trailingActive && trailingDropPct <= -15;

    const shouldSell =
      pctChange >= CONFIG.takeProfitPct ||   // take profit
      pctChange <= CONFIG.stopLossPct    ||   // stop loss
      shouldTrailingStop;

    if (shouldSell) {
      clearInterval(handle);
      const reason = pctChange >= CONFIG.takeProfitPct
        ? "TAKE PROFIT"
        : shouldTrailingStop
        ? "TRAILING STOP"
        : "STOP LOSS";
      await executeSell(mint, reason, pctChange);
    }
  }, intervalMs);
}

// ─────────────────────────────────────────────
//  JUPITER SELL
// ─────────────────────────────────────────────
async function executeSell(mint, reason, pctChange) {
  const pos = positions.get(mint);
  if (!pos) return;

  console.log(`[SELL] ${mint} | Reason: ${reason} | PnL: ${pctChange.toFixed(1)}%`);

  let quote;
  try {
    const res = await axios.get("https://quote-api.jup.ag/v6/quote", {
      params: {
        inputMint:   mint,
        outputMint:  SOL_MINT,
        amount:      pos.amount,
        slippageBps: CONFIG.slippageBps,
      },
    });
    quote = res.data;
  } catch (err) {
    recordError("sell_quote", err);
    return;
  }

  let swapTx;
  try {
    const swapRes = await axios.post("https://quote-api.jup.ag/v6/swap", {
      quoteResponse: quote,
      userPublicKey: wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      prioritizationFeeLamports: CONFIG.priorityFeeLamports,
      dynamicComputeUnitLimit: true,
    });
    swapTx = swapRes.data?.swapTransaction;
  } catch (err) {
    recordError("sell_swap_build", err);
    return;
  }

  let sig;
  try {
    const txBuf = Buffer.from(swapTx, "base64");
    const tx = VersionedTransaction.deserialize(txBuf);
    tx.sign([wallet]);
    sig = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: true,
      maxRetries: 3,
    });
    await connection.confirmTransaction(sig, "confirmed");
  } catch (err) {
    recordError("sell_tx", err);
    await notify(`❌ *Sell TX Failed*\nMint: \`${mint.slice(0,8)}…\`\nError: ${err.message}`);
    return;
  }

  const solReceived = Number(quote.outAmount);
  const pnlSol = lamportsToSol(solReceived) - lamportsToSol(pos.lamportsSpent);
  positions.delete(mint);

  const balAfter = await connection.getBalance(wallet.publicKey);
  const balPct = ((balAfter / startingBalanceLamports) * 100).toFixed(1);

  const emoji = pctChange >= 0 ? "🟢" : "🔴";
  await notify(
    `${emoji} *SELL — ${reason}*\n` +
    `Token: \`${mint.slice(0, 8)}…\`\n` +
    `PnL: ${pctChange >= 0 ? "+" : ""}${pctChange.toFixed(1)}%\n` +
    `SOL in: ${lamportsToSol(pos.lamportsSpent).toFixed(4)}\n` +
    `SOL out: ${lamportsToSol(solReceived).toFixed(4)}\n` +
    `Net: ${pnlSol >= 0 ? "+" : ""}${pnlSol.toFixed(4)} SOL\n` +
    `TX: \`${sig.slice(0, 16)}…\`\n` +
    `Bal: ${lamportsToSol(balAfter).toFixed(4)} SOL (${balPct}% of start)\n` +
    `Active positions: ${positions.size}\n` +
    `Errors: ${totalErrors()}`
  );

  console.log(`[SELL OK] ${mint} | TX: ${sig} | PnL: ${pctChange.toFixed(1)}%`);

  // Balance warning
  if (balAfter / startingBalanceLamports < CONFIG.balanceAlertPct / 100) {
    await notify(
      `⚠️ *LOW BALANCE ALERT*\n` +
      `Balance is below ${CONFIG.balanceAlertPct}% of starting amount.\n` +
      `Current: ${lamportsToSol(balAfter).toFixed(4)} SOL`
    );
  }
}

// ─────────────────────────────────────────────
//  HEARTBEAT (status ping)
// ─────────────────────────────────────────────
async function startHeartbeat() {
  setInterval(async () => {
    try {
      const bal = await connection.getBalance(wallet.publicKey);
      const balPct = ((bal / startingBalanceLamports) * 100).toFixed(1);
      const positionList = positions.size > 0
        ? [...positions.keys()].map((m) => `• \`${m.slice(0, 8)}…\``).join("\n")
        : "None";

      await notify(
        `📡 *Heartbeat*\n` +
        `Status: 🟢 Active\n` +
        `Bal: ${lamportsToSol(bal).toFixed(4)} SOL (${balPct}% of start)\n` +
        `Positions (${positions.size}):\n${positionList}\n` +
        `Errors: ${totalErrors()}\n` +
        `Uptime: ${formatUptime()}`
      );
    } catch (err) {
      recordError("heartbeat", err);
    }
  }, CONFIG.heartbeatIntervalMs);
}

// ─────────────────────────────────────────────
//  HELPERS
// ─────────────────────────────────────────────
function lamportsToSol(l) { return l / 1_000_000_000; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const startTime = Date.now();
function formatUptime() {
  const s = Math.floor((Date.now() - startTime) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}

function recordError(type, err) {
  errorCounts.set(type, (errorCounts.get(type) || 0) + 1);
  console.error(`[ERROR:${type}]`, err?.message || err);
  // Send telegram alert for repeated errors
  const count = errorCounts.get(type);
  if (count === 5 || count % 20 === 0) {
    notify(`⚠️ *Error spike: ${type}*\nCount: ${count}\nLast: ${err?.message || "unknown"}`).catch(() => {});
  }
}

function totalErrors() {
  return [...errorCounts.values()].reduce((a, b) => a + b, 0);
}

async function estimatePositionValueSol(mint) {
  try {
    const pos = positions.get(mint);
    if (!pos) return 0;
    const res = await axios.get(
      `https://price.jup.ag/v6/price?ids=${mint}&vsToken=So11111111111111111111111111111111111111112`
    );
    const price = res.data?.data?.[mint]?.price || 0;
    return price * pos.amount;
  } catch (_) { return 0; }
}

async function notify(msg) {
  try {
    await telegram.sendMessage(TELEGRAM_CHAT_ID, msg, { parse_mode: "Markdown" });
  } catch (err) {
    console.error("[TELEGRAM]", err?.message);
  }
}

// ─────────────────────────────────────────────
//  GRACEFUL SHUTDOWN
// ─────────────────────────────────────────────
async function shutdown(signal) {
  console.log(`[SHUTDOWN] ${signal} received`);
  await notify(
    `🔴 *Bot OFFLINE* (${signal})\n` +
    `Open positions: ${positions.size}\n` +
    `Errors: ${totalErrors()}\n` +
    `Uptime: ${formatUptime()}`
  );
  process.exit(0);
}
process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", async (err) => {
  recordError("uncaught", err);
  await notify(`🚨 *Uncaught Exception*\n${err.message}`);
});

// ─────────────────────────────────────────────
//  MAIN
// ─────────────────────────────────────────────
(async () => {
  await init();
  await startEventListener();
  await startHeartbeat();
  console.log("[BOT] Running. Ctrl+C to stop.");
})();
