// paper/paperExecution.js — stand-in for bot/execution.js: PAPER fills, no wallet, no chain.
// Fill model: the market price PAPER_FILL_DELAY_MS after the signal (like waiting for a real
// swap), worse by PAPER_SLIPPAGE_PCT; fees = PAPER_POOL_FEE_PCT per swap + PAPER_GAS_USD per swap.
//
// Two accounts run side by side on the SAME fills, so the dashboard's "Fees" switch only
// changes which result is shown — never the trading decisions:
//   net   (paperUsdc / paperWeth / cumulativePnl / wins / losses) — fees deducted
//   gross (grossUsdc / grossWeth / grossPnl / gWins / gLosses)      — no fees, no slippage
// The engine + circuit breaker always use the NET numbers (same bookkeeping as execution.js).
const circuitBreaker = require('../bot/circuitBreaker');
const logger = require('../bot/logger');
const paperState = require('./paperState');

const DELAY_MS = Number(process.env.PAPER_FILL_DELAY_MS || 4000);
const FEE = Number(process.env.PAPER_POOL_FEE_PCT || 0.01) / 100;
const SLIP = Number(process.env.PAPER_SLIPPAGE_PCT || 0) / 100;
const GAS = Number(process.env.PAPER_GAS_USD || 0.003);
const MAX_TRADES = 300;
// LP mode (PAPER_LP=true): the bot trades with a counterparty "LP" (liquidity provider) instead of
// an exchange. LP starts with PAPER_LP_CAPITAL split 50/50 into ETH + USDC at the first fill price,
// fills every trade at the market price, and receives PAPER_LP_SHARE_PCT of the bot's net profit
// above its high-water mark (LP never pays losses). LP's balances move with every trade.
const LP_ON = String(process.env.PAPER_LP || 'false').toLowerCase() === 'true';
const LP_CAPITAL = Number(process.env.PAPER_LP_CAPITAL || 1000);
const LP_SHARE = Number(process.env.PAPER_LP_SHARE_PCT || 20) / 100;
let feed = null;

function lpInit(s, px) {
  if (!LP_ON || s.lp) return;
  const half = LP_CAPITAL / 2;
  s.lp = { capital: LP_CAPITAL, startPrice: px, startUsdc: half, startEth: half / px, usdc: half, eth: half / px,
    shareReceived: 0, hwm: 0, preShareCum: 0, trades: 0, startedAt: new Date() };
  logger.line(`🤝 [LP] joined with $${LP_CAPITAL} = ${half.toFixed(2)} USDC + ${(half / px).toFixed(6)} ETH @ ${px.toFixed(2)} | profit share ${LP_SHARE * 100}% above the high-water mark`);
}

