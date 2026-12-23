/**
 * outcomeTracker.js — "did price actually reach my entry? what happened to the trade?"
 * ====================================================================================
 * Replays the candles that closed AFTER a logged setup and works out what happened to
 * it, using the shared trade simulation (tradeSim.js) — the same rules as the backtest,
 * including TP1 / TP2 / TP3, the exit plan you chose, partial closes and breakeven.
 *
 *   pending   limit order still waiting for price (and still valid)
 *   open      filled, trade running   (stage 'breakeven' once TP1 has been banked in a split plan)
 *   tp        closed at its final target (exitType says which: TP1, TP2 or TP3)
 *   be        TP1 was banked, then the rest was stopped at breakeven
 *   sl        closed at the stop
 *   expired   a limit order's lifetime ran out without a fill   <- "price didn't reach"
 *   cancelled price ran to TP1 without ever filling the entry    <- "price didn't reach"
 *   unknown   the setup is older than the candles we hold (can't tell)
 *
 * Pure functions — no I/O — so the server decides where candles come from.
 */
const { parseCandleTime, timeframeMinutes } = require('./timeUtils');
const tradeSim = require('./tradeSim');

const FINAL = new Set(['tp', 'sl', 'be', 'expired', 'cancelled', 'unknown']);
const isFinal = status => FINAL.has(status);

/**
 * @param {object} entry              a signal-log entry
 * @param {Array}  closedNewestFirst  CLOSED candles, newest first
 * @param {object} opts               { spread }  (price units, default 0.0001 = 1 pip)
 * @returns {object|null} outcome patch, or null when nothing can be said yet
 */
