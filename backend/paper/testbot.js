// paper/testbot.js — PAPER test bot: the real StrategyEngine + paper fills + the same dashboard,
// in ONE light process, fully isolated from the live bot (npm run paper).
// ─────────────────────────────────────────────────────────────────────────────
// Isolation (enforced, not just configured):
//   • reads ONLY its own env file (PAPER_ENV, default paper/.env.paper); dotenv is then disabled
//     so bot/config.js can't pull the live backend/.env in;
//   • PRIVATE_KEY / DB_URL / BOT_DB_URL / MONGODB_URI are blanked, and loading mongoose, the DB,
//     the wallet/dex, the RPC client or the on-chain feed THROWS — no DB, no wallet, no RPC;
//   • prices + candles come from Binance public streams (no blockchain RPC quota used);
//   • its own port, its own session cookie name and its own signing secret: a login here can't
//     be replayed on the live dashboard. Same admin username/password hash as live.
// ─────────────────────────────────────────────────────────────────────────────
const path = require('path');
const Module = require('module');
const dotenv = require('dotenv');

// 1) own env only
const ENV_FILE = process.env.PAPER_ENV || path.join(__dirname, '.env.paper');
const loaded = dotenv.config({ path: ENV_FILE, override: true });
if (loaded.error) { console.error(`[paper] cannot read ${ENV_FILE}: ${loaded.error.message}`); process.exit(1); }
dotenv.config = () => ({ parsed: {} });                 // config.js's own dotenv call becomes a no-op
for (const k of ['PRIVATE_KEY', 'DB_URL', 'BOT_DB_URL', 'MONGODB_URI']) process.env[k] = '';
process.env.BOT_PRICE_SOURCE = 'binance';
process.env.BOT_SIM = 'true';                            // banner/logs say SIM

// 2) hard block: anything that could reach the DB, the wallet or the chain
const BOT = path.join(__dirname, '..', 'bot');
const BLOCKED = ['db.js', 'dex.js', 'rpc.js', 'uniswapFeed.js', 'simExecution.js', 'control.js', 'state.js', 'execution.js'].map((f) => path.join(BOT, f));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'mongoose') throw new Error('[paper] isolation: mongoose must not load in the paper bot');
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* let the original report it */ }
  if (resolved && (BLOCKED.includes(resolved) || resolved.startsWith(path.join(BOT, 'models') + path.sep))) {
    if (resolved === path.join(BOT, 'state.js')) return require('./paperState');
    if (resolved === path.join(BOT, 'execution.js')) return require('./paperExecution');
    throw new Error(`[paper] isolation: ${path.basename(resolved)} must not load in the paper bot`);
  }
  return origLoad.apply(this, arguments);
};

// 3) the bot pieces (engine is the REAL one)
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const pkg = require('../package.json');
const cfg = require('../bot/config');
const logger = require('../bot/logger');
const circuitBreaker = require('../bot/circuitBreaker');
const PriceFeed = require('../bot/priceFeed');
const VolumeFeed = require('../bot/volumeFeed');
const paperState = require('./paperState');
const paperExec = require('./paperExecution');
const { verifyPassword } = require('../dashboard/passwords');

const PORT = Number(process.env.PAPER_PORT || 8081);
const HOST = process.env.PAPER_HOST || '127.0.0.1';
const SECRET = (process.env.PAPER_SECRET || '').trim();
const COOKIE = process.env.PAPER_COOKIE || 'eps';      // live uses 'eds' — never the same
const SECURE_COOKIE = String(process.env.PAPER_COOKIE_SECURE || 'true').toLowerCase() !== 'false';
const SESSION_H = 12;
const LABEL = process.env.PAPER_LABEL || 'TESTING';
const ENGINE = (process.env.PAPER_ENGINE || 'strategy').trim().toLowerCase();   // 'strategy' (real engine) | 'simple'
const SIMPLE = ENGINE === 'simple';
const USERS = [
  { role: 'admin',  name: (process.env.DASH_ADMIN_USER || '').trim(),  hash: (process.env.DASH_ADMIN_HASH || '').trim() },
  { role: 'viewer', name: (process.env.DASH_VIEWER_USER || '').trim(), hash: (process.env.DASH_VIEWER_HASH || '').trim() },
].filter((u) => u.name && u.hash);
if (SECRET.length < 32) { console.error('[paper] PAPER_SECRET missing/short (≥32 chars, must differ from the live DASH_SECRET)'); process.exit(1); }
if (SECRET === (process.env.DASH_SECRET || '').trim()) { console.error('[paper] PAPER_SECRET must differ from the live DASH_SECRET'); process.exit(1); }
if (!USERS.length) { console.error('[paper] no dashboard users — copy DASH_ADMIN_USER / DASH_ADMIN_HASH from the live .env'); process.exit(1); }

