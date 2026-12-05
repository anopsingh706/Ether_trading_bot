// paper/paperState.js — in-memory stand-in for bot/state.js (the paper test bot).
// NEVER touches MongoDB. The only persistence is an optional small JSON file in the
// paper bot's own folder (PAPER_STATE_FILE, '' = memory only), so a restart keeps history.
const fs = require('fs');
const path = require('path');

const FILE = process.env.PAPER_STATE_FILE === undefined ? path.join(__dirname, 'data', 'paper-state.json') : process.env.PAPER_STATE_FILE;
const CAPITAL = Number(process.env.PAPER_CAPITAL || 72);
let S = null;

function fresh() {
  return {
    position: 'IN_USDT', anchorPrice: null, cumulativePnl: 0, roundTrips: 0, wins: 0, losses: 0,
    paperUsdc: CAPITAL, paperWeth: 0, paperGasUsd: 0, startedAt: new Date(), trades: [], ctlLog: [],
    grossUsdc: CAPITAL, grossWeth: 0, grossPnl: 0, gWins: 0, gLosses: 0, feesPaid: 0, feesOn: true,  // no-fee shadow account
    ctlPaused: String(process.env.PAPER_START_PAUSED || 'false').toLowerCase() === 'true',  // fresh account only
  };
}

function save() {
  if (!FILE || !S) return;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(S));
    fs.renameSync(tmp, FILE);                       // atomic: a crash mid-write can't corrupt it
  } catch (e) { console.warn('[paper] could not save state file:', e.message); }
}

module.exports = {
  STATE_KEY: 'paper',
  CAPITAL,
  async loadOrInit() {
    S = fresh();
    if (FILE && fs.existsSync(FILE)) {
      try {
        Object.assign(S, JSON.parse(fs.readFileSync(FILE, 'utf8')));
        for (const t of S.trades) t.at = new Date(t.at);
        console.log(`🔁 [paper] resumed from ${FILE} — ${S.roundTrips} round trips, P/L ${S.cumulativePnl.toFixed(2)}`);
      } catch (e) { console.warn('[paper] state file unreadable — starting fresh:', e.message); }
    }
    S.anchorPrice = null;                            // re-anchor to the first live price (same as the live bot)
    return S;
  },
  async persistAnchor() {},                          // the anchor lives in memory
  async saveAfterTrade() { save(); },
  async acquireLock() { return true; },              // single process → no cross-process lock needed
  async releaseLock() {},
  save,
  get: () => S,
  reset() { const keepLog = S ? S.ctlLog : []; S = Object.assign(S || {}, fresh(), { ctlLog: keepLog }); save(); return S; },
};
