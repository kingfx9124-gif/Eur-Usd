/**
 * backtestEngine.js — Walk-forward backtest for ICT / Scalping strategies
 * =========================================================================
 * Replays historical candles bar-by-bar with no look-ahead: a signal is
 * generated from candles that have CLOSED, and can only be acted on from the
 * NEXT bar onward.
 *
 * Realism fixes in this version:
 *  - Candle times are parsed as UTC (the session gate used to depend on the
 *    server's timezone, so the same data gave different results on different
 *    machines). The session check uses the bar's CLOSE time — when the signal
 *    could actually have been seen.
 *  - Market-style entries (scalp, or ICT with price already in the zone) fill
 *    at the NEXT bar's open, not at a price the bar may never have traded.
 *    Limit entries fill at the limit (or the open if it gaps through it).
 *  - A pending order is cancelled if the next bar opens beyond its stop.
 *  - Gaps through a stop fill at the open, not at the stop price.
 *  - Costs apply on both sides (half-spread each way, slippage on market
 *    entries and stop exits), not just on entry.
 *  - The same setup (signalKey) can't be re-entered right after it stopped
 *    out or expired — previously the identical pattern re-fired every bar.
 *  - Each bar only sees the same candle window the live bot sees, so the
 *    backtest and the live signals are computed from comparable data.
 *  - Infinity profit factor no longer serialises to null in JSON.
 *  - Builds its engine through engineFactory — the SAME code path the live bot
 *    and watcher use — so "scalp" backtests the model that actually runs live.
 *  - Limit orders follow real execution: a BUY limit fills on the ASK (needs the
 *    bid to come down to limit − spread), a SELL limit on the BID; they fill AT
 *    the limit (no extra half-spread on top), live for the setup's own
 *    entryTtlBars, and are void if price runs to the target without filling.
 */

const { createEngine, scalpUsesEma } = require('./engineFactory');
const { parseCandleTime, timeframeMinutes } = require('./timeUtils');
const tradeSim = require('./tradeSim');

const UNITS_PER_LOT = 100000; // 1 standard lot of EUR/USD = 100,000 EUR → $100,000 per 1.0000 move ($10 per pip)

class BacktestEngine {
  /**
   * @param {object} settings  Engine config (same shape as toEngineConfig output)
   * @param {object} options   { spread, slippage, startingBalance, riskPerTrade, mode,
   *                             pendingTtlBars, viewWindow, timeframe }
   */
  constructor(settings, options = {}) {
    this.settings = settings;
    this.mode = ['scalp', 'orb'].includes(options.mode) ? options.mode : 'ict';
    const fast = this.mode !== 'ict';
    this.spread = Number.isFinite(parseFloat(options.spread)) ? parseFloat(options.spread) : 0.00010;   // EUR/USD typical spread ~0.5-1.2 pips (0.0001 = 1 pip)
    this.slippage = Number.isFinite(parseFloat(options.slippage)) ? parseFloat(options.slippage) : 0.00002; // per market fill / stop exit
    this.startingBalance = Number.isFinite(parseFloat(options.startingBalance)) ? parseFloat(options.startingBalance) : 10000;
    this.riskPerTrade = Number.isFinite(parseFloat(options.riskPerTrade)) ? parseFloat(options.riskPerTrade) : 1; // % of balance risked per trade
    this.pendingTtlBars = parseInt(options.pendingTtlBars ?? 3);
    this.viewWindow = parseInt(options.viewWindow) || (fast ? 200 : 100);
    this.timeframe = options.timeframe || null;
  }

