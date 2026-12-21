/**
 * tradeSim.js — ONE definition of "what happens to an open trade"
 * ================================================================
 * Shared by the backtest and by the history tracker, so the numbers you backtest
 * and the outcomes shown in your history follow exactly the same rules.
 *
 * Exit plans (TP_PLAN):
 *   1  Take everything at TP1.
 *   2  Hold everything to TP2.                                   (default — the original behaviour)
 *   3  Split: close PARTIAL_PCT % at TP1, move the stop to breakeven, run the rest to TP2.
 *   4  Split: as 3, but the rest runs to TP3 (falls back to TP2 when the setup has no TP3).
 *
 * Execution model (candles are MID prices, `half` = half the spread):
 *   - A long exits on the BID, a short on the ASK, so a long stop triggers when mid <= stop + half,
 *     a short stop when mid >= stop - half; targets need the same half-spread the other way.
 *   - Stops fill at the stop (plus slippage), or at the open if price gapped through it.
 *   - If a stop and a target are both touched inside one candle the STOP is assumed to come
 *     first (conservative); a partial at TP1 and a later target never both happen in one candle.
 */
const PLAN_TP1 = 1, PLAN_TP2 = 2, PLAN_SPLIT_TP2 = 3, PLAN_SPLIT_TP3 = 4;
const isNum = v => Number.isFinite(v);

function normalisePlan(plan) {
  const p = Math.round(Number(plan));
  return [1, 2, 3, 4].includes(p) ? p : PLAN_TP2;
}

function finalTarget(plan, { tp1, tp2, tp3 }) {
  if (plan === PLAN_TP1) return isNum(tp1) ? tp1 : tp2;
  if (plan === PLAN_SPLIT_TP3) return isNum(tp3) ? tp3 : (isNum(tp2) ? tp2 : tp1);
  return isNum(tp2) ? tp2 : tp1;                       // plans 2 and 3
}

function openPosition({ buy, entry, stopLoss, tp1, tp2, tp3, plan, partialPct = 50 }) {
  const p = normalisePlan(plan);
  const levels = { tp1, tp2, tp3 };
  const final = finalTarget(p, levels);
  const partial = (p === PLAN_SPLIT_TP2 || p === PLAN_SPLIT_TP3) && isNum(tp1) && isNum(final) && Math.abs(final - tp1) > 1e-9;
  return {
    buy, entry, initialStop: stopLoss, stop: stopLoss,
    tp1, tp2, tp3, plan: p, final, partial,
    pct: Math.min(0.9, Math.max(0.1, partialPct / 100)),
    stage: 0,                       // 0 = full size, stop at the original level; 1 = partial taken, stop at breakeven
    remaining: 1, realizedR: 0,
    riskDist: Math.abs(entry - stopLoss),
    touched: { tp1: false, tp2: false, tp3: false },
    legs: []
  };
}

// Advance a position over one candle. Returns { closed, events[] }.
function stepBar(pos, bar, { half = 0.15, slip = 0.1 } = {}) {
  const o = parseFloat(bar.open), h = parseFloat(bar.high), l = parseFloat(bar.low);
  const buy = pos.buy, dir = buy ? 1 : -1;
  const events = [];
  const finalName = pos.final === pos.tp1 ? 'TP1' : (pos.final === pos.tp3 ? 'TP3' : 'TP2');

  const leg = (exec, fraction, type) => {
    const r = pos.riskDist > 0 ? (((exec - pos.entry) * dir) / pos.riskDist) * fraction : 0;
    pos.realizedR += r;
    pos.remaining = Math.max(0, pos.remaining - fraction);
    const e = { type, price: parseFloat(exec.toFixed(5)), fraction: parseFloat(fraction.toFixed(2)), r: parseFloat(r.toFixed(3)), time: bar.datetime };
    pos.legs.push(e); events.push(e);
  };

  // 1. stop first (conservative)
  const stopHit = buy ? l <= pos.stop + half : h >= pos.stop - half;
  if (stopHit) {
    const exec = buy
      ? ((o - half <= pos.stop) ? o - half - slip : pos.stop - slip)
      : ((o + half >= pos.stop) ? o + half + slip : pos.stop + slip);
    leg(exec, pos.remaining, pos.stage === 1 ? 'BE' : 'SL');
    return { closed: true, events };
  }

  // targets reached this candle (informational: shows how far the move went)
  const reached = px => isNum(px) && (buy ? h >= px + half : l <= px - half);
  for (const k of ['tp1', 'tp2', 'tp3']) if (reached(pos[k])) pos.touched[k] = true;

  // 2. partial at TP1, then breakeven
  if (pos.partial && pos.stage === 0 && reached(pos.tp1)) {
    const exec = buy ? Math.max(pos.tp1, o - half) : Math.min(pos.tp1, o + half);
    leg(exec, pos.pct, 'TP1');
    pos.stage = 1;
    pos.stop = pos.entry;
    return { closed: false, events };
  }

  // 3. final target
  if (reached(pos.final)) {
    const exec = buy ? Math.max(pos.final, o - half) : Math.min(pos.final, o + half);
    leg(exec, pos.remaining, finalName);
    return { closed: true, events };
  }
  return { closed: false, events };
}

// Close whatever is left at `price` (end of data).
function forceClose(pos, price, bar, type = 'END') {
  const dir = pos.buy ? 1 : -1;
  const r = pos.riskDist > 0 ? (((price - pos.entry) * dir) / pos.riskDist) * pos.remaining : 0;
  pos.realizedR += r;
  const e = { type, price: parseFloat(price.toFixed(5)), fraction: parseFloat(pos.remaining.toFixed(2)), r: parseFloat(r.toFixed(3)), time: bar && bar.datetime };
  pos.remaining = 0; pos.legs.push(e);
  return e;
}

module.exports = { openPosition, stepBar, forceClose, finalTarget, normalisePlan, PLAN_TP1, PLAN_TP2, PLAN_SPLIT_TP2, PLAN_SPLIT_TP3 };