function evaluate(entry, closedNewestFirst, { spread = 0.0001, slippage = 0 } = {}) {
  if (!entry || isFinal(entry.outcome?.status)) return null;
  const buy = entry.signal === 'BUY';
  const entryPx = Number(entry.entry), sl = Number(entry.stopLoss);
  const tp2 = Number(entry.tp2 ?? entry.takeProfit);
  const tp1 = Number(entry.tp1 ?? entry.takeProfit);
  const tp3 = entry.tp3 === null || entry.tp3 === undefined ? null : Number(entry.tp3);
  const signalAtMs = Date.parse(entry.signalAt);
  if (![entryPx, sl, tp1, tp2, signalAtMs].every(Number.isFinite)) return null;
  if (!Array.isArray(closedNewestFirst) || !closedNewestFirst.length) return null;

  const tfMs = (timeframeMinutes(entry.timeframe) || 15) * 60000;
  const chrono = [...closedNewestFirst].reverse();
  const bars = chrono.filter(c => parseCandleTime(c.datetime).getTime() >= signalAtMs);

  // We hold a rolling window of candles; a setup older than the window can't be judged.
  const oldestStart = parseCandleTime(chrono[0].datetime).getTime();
  if (oldestStart > signalAtMs + tfMs) return { status: 'unknown', note: 'Older than the candle history held by the server' };
  if (!bars.length) return null; // the first candle after the signal hasn't closed yet

  const half = spread / 2;
  const expiresMs = Date.parse(entry.entryExpiresAt);
  const market = entry.entryType !== 'limit';
  const plan = tradeSim.normalisePlan(entry.tpPlan);

  let status = market ? 'open' : 'pending';
  let fillPrice = market ? entryPx : null;
  let filledAt = market ? entry.signalAt : null;
  let pos = market ? tradeSim.openPosition({ buy, entry: entryPx, stopLoss: sl, tp1, tp2, tp3, plan, partialPct: entry.partialPct ?? 50 }) : null;
  let closedAt = null, note = null, exitType = null;

  const finish = (bar, patch) => { closedAt = bar.datetime; Object.assign(patchOut, patch); };
  const patchOut = {};

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const o = parseFloat(b.open), h = parseFloat(b.high), l = parseFloat(b.low);
    const startMs = parseCandleTime(b.datetime).getTime();
    let justFilled = false;

    if (status === 'pending') {
      if (Number.isFinite(expiresMs) && startMs >= expiresMs) {
        status = 'expired'; closedAt = b.datetime;
        note = 'Price never reached the entry before the order expired';
        break;
      }
      // A gap beyond the scalp FVG far edge means the limit was invalid
      // before price could trade through the entry. A normal wick/close after
      // touching the limit is not a pre-fill invalidation.
      const invalidateAt = Number(entry.entryInvalidateAt);
      if ((entry.mode === 'scalp' || entry.mode === 'orb') && Number.isFinite(invalidateAt) &&
          (buy ? o < invalidateAt : o > invalidateAt)) {
        status = 'cancelled'; closedAt = b.datetime;
        note = 'Scalp setup invalidated: price opened beyond the FVG boundary before entry';
        break;
      }
      // Gapped straight through the stop -> invalid before it could fill
      if (buy ? o <= sl : o >= sl) { status = 'cancelled'; closedAt = b.datetime; note = 'Price opened beyond the stop before the entry filled'; break; }

      let filled = null;
      if (buy) {            // BUY limit fills on the ASK: needs bid <= limit - spread (mid <= limit - half)
        const trig = entryPx - half;
        if (o <= trig) filled = o + half; else if (l <= trig) filled = entryPx;
      } else {              // SELL limit fills on the BID
        const trig = entryPx + half;
        if (o >= trig) filled = o - half; else if (h >= trig) filled = entryPx;
      }
      if (filled === null) {
        // Not filled: did price run to TP1 without us? Then the idea is gone.
        if (buy ? h >= tp1 : l <= tp1) { status = 'cancelled'; closedAt = b.datetime; note = 'Price reached TP1 without ever filling the entry'; break; }
        continue;
      }
      status = 'open'; fillPrice = filled; filledAt = b.datetime; justFilled = true;
      pos = tradeSim.openPosition({ buy, entry: filled, stopLoss: sl, tp1, tp2, tp3, plan, partialPct: entry.partialPct ?? 50 });
    }

    if (status === 'open') {
      let r;
      if (justFilled) {
        // Fill and exit inside one candle can't be ordered reliably — only the stop is honoured on the fill bar.
        const probe = { ...pos, tp1: null, tp2: null, tp3: null, final: null, partial: false, legs: [], touched: { ...pos.touched } };
        r = tradeSim.stepBar(probe, b, { half, slip: slippage });
        if (r.closed) { pos.legs = probe.legs; pos.realizedR = probe.realizedR; pos.remaining = 0; }
      } else {
        r = tradeSim.stepBar(pos, b, { half, slip: slippage });
      }
      if (r.closed) {
        const last = pos.legs[pos.legs.length - 1];
        exitType = last.type;
        status = last.type === 'SL' ? 'sl' : last.type === 'BE' ? 'be' : 'tp';
        closedAt = b.datetime;
        break;
      }
    }
  }

  const out = { status, note };
  if (fillPrice !== null) { out.fillPrice = parseFloat(fillPrice.toFixed(5)); out.filledAt = filledAt; }
  if (closedAt) out.closedAt = closedAt;
  if (pos) {
    out.tp1Hit = !!(pos.touched.tp1 || pos.stage === 1);
    out.tp2Hit = !!pos.touched.tp2;
    out.tp3Hit = !!pos.touched.tp3;
    out.stage = pos.stage === 1 ? 'breakeven' : 'full';
    if (pos.legs.length) {
      out.rMultiple = parseFloat(pos.realizedR.toFixed(2));         // banked so far (partials count)
      if (status !== 'open') {
        const last = pos.legs[pos.legs.length - 1];
        out.exitType = exitType || last.type;
        out.closePrice = last.price;
      }
    }
  }
  return out;
}

module.exports = { evaluate, isFinal };
