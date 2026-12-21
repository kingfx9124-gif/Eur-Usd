/**
 * scalpStrategyEngine.js — XAU/USD quick-trade scalping model
 * ============================================================
 * Modeled for fast intraday signals on the active timeframe (set
 * SCALP_TIMEFRAME=5min for true scalp frequency). Entry logic is an EMA
 * fast/slow crossover confirmed by RSI momentum, with ATR-based SL/TP.
 * TP is ATR-based by design and is NOT derived from the stop distance.
 *
 * Fixes vs the previous version:
 *  - ATR was averaged over the OLDEST 14 candles in the window instead of the
 *    newest 14, so SL/TP distances reflected volatility from hours ago.
 *  - The EMA cross was only checked on the very last candle, so a setup only
 *    existed for a single candle's lifetime — a tap (or a watcher poll) that
 *    landed one candle late saw nothing. A cross is now valid for
 *    SCALP_CROSS_LOOKBACK candles, as long as it still holds and RSI agrees.
 *  - HOLD results no longer report entry/SL/TP equal to the current price.
 *  - Emits signalKey / entryType / candleTime like the ICT engine.
 */

const numOr = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

class ScalpStrategyEngine {
  constructor(config = {}) {
    this.emaFast = parseInt(config.SCALP_EMA_FAST || 9);
    this.emaSlow = parseInt(config.SCALP_EMA_SLOW || 21);
    this.rsiPeriod = parseInt(config.SCALP_RSI_PERIOD || 14);
    this.rsiLongMin = numOr(config.SCALP_RSI_LONG_MIN, 52);
    this.rsiShortMax = numOr(config.SCALP_RSI_SHORT_MAX, 48);
    this.slAtrMult = numOr(config.SCALP_SL_ATR_MULT, 0.8);
    this.tpAtrMult = numOr(config.SCALP_TP_ATR_MULT, 1.2);
    this.minScore = numOr(config.SCALP_MIN_SCORE, 60);
    this.crossLookback = Math.max(1, parseInt(config.SCALP_CROSS_LOOKBACK ?? 3) || 3);
  }

