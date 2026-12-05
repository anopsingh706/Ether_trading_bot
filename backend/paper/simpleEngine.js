// paper/simpleEngine.js — the "simple" paper strategy (PAPER_ENGINE=simple). Raw price ticks,
// NO filters (no RSI / trend / volume / regime / circuit breaker):
//   BUY   when price ≥ lowest price since the last sell + BUY $   (dashboard "Buy when price rises")
//   SELL  when price ≤ highest price since the buy   − SELL $  (dashboard "Sell when price falls")
//   STOP  when price ≤ buy fill price − PAPER_STOP_USD (default $0.50) → sell immediately
// Same interface the paper bot uses for the real StrategyEngine.
const paperState = require('./paperState');
const paperExecution = require('./paperExecution');

const STOP = Number(process.env.PAPER_STOP_USD || 0.5);

class SimpleEngine {
  constructor(feed) {
    this.feed = feed;
    this.state = null;
    this.busy = false;                 // true while a paper swap is "in flight" (ticks ignored, as live)
    this.halted = false;
    this.lastError = null;
    this.lastTrend = { ready: true, ma: null, up: true };
    this.isPaused = () => false;
    this._triggers = { mode: 'manual', entryUsd: 1, exitUsd: 1 };
    this.stopUsd = STOP;
  }

  get triggers() { return this._triggers; }
  set triggers(t) { this._triggers = { mode: 'manual', entryUsd: t.entryUsd, exitUsd: t.exitUsd }; }  // fixed $ only
  _entryDelta() { return this._triggers.entryUsd; }
  _exitDelta() { return this._triggers.exitUsd; }

  async init() {
    this.state = await paperState.loadOrInit();
    console.log(`🤖 [simple] ready | buy +$${this._entryDelta()} off the low | sell −$${this._exitDelta()} off the peak | stop −$${STOP} below the buy | position=${this.state.position}`);
  }

  async onTick({ price }) {
    if (!this.state || this.busy || this.halted) return;
    if (this.feed.isStale()) return;
    const s = this.state;

    if (s.position === 'IN_USDT') {
      if (s.anchorPrice == null || price < s.anchorPrice) { s.anchorPrice = price; return; }     // new low
      if (price >= s.anchorPrice + this._entryDelta() && !this.isPaused()) await this._act('BUY', price);
      return;
    }

    // holding
    if (s.anchorPrice == null || price > s.anchorPrice) s.anchorPrice = price;                  // new peak
    if (s.entryRaw != null && price <= s.entryRaw - STOP) return this._act('SELL', price, 'stop');
    if (price <= s.anchorPrice - this._exitDelta()) return this._act('SELL', price, 'trail');
  }

  async manualSell(price) {
    if (!this.state || this.state.position !== 'IN_WETH') return false;
    await this._act('SELL', price || this.state.anchorPrice, 'manual-sell');
    return this.state.position !== 'IN_WETH';
  }

  async _act(side, price, reason = null) {
    this.busy = true;
    try {
      this.state = await paperExecution.execute(side, this.state, price, reason);
    } catch (e) {
      this.lastError = { at: new Date(), side, msg: (e.message || String(e)).slice(0, 200) };
    } finally {
      this.busy = false;
    }
  }
}

module.exports = SimpleEngine;