// ── engine + feeds ────────────────────────────────────────────────────────────
const feed = new PriceFeed();
const volume = !SIMPLE && (cfg.VOLUME_FILTER || cfg.ATR_FILTER || cfg.RSI_FILTER || cfg.ATR_ENTRY_MULT > 0) ? new VolumeFeed() : null;
const engine = SIMPLE ? new (require('./simpleEngine'))(feed) : new (require('../bot/strategyEngine'))(feed, volume);
paperExec.setFeed(feed);
let S = null;

const triggersFrom = (s) => ({
  mode: SIMPLE ? 'manual' : s.ctlTriggerMode === 'atr' || s.ctlTriggerMode === 'manual' ? s.ctlTriggerMode : cfg.TRIGGER_MODE,
  entryUsd: s.ctlEntryUsd != null ? s.ctlEntryUsd : cfg.TRIGGER_ENTRY_USD,
  exitUsd: s.ctlExitUsd != null ? s.ctlExitUsd : cfg.TRIGGER_EXIT_USD,
});
const safe = (f) => { try { const v = f(); return isFinite(v) ? v : null; } catch { return null; } };
const fmt = (n) => (n == null ? '—' : Number(n).toFixed(2));

function statusLine() {
  if (SIMPLE) {
    const s = S, holding = s.position === 'IN_WETH';
    const unreal = holding && feed.lastPrice ? (s.feesOn ? feed.lastPrice * s.entryWeth - s.entryUsdt : feed.lastPrice * s.grossWeth - s.grossEntry) : null;
    const next = holding
      ? `SELL≤${fmt(Math.max(s.anchorPrice - engine._exitDelta(), s.entryRaw != null ? s.entryRaw - engine.stopUsd : -Infinity))} (trail ${fmt(s.anchorPrice - engine._exitDelta())} / stop ${fmt(s.entryRaw - engine.stopUsd)})`
      : `BUY≥${fmt(s.anchorPrice + engine._entryDelta())}`;
    const pnl = s.feesOn ? s.cumulativePnl : s.grossPnl;
    const lp = paperExec.lpView(s, feed.lastPrice);
    const lpTxt = lp && lp.started ? ` | LP $${fmt(lp.value)} (share +${fmt(lp.shareReceived)})` : '';
    return `${holding ? '⏳ HOLDING' : '⏳ WAITING'} | last ${fmt(feed.lastPrice)} | ${holding ? 'peak' : 'low'} ${fmt(s.anchorPrice)} | next ${next} | ${holding ? 'unreal ' + (unreal >= 0 ? '+' : '') + fmt(unreal) : 'flat'} | RT ${s.roundTrips} | PnL ${pnl >= 0 ? '+' : ''}${fmt(pnl)} (fees ${s.feesOn ? 'ON' : 'OFF'})${lpTxt}${s.ctlPaused ? ' ⏸PAUSED' : ''} | ${LABEL}`;
  }
  const s = S, tr = engine.lastTrend || {};
  const holding = s.position === 'IN_WETH';
  const eD = s.anchorPrice != null ? safe(() => engine._entryDelta(s.anchorPrice)) : null;
  const xD = s.anchorPrice != null ? safe(() => engine._exitDelta(s.anchorPrice)) : null;
  const next = holding ? `SELL≤${fmt(s.anchorPrice - xD)}` : `BUY≥${fmt(s.anchorPrice + eD)}`;
  const unreal = holding && feed.lastPrice ? feed.lastPrice * s.entryWeth - s.entryUsdt : null;
  return `${holding ? '⏳ HOLDING' : '⏳ WAITING'} | last ${fmt(feed.lastPrice)} | ${holding ? 'peak' : 'bot'} ${fmt(s.anchorPrice)} | trend ${!tr.ready ? 'warming' : tr.up ? 'up' : 'down'}${tr.ma ? ' MA' + fmt(tr.ma) : ''} | next ${next}` +
    `${holding && cfg.EXIT_MODE === 'swing' ? ` stop≤${fmt(s.entryPrice * (1 - cfg.SWING_STOP_PCT / 100))}` : ''} | ${holding ? 'unreal ' + (unreal >= 0 ? '+' : '') + fmt(unreal) : 'flat'} | RT ${s.roundTrips} W${s.wins}/L${s.losses} | PnL ${s.cumulativePnl >= 0 ? '+' : ''}${fmt(s.cumulativePnl)}${S.ctlPaused ? ' ⏸PAUSED' : ''} | ${LABEL}`;
}

