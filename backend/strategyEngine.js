/**
 * strategyEngine.js — EUR/USD ICT/SMC strategy (scalp v7 rules for the 5min engine)
 * ==========================================================
 * Session:    London/NY overlap kill zone (default 12:00-16:00 UTC).
 *             Setups are generated and labeled with kill-zone status at
 *             all times — generation is never blocked outside the zone,
 *             it's just flagged so the person knows what they're looking at.
 *
 * Direction bias:  Higher-timeframe (1H, built by aggregating the entry
 *                  timeframe candles) swing structure. A setup is only
 *                  scored if it agrees with this bias — trading against
 *                  the higher-timeframe trend is a hard gate, not a
 *                  soft scoring penalty, same as the source strategy.
 *
 * Entry logic (two 50-point criteria, same shape as the SAR/Donchian bot
 * so the scoring is easy to reason about):
 *   1) Market Structure (sweep + change of character)      — up to 50
 *   2) Fair Value Gap / Inversion Fair Value Gap confluence — up to 50
 *
 *   - Liquidity sweep: price pushes past a recent swing high/low (taking
 *     out the stops resting there) then closes back inside the range.
 *   - Change of character (CHoCH): the reversal is only "confirmed" once
 *     price closes back through the nearest opposing swing point from
 *     before the sweep. An unconfirmed sweep still scores, just less.
 *   - Fair Value Gap (FVG): a 3-candle imbalance — candle 1's high sits
 *     below candle 3's low (bullish) or candle 1's low sits above candle
 *     3's high (bearish). Acts as the entry zone.
 *   - Inversion FVG (IFVG): an FVG that later gets closed straight
 *     through (not just touched) flips polarity — a failed demand zone
 *     becomes a supply zone, and vice versa. Treated as a stronger
 *     signal than a plain FVG; a FVG and IFVG overlapping in the same
 *     spot is the strongest form (confluence).
 *
 * Above the signal threshold (default 57%, same convention as the other
 * bot) → BUY or SELL. At or below → HOLD.
 */

const { parseCandleTime } = require('./timeUtils');
const { checkBlackout } = require('./newsCalendar');
const { normalisePlan, finalTarget } = require('./tradeSim');