  /**
   * @param {Array} ohlcvNewestFirst  Full candle array, newest-first (Twelve Data format)
   * @returns {object} Backtest report
   */
  run(ohlcvNewestFirst) {
    if (!ohlcvNewestFirst || ohlcvNewestFirst.length < 60) {
      return { error: 'Need at least 60 candles to run a meaningful backtest.' };
    }

    // Work oldest-first for the walk
    const chrono = [...ohlcvNewestFirst].reverse();
    const engine = createEngine(this.mode, this.settings, this.timeframe || (fast ? '5min' : '15min'));

    // Bar length (for "when did this bar close"). Prefer the declared
    // timeframe; otherwise infer it from the spacing of the data.
    let tfMin = this.timeframe ? timeframeMinutes(this.timeframe) : 0;
    if (!tfMin) {
      const d = parseCandleTime(chrono[1].datetime) - parseCandleTime(chrono[0].datetime);
      tfMin = d > 0 ? Math.round(d / 60000) : 15;
    }

    const trades = [];
    let balance = this.startingBalance;
    const equityCurve = [];
    let openTrade = null;
    let pendingOrder = null;
    let lastKey = null;          // signalKey of the most recent order we placed
    const counts = { signals: 0, filled: 0, expired: 0, cancelled: 0 };

    // Warm-up: strategy needs enough bars to find swings/FVGs/EMAs.
    const minBars = this.mode === 'orb' ? 70 : (this.mode === 'scalp' && scalpUsesEma(this.settings))
      ? Math.max(this.settings.SCALP_EMA_SLOW ?? 21, this.settings.SCALP_RSI_PERIOD ?? 14) + 10
      : (this.settings.LIQUIDITY_LOOKBACK ?? 40) + (this.settings.SWING_WIDTH ?? 2) * 2 + 10;

    const halfSpread = this.spread / 2;

    // Book a finished trade. R and P/L come from the shared trade simulation (all legs, partials included).
    const finalizeTrade = (t, bar) => {
      const pos = t.pos;
      const last = pos.legs[pos.legs.length - 1] || { price: t.entry, type: 'END' };
      const rMultiple = pos.realizedR;
      const pnl = rMultiple * t.riskAmount;
      balance += pnl;
      const { pos: _omit, ...rest } = t;
      trades.push({
        ...rest,
        exitPrice: parseFloat(last.price.toFixed(5)),
        exitReason: last.type,
        legs: pos.legs,
        reachedTp1: pos.touched.tp1, reachedTp2: pos.touched.tp2, reachedTp3: pos.touched.tp3,
        rMultiple: parseFloat(rMultiple.toFixed(2)),
        pnl: parseFloat(pnl.toFixed(2)),
        balanceAfter: parseFloat(balance.toFixed(2)),
        exitTime: bar.datetime
      });
    };

    for (let i = minBars; i < chrono.length; i++) {
      const bar = chrono[i];
      const open = parseFloat(bar.open);
      const high = parseFloat(bar.high);
      const low = parseFloat(bar.low);
      const close = parseFloat(bar.close);

      // ── 1. Try to fill a pending order (placed at the PREVIOUS bar's close) ──
      if (pendingOrder && !openTrade) {
        const p = pendingOrder;
        const buy = p.direction === 'BUY';
        const dir = buy ? 1 : -1;
        let fillRaw = null;
        let cancelled = false;

        // A gap beyond the scalp FVG far edge invalidates the limit before
        // it can fill. Ordinary intrabar movement through the zone is a fill.
        if (this.mode !== 'ict' && Number.isFinite(p.entryInvalidateAt) &&
            (buy ? open < p.entryInvalidateAt : open > p.entryInvalidateAt)) {
          cancelled = true;
        } else if (buy ? open <= p.stopLoss : open >= p.stopLoss) {
          // Opened beyond the stop → setup is already invalidated.
          cancelled = true;
        } else if (p.entryType === 'market') {
          fillRaw = open;
        } else if (buy) {
          // BUY limit fills on the ASK: the bid must come down to limit − spread.
          const trig = p.rawEntry - halfSpread;
          if (open <= trig) fillRaw = open + halfSpread;      // gapped through → fills at the (better) ask
          else if (low <= trig) fillRaw = p.rawEntry;
        } else {
          // SELL limit fills on the BID: price must rise to limit + half-spread (mid chart).
          const trig = p.rawEntry + halfSpread;
          if (open >= trig) fillRaw = open - halfSpread;
          else if (high >= trig) fillRaw = p.rawEntry;
        }

        // Price ran to the target without ever filling the limit → the idea is gone.
        if (!cancelled && fillRaw === null && p.entryType === 'limit' && (buy ? high >= p.tp1 : low <= p.tp1)) {
          cancelled = true;
        }

        if (cancelled) {
          counts.cancelled++;
          pendingOrder = null;
        } else if (fillRaw !== null) {
          // Market: pay the half-spread + slippage. Limit: the spread is already part of the
          // fill rule above (fillRaw is the actual fill price), so nothing extra is added.
          const entryPrice = p.entryType === 'market' ? fillRaw + dir * (halfSpread + this.slippage) : fillRaw;
          const riskDist = (entryPrice - p.stopLoss) * dir;
          if (riskDist > 0) {
            const lots = p.riskAmount / (riskDist * UNITS_PER_LOT);
            openTrade = {
              direction: p.direction,
              entry: parseFloat(entryPrice.toFixed(5)),
              stopLoss: p.stopLoss,
              takeProfit: p.takeProfit,
              tp1: p.tp1, tp2: p.tp2, tp3: p.tp3, plan: p.plan,
              pos: tradeSim.openPosition({ buy, entry: parseFloat(entryPrice.toFixed(5)), stopLoss: p.stopLoss, tp1: p.tp1, tp2: p.tp2, tp3: p.tp3, plan: p.plan, partialPct: p.partialPct }),
              riskAmount: p.riskAmount,
              lots: parseFloat(lots.toFixed(2)),
              score: p.score,
              setupType: p.setupType,
              mode: this.mode,
              entryType: p.entryType,
              signalTime: p.signalTime,
              entryTime: bar.datetime
            };
            counts.filled++;
          } else {
            counts.cancelled++;
          }
          pendingOrder = null;
        } else {
          p.ttl -= 1;
          if (p.ttl <= 0) { counts.expired++; pendingOrder = null; }
        }
      }

      // ── 2. Manage the open trade on this bar (stop checked before targets: conservative) ──
      if (openTrade) {
        const res = tradeSim.stepBar(openTrade.pos, bar, { half: halfSpread, slip: this.slippage });
        if (res.closed) {
          finalizeTrade(openTrade, bar);
          openTrade = null;
        }
      }

      // ── 3. Look for a new signal on the CLOSE of this bar (flat, nothing pending) ──
      if (!openTrade && !pendingOrder) {
        const from = Math.max(0, i + 1 - this.viewWindow);
        const newestFirst = chrono.slice(from, i + 1).reverse();   // engine expects newest-first
        const barCloseTime = new Date(parseCandleTime(bar.datetime).getTime() + tfMin * 60000);
        const setup = engine.generateSetup(newestFirst, close, 'EUR/USD', { asOf: barCloseTime });

        if ((setup.signal === 'BUY' || setup.signal === 'SELL') && setup.signalKey !== lastKey) {
          lastKey = setup.signalKey;
          counts.signals++;
          pendingOrder = {
            direction: setup.signal,
            entryType: setup.entryType || 'market',
            rawEntry: setup.suggestedEntry,
            stopLoss: setup.stopLoss,
            takeProfit: setup.takeProfit,
            tp1: setup.tp1 ?? setup.takeProfit, tp2: setup.tp2 ?? setup.takeProfit, tp3: setup.tp3 ?? null,
            plan: setup.tpPlan ?? 2, partialPct: setup.partialPct ?? 50,
            riskAmount: balance * (this.riskPerTrade / 100),
            score: setup.score,
            signalTime: bar.datetime,
            setupType: setup.setupType,
            entryInvalidateAt: Number.isFinite(Number(setup.entryInvalidateAt)) ? Number(setup.entryInvalidateAt) : null,
            ttl: Number.isFinite(setup.entryTtlBars) ? setup.entryTtlBars : this.pendingTtlBars
          };
        }
      }

      equityCurve.push({ t: bar.datetime, balance: parseFloat(balance.toFixed(2)) });
    }

    // Close any lingering open trade at the last close
    if (openTrade) {
      const last = chrono[chrono.length - 1];
      const dir = openTrade.direction === 'BUY' ? 1 : -1;
      tradeSim.forceClose(openTrade.pos, parseFloat(last.close) - dir * halfSpread, last, 'END');
      finalizeTrade(openTrade, last);
    }

    // ── Statistics ──
    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    const grossProfit = wins.reduce((a, t) => a + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
    const maxDrawdown = this._maxDrawdown(equityCurve.map(e => e.balance));
    const expectancyR = trades.length ? trades.reduce((a, t) => a + t.rMultiple, 0) / trades.length : 0;

    let streak = 0, maxLossStreak = 0;
    for (const t of trades) {
      if (t.pnl <= 0) { streak++; maxLossStreak = Math.max(maxLossStreak, streak); } else streak = 0;
    }

    const warnings = [];
    if (trades.length < 30) {
      warnings.push(`Only ${trades.length} trade(s) — too few to say anything reliable about win rate or profit factor. Aim for 30+ (more candles or a looser setting).`);
    }
    if (counts.signals > 0 && counts.filled / counts.signals < 0.5) {
      warnings.push(`Only ${counts.filled} of ${counts.signals} signals ever filled (limit entries that price never came back to). That's realistic, but it means the live bot will also alert on setups you can't always get.`);
    }

    // Does a higher score really win more? (the score is a checklist, not a probability)
    const bucketDefs = [['under 60', 0, 59], ['60-79', 60, 79], ['80-100', 80, 100]];
    const scoreBuckets = bucketDefs.map(([label, lo, hi]) => {
      const t = trades.filter(x => Number.isFinite(x.score) && x.score >= lo && x.score <= hi);
      const w = t.filter(x => x.pnl > 0).length;
      return { label, trades: t.length, winRate: t.length ? parseFloat(((w / t.length) * 100).toFixed(1)) : null,
               avgR: t.length ? parseFloat((t.reduce((a, x) => a + x.rMultiple, 0) / t.length).toFixed(2)) : null };
    });
    // How the filled trades were entered (limit orders vs market) and how often each kind of order filled
    const entryStats = { signals: counts.signals, filled: counts.filled, expired: counts.expired, cancelled: counts.cancelled,
      fillRatePct: counts.signals ? parseFloat(((counts.filled / counts.signals) * 100).toFixed(1)) : null };

    return {
      scoreBuckets, entryStats,
      mode: this.mode,
      timeframe: this.timeframe,
      candlesTested: chrono.length - minBars,
      periodFrom: chrono[minBars]?.datetime || null,
      periodTo: chrono[chrono.length - 1]?.datetime || null,
      startingBalance: this.startingBalance,
      endingBalance: parseFloat(balance.toFixed(2)),
      totalReturnPct: parseFloat((((balance - this.startingBalance) / this.startingBalance) * 100).toFixed(2)),
      totalTrades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: trades.length ? parseFloat(((wins.length / trades.length) * 100).toFixed(1)) : 0,
      // JSON can't represent Infinity (it silently became null) → null + a label.
      profitFactor: grossLoss > 0 ? parseFloat((grossProfit / grossLoss).toFixed(2)) : null,
      profitFactorLabel: grossLoss > 0 ? String(parseFloat((grossProfit / grossLoss).toFixed(2))) : (grossProfit > 0 ? '∞' : '0'),
      expectancyR: parseFloat(expectancyR.toFixed(2)),
      maxConsecutiveLosses: maxLossStreak,
      maxDrawdownPct: maxDrawdown,
      avgWin: wins.length ? parseFloat((grossProfit / wins.length).toFixed(2)) : 0,
      avgLoss: losses.length ? parseFloat((grossLoss / losses.length).toFixed(2)) : 0,
      signalsGenerated: counts.signals,
      ordersFilled: counts.filled,
      ordersExpired: counts.expired,
      ordersCancelled: counts.cancelled,
      warnings,
      trades: trades.slice(-50),        // send last 50 to frontend
      equityCurve: equityCurve.filter((_, idx) => idx % 5 === 0), // downsample
      settingsUsed: this.settings
    };
  }

  _maxDrawdown(balances) {
    let peak = balances[0] || 0;
    let maxDD = 0;
    for (const b of balances) {
      if (b > peak) peak = b;
      const dd = peak > 0 ? ((peak - b) / peak) * 100 : 0;
      if (dd > maxDD) maxDD = dd;
    }
    return parseFloat(maxDD.toFixed(2));
  }
}

module.exports = BacktestEngine;