// ── dashboard (same pages as live, served from memory) ───────────────────────
const PUB = path.join(__dirname, '..', 'dashboard', 'public');
const page = (n) => {
  let t = fs.readFileSync(path.join(PUB, n), 'utf8');
  if (n === 'index.html' || n === 'login.html') {
    t = t.replace(/<title>Eather bot/, `<title>Eather ${LABEL}`)
         .replace('Eather bot <span id="chain"', `Eather bot <span class="tag paper-tag">${LABEL} — no real money</span> <span id="chain"`)
         .replace('<h1>Eather bot</h1>', `<h1>Eather bot — ${LABEL}</h1>`)
         .replace('Sign in to view the live trading bot.', `${LABEL} bot — no real money, separate from the live bot.`);
  }
  if (n === 'app.js') {   // test wallet has no gas balance: show USDC / WETH only
    t = t.replace("· gas ${w.native.toFixed(5)} ETH${w.native < 0.0002 ? ' ⚠ low' : ''}`", "${w.native != null ? `· gas ${w.native.toFixed(5)} ETH` : '· " + LABEL.toLowerCase() + "'}`");
  }
  if (n === 'index.html') {
    if (paperExec.LP_ON) {   // LP (liquidity provider) card, after the circuit-breaker card
      t = t.replace(/(<div class="card"><div class="label">Circuit breaker<\/div>[^\n]*<\/div><\/div>)/,
        '$1\n    <div class="card"><div class="label">LP (liquidity provider)</div><div id="lpTotal" class="big">…</div><div id="lpSub" class="muted"></div></div>');
    }
    t = t.replace('<button id="bSell"', '<button id="bFee" class="btn">💲 Fees: …</button>\n      <button id="bSell"')
         .replace('<script src="/app.js" defer></script>', '<script src="/app.js" defer></script>\n<script src="/paper.js" defer></script>')
         .replace('<p id="ctlMsg" class="msg"></p>', '<p id="feeInfo" class="muted small"></p>\n    <p id="ctlMsg" class="msg"></p>');
    if (SIMPLE) {
      const stop = Number(process.env.PAPER_STOP_USD || 0.5);
      t = t.replace(/No trades yet — [^<]*/, `No trades yet — simple strategy: buy when the price rises the buy $ off the low, sell when it falls the sell $ off the peak${stop < 100000 ? `, or $${stop.toFixed(2)} below the buy` : ' (no stop-loss)'}.`);
    }
  }
  if (n === 'app.css') t += '\n.paper-tag { background: #b45309; color: #fff; }\n';
  return t;
};
const FILES = { 'index.html': page('index.html'), 'login.html': page('login.html'), 'app.js': page('app.js'), 'app.css': page('app.css'),
  'paper.js': fs.readFileSync(path.join(__dirname, 'paper.js'), 'utf8') };

