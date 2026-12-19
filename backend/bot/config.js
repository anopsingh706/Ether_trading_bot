// bot/config.js
// ─────────────────────────────────────────────────────────────────────────────
// Central configuration for the NEW trading engine (trailing 0.05 strategy).
// Everything is env-overridable so we never hard-code behaviour.
//
// SAFETY NOTE:
//   • This bot trades REAL funds on EVERY run — dry-run/paper mode was removed.
//     The wallet in .env is live; watch for the LIVE banner on startup.
//   • The bot uses its OWN database (derived from DB_URL by swapping the db name
//     to `jan25au_botsim`). Override with BOT_DB_URL.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();

const num = (v, d) => (v !== undefined && v !== '' && !isNaN(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === '' ? d : String(v).toLowerCase() === 'true');
const trim = (v) => (typeof v === 'string' ? v.trim() : v);
// comma-separated env list, else the default list
const list = (v, d) => { const a = String(v || '').split(',').map((x) => x.trim()).filter(Boolean); return a.length ? a : d; };

// Derive a sandbox DB URL from the production DB_URL by replacing the db name.
// e.g.  mongodb+srv://.../jan25au_prod   →   mongodb+srv://.../jan25au_botsim
function deriveBotDbUrl() {
  if (process.env.BOT_DB_URL) return process.env.BOT_DB_URL.trim();
  const base = trim(process.env.DB_URL) || '';
  return base.replace(/\/([^/?]+)(\?|$)/, '/jan25au_botsim$2');
}

// ── Chain presets (BOT_CHAIN) ─────────────────────────────────────────────────
// Everything chain-specific lives here, so switching chain is ONE env line. Both
// DEXes are Uniswap-v3-style (same factory/pool/QuoterV2/router-02 interfaces).
// Base addresses verified on-chain 2026-10-24 (factory.getPool(WETH,USDC,100) =
// 0x72ab…2d38, QuoterV2 quote = mid × 1.0001, router has exactInputSingle 0x04e45aaf).
const CHAIN = (trim(process.env.BOT_CHAIN) || 'polygon').toLowerCase();
const CHAINS = {
  polygon: {
    chainId: 137, name: 'Polygon', dex: 'Uniswap v3',
    rpcs: [trim(process.env.POLYGON_RPC_URL)], wss: trim(process.env.POLYGON_WSS_URL),
    swapTopic: '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67', // UniswapV3Pool Swap (7 fields)
    // Polygon keeps reading the legacy env names so existing .env files work unchanged.
    weth: trim(process.env.WETH_TOKEN_ADDRESS), usdc: trim(process.env.USDT_TOKEN_ADDRESS), usdcSymbol: 'USDC.e',
    poolFee: num(process.env.BOT_POOL_FEE, 500),
    factory: trim(process.env.UNISWAP_V3_FACTORY) || '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    router:  trim(process.env.UNISWAP_ROUTER)     || '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // SwapRouter02
    quoter:  trim(process.env.UNISWAP_QUOTER)     || '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // QuoterV2
    native: 'POL', nativeTickers: ['POLUSDT', 'MATICUSDT'], nativeFallbackUsd: num(process.env.BOT_POL_PRICE_USD, 0.08),
    scan: 'https://polygonscan.com/tx/', l1FeeOracle: null, suffix: '',
  },
  base: {
    chainId: 8453, name: 'Base', dex: 'PancakeSwap v3',
    // RPC failover list, in priority order. BASE_RPC_URLS overrides the two free
    // public nodes; BASE_RPC_URL (e.g. an Alchemy key) is the LAST-RESORT backup —
    // only used when both public nodes fail, so it stays far inside a free quota.
    rpcs: [...list(process.env.BASE_RPC_URLS, ['https://mainnet.base.org', 'https://base-rpc.publicnode.com']), trim(process.env.BASE_RPC_URL)],
    // Swap-event websocket (free, public). Don't point this at Alchemy: the pool
    // emits ~2 Swap events/s and every pushed event costs quota there.
    wss: trim(process.env.BASE_WSS_URL) || 'wss://base-rpc.publicnode.com',
    // PancakeV3Pool Swap(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick,
    // protocolFeesToken0, protocolFeesToken1) — verified live on the pool 2026-11-21
    swapTopic: '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83',
    weth: '0x4200000000000000000000000000000000000006', usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', usdcSymbol: 'USDC',
    poolFee: num(process.env.BOT_BASE_POOL_FEE, 100),                       // 0.01% tier (~$4.5M TVL)
    factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',                  // PancakeV3Factory
    router:  '0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86',                  // SmartRouter (router-02 interface)
    quoter:  '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997',                  // QuoterV2
    native: 'ETH', nativeTickers: ['ETHUSDT'], nativeFallbackUsd: 2400,
    scan: 'https://basescan.org/tx/',
    l1FeeOracle: '0x420000000000000000000000000000000000000F',              // OP-stack GasPriceOracle (L1 data fee)
    suffix: '-base',                                                        // separate state / orders / ticks per chain
  },
};
if (!CHAINS[CHAIN]) throw new Error(`BOT_CHAIN="${CHAIN}" is not valid — use polygon | base`);
const C = CHAINS[CHAIN];
C.rpcs = [...new Set(C.rpcs.filter(Boolean))];   // drop unset / duplicate entries, keep priority order
C.rpc = C.rpcs[0];

// WSS endpoint: explicit env, else derived from an Infura/Alchemy HTTPS url
// (Infura: https://…/v3/KEY → wss://…/ws/v3/KEY; Alchemy: same path over wss). Public RPCs → none.
function deriveWss() {
  if (C.wss) return C.wss;
  const http = C.rpc || '';
  if (!/infura\.io|alchemy\.com/.test(http)) return null;
  return http.replace(/^https:\/\//, 'wss://').replace('/v3/', '/ws/v3/');
}

module.exports = {
  // ── Mode ────────────────────────────────────────────────────────────────────
  BOT_DB_URL: deriveBotDbUrl(),

  // ── Simulation (paper) mode ──────────────────────────────────────────────────
  // BOT_SIM=true → NO real swaps, NO wallet, NO private key needed. Prices are the
  // real-time Uniswap pool price; every fill is priced with the REAL QuoterV2 (so the
  // 0.05% LP fee AND price impact are included) plus a real gas estimate. Trades run
  // against a virtual SIM_CAPITAL balance. Fully isolated from live state (its own
  // BotState document `sim-singleton`; orders tagged dry_run:true / route UNISWAP-SIM).
  SIM_MODE:      bool(process.env.BOT_SIM, false),
  SIM_CAPITAL:   num(process.env.BOT_SIM_CAPITAL, 1000),   // virtual starting USDC.e
  SIM_TX_TARGET: num(process.env.BOT_SIM_TX_TARGET, 1000), // progress-display target (number of swaps)
  SIM_MAX_TX:    num(process.env.BOT_SIM_MAX_TX, 0),       // hard-stop after N swaps (0 = off, run until stopped)
  SIM_GAS_UNITS: num(process.env.BOT_SIM_GAS_UNITS, 0),    // override gas units/swap (0 = use QuoterV2 estimate)
  // ⚠️ FRICTIONLESS mode: fill every swap at the exact signal price — NO LP fee, NO
  // price impact, NO gas. This is the OLD fee-blind paper model (the "+$950" illusion);
  // it isolates the strategy's raw timing but is NOT realistic. Off by default.
  // Parallel sims: each BOT_SIM_ID gets its own state doc + order collection, so e.g.
  // instant / timestop / regime can run side by side on the same live prices.
  SIM_ID:        (trim(process.env.BOT_SIM_ID) || '').toLowerCase().replace(/[^a-z0-9_-]/g, ''),
  SIM_NO_FEES:   bool(process.env.BOT_SIM_NO_FEES, false),

  // ── Price feed (Binance WebSocket) ───────────────────────────────────────────
  WS_SYMBOL:   (process.env.BOT_WS_SYMBOL || 'ethusdt').toLowerCase(),  // ws stream
  REST_SYMBOL: process.env.CRYPTO_ID || 'ETHUSDT',                      // REST fallback
  MAX_PRICE_STALENESS_MS: num(process.env.BOT_MAX_STALENESS_MS, 10000), // pause if no tick

  // ── Strategy ─────────────────────────────────────────────────────────────────
  THRESHOLD:       num(process.env.BOT_THRESHOLD, 0.05),               // legacy single Δ (fallback)
  THRESHOLD_MODE:  (process.env.BOT_THRESHOLD_MODE || 'absolute'),     // 'absolute' | 'percent'
  TRADE_SIZE_MODE: (process.env.BOT_TRADE_SIZE_MODE || 'all'),         // 'all' (100%)
  // Fixed-notional position size (USDC) per BUY. 0 = all-in (legacy). Smaller size
  // → far less price impact (the dominant cost on the thin USDC.e pool). Sim only.
  TRADE_USD:       num(process.env.BOT_TRADE_USD, 0),
  COOLDOWN_MS:     num(process.env.BOT_COOLDOWN_MS, 0),                // min gap between trades

  // #3 — Two thresholds: a WIDER entry confirmation + a TIGHTER trailing exit.
  // Both honour THRESHOLD_MODE. Default to THRESHOLD so old single-Δ behaviour holds
  // until set. Recommended (percent): entry 0.3, exit 0.15.
  ENTRY_THRESHOLD: num(process.env.BOT_ENTRY_THRESHOLD, num(process.env.BOT_THRESHOLD, 0.05)),
  EXIT_THRESHOLD:  num(process.env.BOT_EXIT_THRESHOLD,  num(process.env.BOT_THRESHOLD, 0.05)),

  // #1 — Smoothed-price reversal: run the trough/peak reversal on an EMA of the
  // price, not raw ticks, so noise can't fake a reversal. SMOOTHING_MS = EMA
  // time-constant (bigger = smoother but more lag). Set false to use raw ticks.
  SMOOTHING:    bool(process.env.BOT_SMOOTHING, true),
  SMOOTHING_MS: num(process.env.BOT_SMOOTHING_MS, 60000),

  // Fake-spike filter: after the entry threshold triggers, require the SMOOTHED price
  // to HOLD above the trigger this long before buying. A pop that fades fails the hold
  // and is skipped. 0 = buy immediately (old behaviour).
  ENTRY_CONFIRM_MS: num(process.env.BOT_ENTRY_CONFIRM_MS, 45000),

  // Volume confirmation (false-breakout filter). Only BUY if the latest Binance candle's
  // volume ≥ MULT × the trailing WINDOW-period volume MA. Instant gate (no chase). Source
  // is a Binance kline WebSocket (no RPC load). Inactive until MIN_SAMPLES candles seen.
  VOLUME_FILTER:      bool(process.env.BOT_VOLUME_FILTER, true),
  VOLUME_MULT:        num(process.env.BOT_VOLUME_MULT, 1.5),
  VOLUME_WINDOW:      num(process.env.BOT_VOLUME_WINDOW, 20),
  VOLUME_MIN_SAMPLES: num(process.env.BOT_VOLUME_MIN_SAMPLES, 5),
  VOLUME_SYMBOL:      (process.env.BOT_VOLUME_SYMBOL || 'ethusdt').toLowerCase(),
  VOLUME_INTERVAL:    (process.env.BOT_VOLUME_INTERVAL || '1m'),

  // ── ATR volatility filter (anti-whipsaw: don't trade dead / low-vol chop) ────
  // ATR (Average True Range) from Binance klines. When the market is too quiet for a
  // move to clear the round-trip cost, sit in cash instead of churning. Optionally
  // makes the entry threshold adaptive (Δ scales with ATR). Source = the same kline
  // stream the volume filter already uses (no extra RPC load).
  ATR_FILTER:     bool(process.env.BOT_ATR_FILTER, true),
  ATR_PERIOD:     num(process.env.BOT_ATR_PERIOD, 14),       // candles in the ATR average
  ATR_MIN_PCT:    num(process.env.BOT_ATR_MIN_PCT, 0.12),    // min ATR as % of price to ALLOW entries (below = too quiet → sit out)
  // Adaptive entry/exit trigger: once ATR is warm, the trigger Δ = ATR × mult — fully
  // REPLACES the fixed BOT_ENTRY_THRESHOLD/BOT_EXIT_THRESHOLD (which only remain as the
  // fallback while ATR is still warming up). Calm market → smaller Δ; volatile → bigger.
  // 0 = off (use the fixed $ threshold always, old behaviour).
  ATR_ENTRY_MULT: num(process.env.BOT_ATR_ENTRY_MULT, 0),    // entry Δ = ATR × mult (once ready)
  ATR_EXIT_MULT:  num(process.env.BOT_ATR_EXIT_MULT, 0),     // exit Δ  = ATR × mult (once ready), usually tighter than entry

  // ── RSI momentum-confirmation filter (oversold-bounce confirmation for BUYS) ────
  // Confirms the dip the entry trigger reacted to was a genuine oversold move, not a
  // random tick already back near/above neutral. Computed from the same Binance kline
  // stream the volume/ATR filters use (no extra RPC load).
  RSI_FILTER:     bool(process.env.BOT_RSI_FILTER, false),
  RSI_PERIOD:     num(process.env.BOT_RSI_PERIOD, 14),       // candles in the RSI average
  RSI_MAX_ENTRY:  num(process.env.BOT_RSI_MAX_ENTRY, 40),    // only BUY if RSI ≤ this (confirms a real oversold dip)

  // ── Trend filter (Option B: "sit in cash" — only BUY in an uptrend) ──────────
  // This is the adaptive downtrend guard (replaced the removed datum-line gate):
  // blocks buys while price < its 15-min MA, and auto-releases when the trend turns —
  // no fixed historical level to reclaim, so it can't lock the bot out indefinitely.
  TREND_FILTER:      bool(process.env.BOT_TREND_FILTER, true),         // on = block buys while price is below its moving average
  TREND_WINDOW_MS:   num(process.env.BOT_TREND_WINDOW_MS, 900000),     // moving-average window (default 15 min)
  TREND_MIN_SAMPLES: num(process.env.BOT_TREND_MIN_SAMPLES, 20),       // warm-up ticks before the filter acts

  // ── Exit mode ────────────────────────────────────────────────────────────────
  // 'classic'   = trailing Δ exit + 0.5% stop-loss (small losses cut early).
  // 'breakeven' = NEVER sell below break-even (entry + fees + gas + BE_BUFFER_PCT):
  //               hold underwater until price recovers, then exit at BE-or-better
  //               (trailing above BE). The ONLY allowed loss is the deep DISASTER
  //               stop, so a structural crash stays bounded instead of freezing the
  //               bot forever. Backtested 30d crash: 97% green exits, 10 bounded
  //               disasters vs 600+ small cuts in classic.
  // Underwater-cut modes — same as 'breakeven' (disaster stop, trail above BE, BE floor)
  // EXCEPT for what happens while the price is below the entry price:
  // 'instant'   = sell the moment price < entry price (never sits underwater).
  // 'timestop'  = hold underwater at most TIME_STOP_H hours, then sell at market.
  // 'regime'    = sell when price < entry AND the trend MA has turned down, held for
  //               REGIME_CONFIRM_MS (≈ one closed 1m candle, so one tick can't fire it).
  // 15d backtests (2026-10-17): all three beat 'breakeven'; regime + timestop-1h were
  // top-3 in both a falling and a rising window. Absolute P&L there is optimistic.
  EXIT_MODE:         (process.env.BOT_EXIT_MODE || 'classic').trim().toLowerCase(),
  // 'swing'     = wide trail (set BOT_ATR_EXIT_MULT ≈ 8) above break-even, a fixed stop
  //               SWING_STOP_PCT below the entry, NO break-even exit and NO underwater cut.
  //               With entry ×5 ATR + chase cap 0.5: the only setup positive in Sep, Oct AND
  //               the unseen Nov 1–Dec 4 (1s-tick backtest, 2026-12-05).
  TIME_STOP_H:       num(process.env.BOT_TIME_STOP_H, 1),            // 'timestop': max hours underwater
  SWING_STOP_PCT:    num(process.env.BOT_SWING_STOP_PCT, 1),          // 'swing': stop-loss % below entry
  MAX_CHASE_ATR:     num(process.env.BOT_MAX_CHASE_ATR, 0),           // skip buys > this ×ATR past the trigger (0 = off)
  REGIME_CONFIRM_MS: num(process.env.BOT_REGIME_CONFIRM_MS, 60000),  // 'regime': downtrend must persist this long
  DISASTER_STOP_PCT: num(process.env.BOT_DISASTER_STOP_PCT, 5),   // % below entry; 0 = off (⚠️ 30d test froze 719h holding −17%)
  BE_BUFFER_PCT:     num(process.env.BOT_BE_BUFFER_PCT, 0.1),     // margin above true breakeven (covers gas + rounding)

  // Layer 1 — ε-tolerance below the BE floor: allows exits at ≥ BE×(1−ε) so a rebound
  // that misses break-even by cents still banks (micro-loss ≈ $0.01–0.02) instead of
  // riding a $40 drawdown. Directly fixes the "peaked at 1799, BE was 1798.7-on-pool,
  // never sold, crashed to 1750" pattern. 0 = strict BE (old behaviour).
  BE_TOLERANCE_PCT:  num(process.env.BOT_BE_TOLERANCE_PCT, 0.05),

  // Layer 2 — underwater swing-repair: in a DEEP drawdown, sell big rebounds and re-buy
  // the next dip to accumulate ETH against the same basis → the break-even RATCHETS
  // DOWN each cycle, so a partial recovery can close the campaign at ≥ $0.
  // ⚠️ BACKTEST VERDICT (30d & 90d, all tunings): NET-NEGATIVE vs plain hold-for-BE —
  // real ETH drawdowns V-recover more often than they oscillate, so swing-sells mostly
  // interrupt recoveries. Shipped OFF; enable only if you accept those numbers.
  UW_SWING:          bool(process.env.BOT_UW_SWING, false),
  UW_MIN_DROP_PCT:   num(process.env.BOT_UW_MIN_DROP_PCT, 0.5),   // arm swings only ≥ this % below BE (anti-churn)
  SW_REB:            num(process.env.BOT_SW_REB, 15),             // $ rebound off the drawdown low before a swing-sell can arm
  SW_REV:            num(process.env.BOT_SW_REV, 8),              // $ reversal off the rebound peak that fires it (also failsafe margin)
  SW_COOL_MS:        num(process.env.BOT_SW_COOL_MS, 2700000),    // min gap between swing-sells (45 min)
  SW_MAX:            num(process.env.BOT_SW_MAX, 10),             // max swing cycles per campaign

  // ── Protective exits (cut a long instead of bag-holding) ─────────────────────
  // These OVERRIDE the MIN_NET_PROFIT guard below, so a losing/fading position is
  // always cut rather than held through a downtrend (the exact trap that forced a
  // manual flatten at −0.30). Profit-taking still uses the normal Δ-reversal +
  // MIN_NET_PROFIT, so small *real* profits keep accumulating.
  STOP_LOSS_PCT: num(process.env.BOT_STOP_LOSS_PCT, 0.5),   // SELL if price falls ≥ this % below the entry price (0 = off)
  TREND_EXIT:    bool(process.env.BOT_TREND_EXIT, true),    // SELL when the trend MA flips down while holding (symmetric to the buy filter)

  // ── Risk / economics guards (OD-1 / OD-2 / OD-5) ─────────────────────────────
  // OD-1: THRESHOLD above is already configurable — raise BOT_THRESHOLD (e.g. 2 or 5)
  //       so each round trip targets a move big enough to clear costs.
  // OD-2: only SELL if expected net (proceeds − entry cost − est. costs) ≥ this.
  //   0  = OFF (always honour the reversal — cuts losers).
  //   >0 = only realise profitable exits. ⚠️ This means it will HOLD a losing
  //        position instead of cutting it, until price recovers enough.
  MIN_NET_PROFIT:     num(process.env.BOT_MIN_NET_PROFIT, 0),    // USDC
  EST_COST_PER_TRADE: num(process.env.BOT_EST_COST, 0),          // USDC gas+fee estimate used by the guard
  // OD-5: the AMM's swapWithAmount has NO min-output, so we cannot prevent a bad
  //   fill on-chain — instead we DETECT it after the swap and alert (optionally halt).
  SLIPPAGE_ALERT_BPS: num(process.env.BOT_SLIPPAGE_BPS, 50),     // warn if a live fill deviates > this (basis points)
  SLIPPAGE_HALT:      bool(process.env.BOT_SLIPPAGE_HALT, false),// true = stop trading after a bad fill

  // Gas-burn guard: a reverted swap still pays full gas. After ANY execution error,
  // pause new swap attempts this long instead of retrying every tick (the 2026-07-02
  // incident: 5 back-to-back minOut reverts in one fast move = pure wasted gas).
  REVERT_BACKOFF_MS:  num(process.env.BOT_REVERT_BACKOFF_MS, 60000),
  // Swap gas limit = estimate × this. The pool can move between estimate and execution
  // (more ticks crossed → more gas); with no margin 10/98 swaps ran out of gas (Nov 2026).
  // Only gas actually used is paid, so the margin itself costs nothing.
  GAS_LIMIT_MULT:     num(process.env.BOT_GAS_LIMIT_MULT, 1.5),

  // Adaptive slippage: in fast markets the pool moves >0.15% between quote and landing,
  // so a fixed tight minOut reverts every attempt. Tolerance = max(base, 1m-ATR% × MULT),
  // capped at SLIPPAGE_MAX. Quiet market → base; volatility spike → wider but bounded.
  SLIPPAGE_ATR_MULT:  num(process.env.BOT_SLIPPAGE_ATR_MULT, 2),
  SLIPPAGE_MAX:       num(process.env.BOT_SLIPPAGE_MAX, 0.005),  // hard cap (0.5%) — ENTRY quotes

  // ── Exit-completion retry (asymmetric: a missed SELL chases the market down) ──
  // A reverted BUY is free (the engine's REVERT_BACKOFF_MS handles it — a missed entry
  // costs nothing). A reverted SELL is NOT: waiting 60s while price falls turned a 1798
  // exit into a 1766 dump. So an EXIT escalates its slippage across fast retries until it
  // LANDS, starting from the normal adaptive tol and widening to EXIT_SLIPPAGE_MAX.
  // Each retry re-quotes at the current price, so the wider tol is measured fresh.
  EXIT_RETRY_MAX:      num(process.env.BOT_EXIT_RETRY_MAX, 4),        // total SELL attempts incl. the first
  EXIT_SLIPPAGE_MAX:   num(process.env.BOT_EXIT_SLIPPAGE_MAX, 0.02),  // exit-only hard cap (2%) — beats a 2%+ chase-down
  EXIT_RETRY_DELAY_MS: num(process.env.BOT_EXIT_RETRY_DELAY_MS, 3000),// gap between escalating exit retries

  // ── Buy/sell trigger (adjustable live from the dashboard) ────────────────────
  // 'manual' = fixed $ distance: BUY when price rises TRIGGER_ENTRY_USD off the low,
  //            SELL (trailing, above break-even) when it falls TRIGGER_EXIT_USD off the peak.
  // 'atr'    = volatility-adaptive (ATR × BOT_ATR_ENTRY_MULT / BOT_ATR_EXIT_MULT), the v3 behaviour.
  // The dashboard's values (saved on BotState) override these defaults.
  TRIGGER_MODE:      ((process.env.BOT_TRIGGER_MODE || 'manual').trim().toLowerCase() === 'atr' ? 'atr' : 'manual'),
  TRIGGER_ENTRY_USD: num(process.env.BOT_TRIGGER_ENTRY_USD, 1),
  TRIGGER_EXIT_USD:  num(process.env.BOT_TRIGGER_EXIT_USD, 1),
  TRIGGER_MIN_USD: num(process.env.BOT_TRIGGER_MIN_USD, 0.1), TRIGGER_MAX_USD: 100,   // dashboard input limits
  TRIGGER_STEP_USD: num(process.env.BOT_TRIGGER_STEP_USD, 0.25),                    // dashboard +/− button step

  // ── Circuit breaker (stop NEW buys after repeated losses) ─────────────────────
  // Only blocks entries — an open position is still managed/exited normally. Each
  // limit: 0 = off. 'consecutive' and 'drawdown' trips stay until reset by hand
  // (npm run cb:reset) — a pm2 crash-restart must NOT silently resume trading; the
  // 'daily' trip clears itself at the next UTC day.
  CB_ENABLED:            bool(process.env.BOT_CB_ENABLED, true),
  CB_MAX_CONSEC_LOSSES:  num(process.env.BOT_CB_MAX_CONSEC_LOSSES, 5),    // losing round trips in a row
  CB_MAX_DAILY_LOSS_USD: num(process.env.BOT_CB_MAX_DAILY_LOSS_USD, 2),   // realized loss in one UTC day
  CB_MAX_DRAWDOWN_USD:   num(process.env.BOT_CB_MAX_DRAWDOWN_USD, 5),     // drop of realized P&L from its best level
  // Capital floor (opt-in, 0 = off): after a SELL, if the USDC received is ≤ this, trip the
  // breaker for good (reason 'floor') — no new buys until reset by hand. Needs CB_ENABLED.
  CAPITAL_FLOOR_USD:     num(process.env.BOT_CAPITAL_FLOOR_USD, 0),

  // ── Tokens / chain ───────────────────────────────────────────────────────────
  CHAIN, CHAIN_ID: C.chainId, CHAIN_NAME: C.name, DEX_NAME: C.dex,
  CHAIN_SUFFIX: C.suffix,                               // '' on Polygon (legacy names), '-base' on Base
  NATIVE_SYMBOL: C.native, NATIVE_TICKERS: C.nativeTickers, NATIVE_PRICE_FALLBACK: C.nativeFallbackUsd,
  SCAN_TX_URL: C.scan, L1_FEE_ORACLE: C.l1FeeOracle,
  WETH_ADDRESS: C.weth,
  USDT_ADDRESS: C.usdc,                                 // NOTE: on Polygon this is actually USDC.e
  USDC_ADDRESS: C.usdc,                                 // what the wallet holds (USDC.e on Polygon, native USDC on Base)
  USDC_SYMBOL: C.usdcSymbol,
  ADMIN_WALLET: trim(process.env.ADMIN_WALLET_ADDRESS),
  USDT_DECIMALS: 6,
  WETH_DECIMALS: 18,

  // ── Price source & DEX (per BOT_CHAIN) ───────────────────────────────────────
  PRICE_SOURCE: (process.env.BOT_PRICE_SOURCE || 'uniswap'),   // 'uniswap' (= the chain's DEX pool) | 'binance'
  RPC_HTTP: C.rpc,
  RPC_HTTP_LIST: C.rpcs,                                       // failover order (bot/rpc.js)
  RPC_TIMEOUT_MS:  num(process.env.BOT_RPC_TIMEOUT_MS, 7000),  // per-node request timeout before failing over
  RPC_COOLDOWN_MS: num(process.env.BOT_RPC_COOLDOWN_MS, 30000), // skip a failed node this long
  RPC_WSS:  deriveWss(),                                       // websocket node connection (best-effort)
  USE_WSS:  bool(process.env.BOT_USE_WSS, true),               // subscribe to the pool's Swap events over WSS
  SWAP_TOPIC: C.swapTopic,
  SWAP_MIN_EMIT_MS: num(process.env.BOT_SWAP_MIN_EMIT_MS, 1000), // coalesce Swap events → ≤1 tick/s (latest price)
  WSS_SILENT_MS:    num(process.env.BOT_WSS_SILENT_MS, 90000),   // no Swap for this long → reconnect the websocket
  BLOCK_POLL_MS:    num(process.env.BOT_BLOCK_POLL_MS, 5000),     // safety-net HTTPS poll (skipped while Swap events flow)
  FEED_MIN_READ_MS: num(process.env.BOT_FEED_MIN_READ_MS, 4000),  // hard cap on pool-read rate → cuts Infura RPC load
  POOL_FEE: C.poolFee,                                         // Polygon 500 (0.05%) | Base 100 (0.01%)
  UNISWAP_V3_FACTORY: C.factory,                               // (names kept: both DEXes are Uniswap-v3-style)
  UNISWAP_ROUTER:     C.router,
  UNISWAP_QUOTER:     C.quoter,
  SLIPPAGE_TOLERANCE: num(process.env.BOT_SLIPPAGE_TOLERANCE, 0.005),  // 0.5% min-output protection on live swaps

  // ── Misc ─────────────────────────────────────────────────────────────────────
  // Throttle for writing the moving anchor + tick log to the DB (ms).
  PERSIST_THROTTLE_MS: num(process.env.BOT_PERSIST_MS, 3000),
  TICK_LOG: bool(process.env.BOT_TICK_LOG, true),
};

// Exit modes that share the break-even machinery (disaster stop, trail above BE, BE
// floor) and differ only in how an underwater position is handled.
module.exports.FLOOR_EXIT_MODES = ['breakeven', 'instant', 'timestop', 'regime', 'swing'];
if (![...module.exports.FLOOR_EXIT_MODES, 'classic'].includes(module.exports.EXIT_MODE)) {
  throw new Error(`BOT_EXIT_MODE="${module.exports.EXIT_MODE}" is not valid — use classic | breakeven | instant | timestop | regime`);
}