  ema(values, period) {
    const k = 2 / (period + 1);
    const out = new Array(values.length);
    let prev = values[0] || 0;
    for (let i = 0; i < values.length; i++) {
      prev = i === 0 ? values[i] : values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  rsi(closes, period = 14) {
    if (closes.length < period + 1) return 50;
    let gain = 0, loss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff > 0) gain += diff; else loss -= diff;
    }
    let avgGain = gain / period;
    let avgLoss = loss / period;
    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
    }
    if (avgLoss === 0) return 100;
    return 100 - 100 / (1 + avgGain / avgLoss);
  }

  // Average true range over the MOST RECENT `period` candles.
  // chronological = oldest-first.
  atr(chronological, period = 14) {
    if (chronological.length < period + 1) return 0;
    let sum = 0, count = 0;
    for (let i = chronological.length - period; i < chronological.length; i++) {
      const h = parseFloat(chronological[i].high);
      const l = parseFloat(chronological[i].low);
      const pc = parseFloat(chronological[i - 1].close);
      sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
      count++;
    }
    return count ? sum / count : 0;
  }

  // Most recent EMA cross within the last `crossLookback` candles.
  // Returns { direction: 'BUY'|'SELL', index, age } or null.
  findRecentCross(fast, slow) {
    const n = fast.length;
    for (let age = 0; age < this.crossLookback; age++) {
      const i = n - 1 - age;
      if (i < 1) break;
      if (fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]) return { direction: 'BUY', index: i, age };
      if (fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]) return { direction: 'SELL', index: i, age };
    }
    return null;
  }

  // A market entry is only good for the candle after the signal.
  expiryFields(chrono, options = {}) {
    const { parseCandleTime } = require('./timeUtils');
    const n = chrono.length;
    let tfMs = 5 * 60000;
    if (n >= 2) {
      const d = parseCandleTime(chrono[n - 1].datetime) - parseCandleTime(chrono[n - 2].datetime);
      if (d > 0) tfMs = d;
    }
    const lastStart = parseCandleTime(chrono[n - 1].datetime).getTime();
    const nowMs = options.asOf ? parseCandleTime(options.asOf).getTime() : Date.now();
    const signalAtMs = Number.isFinite(lastStart) ? Math.min(lastStart + tfMs, nowMs) : nowMs;
    return {
      signalAt: new Date(signalAtMs).toISOString(),
      entryExpiresAt: new Date(signalAtMs + tfMs).toISOString(),
      entryTtlBars: 1,
      entryCancelAt: null
    };
  }

  generateSetup(ohlcvNewestFirst, currentPrice, symbol = 'XAU/USD', options = {}) {
    const need = Math.max(this.emaSlow, this.rsiPeriod, 14) + 5;
    if (!ohlcvNewestFirst || ohlcvNewestFirst.length < need) {
      return {
        signal: 'HOLD',
        setupType: 'scalp',
        score: 0,
        currentPrice,
        suggestedEntry: null,
        stopLoss: null,
        takeProfit: null,
        error: 'INSUFFICIENT_DATA',
        detail: `Insufficient data for scalping. Need at least ${need} candles.`,
        timestamp: new Date().toISOString()
      };
    }

    const chrono = [...ohlcvNewestFirst].reverse(); // oldest-first
    const closes = chrono.map(c => parseFloat(c.close));
    const fast = this.ema(closes, this.emaFast);
    const slow = this.ema(closes, this.emaSlow);
    const r = this.rsi(closes, this.rsiPeriod);
    const a = this.atr(chrono, 14);

    const lastFast = fast[fast.length - 1];
    const lastSlow = slow[slow.length - 1];

    const cross = this.findRecentCross(fast, slow);
    const crossStillHolds = !!cross && (cross.direction === 'BUY'
      ? (lastFast > lastSlow && currentPrice > lastSlow)
      : (lastFast < lastSlow && currentPrice < lastSlow));

    let score = 0;
    let signal = 'HOLD';
    let detail = cross
      ? (crossStillHolds ? 'EMA cross found but RSI does not confirm.' : 'EMA cross has already been reversed.')
      : `No EMA cross in the last ${this.crossLookback} candle(s).`;

    if (cross && crossStillHolds && a > 0) {
      const ageTxt = cross.age === 0 ? 'on the latest candle' : `${cross.age} candle(s) ago`;
      if (cross.direction === 'BUY' && r >= this.rsiLongMin) {
        score = 65 + Math.min(20, r - this.rsiLongMin);
        signal = 'BUY';
        detail = `Bullish EMA cross ${ageTxt}, RSI ${r.toFixed(1)} confirming upside momentum.`;
      } else if (cross.direction === 'SELL' && r <= this.rsiShortMax) {
        score = 65 + Math.min(20, this.rsiShortMax - r);
        signal = 'SELL';
        detail = `Bearish EMA cross ${ageTxt}, RSI ${r.toFixed(1)} confirming downside momentum.`;
      }
    }

    // "How close is this to a setup?" — shown on HOLD so the dashboard reads
    // 30-55% while a trend/RSI is building, instead of a flat 0% that looks broken.
    // Capped at 55 and never used to fire a trade (only the cross + RSI above can).
    let progress = 0;
    let progressNote = detail;
    if (signal === 'HOLD') {
      const up = lastFast > lastSlow;
      const trendOk = up ? currentPrice > lastSlow : currentPrice < lastSlow;
      if (trendOk) progress += 20;
      // RSI: how far it has travelled from neutral toward the trigger level (0-20)
      const rsiTarget = up ? this.rsiLongMin : this.rsiShortMax;
      const span = Math.max(1, Math.abs(rsiTarget - 50));
      const travelled = up ? r - 50 : 50 - r;
      progress += Math.round(20 * Math.min(1, Math.max(0, travelled / span)));
      // Cross: a recent one (even unconfirmed) is worth up to 15
      if (cross) progress += Math.round(15 * (1 - cross.age / this.crossLookback));
      progress = Math.min(55, progress);
      progressNote = `${up ? 'Uptrend' : 'Downtrend'} (fast EMA ${up ? 'above' : 'below'} slow), RSI ${r.toFixed(1)}. ${detail}`;
    }
    const displayScore = signal === 'HOLD' ? progress : score;

    if (score < this.minScore) signal = 'HOLD';
    const isTrade = signal !== 'HOLD';

    const entry = currentPrice;
    const stopLoss = signal === 'BUY' ? entry - a * this.slAtrMult : entry + a * this.slAtrMult;
    const takeProfit = signal === 'BUY' ? entry + a * this.tpAtrMult : entry - a * this.tpAtrMult;
    const rr = this.slAtrMult > 0 ? this.tpAtrMult / this.slAtrMult : null;
    const lastCandle = chrono[chrono.length - 1];

    return {
      symbol,
      signal,
      setupType: 'scalp',
      score: Math.round(isTrade ? score : displayScore),
      rejectReason: isTrade ? null : progressNote,
      passedCriteria: isTrade ? 2 : 0,
      totalCriteria: 2,
      currentPrice: entry,
      entryType: isTrade ? 'market' : null,
      suggestedEntry: isTrade ? parseFloat(entry.toFixed(5)) : null,
      stopLoss: isTrade ? parseFloat(stopLoss.toFixed(5)) : null,
      takeProfit: isTrade ? parseFloat(takeProfit.toFixed(5)) : null,
      riskRewardRatio: isTrade && rr ? `1:${rr.toFixed(2)}` : null,
      rrActual: isTrade && rr ? parseFloat(rr.toFixed(2)) : null,
      tpBasis: isTrade ? 'atr' : null,
      tpAnchor: null,
      // One key per cross, so the same cross never alerts/logs twice.
      signalKey: isTrade ? `scalp-ema|${signal}|${chrono[cross.index].datetime}` : null,
      candleTime: lastCandle ? lastCandle.datetime : null,
      ...(isTrade ? this.expiryFields(chrono, options) : {}),
      indicators: {
        atr: parseFloat(a.toFixed(5)),
        rsi: parseFloat(r.toFixed(1)),
        emaFast: parseFloat(lastFast.toFixed(5)),
        emaSlow: parseFloat(lastSlow.toFixed(5)),
        zoneQuality: null
      },
      criteria: [
        { name: 'EMA Cross', passed: isTrade, detail, weight: 50, score: isTrade ? 50 : 0 },
        { name: 'RSI Momentum Filter', passed: isTrade, detail: `Long if RSI >= ${this.rsiLongMin}, short if RSI <= ${this.rsiShortMax}. Current RSI ${r.toFixed(1)}.`, weight: 50, score: isTrade ? Math.round(score - 50) : 0 }
      ],
      timestamp: new Date().toISOString()
    };
  }
}

module.exports = ScalpStrategyEngine;