const b64u = (b) => Buffer.from(b).toString('base64url');
const sign = (d) => crypto.createHmac('sha256', SECRET).update(d).digest('base64url');
const makeSession = (u) => { const body = b64u(JSON.stringify({ u: u.name, r: u.role, exp: Date.now() + SESSION_H * 3600000, c: crypto.randomBytes(18).toString('base64url') })); return `${body}.${sign(body)}`; };
function readSession(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || '');
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return null;
  const good = sign(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const s = JSON.parse(Buffer.from(body, 'base64url').toString()); return Date.now() > s.exp || !USERS.some((u) => u.name === s.u && u.role === s.r) ? null : s; } catch { return null; }
}
const cookie = (v, age) => `${COOKIE}=${v}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${age}${SECURE_COOKIE ? '; Secure' : ''}`;
const fails = new Map();
const clientIp = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const limited = (ip) => { const f = fails.get(ip); if (!f) return false; if (Date.now() - f.first > 900000) { fails.delete(ip); return false; } return f.n >= 5; };
const recordFail = (ip) => { const f = fails.get(ip); if (!f || Date.now() - f.first > 900000) fails.set(ip, { n: 1, first: Date.now() }); else f.n++; };
const SEC = { 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' };
const send = (res, code, body, type = 'text/html; charset=utf-8', extra = {}) => { res.writeHead(code, { ...SEC, 'Content-Type': type, ...extra }); res.end(body); };
const json = (res, code, o) => send(res, code, JSON.stringify(o), 'application/json; charset=utf-8');
const readBody = (req, max = 4096) => new Promise((ok, bad) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > max) { bad(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(d)); req.on('error', bad); });
const sameOrigin = (req) => { const site = req.headers['sec-fetch-site']; if (site) return site === 'same-origin' || site === 'none'; const o = req.headers.origin; return !o || o === `https://${req.headers.host}` || o === `http://${req.headers.host}`; };

function status() {
  const s = S, price = feed.lastPrice || null;
  const midnight = new Date(); midnight.setUTCHours(0, 0, 0, 0);
  const F = s.feesOn !== false;
  const P = (o) => (F ? o.profit : o.profitGross);
  const today = s.trades.filter((o) => o.side === 'SELL' && new Date(o.at) >= midnight);
  const T = triggersFrom(s);
  return {
    now: new Date(), chain: `${cfg.CHAIN_NAME} · ${LABEL}`, dex: paperExec.LP_ON ? 'LP (liquidity provider) · market price · 0 fee' : `Binance-priced (${LABEL.toLowerCase()})`, mode: 'sim', explorer: cfg.SCAN_TX_URL, wallet: null,
    bot: { alive: true, halted: !!engine.halted, stopped: false, lastSeenS: 0, version: `${pkg.version}-${LABEL.toLowerCase().replace(/\s+/g, '-')}`, exitMode: cfg.EXIT_MODE, stale: feed.isStale(), line: statusLine(), lastError: engine.lastError || null },
    price,
    position: s.position, entryPrice: s.entryPrice, entryWeth: s.entryWeth, entryUsdt: s.entryUsdt, entryAt: s.entryAt,
    unrealized: s.position === 'IN_WETH' && price ? (F ? price * s.entryWeth - s.entryUsdt : price * s.grossWeth - s.grossEntry) : null,
    pnl: { all: (F ? s.cumulativePnl : s.grossPnl) || 0, today: today.reduce((a, o) => a + (P(o) || 0), 0), todayTrades: today.length,
      wins: (F ? s.wins : s.gWins) || 0, losses: (F ? s.losses : s.gLosses) || 0, roundTrips: s.roundTrips || 0 },
    fees: { on: F, paid: s.feesPaid || 0, poolPct: paperExec.FEE * 100, gasUsd: paperExec.GAS, fillDelayS: paperExec.DELAY_MS / 1000 },
    lp: paperExec.lpView(s, price),
    breaker: { enabled: SIMPLE ? false : cfg.CB_ENABLED, tripped: !!s.cbTripped, reason: s.cbReason, detail: s.cbDetail, at: s.cbTrippedAt, text: circuitBreaker.status(s),
      limits: { consec: cfg.CB_MAX_CONSEC_LOSSES, daily: cfg.CB_MAX_DAILY_LOSS_USD, drawdown: cfg.CB_MAX_DRAWDOWN_USD } },
    control: { paused: !!s.ctlPaused, sellPending: false, cbResetPending: false, unhaltPending: false },
    triggers: { ...T, inForce: { entry: s.anchorPrice != null ? safe(() => engine._entryDelta(s.anchorPrice)) : null, exit: s.anchorPrice != null ? safe(() => engine._exitDelta(s.anchorPrice)) : null }, min: cfg.TRIGGER_MIN_USD, max: cfg.TRIGGER_MAX_USD },
    log: (s.ctlLog || []).slice(-20).reverse(),
    trades: s.trades.slice(0, 40).map((o) => (F ? o : { ...o, usdc: o.usdcGross, weth: o.wethGross, profit: o.profitGross, pct: o.pctGross })),
    wallet_balance: F ? { usdc: s.paperUsdc, weth: s.paperWeth, native: null, total: s.paperUsdc + s.paperWeth * (price || 0) }
                      : { usdc: s.grossUsdc, weth: s.grossWeth, native: null, total: s.grossUsdc + s.grossWeth * (price || 0) },
  };
}

