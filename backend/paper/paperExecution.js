// paper/paperExecution.js — stand-in for bot/execution.js: PAPER fills, no wallet, no chain.
// Same bookkeeping as execution.js finalize() (entry fields, net P/L incl. both gas legs,
// round trips, wins/losses, circuit breaker), so the engine behaves exactly as live.
// Fill model (matches the backtests): the price PAPER_FILL_DELAY_MS after the signal,
// worse by the pool fee + measured slippage, plus a fixed gas cost per swap.
const cfg = require('../bot/config');
const circuitBreaker = require('../bot/circuitBreaker');
const logger = require('../bot/logger');
const paperState = require('./paperState');

const DELAY_MS = Number(process.env.PAPER_FILL_DELAY_MS || 4000);
const COST = Number(process.env.PAPER_POOL_FEE_PCT || 0.01) / 100 + Number(process.env.PAPER_SLIPPAGE_PCT || 0.017) / 100;
const GAS = Number(process.env.PAPER_GAS_USD || 0.003);
const MAX_TRADES = 300;
let feed = null;

async function execute(side, s, price, reason) {
  await new Promise((r) => setTimeout(r, DELAY_MS));         // like waiting for the swap to land
  const px = (feed && feed.lastPrice) || price;
  let amount, quantity, profit = null, pct = null;

  if (side === 'BUY') {
    if (!(s.paperUsdc > 1)) throw new Error('paper: no USDC to buy with');
    amount = s.paperUsdc;
    quantity = amount / (px * (1 + COST));
    s.paperUsdc = 0; s.paperWeth = quantity;
    s.entryUsdt = amount; s.entryWeth = quantity; s.entryPrice = amount / quantity; s.entryGas = GAS; s.entryAt = new Date();
    s.position = 'IN_WETH';
  } else {
    if (!(s.paperWeth > 0)) throw new Error('paper: no WETH to sell');
    quantity = s.paperWeth;
    amount = quantity * px * (1 - COST);
    if (s.entryUsdt != null) {
      profit = amount - s.entryUsdt - ((s.entryGas || 0) + GAS);   // NET of both gas legs, like live
      pct = s.entryUsdt > 0 ? (profit / s.entryUsdt) * 100 : null;
      s.cumulativePnl = (s.cumulativePnl || 0) + profit;
      s.roundTrips = (s.roundTrips || 0) + 1;
      if (profit >= 0) s.wins = (s.wins || 0) + 1; else s.losses = (s.losses || 0) + 1;
      circuitBreaker.onTradeClosed(s, profit);
    }
    s.paperUsdc = amount; s.paperWeth = 0;
    s.entryUsdt = null; s.entryWeth = null; s.entryPrice = null; s.entryGas = null; s.entryAt = null;
    s.position = 'IN_USDT';
  }
  s.paperGasUsd = (s.paperGasUsd || 0) + GAS;
  s.anchorPrice = price; s.anchorUpdatedAt = new Date();          // new extreme starts at the decision price (as live)
  s.trades.unshift({ at: new Date(), side, price: amount / quantity, usdc: amount, weth: quantity, profit, pct, reason: side === 'SELL' ? (reason || 'profit-take') : null, gas: GAS, tx: null });
  if (s.trades.length > MAX_TRADES) s.trades.length = MAX_TRADES;
  logger.line(`📝 [paper] ${side} ${quantity.toFixed(6)} WETH @ ${(amount / quantity).toFixed(2)} (signal ${price.toFixed(2)})${profit != null ? ` → P/L ${profit >= 0 ? '+' : ''}${profit.toFixed(3)}` : ''}`);
  paperState.save();
  return s;
}

module.exports = { execute, setFeed: (f) => { feed = f; } };