// Hour of day (decimal) on the wall clock of a time zone — handles daylight saving.
const tzFormatters = {};
function tzHour(date, tz) {
  try {
    const f = tzFormatters[tz] || (tzFormatters[tz] = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
    const p = f.formatToParts(date);
    return parseInt(p.find(x => x.type === 'hour').value, 10) + parseInt(p.find(x => x.type === 'minute').value, 10) / 60;
  } catch (err) {
    // No timezone data on this host: fall back to UTC hours rather than crash (only matters when KZ_MODE = 1).
    return date.getUTCHours() + date.getUTCMinutes() / 60;
  }
}
const fmtHour = h => { const t = ((h % 24) + 24) % 24; return `${String(Math.floor(t)).padStart(2, '0')}:${String(Math.round((t % 1) * 60)).padStart(2, '0')}`; };

// Stops tighter than this (in ATR) get widened to it: a stop inside normal
// candle noise just gets tagged. Only ever moves the stop FURTHER away.
const MIN_SL_ATR = 0.5;

const numOr = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

class StrategyEngine {
  constructor(config = {}) {
    this.swingWidth = parseInt(config.SWING_WIDTH || 2);              // candles on each side to confirm a fractal swing point
    this.liquidityLookback = parseInt(config.LIQUIDITY_LOOKBACK || 40); // how far back to look for the relevant swing high/low
    this.sweepLookback = parseInt(config.SWEEP_LOOKBACK || 10);        // how many recent candles can contain the sweep event
    this.pullbackLookback = parseInt(config.PULLBACK_LOOKBACK || 12);  // how far back to look for a minor pullback-and-resume (continuation entries, no sweep required)
    this.fvgLookback = parseInt(config.FVG_LOOKBACK || 25);            // how many recent candles to scan for FVG/IFVG formations
    this.htfGroupSize = parseInt(config.HTF_GROUP_SIZE || 4);          // entry candles per synthetic higher-timeframe candle (4 x 15min = 1H)

    // Kept for compatibility/reporting only. TP is no longer derived from SL x RR.
    this.rrRatio = parseFloat(config.RR_RATIO || 2);
    this.slBufferAtrMult = parseFloat(config.SL_BUFFER_ATR_MULT || 0.25); // small buffer beyond the invalidation point

    // Take-profit model: structural liquidity target with ATR guardrails.
    this.tpMode = parseInt(config.TP_MODE || 1);              // 1 structural, 2 pure ATR
    this.tpAtrMult = parseFloat(config.TP_ATR_MULT || 2);
    this.tpMinAtrMult = parseFloat(config.TP_MIN_ATR_MULT || 1);
    this.tpMaxAtrMult = parseFloat(config.TP_MAX_ATR_MULT || 4);

    // Three active windows across the day, UTC hours. Outside all three
    // the bot is dormant — generateSetup() returns HOLD immediately
    // without running any analysis.
    this.sessions = [
      { name: 'London', start: parseInt(config.LONDON_START_UTC ?? 7), end: parseInt(config.LONDON_END_UTC ?? 12) },
      { name: 'London/NY Overlap', start: parseInt(config.KILLZONE_START_UTC ?? 12), end: parseInt(config.KILLZONE_END_UTC ?? 16) },
      { name: 'New York', start: parseInt(config.NEWYORK_START_UTC ?? 16), end: parseInt(config.NEWYORK_END_UTC ?? 21) }
    ];
    this.signalThreshold = parseFloat(config.SIGNAL_THRESHOLD || 57);

    // Trade-quality gates (a pattern can score well and still be a bad trade).
    this.minRR = numOr(config.MIN_RR, 1);                    // reject if reward:risk is worse than this
    this.maxSlAtrMult = numOr(config.MAX_SL_ATR_MULT, 3);    // reject if the stop is wider than this many ATR

    // ── Entry model ──
    // Why entries "weren't reached": the old code always parked a limit order on
    // the exact FVG edge, however far away that was (up to ~0.2% of price), with
    // no spread allowance for BUY limits (they fill on the ASK, charts show the
    // BID), no lifetime, and no "price already ran to target" cancel rule.
    this.entryMarketAtr = numOr(config.ENTRY_MARKET_ATR, 0.15); // within this many ATR of the zone edge → take it at market
    this.maxLimitAtr = numOr(config.MAX_LIMIT_DIST_ATR, 1.0);   // zone further away than this → no trade yet (price must come closer)
    this.spreadAllow = numOr(config.ENTRY_SPREAD_ALLOW, 0.3);   // $ — BUY limits sit this far above the edge so the ASK can reach them
    this.entryTtlBars = Math.max(1, Math.round(numOr(config.ENTRY_TTL_BARS, 3))); // a limit order lives this many candles
    this.timeframeMin = numOr(config.TIMEFRAME_MIN, 0);         // 0 = infer from candle spacing
    this.keyPrefix = String(config.KEY_PREFIX || 'ict');        // keeps ICT / ICT-scalp signalKeys from colliding

    // ── Strategy refinements ──
    // Every one defaults to OFF, so the original (backtested) behaviour is unchanged
    // until you switch one on. Use "Compare filters" in the backtest to see, on real
    // gold data, whether each one helps before keeping it.
    this.kzMode = Math.round(numOr(config.KZ_MODE, 0));              // 1 = strict London/NY killzones (daylight-saving aware)
    this.kzLon = [numOr(config.KZ_LON_START, 8), numOr(config.KZ_LON_END, 10)];   // London local-time hours
    this.kzNy = [numOr(config.KZ_NY_START, 8), numOr(config.KZ_NY_END, 10)];      // New York local-time hours
    this.pdMode = Math.round(numOr(config.PD_MODE, 0));              // premium/discount: 1 = score bonus/penalty, 2 = hard filter
    this.pdHours = numOr(config.PD_LOOKBACK_HOURS, 48);              // dealing-range length
    this.softPoints = numOr(config.SOFT_POINTS, 10);                 // score points used by the "soft" modes
    this.minSweepUsd = numOr(config.MIN_SWEEP_USD, 0);               // a sweep must poke at least this far ($) beyond the level
    this.mssDispAtr = numOr(config.MSS_DISPLACEMENT_ATR, 0);         // the structure-shift candle body must be >= this many ATR
    this.obMode = Math.round(numOr(config.OB_MODE, 0));              // order block: 1 = score bonus when the FVG sits in one, 2 = required
    this.liqPools = Math.round(numOr(config.LIQ_POOLS, 0)) === 1;    // also treat Asian high/low + previous-day high/low as liquidity
    this.newsMode = Math.round(numOr(config.NEWS_MODE, 0)) === 1;    // 1 = no new setups around high-impact USD news
    this.newsBefore = numOr(config.NEWS_BEFORE_MIN, 15);
    this.newsAfter = numOr(config.NEWS_AFTER_MIN, 5);
    // ── Stop / entry / target hardening ──
    this.minSlAtr = numOr(config.MIN_SL_ATR, MIN_SL_ATR);               // smallest stop allowed, in ATR (raise it to avoid noise stop-outs)
    this.spreadHalf = numOr(config.SPREAD_HALF_USD, 0.15);           // half the typical spread: stops are widened by it, targets pulled in by it
    this.roundGuard = numOr(config.SL_ROUND_GUARD_USD, 0.5);         // keep stops/targets this far on the safe side of round numbers (0 = off)
    this.roundStep = numOr(config.ROUND_STEP_USD, 10);               // what counts as a round number on gold
    this.maxSpreadRiskPct = numOr(config.MAX_SPREAD_RISK_PCT, 30);   // skip when the spread is more than this % of the stop distance (0 = off)
    this.minStopUsd = numOr(config.MIN_STOP_USD, 0);                 // absolute minimum stop distance in $ (0 = off)
    // ── Targets: TP1 / TP2 / TP3 and the exit plan ──
    this.tpPlan = normalisePlan(numOr(config.TP_PLAN, 2));           // 1 = all at TP1, 2 = hold to TP2, 3 = split + breakeven, 4 = split, runner to TP3
    this.partialPct = numOr(config.PARTIAL_PCT, 50);                 // % closed at TP1 in plans 3 and 4
    this.tp1R = numOr(config.TP1_R, 1.0);                            // TP1 distance in multiples of the stop distance
    this.tp3Mode = Math.round(numOr(config.TP3_MODE, 1)) === 1;      // TP3 only on longer, high-conviction setups
    this.tp3MinScore = numOr(config.TP3_MIN_SCORE, 70);
    this.tp3MinR = numOr(config.TP3_MIN_R, 3);                       // the next liquidity level must be at least this many R away
    this.tp3MaxR = numOr(config.TP3_MAX_R, 6);
    this.tp3MinTfMin = numOr(config.TP3_MIN_TF_MIN, 15);             // ...and the chart must be at least this many minutes per candle (so no TP3 on 5m scalps)
    this.biasWindow = Math.round(numOr(config.BIAS_WINDOW, 0));      // 0 = bias from the whole candle window; N = last N candles (keeps bias stable when the window is longer)

    // ── Scalp v7 rules (only ever switched on by engineFactory.scalpOverrides; all OFF by default) ──
    this.requireConfirmed = Math.round(numOr(config.REQUIRE_CONFIRMED, 0)) === 1; // hard gate: structure must be confirmed
    this.fvgRank = Math.round(numOr(config.FVG_RANK, 0)) === 1;      // rank FVGs instead of taking the latest
    this.fvgMinAtr = numOr(config.FVG_MIN_ATR, 0);                   // minimum gap size in ATR
    this.fvgDispAtr = numOr(config.FVG_DISP_ATR, 0);                 // minimum displacement-candle body in ATR
    this.fvgFresh = Math.round(numOr(config.FVG_FRESH, 0)) === 1;    // reject gaps filled past their midpoint
    this.momentumMode = Math.round(numOr(config.MOMENTUM_MODE, 0));  // EMA/RSI support + exhaustion rejects
    this.extendedAtr = numOr(config.EXTENDED_ATR, 2.5);
    this.emaStretchAtr = numOr(config.EMA_STRETCH_ATR, 3);
    this.minAtrPrice = numOr(config.MIN_ATR_PRICE, 0);               // quiet-market floor (price units)
    this.maxAtrPrice = numOr(config.MAX_ATR_PRICE, 0);               // disorderly-market ceiling (price units)
    this.engineTag = config.ENGINE_TAG ? String(config.ENGINE_TAG) : null;

    this.lastSignal = null;
  }

  // =========================================================================
  // SHARED HELPERS
  // =========================================================================

  calculateATR(data, period = 14) {
    if (data.length < period + 1) return 0;
    const trValues = [];
    for (let i = 0; i < data.length - 1; i++) {
      const high = parseFloat(data[i].high);
      const low = parseFloat(data[i].low);
      const prevClose = parseFloat(data[i + 1].close);
      trValues.push(Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)));
    }
    const slice = trValues.slice(0, period);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  }

  // Merge `groupSize` consecutive entry-timeframe candles into one
  // synthetic higher-timeframe candle, so we get an HTF bias without a
  // second API call. chronological = oldest-first.
  aggregateCandles(chronological, groupSize) {
    const merged = [];
    // Align groups to the END of the data so the newest HTF candle always
    // finishes on the latest candle. (Aligning from the start meant the most
    // recent 1-3 candles were silently dropped from the bias calculation.)
    const remainder = chronological.length % groupSize;
    for (let i = remainder; i + groupSize <= chronological.length; i += groupSize) {
      const group = chronological.slice(i, i + groupSize);
      merged.push({
        datetime: group[0].datetime,
        open: parseFloat(group[0].open),
        high: Math.max(...group.map(c => parseFloat(c.high))),
        low: Math.min(...group.map(c => parseFloat(c.low))),
        close: parseFloat(group[group.length - 1].close),
        volume: group.reduce((sum, c) => sum + (parseInt(c.volume) || 0), 0)
      });
    }
    return merged;
  }

  // Fractal swing points: a swing high/low needs `width` candles on each
  // side that are all lower/higher. chronological = oldest-first.
  findSwings(chronological, width) {
    const swings = [];
    for (let i = width; i < chronological.length - width; i++) {
      const high = parseFloat(chronological[i].high);
      const low = parseFloat(chronological[i].low);
      let isSwingHigh = true, isSwingLow = true;
      for (let w = 1; w <= width; w++) {
        if (parseFloat(chronological[i - w].high) >= high || parseFloat(chronological[i + w].high) >= high) isSwingHigh = false;
        if (parseFloat(chronological[i - w].low) <= low || parseFloat(chronological[i + w].low) <= low) isSwingLow = false;
      }
      if (isSwingHigh) swings.push({ index: i, price: high, type: 'high' });
      if (isSwingLow) swings.push({ index: i, price: low, type: 'low' });
    }
    return swings;
  }

  // Higher-timeframe directional bias from swing structure: compare the
  // two most recent swing highs and the two most recent swing lows.
  // Ascending both = bullish, descending both = bearish, otherwise neutral.
  resolveHTFBias(chronological) {
    const htf = this.aggregateCandles(chronological, this.htfGroupSize);
    if (htf.length < 6) {
      return { bias: 'neutral', reason: 'Not enough higher-timeframe data yet' };
    }
    const swings = this.findSwings(htf, 1);
    const highs = swings.filter(s => s.type === 'high').slice(-2);
    const lows = swings.filter(s => s.type === 'low').slice(-2);

    if (highs.length === 2 && lows.length === 2) {
      const higherHighs = highs[1].price > highs[0].price;
      const higherLows = lows[1].price > lows[0].price;
      const lowerHighs = highs[1].price < highs[0].price;
      const lowerLows = lows[1].price < lows[0].price;
      if (higherHighs && higherLows) return { bias: 'bullish', reason: 'Higher-timeframe structure making higher highs and higher lows' };
      if (lowerHighs && lowerLows) return { bias: 'bearish', reason: 'Higher-timeframe structure making lower highs and lower lows' };
    }
    // Fallback when swing structure is inconclusive: simple net direction
    const netChange = htf[htf.length - 1].close - htf[0].close;
    // calculateATR() expects NEWEST-first data; htf is oldest-first. Passing it
    // straight in measured each candle against the NEXT candle's close.
    const htfAtr = this.calculateATR([...htf].reverse(), Math.min(10, htf.length - 1));
    if (Math.abs(netChange) < htfAtr * 0.5) {
      return { bias: 'neutral', reason: 'No clear higher-timeframe structure' };
    }
    return netChange > 0
      ? { bias: 'bullish', reason: 'Net higher-timeframe move is upward' }
      : { bias: 'bearish', reason: 'Net higher-timeframe move is downward' };
  }

  // =========================================================================
  // LIQUIDITY SWEEP + CHANGE OF CHARACTER
  // =========================================================================

  // Find the most relevant recent swing high (buy-side liquidity) and
  // swing low (sell-side liquidity) to use as sweep targets, excluding
  // the very latest few candles (a level needs time to "rest" before it's
  // meaningful liquidity).
  findLiquidityLevels(chronological, swings) {
    const cutoff = chronological.length - this.sweepLookback;
    const relevantSwings = swings.filter(s => s.index < cutoff && s.index >= chronological.length - this.liquidityLookback);
    const highs = relevantSwings.filter(s => s.type === 'high');
    const lows = relevantSwings.filter(s => s.type === 'low');
    const buySideLiquidity = highs.length ? highs[highs.length - 1] : null;   // most recent swing high
    const sellSideLiquidity = lows.length ? lows[lows.length - 1] : null;      // most recent swing low
    return { buySideLiquidity, sellSideLiquidity };
  }

  // A bullish sweep: a recent candle's low pierces below sellSideLiquidity,
  // then closes back above it. A bearish sweep mirrors this against
  // buySideLiquidity.
  //
  // Returns `extreme` — the furthest wick since the sweep — because that, not
  // the swept level, is where the stop belongs. The wick by definition went
  // BEYOND the level, so a stop placed at the level sits inside the wick and
  // gets tagged by the very move it was meant to survive.
  //
  // A sweep is also dropped if price later closes back through the level
  // (the "reversal" failed and it's just a breakout now).
  detectSweep(chronological, level, direction) {
    if (!level) return { detected: false };
    const bull = direction === 'bullish';
    const start = Math.max(level.index + 1, chronological.length - this.sweepLookback);
    for (let i = start; i < chronological.length; i++) {
      const low = parseFloat(chronological[i].low);
      const high = parseFloat(chronological[i].high);
      const close = parseFloat(chronological[i].close);
      const isSweep = bull
        ? (low < level.price && close > level.price)
        : (high > level.price && close < level.price);
      if (!isSweep) continue;
      // A real sweep takes the stops, it doesn't just tick the level.
      const depth = bull ? level.price - low : high - level.price;
      if (depth < this.minSweepUsd) continue;

      let extreme = bull ? low : high;
      let failed = false;
      for (let j = i + 1; j < chronological.length; j++) {
        const cj = parseFloat(chronological[j].close);
        if (bull ? cj < level.price : cj > level.price) { failed = true; break; }
        extreme = bull
          ? Math.min(extreme, parseFloat(chronological[j].low))
          : Math.max(extreme, parseFloat(chronological[j].high));
      }
      if (!failed) return { detected: true, index: i, sweptPrice: level.price, extreme };
    }
    return { detected: false };
  }

  // Pullback + resumption: the lighter, more frequent counterpart to a
  // liquidity sweep. Doesn't require price to pierce a major swing point —
  // just a genuine retracement against the trend, against a MINOR recent
  // swing, followed by price closing back through the swing point that
  // came right before that retracement. This is what catches continuation
  // entries inside an already-established trend, not just reversals off a
  // big stop-hunt.
  detectPullback(chronological, swings, direction) {
    const start = Math.max(0, chronological.length - this.pullbackLookback);
    const recent = chronological.slice(start);
    if (recent.length < 4) return { detected: false, confirmed: false };

    // Find the most extreme point against the trend within this short window.
    let extremeIdx = start, extremePrice = direction === 'bullish' ? Infinity : -Infinity;
    for (let i = start; i < chronological.length; i++) {
      const low = parseFloat(chronological[i].low);
      const high = parseFloat(chronological[i].high);
      if (direction === 'bullish' && low < extremePrice) { extremePrice = low; extremeIdx = i; }
      if (direction === 'bearish' && high > extremePrice) { extremePrice = high; extremeIdx = i; }
    }
    // Need the pullback extreme to not be the very last candle — there has
    // to be at least a candle or two of actual resumption to judge.
    if (extremeIdx >= chronological.length - 1) return { detected: false, confirmed: false };

    // Resumption trigger: the nearest opposing swing point just before the
    // pullback extreme (same idea as a CHoCH level, scoped to this minor move).
    const opposingType = direction === 'bullish' ? 'high' : 'low';
    const candidates = swings.filter(s => s.type === opposingType && s.index <= extremeIdx && s.index >= extremeIdx - this.pullbackLookback);
    const triggerLevel = candidates.length ? candidates[candidates.length - 1] : null;
    if (!triggerLevel) return { detected: true, confirmed: false, extremePrice };

    for (let i = extremeIdx + 1; i < chronological.length; i++) {
      const close = parseFloat(chronological[i].close);
      if (direction === 'bullish' && close > triggerLevel.price) return { detected: true, confirmed: true, extremePrice, level: triggerLevel.price };
      if (direction === 'bearish' && close < triggerLevel.price) return { detected: true, confirmed: true, extremePrice, level: triggerLevel.price };
    }
    return { detected: true, confirmed: false, extremePrice, level: triggerLevel.price };
  }

  // CHoCH: find the nearest opposing swing point around the sweep, then
  // check if price has since closed back through it in the new direction.
  detectCHoCH(chronological, swings, sweep, direction, atr = 0) {
    if (!sweep.detected) return { confirmed: false };
    const opposingType = direction === 'bullish' ? 'high' : 'low';
    const candidates = swings.filter(s => s.type === opposingType && s.index <= sweep.index && s.index >= sweep.index - this.liquidityLookback);
    const chochLevel = candidates.length ? candidates[candidates.length - 1] : null;
    if (!chochLevel) return { confirmed: false };

    for (let i = sweep.index; i < chronological.length; i++) {
      const close = parseFloat(chronological[i].close);
      // Displacement: the break must be a decisive candle, not a drift through the level.
      if (this.mssDispAtr > 0 && atr > 0 && Math.abs(close - parseFloat(chronological[i].open)) < this.mssDispAtr * atr) continue;
      if (direction === 'bullish' && close > chochLevel.price) return { confirmed: true, level: chochLevel.price };
      if (direction === 'bearish' && close < chochLevel.price) return { confirmed: true, level: chochLevel.price };
    }
    return { confirmed: false, level: chochLevel.price };
  }

  // =========================================================================
  // FAIR VALUE GAP + INVERSION FAIR VALUE GAP
  // =========================================================================

  detectFVGs(chronological) {
    const fvgs = [];
    const start = Math.max(1, chronological.length - this.fvgLookback);
    for (let i = start; i < chronological.length - 1; i++) {
      const c1High = parseFloat(chronological[i - 1].high);
      const c1Low = parseFloat(chronological[i - 1].low);
      const c3High = parseFloat(chronological[i + 1].high);
      const c3Low = parseFloat(chronological[i + 1].low);

      const body = Math.abs(parseFloat(chronological[i].close) - parseFloat(chronological[i].open)); // displacement candle
      const age = chronological.length - 1 - i;
      if (c3Low > c1High) {
        // how deep later candles (excluding the newest, which may be the first retest) have filled the gap: 0 = untouched, 1 = fully filled
        let maxPen = 0;
        const size = c3Low - c1High;
        for (let k = i + 2; k < chronological.length - 1; k++) maxPen = Math.max(maxPen, (c3Low - parseFloat(chronological[k].low)) / size);
        fvgs.push({ type: 'bullish', top: c3Low, bottom: c1High, formedAt: i, body, age, maxPen: Math.max(0, Math.min(1, maxPen)) });
      } else if (c3High < c1Low) {
        let maxPen = 0;
        const size = c1Low - c3High;
        for (let k = i + 2; k < chronological.length - 1; k++) maxPen = Math.max(maxPen, (parseFloat(chronological[k].high) - c3High) / size);
        fvgs.push({ type: 'bearish', top: c1Low, bottom: c3High, formedAt: i, body, age, maxPen: Math.max(0, Math.min(1, maxPen)) });
      }
    }
    return fvgs;
  }

  // An FVG inverts when a later candle closes all the way through it
  // (past the far edge), not just touches it.
  detectInversions(chronological, fvgs) {
    return fvgs.map(fvg => {
      for (let i = fvg.formedAt + 2; i < chronological.length; i++) {
        const close = parseFloat(chronological[i].close);
        if (fvg.type === 'bullish' && close < fvg.bottom) {
          return { ...fvg, inverted: true, invertedAt: i, newType: 'bearish' };
        }
        if (fvg.type === 'bearish' && close > fvg.top) {
          return { ...fvg, inverted: true, invertedAt: i, newType: 'bullish' };
        }
      }
      return { ...fvg, inverted: false };
    });
  }

  // Pick the most relevant zone near current price in the setup's
  // direction, and detect confluence (a plain FVG and an inverted FVG
  // overlapping in the same price range).
  findActiveZone(fvgsWithInversions, currentPrice, direction, atr = 0) {
    const wantType = direction; // 'bullish' or 'bearish'
    const plain = fvgsWithInversions.filter(f => !f.inverted && f.type === wantType);
    const inverted = fvgsWithInversions.filter(f => f.inverted && f.newType === wantType);

    // A zone is "near" if price is inside it, within a wick's reach beyond its far
    // edge, or no further than `maxLimitAtr` ATR short of its near edge (that is
    // as far as we're willing to wait for a retrace). Distances are in ATR, not a
    // flat % of price, so the rule means the same thing on 5m and 15m charts.
    const reach = atr * this.maxLimitAtr;
    const wick = atr * 0.25;
    const nearPrice = zone => wantType === 'bullish'
      ? (currentPrice <= zone.top + reach && currentPrice >= zone.bottom - wick)
      : (currentPrice >= zone.bottom - reach && currentPrice <= zone.top + wick);
    let plainNear = plain.filter(nearPrice);
    let invertedNear = inverted.filter(nearPrice);

    // Scalp v7: drop weak / used-up gaps, then RANK what is left (best zone, not the latest one).
    const rankScore = f => {
      const size = f.top - f.bottom;
      const dist = wantType === 'bullish' ? Math.max(0, currentPrice - f.top) : Math.max(0, f.bottom - currentPrice);
      let s = Math.min(15, (size / atr) * 20);                       // size
      s += Math.min(15, ((f.body || 0) / atr) * 10);                 // displacement behind it
      s += (1 - (f.maxPen || 0)) * 25;                               // freshness (untouched = best)
      s += reach > 0 ? Math.max(0, 15 * (1 - dist / reach)) : 0;     // proximity to price
      s += Math.max(0, 10 - ((f.age || 0) / Math.max(1, this.fvgLookback)) * 10); // recency
      if (f.inverted) s += 8;
      return s;
    };
    if (this.fvgRank && atr > 0) {
      const okGap = f => (f.top - f.bottom) >= this.fvgMinAtr * atr
        && (f.body === undefined || f.body >= this.fvgDispAtr * atr);
      plainNear = plainNear.filter(f => okGap(f) && (!this.fvgFresh || (f.maxPen || 0) <= 0.5));
      invertedNear = invertedNear.filter(okGap);
    }
    const best = arr => this.fvgRank && atr > 0
      ? arr.reduce((b, f) => (!b || rankScore(f) > rankScore(b)) ? f : b, null)
      : null;

    let confluence = false;
    for (const p of plainNear) {
      for (const inv of invertedNear) {
        if (p.top >= inv.bottom && inv.top >= p.bottom) { confluence = true; break; }
      }
      if (confluence) break;
    }

    if (confluence) {
      const overlapping = plainNear.filter(p => invertedNear.some(inv => p.top >= inv.bottom && inv.top >= p.bottom));
      const zone = best(overlapping) || plainNear[0];
      return { found: true, confluence: true, zone, quality: 'confluence', rank: this.fvgRank && atr > 0 ? rankScore(zone) : null };
    }
    if (invertedNear.length) {
      const zone = best(invertedNear) || invertedNear[invertedNear.length - 1];
      return { found: true, confluence: false, zone, quality: 'inversion', rank: this.fvgRank && atr > 0 ? rankScore(zone) : null };
    }
    if (plainNear.length) {
      const zone = best(plainNear) || plainNear[plainNear.length - 1];
      return { found: true, confluence: false, zone, quality: 'plain', rank: this.fvgRank && atr > 0 ? rankScore(zone) : null };
    }
    return { found: false };
  }

  // =========================================================================
  // KILL ZONE (SESSION) STATUS
  // =========================================================================

  // Strict killzones in LOCAL market time (London / New York), so they move with
  // daylight saving instead of drifting an hour twice a year like fixed UTC hours.
  strictKillZone(now) {
    const defs = [
      { name: 'London Killzone', tz: 'Europe/London', start: this.kzLon[0], end: this.kzLon[1] },
      { name: 'New York Killzone', tz: 'America/New_York', start: this.kzNy[0], end: this.kzNy[1] }
    ];
    const utcH = now.getUTCHours() + now.getUTCMinutes() / 60;
    const rows = defs.map(d => {
      const local = tzHour(now, d.tz);
      let off = local - utcH;                  // local minus UTC, in hours
      if (off > 12) off -= 24;
      if (off < -12) off += 24;
      return { name: d.name, windowUtc: `${fmtHour(d.start - off)}-${fmtHour(d.end - off)} UTC`, active: local >= d.start && local < d.end };
    });
    const active = rows.find(r => r.active) || null;
    return {
      inZone: !!active,
      activeSession: active ? active.name : null,
      label: active ? `In Session (${active.name})` : 'Outside Killzones',
      windowUtc: active ? active.windowUtc : null,
      sessions: rows
    };
  }

  // Liquidity pools beyond swing points: Asian-session range (00:00-07:00 UTC) and
  // the previous day's high/low. Needs a candle window longer than ~30 hours.
  findPools(chronological) {
    const n = chronological.length;
    if (n < 20) return null;
    const meta = chronological.map(c => { const t = parseCandleTime(c.datetime); return { day: Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()), hour: t.getUTCHours() }; });
    const lastDay = meta[n - 1].day;
    const extremes = (pred, name) => {
      let hi = null, lo = null;
      for (let i = 0; i < n; i++) {
        if (!pred(meta[i])) continue;
        const h = parseFloat(chronological[i].high), l = parseFloat(chronological[i].low);
        if (!hi || h >= hi.price) hi = { price: h, index: i };
        if (!lo || l <= lo.price) lo = { price: l, index: i };
      }
      return { hi: hi && { ...hi, name: name + ' high' }, lo: lo && { ...lo, name: name + ' low' } };
    };
    const days = [...new Set(meta.map(m => m.day))];
    const prevDay = days.filter(d => d < lastDay).pop();
    const prev = prevDay !== undefined && meta.filter(m => m.day === prevDay).length >= 8 ? extremes(m => m.day === prevDay, 'Previous day') : { hi: null, lo: null };
    const asianDay = meta[n - 1].hour >= 7 ? lastDay : prevDay;
    const asian = asianDay !== undefined && meta.filter(m => m.day === asianDay && m.hour < 7).length >= 3
      ? extremes(m => m.day === asianDay && m.hour < 7, 'Asian') : { hi: null, lo: null };
    return { pdh: prev.hi, pdl: prev.lo, asianHigh: asian.hi, asianLow: asian.lo };
  }

  // Where price sits inside the recent dealing range: below 50% = discount (buy area),
  // above 50% = premium (sell area).
  premiumDiscount(chronological, price) {
    const bars = Math.max(10, Math.round(this.pdHours * 60 / this.candleMinutes(chronological)));
    const win = chronological.slice(-bars);
    let hi = -Infinity, lo = Infinity;
    for (const c of win) { hi = Math.max(hi, parseFloat(c.high)); lo = Math.min(lo, parseFloat(c.low)); }
    if (!(hi > lo)) return null;
    const position = (price - lo) / (hi - lo);
    return { high: hi, low: lo, position, zone: position > 0.5 ? 'premium' : 'discount', bars: win.length };
  }

  // The last opposite-coloured candle before the impulse that created the FVG.
  findOrderBlock(chronological, zone, isBuy) {
    for (let i = zone.formedAt - 1; i >= Math.max(0, zone.formedAt - 8); i--) {
      const c = chronological[i];
      const o = parseFloat(c.open), cl = parseFloat(c.close);
      if (isBuy ? cl < o : cl > o) return { top: parseFloat(c.high), bottom: parseFloat(c.low), index: i };
    }
    return null;
  }

  getKillZoneStatus(now = new Date()) {
    if (this.kzMode === 1) return this.strictKillZone(now);
    const hour = now.getUTCHours();
    const windowUtc = s => `${String(s.start).padStart(2, '0')}:00-${String(s.end).padStart(2, '0')}:00 UTC`;
    const active = this.sessions.find(s => hour >= s.start && hour < s.end) || null;

    return {
      inZone: !!active,
      activeSession: active ? active.name : null,
      label: active ? `In Session (${active.name})` : 'Outside Session Hours',
      windowUtc: active ? windowUtc(active) : null,
      sessions: this.sessions.map(s => ({ name: s.name, windowUtc: windowUtc(s), active: s === active }))
    };
  }

  // Resolve TP from structure first (opposing liquidity), with ATR min/max
  // guardrails. The result is independent of the SL distance except for the
  // reported legacy R:R field.
  resolveTakeProfit(direction, entry, atr, structuralTarget) {
    const sign = direction === 'BUY' ? 1 : -1;
    const atrTarget = entry + sign * atr * this.tpAtrMult;
    const minTarget = entry + sign * atr * this.tpMinAtrMult;
    const maxTarget = entry + sign * atr * this.tpMaxAtrMult;

    let tp = null;
    let basis = 'atr';

    if (this.tpMode === 1 && Number.isFinite(structuralTarget)) {
      const dist = (structuralTarget - entry) * sign;
      if (dist > atr * 0.25) {
        tp = structuralTarget;
        basis = 'structural';
      }
    }

    if (!Number.isFinite(tp)) tp = atrTarget;

    if (direction === 'BUY') {
      if (tp < minTarget) tp = minTarget;
      if (tp > maxTarget) tp = maxTarget;
    } else {
      if (tp > minTarget) tp = minTarget;
      if (tp < maxTarget) tp = maxTarget;
    }

    return { tp, basis };
  }

  // Stops and targets clustered on round numbers get hunted (stops) or just missed (targets).
  // If a level lands within `roundGuard` of a round number, move it to the safe side:
  //   side 'below' -> end up just below the round number, 'above' -> just above it.
  avoidRound(price, side) {
    const g = this.roundGuard, step = this.roundStep;
    if (!(g > 0) || !(step > 0)) return price;
    const n = Math.round(price / step) * step;
    if (Math.abs(price - n) < g) return side === 'below' ? n - g : n + g;
    return price;
  }

  // TP1 / TP2 / TP3 for a trade whose entry and stop are already fixed.
  //   TP2 = the original target (opposing liquidity, clamped by ATR) — unchanged strategy.
  //   TP1 = the first, nearer target: tp1R x the stop distance (default 1R), always clearly before TP2.
  //   TP3 = only on longer, high-conviction setups: the next swing level beyond TP2, at least
  //         tp3MinR away; never invented — if there is no such level there is no TP3.
  // Every target is pulled in by half the spread (so a tag of the level on the chart really fills it)
  // and kept off round numbers. Returns null when the levels cannot be put in a valid order.
  buildTargets({ direction, entry, stopLoss, atr, structuralTarget, swings, confidence, htfAgrees, tfMin }) {
    const buy = direction === 'BUY', sign = buy ? 1 : -1, half = this.spreadHalf;
    const risk = Math.abs(entry - stopLoss);
    if (!(risk > 0)) return null;
    const side = buy ? 'below' : 'above';
    const dist = px => (px - entry) * sign;

    // TP2 (the original target)
    const resolved = this.resolveTakeProfit(direction, entry, atr, structuralTarget);
    let tp2 = this.avoidRound(resolved.tp - sign * half, side);
    if (!(dist(tp2) > 0)) return null;

    // TP1
    const minGap = Math.max(2 * half + 0.1, atr * 0.15);                 // TP1 must be worth taking and clearly short of TP2
    let tp1Dist = this.tp1R * risk;
    if (tp1Dist > dist(tp2) * 0.8) tp1Dist = dist(tp2) * 0.6;            // TP2 is close: put TP1 well inside it
    let tp1 = this.avoidRound(entry + sign * tp1Dist - sign * half, side);
    if (!(dist(tp1) >= minGap && dist(tp2) - dist(tp1) >= minGap)) {
      tp1 = entry + sign * dist(tp2) * 0.5;                              // fall back to half way
    }
    if (!(dist(tp1) > 0 && dist(tp2) > dist(tp1))) return null;

    // TP3 — longer setups only
    let tp3 = null, tp3Note = null;
    if (!this.tp3Mode) tp3Note = 'TP3 is switched off';
    else if (tfMin < this.tp3MinTfMin) tp3Note = `No TP3 on ${tfMin}-minute setups (it is only for ${this.tp3MinTfMin}m+ charts)`;
    else if (!htfAgrees) tp3Note = 'No TP3: the higher-timeframe bias does not back this trade';
    else if (confidence < this.tp3MinScore) tp3Note = `No TP3: setup score ${Math.round(confidence)}% is under ${this.tp3MinScore}%`;
    else {
      const beyond = (swings || [])
        .filter(sw => sw.type === (buy ? 'high' : 'low') && dist(sw.price) > dist(tp2) + atr * 0.25)
        .map(sw => sw.price)
        .sort((a, b) => dist(a) - dist(b));
      if (!beyond.length) tp3Note = 'No TP3: no further liquidity level beyond TP2';
      else {
        let lvl = beyond[0];
        if (dist(lvl) / risk < this.tp3MinR) {
          // nearest level is too close to be a "longer" target — use the next one that is far enough
          lvl = beyond.find(px => dist(px) / risk >= this.tp3MinR);
        }
        if (lvl === undefined) tp3Note = `No TP3: the next level is under ${this.tp3MinR}R away`;
        else {
          if (dist(lvl) / risk > this.tp3MaxR) lvl = entry + sign * this.tp3MaxR * risk;   // cap runaway targets
          tp3 = this.avoidRound(lvl - sign * half, side);
          if (!(dist(tp3) > dist(tp2))) { tp3 = null; tp3Note = 'No TP3: could not place it beyond TP2'; }
        }
      }
    }
    return { tp1, tp2, tp3, tp3Note, tpBasis: resolved.basis, risk };
  }

  // Decide HOW and WHERE to enter. Pure function of its inputs (unit-testable).
  //   market : price is already at / inside the zone (or within entryMarketAtr of
  //            its near edge) — the trade is available now, at the current price.
  //   limit  : price is above (BUY) / below (SELL) the zone but close enough to be
  //            worth waiting for. BUY limits get a spread allowance because they
  //            fill on the ASK while charts plot the BID.
  //   tooFar : the zone is further than maxLimitAtr away — not a trade yet.
  // EMA 9/21 alignment + slope + RSI, used as SUPPORTING evidence (score adjust),
  // plus hard rejects for exhausted moves and for chasing an overstretched candle.
  momentumCheck(chronological, direction, atr, isReversal) {
    const closes = chronological.map(c => parseFloat(c.close));
    const n = closes.length - 1;
    if (n < 40 || !(atr > 0)) return null;
    const ema = (arr, p) => { const k = 2 / (p + 1); let e = arr[0]; const out = [e]; for (let i = 1; i < arr.length; i++) { e = arr[i] * k + e * (1 - k); out.push(e); } return out; };
    const e9 = ema(closes, 9), e21 = ema(closes, 21);
    const buy = direction === 'BUY';
    const sign = buy ? 1 : -1;
    const aligned = (e9[n] - e21[n]) * sign > 0;
    const slopeAtr = (e21[n] - e21[n - 5]) / atr;           // EMA21 move over 5 candles, in ATR
    const p = 14;
    let gain = 0, loss = 0;
    for (let i = 1; i <= p; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) gain += d; else loss -= d; }
    let ag = gain / p, al = loss / p;
    for (let i = p + 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (p - 1) + Math.max(d, 0)) / p; al = (al * (p - 1) + Math.max(-d, 0)) / p; }
    const rsi = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    const last = chronological[n];
    const lastRange = parseFloat(last.high) - parseFloat(last.low);
    const lastWithTrade = (parseFloat(last.close) - parseFloat(last.open)) * sign > 0;
    const stretch = ((closes[n] - e21[n]) * sign) / atr;

    let adj = aligned ? 5 : -5;
    if (slopeAtr * sign > 0.3) adj += 3; else if (slopeAtr * sign < -0.5) adj -= 8;
    const rsiAgainst = buy ? rsi < 40 : rsi > 60;
    if (rsiAgainst) adj -= 4;

    let reject = null;
    if (buy ? rsi >= 78 : rsi <= 22) reject = `RSI ${rsi.toFixed(0)} — move already exhausted`;
    else if (stretch >= this.emaStretchAtr) reject = `Price is ${stretch.toFixed(1)} ATR beyond EMA21 — overstretched, would be chasing`;
    else if (lastWithTrade && lastRange >= this.extendedAtr * atr) reject = `Last candle ran ${(lastRange / atr).toFixed(1)} ATR — extended, wait for the retrace`;
    else if (!isReversal && slopeAtr * sign < -1.0 && rsiAgainst) reject = 'Momentum disagrees with the continuation structure';
    return { adj, aligned, slopeAtr: +slopeAtr.toFixed(2), rsi: +rsi.toFixed(1), stretch: +stretch.toFixed(2), reject };
  }

  resolveEntry(direction, z, currentPrice, atr, anchor) {
    const buy = direction === 'BUY';
    const edge = buy ? z.top : z.bottom;
    const gap = buy ? currentPrice - edge : edge - currentPrice; // <= 0 → already inside/past the near edge

    if (gap > atr * this.maxLimitAtr) return { tooFar: true, gap, edge };

    let entryType = 'market';
    let entry = currentPrice;
    if (gap > atr * this.entryMarketAtr) {
      const limitPrice = buy ? edge + this.spreadAllow : edge;
      // A "limit" that is already marketable (BUY above price / SELL below it) is just a market order.
      if (buy ? limitPrice < currentPrice : limitPrice > currentPrice) {
        entryType = 'limit';
        entry = limitPrice;
      }
    }

    const buffer = atr * this.slBufferAtrMult;
    let stopLoss;
    if (buy) {
      const invalidation = Math.min(z.bottom, anchor ?? z.bottom);
      stopLoss = invalidation - buffer;
      if (entry - stopLoss < atr * this.minSlAtr) stopLoss = entry - atr * this.minSlAtr;
      if (this.minStopUsd > 0 && entry - stopLoss < this.minStopUsd) stopLoss = entry - this.minStopUsd;
      stopLoss -= this.spreadHalf;                         // a long stop fires on the BID: widen by half the spread
      stopLoss = this.avoidRound(stopLoss, 'below');       // longs' stops sit just under round numbers: go beyond them
    } else {
      const invalidation = Math.max(z.top, anchor ?? z.top);
      stopLoss = invalidation + buffer;
      if (stopLoss - entry < atr * this.minSlAtr) stopLoss = entry + atr * this.minSlAtr;
      if (this.minStopUsd > 0 && stopLoss - entry < this.minStopUsd) stopLoss = entry + this.minStopUsd;
      stopLoss += this.spreadHalf;                         // a short stop fires on the ASK: widen by half the spread
      stopLoss = this.avoidRound(stopLoss, 'above');
    }
    // The FVG's depth: you can scale in anywhere between the near edge and its midpoint with the same stop.
    const mid = (z.top + z.bottom) / 2;
    const entryZone = { from: entry, to: buy ? Math.min(entry, mid) : Math.max(entry, mid) };
    return { tooFar: false, entryType, entry, stopLoss, gap, edge, entryZone };
  }

  // Candle length in minutes — declared, else inferred from the data's spacing.
  candleMinutes(chronological) {
    if (this.timeframeMin > 0) return this.timeframeMin;
    const n = chronological.length;
    if (n >= 2) {
      const d = parseCandleTime(chronological[n - 1].datetime) - parseCandleTime(chronological[n - 2].datetime);
      if (d > 0) return Math.round(d / 60000);
    }
    return 15;
  }

  // =========================================================================
  // SIGNAL GENERATION
  // =========================================================================

  generateSetup(ohlcvData, currentPrice, symbol = 'EUR/USD', options = {}) {
    const asOf = options.asOf ? parseCandleTime(options.asOf) : new Date();
    // Hard gate, checked first since it needs no candle data at all:
    // outside all three session windows (London, overlap, New York), the
    // bot stays dormant — no analysis runs, not just a capped score.
    const killZone = this.getKillZoneStatus(asOf);
    if (!killZone.inZone) {
      return {
        signal: 'HOLD',
        score: 0,
        setupType: null,
        currentPrice,
        suggestedEntry: null, stopLoss: null, takeProfit: null,
        killZone,
        error: 'OUTSIDE_SESSION_HOURS',
        detail: `Outside active session hours. Sessions: ${killZone.sessions.map(s => `${s.name} (${s.windowUtc})`).join(', ')}`,
        timestamp: new Date().toISOString()
      };
    }

    const minCandles = this.liquidityLookback + this.swingWidth * 2 + 5;
    if (!ohlcvData || ohlcvData.length < minCandles) {
      return {
        signal: 'HOLD',
        score: 0,
        suggestedEntry: null, stopLoss: null, takeProfit: null,
        error: 'INSUFFICIENT_DATA',
        detail: 'Insufficient data for analysis. Need at least ' + minCandles + ' candles.',
        timestamp: new Date().toISOString()
      };
    }

    const chronological = [...ohlcvData].reverse(); // oldest-first
    const atr = this.calculateATR(ohlcvData, 14);
    const htf = this.resolveHTFBias(this.biasWindow > 0 ? chronological.slice(-this.biasWindow) : chronological);

    const swings = this.findSwings(chronological, this.swingWidth);
    const { buySideLiquidity, sellSideLiquidity } = this.findLiquidityLevels(chronological, swings);

    const pools = this.liqPools ? this.findPools(chronological) : null;
    // With pools on, a sweep of the Asian range or the previous day's high/low counts too;
    // the most recent sweep wins.
    const pickSweep = (cands, dir) => {
      let best = { detected: false };
      for (const lvl of cands) {
        const sw = this.detectSweep(chronological, lvl, dir);
        if (sw.detected && (!best.detected || sw.index > best.index)) best = { ...sw, levelName: lvl.name || 'swing' };
      }
      return best;
    };
    const bullishSweep = pools
      ? pickSweep([sellSideLiquidity, pools.asianLow, pools.pdl].filter(Boolean), 'bullish')
      : this.detectSweep(chronological, sellSideLiquidity, 'bullish');
    const bearishSweep = pools
      ? pickSweep([buySideLiquidity, pools.asianHigh, pools.pdh].filter(Boolean), 'bearish')
      : this.detectSweep(chronological, buySideLiquidity, 'bearish');
    const bullishCHoCH = this.detectCHoCH(chronological, swings, bullishSweep, 'bullish', atr);
    const bearishCHoCH = this.detectCHoCH(chronological, swings, bearishSweep, 'bearish', atr);

    // Lighter continuation path — catches a pullback-and-resume within an
    // existing trend even when nothing actually got swept.
    const bullishPullback = this.detectPullback(chronological, swings, 'bullish');
    const bearishPullback = this.detectPullback(chronological, swings, 'bearish');

    const fvgs = this.detectFVGs(chronological);
    const fvgsWithInversions = this.detectInversions(chronological, fvgs);
    const bullishZone = this.findActiveZone(fvgsWithInversions, currentPrice, 'bullish', atr);
    const bearishZone = this.findActiveZone(fvgsWithInversions, currentPrice, 'bearish', atr);

    // Market Structure score takes whichever is stronger: a confirmed
    // liquidity-sweep reversal, or a confirmed pullback-and-resume
    // continuation. Either one is a legitimate, separate entry type.
    function scoreStructure(sweep, choch, pullback) {
      let sweepScore = 0;
      if (sweep.detected && choch.confirmed) sweepScore = 50;
      else if (sweep.detected) sweepScore = 25;

      let pullbackScore = 0;
      if (pullback.detected && pullback.confirmed) pullbackScore = 45; // slightly under a confirmed sweep — less decisive by nature
      else if (pullback.detected) pullbackScore = 20;

      if (sweepScore >= pullbackScore) {
        return { score: sweepScore, type: 'reversal', sweep, choch };
      }
      return { score: pullbackScore, type: 'continuation', pullback };
    }

    function scoreDirection(sweep, choch, pullback, zone) {
      const structure = scoreStructure(sweep, choch, pullback);
      let zoneScore = 0;
      if (zone.found) {
        if (zone.quality === 'confluence') zoneScore = 50;
        else if (zone.quality === 'inversion') zoneScore = 42;
        else zoneScore = 35;
      }
      return { structureScore: structure.score, structureType: structure.type, zoneScore, total: structure.score + zoneScore };
    }

    const sides = {
      BUY:  { sweep: bullishSweep, choch: bullishCHoCH, pullback: bullishPullback, zone: bullishZone, scoring: scoreDirection(bullishSweep, bullishCHoCH, bullishPullback, bullishZone) },
      SELL: { sweep: bearishSweep, choch: bearishCHoCH, pullback: bearishPullback, zone: bearishZone, scoring: scoreDirection(bearishSweep, bearishCHoCH, bearishPullback, bearishZone) }
    };

    // The higher-timeframe bias DECIDES the direction. The old code picked
    // whichever side scored higher first and only then checked the HTF — so a
    // strong counter-trend pattern (which can never trade) masked a perfectly
    // valid with-trend setup and forced a HOLD. With no clear bias there is no
    // tradable direction; we still evaluate the stronger side for display.
    const tradeDirection = htf.bias === 'bullish' ? 'BUY' : htf.bias === 'bearish' ? 'SELL' : null;
    const htfAgrees = tradeDirection !== null;
    const direction = tradeDirection || (sides.BUY.scoring.total >= sides.SELL.scoring.total ? 'BUY' : 'SELL');
    const { sweep, choch, pullback, zone, scoring } = sides[direction];

    // ── Premium / discount + order block (optional refinements) ──
    const pd = this.pdMode > 0 ? this.premiumDiscount(chronological, currentPrice) : null;
    const pdAligned = pd ? (direction === 'BUY' ? pd.position <= 0.5 : pd.position >= 0.5) : null;
    const ob = (this.obMode > 0 && zone.found) ? this.findOrderBlock(chronological, zone.zone, direction === 'BUY') : null;
    const obOverlap = !!(ob && ob.bottom <= zone.zone.top && ob.top >= zone.zone.bottom);
    let softAdj = 0;
    if (this.pdMode === 1 && pd) softAdj += pdAligned ? this.softPoints : -this.softPoints;
    if (this.obMode === 1 && zone.found && obOverlap) softAdj += this.softPoints;

    const mom = this.momentumMode > 0 ? this.momentumCheck(chronological, direction, atr, scoring.structureType === 'reversal') : null;
    if (mom) softAdj += mom.adj;

    const baseConfidence = htfAgrees ? scoring.total : Math.min(scoring.total, 50);
    const confidence = Math.max(0, Math.min(100, baseConfidence + softAdj));

    let signal = 'HOLD';
    const threshold = parseFloat(this.signalThreshold ?? 57);
    if (confidence > threshold && htfAgrees) signal = direction;

    const isReversal = scoring.structureType === 'reversal';
    const structureDetail = isReversal
      ? (choch.confirmed
          ? `Liquidity swept at ${sweep.sweptPrice?.toFixed(5)}${sweep.levelName && sweep.levelName !== 'swing' ? ' (' + sweep.levelName + ')' : ''}, change of character confirmed (reversal entry)`
          : sweep.detected
            ? `Liquidity swept at ${sweep.sweptPrice?.toFixed(5)}, not yet confirmed by a change of character`
            : 'No liquidity sweep detected')
      : (pullback.confirmed
          ? `Pullback to ${pullback.extremePrice?.toFixed(5)} resumed in trend direction (continuation entry)`
          : pullback.detected
            ? `Pullback to ${pullback.extremePrice?.toFixed(5)} detected, resumption not yet confirmed`
            : 'No sweep or pullback pattern detected');

    const criteria = [
      {
        name: 'Market Structure (Sweep+CHoCH or Pullback)',
        passed: scoring.structureScore > 0,
        detail: structureDetail,
        weight: 50,
        score: scoring.structureScore
      },
      {
        name: 'Fair Value Gap / Inversion',
        passed: scoring.zoneScore > 0,
        detail: !zone.found ? 'No relevant FVG near current price'
          : zone.quality === 'confluence' ? 'FVG and inversion FVG overlapping — highest-confidence zone'
          : zone.quality === 'inversion' ? 'Inversion FVG near current price'
          : 'Plain FVG near current price',
        weight: 50,
        score: scoring.zoneScore
      },
      {
        name: 'Higher-Timeframe Bias',
        passed: htfAgrees,
        detail: `HTF bias: ${htf.bias} (${htf.reason}). ${htfAgrees ? 'Trading with the higher-timeframe trend.' : 'No clear higher-timeframe direction — capped at HOLD.'}`,
        weight: 0, // gate, not scored directly
        score: 0
      }
    ];
    if (pd) {
      criteria.push({
        name: 'Premium / Discount',
        passed: !!pdAligned,
        detail: `Price is at ${Math.round(pd.position * 100)}% of the last ${this.pdHours}h range (${pd.zone}). ${direction === 'BUY' ? 'Buys belong in discount.' : 'Sells belong in premium.'}${this.pdMode === 1 ? ` Score ${pdAligned ? '+' : '-'}${this.softPoints}.` : (pdAligned ? '' : ' Blocked (hard filter).')}`,
        weight: 0, score: this.pdMode === 1 ? (pdAligned ? this.softPoints : -this.softPoints) : 0
      });
    }
    if (this.obMode > 0 && zone.found) {
      criteria.push({
        name: 'Order Block',
        passed: obOverlap,
        detail: obOverlap ? 'The FVG sits inside an order block.' : 'No order block overlaps this FVG.',
        weight: 0, score: this.obMode === 1 && obOverlap ? this.softPoints : 0
      });
    }

    // ── ENTRY / SL / TP ──
    let suggestedEntry = null, stopLoss = null, takeProfit = null;
    let tp1 = null, tp2 = null, tp3 = null, tp3Note = null;
    let entryType = null, tpBasis = 'atr', rrActual = null, rejectReason = null;

    // Structural target = opposing liquidity. BUY aims at buy-side liquidity;
    // SELL aims at sell-side liquidity. If the level is already passed/too
    // close, resolveTakeProfit falls back to an ATR target — never SL x RR.
    let structuralTarget = direction === 'BUY'
      ? (buySideLiquidity ? buySideLiquidity.price : null)
      : (sellSideLiquidity ? sellSideLiquidity.price : null);
    // With pools on, aim at the NEAREST pool of liquidity ahead of price (Asian range,
    // previous-day high/low or the swing level) instead of only the swing level.
    if (pools) {
      const sign = direction === 'BUY' ? 1 : -1;
      const ahead = (direction === 'BUY' ? [buySideLiquidity, pools.asianHigh, pools.pdh] : [sellSideLiquidity, pools.asianLow, pools.pdl])
        .filter(Boolean).map(l => l.price).filter(px => (px - currentPrice) * sign > atr * 0.25);
      if (ahead.length) structuralTarget = ahead.reduce((a, b) => (Math.abs(a - currentPrice) <= Math.abs(b - currentPrice) ? a : b));
    }

    // Entry/SL are anchored to an FVG zone. With a low SIGNAL_THRESHOLD,
    // structure alone can clear the bar with no zone — there is then no
    // entry to build, so it can't be a trade.
    if (signal !== 'HOLD' && !zone.found) {
      signal = 'HOLD';
      rejectReason = 'No FVG entry zone near price';
    }

    // ── Optional hard filters (each only acts when switched on) ──
    if (signal !== 'HOLD' && this.pdMode === 2 && pd && !pdAligned) {
      signal = 'HOLD';
      rejectReason = `${direction === 'BUY' ? 'Buying in premium' : 'Selling in discount'} (${Math.round(pd.position * 100)}% of the ${this.pdHours}h range)`;
    }
    if (signal !== 'HOLD' && this.obMode === 2 && !obOverlap) {
      signal = 'HOLD';
      rejectReason = 'The FVG is not inside an order block';
    }
    // ── Scalp v7 hard gates: a high score can never buy back a failed mandatory condition ──
    if (signal !== 'HOLD' && this.minAtrPrice > 0 && atr < this.minAtrPrice) {
      signal = 'HOLD';
      rejectReason = `Market too quiet: 5m ATR is ${(atr / 0.0001).toFixed(1)} pips (min ${(this.minAtrPrice / 0.0001).toFixed(1)}) — the spread would eat the move`;
    } else if (signal !== 'HOLD' && this.maxAtrPrice > 0 && atr > this.maxAtrPrice) {
      signal = 'HOLD';
      rejectReason = `Market too volatile: 5m ATR is ${(atr / 0.0001).toFixed(1)} pips (max ${(this.maxAtrPrice / 0.0001).toFixed(1)}) — likely a news spike, wait for it to settle`;
    }
    if (signal !== 'HOLD' && this.requireConfirmed) {
      const confirmed = isReversal ? !!choch.confirmed : !!(pullback.detected && pullback.confirmed);
      if (!confirmed) {
        signal = 'HOLD';
        rejectReason = isReversal
          ? 'Liquidity swept but no confirmed change of character (displacement + close beyond the level) yet'
          : 'Pullback seen but the resumption is not confirmed yet';
        criteria.push({ name: 'Confirmed Structure (hard gate)', passed: false, detail: rejectReason, weight: 0, score: 0 });
      }
    }
    if (mom) {
      criteria.push({
        name: 'Momentum (EMA 9/21 + RSI)', passed: !mom.reject,
        detail: mom.reject ? `Rejected: ${mom.reject}.` : `EMA9/21 ${mom.aligned ? 'aligned' : 'not aligned'}, EMA21 slope ${mom.slopeAtr} ATR, RSI ${mom.rsi}. Score ${mom.adj >= 0 ? '+' : ''}${mom.adj}.`,
        weight: 0, score: mom.adj
      });
      if (signal !== 'HOLD' && mom.reject) { signal = 'HOLD'; rejectReason = mom.reject; }
    }
    if (signal !== 'HOLD' && this.newsMode) {
      const nb = checkBlackout(asOf, this.newsBefore, this.newsAfter);
      if (nb.blocked) {
        signal = 'HOLD';
        rejectReason = `News blackout: ${nb.event} ${nb.minutes < 0 ? 'in ' + (-nb.minutes) + ' min' : nb.minutes + ' min ago'}`;
        criteria.push({ name: 'News', passed: false, detail: rejectReason, weight: 0, score: 0 });
      }
    }

    let entryExtras = {};
    if (signal !== 'HOLD' && zone.found) {
      const z = zone.zone;
      // Invalidation anchor depends on which structure type fired: a reversal
      // invalidates beyond the sweep's wick; a continuation invalidates at
      // the pullback's own extreme.
      const anchor = isReversal ? (sweep.extreme ?? sweep.sweptPrice) : pullback.extremePrice;
      const plan = this.resolveEntry(direction, z, currentPrice, atr, anchor);

      if (plan.tooFar) {
        rejectReason = `FVG zone is ${(plan.gap / atr).toFixed(1)} ATR away — too far to wait for (max ${this.maxLimitAtr}). Revisit when price pulls back to ${plan.edge.toFixed(5)}`;
        signal = 'HOLD';
        criteria.push({ name: 'Entry Distance', passed: false, detail: rejectReason, weight: 0, score: 0 });
      } else {
        suggestedEntry = plan.entry;
        entryType = plan.entryType;
        stopLoss = plan.stopLoss;

        const tfMinNow = this.candleMinutes(chronological);
        const targets = this.buildTargets({ direction, entry: suggestedEntry, stopLoss, atr, structuralTarget, swings, confidence, htfAgrees, tfMin: tfMinNow });
        if (!targets) {
          rejectReason = 'Could not place TP1/TP2 in a valid order from this entry and stop';
        } else {
          tp1 = targets.tp1; tp2 = targets.tp2; tp3 = targets.tp3; tp3Note = targets.tp3Note;
          takeProfit = finalTarget(this.tpPlan, { tp1, tp2, tp3 });      // the target the chosen exit plan aims for
          tpBasis = targets.tpBasis;
        }

        // ── Trade-quality gates (always judged on TP2 so every exit plan sees the same trades) ──
        const risk = Math.abs(suggestedEntry - stopLoss);
        const reward = targets ? Math.abs(tp2 - suggestedEntry) : 0;
        rrActual = risk > 0 ? Math.abs(takeProfit - suggestedEntry) / risk : 0;
        const rrGate = risk > 0 ? reward / risk : 0;
        const spreadPct = risk > 0 ? (2 * this.spreadHalf / risk) * 100 : 0;
        if (rejectReason) {
          // targets could not be placed (reason already set)
        } else if (!(atr > 0) || !(risk > 0)) {
          rejectReason = 'Could not build a valid stop (no volatility data)';
        } else if (risk > atr * this.maxSlAtrMult) {
          rejectReason = `Stop is ${(risk / atr).toFixed(1)} ATR away — wider than the ${this.maxSlAtrMult} ATR limit`;
        } else if (this.maxSpreadRiskPct > 0 && spreadPct > this.maxSpreadRiskPct) {
          rejectReason = `The spread (~${(2 * this.spreadHalf / 0.0001).toFixed(1)} pips) would eat ${Math.round(spreadPct)}% of a ${(risk / 0.0001).toFixed(1)}-pip stop (limit ${this.maxSpreadRiskPct}%) — stop too tight to trade`;
        } else if (rrGate < this.minRR) {
          rejectReason = `Reward:risk is only 1:${rrGate.toFixed(2)} — below the 1:${this.minRR} minimum`;
        }
        if (rejectReason) {
          signal = 'HOLD';
          criteria.push({ name: 'Trade Quality (stop width / R:R)', passed: false, detail: `Setup pattern found but rejected: ${rejectReason}.`, weight: 0, score: 0 });
        } else {
          criteria.push({ name: 'Trade Quality (stop width / R:R)', passed: true, detail: `Stop ${(risk / atr).toFixed(1)} ATR (${(risk / 0.0001).toFixed(1)} pips), spread ${Math.round(spreadPct)}% of it, TP1 1:${(Math.abs(tp1 - suggestedEntry) / risk).toFixed(2)}, TP2 1:${rrGate.toFixed(2)}${tp3 ? ', TP3 1:' + (Math.abs(tp3 - suggestedEntry) / risk).toFixed(2) : ''}.`, weight: 0, score: 0 });

          // Order lifetime. The signal exists once the last candle has closed; a
          // limit stays valid for `entryTtlBars` candles, a market entry for one.
          // A limit is also void if price runs to the target without ever filling it.
          const tfMs = this.candleMinutes(chronological) * 60000;
          const lastStart = parseCandleTime(chronological[chronological.length - 1].datetime).getTime();
          const nowMs = asOf.getTime();
          const signalAtMs = Number.isFinite(lastStart) ? Math.min(lastStart + tfMs, nowMs) : nowMs;
          const bars = entryType === 'limit' ? this.entryTtlBars : 1;
          entryExtras = {
            signalAt: new Date(signalAtMs).toISOString(),
            entryExpiresAt: new Date(signalAtMs + bars * tfMs).toISOString(),
            entryTtlBars: bars,
            entryCancelAt: entryType === 'limit' ? parseFloat(tp1.toFixed(5)) : null,   // price reaching TP1 before the limit fills voids it
            entryZone: { from: parseFloat(plan.entryZone.from.toFixed(5)), to: parseFloat(plan.entryZone.to.toFixed(5)) },
            entryGapAtr: parseFloat((Math.max(0, plan.gap) / atr).toFixed(2)),
            // the setup is dead if a candle CLOSES beyond the far edge of the gap before the order fills
            entryInvalidateAt: parseFloat((direction === 'BUY' ? z.bottom : z.top).toFixed(5)),
            fvgRankScore: zone.rank != null ? parseFloat(zone.rank.toFixed(1)) : null
          };
        }
      }
    }

    // A HOLD should always say WHY (the watcher/dashboard show this).
    if (signal === 'HOLD' && !rejectReason) {
      if (!htfAgrees) rejectReason = 'No clear higher-timeframe direction';
      else if (scoring.structureScore === 0) rejectReason = 'No liquidity sweep or pullback-and-resume yet';
      else if (!zone.found) rejectReason = `Structure is forming, but no FVG within ${this.maxLimitAtr} ATR of price yet`;
      else rejectReason = `Score ${Math.round(confidence)}% is not above the ${threshold}% threshold`;
    }

    const isTrade = signal !== 'HOLD';
    const r2 = v => (v === null || v === undefined || !Number.isFinite(v)) ? null : parseFloat(v.toFixed(2));   // ratios
    const rp = v => (v === null || v === undefined || !Number.isFinite(v)) ? null : parseFloat(v.toFixed(5));   // prices (EUR/USD = 5 decimals)
    const passedCount = criteria.filter(c => c.passed && c.weight > 0).length;
    const lastCandle = chronological[chronological.length - 1];

    const setup = {
      symbol,
      engine: this.engineTag,
      signal,
      setupType: isTrade ? scoring.structureType : null, // 'reversal' or 'continuation'
      score: Math.round(confidence),
      passedCriteria: passedCount,
      totalCriteria: 2, // HTF bias + trade-quality are gates, not scoreable criteria
      currentPrice,
      entryType: isTrade ? entryType : null,
      suggestedEntry: isTrade ? rp(suggestedEntry) : null,
      stopLoss: isTrade ? rp(stopLoss) : null,
      takeProfit: isTrade ? rp(takeProfit) : null,            // what the chosen exit plan aims for
      tp1: isTrade ? rp(tp1) : null,
      tp2: isTrade ? rp(tp2) : null,
      tp3: isTrade ? rp(tp3) : null,
      tp3Note: isTrade ? tp3Note : null,
      tpPlan: isTrade ? this.tpPlan : null,
      partialPct: isTrade ? this.partialPct : null,
      riskDistance: isTrade ? rp(Math.abs(suggestedEntry - stopLoss)) : null,
      rrTp1: isTrade && tp1 !== null ? r2(Math.abs(tp1 - suggestedEntry) / Math.abs(suggestedEntry - stopLoss)) : null,
      rrTp2: isTrade && tp2 !== null ? r2(Math.abs(tp2 - suggestedEntry) / Math.abs(suggestedEntry - stopLoss)) : null,
      rrTp3: isTrade && tp3 ? r2(Math.abs(tp3 - suggestedEntry) / Math.abs(suggestedEntry - stopLoss)) : null,
      // Real reward:risk of THIS setup (this used to print the legacy
      // RR_RATIO setting, which TP no longer uses — so it was always wrong).
      riskRewardRatio: isTrade && rrActual !== null ? `1:${rrActual.toFixed(2)}` : null,
      rrActual: isTrade ? r2(rrActual) : null,
      rejectReason,
      premiumDiscount: pd ? { position: parseFloat(pd.position.toFixed(2)), zone: pd.zone, hours: this.pdHours } : null,
      ...entryExtras,
      tpBasis: isTrade ? tpBasis : null,
      tpAnchor: isTrade ? structuralTarget : null,
      // Stable identity for "the same setup" (direction + the FVG it trades
      // from) so the watcher/log don't alert or record it twice.
      signalKey: isTrade ? `${this.keyPrefix}|${signal}|${chronological[zone.zone.formedAt]?.datetime ?? zone.zone.formedAt}` : null,
      candleTime: lastCandle ? lastCandle.datetime : null,
      killZone,
      htfBias: htf,
      indicators: {
        atr: parseFloat(atr.toFixed(5)),
        buySideLiquidity: buySideLiquidity ? parseFloat(buySideLiquidity.price.toFixed(5)) : null,
        sellSideLiquidity: sellSideLiquidity ? parseFloat(sellSideLiquidity.price.toFixed(5)) : null,
        zoneQuality: zone.found ? zone.quality : null
      },
      criteria,
      timestamp: new Date().toISOString()
    };

    this.lastSignal = setup;
    return setup;
  }
}

module.exports = StrategyEngine;