async function command(user, action, body) {
  const s = S;
  if (action === 'pause') s.ctlPaused = true;
  else if (action === 'resume') s.ctlPaused = false;
  else if (action === 'sell') {
    if (body.confirm !== 'SELL') return 'type SELL to confirm';
    if (s.position === 'IN_WETH') await engine.manualSell(feed.lastPrice);
    s.ctlPaused = true;
  } else if (action === 'cbreset') circuitBreaker.reset(s);
  else if (action === 'unhalt') engine.halted = false;
  else if (action === 'fees') { s.feesOn = !!body.on; action = `fees → ${s.feesOn ? 'ON (deducted)' : 'OFF (not deducted)'}`; }
  else if (action === 'triggers') {
    const mode = body.mode === 'atr' ? 'atr' : body.mode === 'manual' ? 'manual' : null;
    const val = (v) => { const n = Math.round(Number(v) * 100) / 100; return isFinite(n) && n >= cfg.TRIGGER_MIN_USD && n <= cfg.TRIGGER_MAX_USD ? n : null; };
    const e = val(body.entryUsd), x = val(body.exitUsd);
    if (!mode) return 'mode must be manual or atr';
    if (SIMPLE && mode === 'atr') return 'the simple strategy uses fixed $ triggers — choose Manual $';
    if (mode === 'manual' && (e == null || x == null)) return `trigger must be between $${cfg.TRIGGER_MIN_USD} and $${cfg.TRIGGER_MAX_USD}`;
    s.ctlTriggerMode = mode; if (mode === 'manual') { s.ctlEntryUsd = e; s.ctlExitUsd = x; }
    engine.triggers = triggersFrom(s);
    action = mode === 'atr' ? 'trigger → AUTO (ATR)' : `trigger → buy +$${e.toFixed(2)} / sell −$${x.toFixed(2)}`;
  } else return 'unknown action';
  s.ctlLog = (s.ctlLog || []).concat([{ at: new Date(), by: user.u, action }]).slice(-50);
  paperState.save();
  console.log(`[paper-dash] ${user.u} → ${action}`);
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const sess = readSession(req);
    if (req.method === 'GET' && url.pathname === '/app.js') return send(res, 200, FILES['app.js'], 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/paper.js') return send(res, 200, FILES['paper.js'], 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/app.css') return send(res, 200, FILES['app.css'], 'text/css; charset=utf-8');
    if (req.method === 'POST' && url.pathname === '/login') {
      const ip = clientIp(req);
      if (!sameOrigin(req)) return send(res, 403, 'bad origin', 'text/plain');
      if (limited(ip)) return send(res, 429, FILES['login.html'].replace('<!--MSG-->', '<p class="err">Too many attempts — wait 15 minutes.</p>'));
      const f = new URLSearchParams(await readBody(req));
      const user = USERS.find((u) => u.name === (f.get('user') || ''));
      const ok = await verifyPassword(f.get('pass') || '', user ? user.hash : null);
      if (!user || !ok) { recordFail(ip); return send(res, 401, FILES['login.html'].replace('<!--MSG-->', '<p class="err">Wrong username or password.</p>')); }
      fails.delete(ip);
      return send(res, 303, '', 'text/plain', { 'Set-Cookie': cookie(makeSession(user), SESSION_H * 3600), Location: '/' });
    }
    if (req.method === 'POST' && url.pathname === '/logout') {
      if (!sameOrigin(req)) return send(res, 403, 'bad origin', 'text/plain');
      return send(res, 303, '', 'text/plain', { 'Set-Cookie': cookie('', 0), Location: '/' });
    }
    if (!sess) return url.pathname.startsWith('/api/') ? json(res, 401, { error: 'login required' }) : send(res, 200, FILES['login.html']);
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, FILES['index.html']);
    if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, { ...status(), me: { user: sess.u, role: sess.r, csrf: sess.c } });
    if (req.method === 'POST' && url.pathname === '/api/control') {
      if (sess.r !== 'admin') return json(res, 403, { error: 'viewers cannot control the bot' });
      if (!sameOrigin(req) || req.headers['x-csrf'] !== sess.c) return json(res, 403, { error: 'bad request origin' });
      let body = {}; try { body = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'bad json' }); }
      const err = await command(sess, String(body.action || ''), body);
      return err ? json(res, 400, { error: err }) : json(res, 200, { ok: true });
    }
    return send(res, 404, 'not found', 'text/plain');
  } catch (e) { console.error('[paper-dash] error:', e.message); return json(res, 500, { error: 'server error' }); }
});