async function execute(side, s, price, reason) {
  await new Promise((r) => setTimeout(r, DELAY_MS));         // like waiting for the swap to land
  const px = (feed && feed.lastPrice) || price;                // market price at fill time
  const t = { at: new Date(), side, price: px, signal: price, gas: GAS, tx: null, reason: side === 'SELL' ? (reason || 'profit-take') : null };

  lpInit(s, px);
  if (side === 'BUY') {
    if (!(s.paperUsdc > 1)) throw new Error('paper: no USDC to buy with');
    // net: gas comes off the cash, the pool fee + slippage off the price
    const cash = s.paperUsdc;
    const qty = (cash - GAS) / (px * (1 + FEE + SLIP));
    if (s.lp) {                                                // LP sells qty ETH and receives the USDC
      if (s.lp.eth < qty) throw new Error(`LP has only ${s.lp.eth.toFixed(6)} ETH — cannot fill a ${qty.toFixed(6)} ETH buy`);
      s.lp.eth -= qty; s.lp.usdc += cash - GAS; s.lp.trades++;
    }
    s.paperUsdc = 0; s.paperWeth = qty;
    s.entryUsdt = cash; s.entryWeth = qty; s.entryPrice = cash / qty; s.entryGas = GAS; s.entryAt = new Date();
    s.entryRaw = px;                                           // plain market fill price (no fees)
    // gross: same fill, no costs
    s.grossEntry = s.grossUsdc; s.grossWeth = s.grossUsdc / px; s.grossUsdc = 0;
    Object.assign(t, { usdc: cash, weth: qty, usdcGross: s.grossEntry, wethGross: s.grossWeth, profit: null, profitGross: null });
    s.position = 'IN_WETH';
  } else {
    if (!(s.paperWeth > 0)) throw new Error('paper: no WETH to sell');
    const qty = s.paperWeth;
    let out = qty * px * (1 - FEE - SLIP) - GAS;
    if (s.lp) {                                                // LP buys the ETH back and pays the USDC
      const pay = out + GAS;
      if (s.lp.usdc < pay) throw new Error(`LP has only ${s.lp.usdc.toFixed(2)} USDC — cannot fill a $${pay.toFixed(2)} sell`);
      s.lp.usdc -= pay; s.lp.eth += qty; s.lp.trades++;
    }
    // LP profit share: LP_SHARE of the bot's cumulative net profit ABOVE its high-water mark.
    let share = 0;
    if (s.lp && s.entryUsdt != null) {
      s.lp.preShareCum += out - s.entryUsdt;
      if (s.lp.preShareCum > s.lp.hwm) {
        share = (s.lp.preShareCum - s.lp.hwm) * LP_SHARE;
        s.lp.hwm = s.lp.preShareCum;
        out -= share; s.lp.usdc += share; s.lp.shareReceived += share;
      }
    }
    const profit = s.entryUsdt != null ? out - s.entryUsdt : null;          // NET incl. both gas legs (and LP share)
    const gOut = s.grossWeth * px, gProfit = gOut - (s.grossEntry || 0);
    if (profit != null) {
      s.cumulativePnl = (s.cumulativePnl || 0) + profit;
      s.roundTrips = (s.roundTrips || 0) + 1;
      if (profit >= 0) s.wins = (s.wins || 0) + 1; else s.losses = (s.losses || 0) + 1;
      circuitBreaker.onTradeClosed(s, profit);
    }
    s.grossPnl = (s.grossPnl || 0) + gProfit;
    if (gProfit >= 0) s.gWins = (s.gWins || 0) + 1; else s.gLosses = (s.gLosses || 0) + 1;
    Object.assign(t, {
      usdc: out, weth: qty, profit, pct: profit != null && s.entryUsdt ? (profit / s.entryUsdt) * 100 : null, lpShare: share || null,
      usdcGross: gOut, wethGross: s.grossWeth, profitGross: gProfit, pctGross: s.grossEntry ? (gProfit / s.grossEntry) * 100 : null,
    });
    s.paperUsdc = out; s.paperWeth = 0; s.grossUsdc = gOut; s.grossWeth = 0; s.grossEntry = null;
    s.entryUsdt = null; s.entryWeth = null; s.entryPrice = null; s.entryGas = null; s.entryAt = null; s.entryRaw = null;
    s.position = 'IN_USDT';
  }
  s.paperGasUsd = (s.paperGasUsd || 0) + GAS;
  s.feesPaid = (s.feesPaid || 0) + GAS + t.usdc * FEE;          // running total of fees (for the dashboard)
  s.anchorPrice = price; s.anchorUpdatedAt = new Date();          // new extreme starts at the decision price (as live)
  s.trades.unshift(t);
  if (s.trades.length > MAX_TRADES) s.trades.length = MAX_TRADES;
  logger.line(`📝 [paper] ${side} @ ${px.toFixed(2)} (signal ${price.toFixed(2)})${t.profit != null ? ` → net ${t.profit >= 0 ? '+' : ''}${t.profit.toFixed(3)} / no-fee ${t.profitGross >= 0 ? '+' : ''}${t.profitGross.toFixed(3)}` : ''}${t.lpShare ? ` | LP share +${t.lpShare.toFixed(3)}` : ''}${t.reason ? ' [' + t.reason + ']' : ''}`);
  paperState.save();
  return s;
}

// LP's position valued at the current price (null when LP mode is off / not started yet).
function lpView(s, price) {
  if (!s.lp || !price) return LP_ON ? { on: true, started: false, capital: LP_CAPITAL, sharePct: LP_SHARE * 100 } : null;
  const L = s.lp, value = L.usdc + L.eth * price, hodl = L.startUsdc + L.startEth * price;
  return { on: true, started: true, capital: L.capital, sharePct: LP_SHARE * 100, usdc: L.usdc, eth: L.eth, value,
    pnl: value - L.capital, hodl, vsHodl: value - hodl, shareReceived: L.shareReceived, hwm: L.hwm, trades: L.trades,
    startPrice: L.startPrice, ethPct: value > 0 ? (L.eth * price / value) * 100 : null };
}

module.exports = { execute, lpView, setFeed: (f) => { feed = f; }, FEE, GAS, SLIP, DELAY_MS, LP_ON };
