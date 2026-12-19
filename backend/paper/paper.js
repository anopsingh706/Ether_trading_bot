// paper/paper.js — paper-bot-only dashboard add-on: the "Fees" switch.
// Fees are always tracked; the switch only chooses whether profit is shown WITH fees
// deducted (real result) or WITHOUT. Trading decisions don't change (they use raw prices).
(() => {
  const $ = (id) => document.getElementById(id);
  let on = null, csrf = null;

  const usd = (n) => (n < 0 ? '−' : '') + '$' + Math.abs(n).toFixed(2);
  const sgn = (n) => (n >= 0 ? '+' : '−') + '$' + Math.abs(n).toFixed(2);
  function showLp(lp) {
    const tot = $('lpTotal'), sub = $('lpSub');
    if (!tot || !lp) return;
    if (!lp.started) { tot.textContent = usd(lp.capital); sub.textContent = `joins at the first trade · 50/50 ETH + USDC · ${lp.sharePct}% profit share`; return; }
    tot.textContent = usd(lp.value);
    sub.textContent = `${lp.usdc.toFixed(2)} USDC · ${lp.eth.toFixed(5)} ETH (${lp.ethPct.toFixed(0)}% ETH) · ` +
      `P/L ${sgn(lp.pnl)} vs $${lp.capital} start · vs just holding ${sgn(lp.vsHodl)} · ` +
      `${lp.sharePct}% profit share received ${usd(lp.shareReceived)} (above high-water mark ${usd(lp.hwm)}) · ${lp.trades} fills`;
  }

  function show(st) {
    if (!st || !st.fees) return;
    showLp(st.lp);
    on = st.fees.on; csrf = st.me && st.me.csrf;
    const b = $('bFee');
    if (!b) return;
    b.textContent = on ? '💲 Fees: ON (deducted)' : '💲 Fees: OFF (not deducted)';
    b.classList.toggle('primary', on);
    $('feeInfo').textContent = `Fees per swap: ${st.fees.poolPct}% pool fee + $${st.fees.gasUsd} gas · fills ${st.fees.fillDelayS}s after the signal · total fees so far $${st.fees.paid.toFixed(2)}. ` +
      (on ? 'Profit shown AFTER fees (the real result).' : 'Profit shown WITHOUT fees — not what real trading would earn.');
  }

  async function poll() {
    try { const r = await fetch('/api/status', { credentials: 'same-origin' }); if (r.ok) show(await r.json()); } catch { /* app.js reports connection problems */ }
  }

  document.addEventListener('DOMContentLoaded', () => {
    const b = $('bFee');
    if (b) b.addEventListener('click', async () => {
      if (on == null || !csrf) return;
      b.disabled = true;
      try {
        await fetch('/api/control', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CSRF': csrf }, body: JSON.stringify({ action: 'fees', on: !on }) });
      } finally { b.disabled = false; await poll(); }
    });
    poll();
    setInterval(poll, 5000);
  });
})();