// ── start ─────────────────────────────────────────────────────────────────────
(async () => {
  console.log('────────────────────────────────────────────────────────────');
  console.log(`🧪 Eather PAPER test bot — v${pkg.version}-paper (env ${ENV_FILE})`);
  console.log(`   money     : PAPER $${paperState.CAPITAL} — no wallet, no database, no blockchain RPC`);
  if (SIMPLE) console.log(`   strategy  : SIMPLE — raw ticks, no filters | buy +$ off the low, sell −$ off the peak (dashboard trigger) | stop −$${Number(process.env.PAPER_STOP_USD || 0.5)} below the buy`);
  else console.log(`   strategy  : exit ${cfg.EXIT_MODE} | trigger ${cfg.TRIGGER_MODE === 'atr' ? `ATR ×${cfg.ATR_ENTRY_MULT}/×${cfg.ATR_EXIT_MULT}` : `$${cfg.TRIGGER_ENTRY_USD}/$${cfg.TRIGGER_EXIT_USD}`} | chase ${cfg.MAX_CHASE_ATR || 'off'} | stop ${cfg.EXIT_MODE === 'swing' ? cfg.SWING_STOP_PCT + '%' : '—'} | RSI ${cfg.RSI_FILTER ? '≤' + cfg.RSI_MAX_ENTRY : 'off'} | trend ${cfg.TREND_FILTER ? 'on' : 'off'} | volume ${cfg.VOLUME_FILTER ? 'on' : 'off'} | breaker ${cfg.CB_ENABLED ? 'on' : 'off'}`);
  console.log(`   fills     : market price ${paperExec.DELAY_MS / 1000}s after the signal | fees ${paperExec.FEE * 100}% pool + $${paperExec.GAS} gas per swap (dashboard switch: show with/without)`);
  console.log(`   prices    : Binance ${cfg.WS_SYMBOL} (pool price not used — zero RPC)`);
  console.log('────────────────────────────────────────────────────────────');
  await engine.init();
  S = engine.state;
  engine.isPaused = () => !!S.ctlPaused;
  engine.triggers = triggersFrom(S);
  feed.on('tick', (t) => {
    engine.onTick(t).catch((e) => console.error('🔥 onTick:', e.message || e));
    if (engine.state !== S) S = engine.state;
  });
  feed.start();
  if (volume) volume.start();
  setInterval(() => { if (S) console.log(statusLine()); }, 60000);
  setInterval(() => paperState.save(), 60000);
  server.listen(PORT, HOST, () => console.log(`📊 paper dashboard on http://${HOST}:${PORT} (cookie "${COOKIE}") — users: ${USERS.map((u) => `${u.name}(${u.role})`).join(', ')}`));
})().catch((e) => { console.error('💥 paper bot failed to start:', e.message); process.exit(1); });

process.on('SIGINT', () => { paperState.save(); process.exit(0); });
process.on('SIGTERM', () => { paperState.save(); process.exit(0); });
