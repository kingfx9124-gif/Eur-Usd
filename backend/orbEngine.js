/**
 * orbEngine.js — Opening-Range Retest scalper (EUR/USD, 5min)
 * ===========================================================
 * Based on the "5-minute scalping strategy" (Deevestments): mark the first 5-minute
 * candle of the session, wait for a break, DON'T chase — wait for the retest, then enter
 * on a confirmation candle, stop beyond the signal bar, target 1.5-2R.
 *
 * Forex has no single "open", so the opening range is the first 5m candle of the
 * LONDON open and the NEW YORK open (daylight-saving aware).
 *
 * The video's conditions, as hard rules here:
 *   1. Clear trend, not chop           -> Kaufman efficiency ratio of the last 24 candles
 *   2. Never closes beyond the open    -> a close back through the opening print kills the setup
 *   3. Break -> retest -> signal bar -> confirmation candle closing past the signal bar
 *   4. Retest within 30 min of the break, else momentum is gone
 *   5. Strong close, no big rejection wick on the confirmation candle
 *   6. In line with the 1H trend (built from the 5m candles)
 *   7. Context: news blackout, and a quiet / spiking-market ATR band
 * Stop = beyond the signal bar. TP1 = 1R, TP2 = 2R, TP3 = 3R.
 */
const { parseCandleTime } = require('./timeUtils');
const { checkBlackout } = require('./newsCalendar');

const numOr = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const PIP = 0.0001;
const pips = v => (v / PIP).toFixed(1);
const hhmm = ms => { const d = new Date(ms); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };

// ── daylight saving (UTC) ──
function lastSunday(y, m) { const d = new Date(Date.UTC(y, m + 1, 0)); d.setUTCDate(d.getUTCDate() - d.getUTCDay()); return d; }
function nthSunday(y, m, n) { const d = new Date(Date.UTC(y, m, 1)); const first = (7 - d.getUTCDay()) % 7; return new Date(Date.UTC(y, m, 1 + first + 7 * (n - 1))); }
function isUkDst(ms) { const d = new Date(ms), y = d.getUTCFullYear(); return ms >= lastSunday(y, 2).getTime() + 3600e3 && ms < lastSunday(y, 9).getTime() + 3600e3; }
function isUsDst(ms) { const d = new Date(ms), y = d.getUTCFullYear(); return ms >= nthSunday(y, 2, 2).getTime() + 7 * 3600e3 && ms < nthSunday(y, 10, 1).getTime() + 6 * 3600e3; }
// London 08:00 local, New York 08:00 ET (when the FX day turns over to US hours and 08:30 data hits)
const londonOpenHour = ms => isUkDst(ms) ? 7 : 8;
const nyOpenHour = ms => isUsDst(ms) ? 12 : 13;

class OrbEngine {
  constructor(config = {}) {
    this.london = Math.round(numOr(config.SC_ORB_LONDON, 1)) === 1;
    this.ny = Math.round(numOr(config.SC_ORB_NY, 1)) === 1;
    this.minRangeAtr = numOr(config.SC_ORB_MIN_RANGE_ATR, 0.4);
    this.maxRangeAtr = numOr(config.SC_ORB_MAX_RANGE_ATR, 2.5);
    this.retestMaxMin = numOr(config.SC_ORB_RETEST_MAX_MIN, 30);
    this.maxAgeMin = numOr(config.SC_ORB_MAX_AGE_MIN, 150);
    this.retestTolAtr = numOr(config.SC_ORB_RETEST_TOL_ATR, 0.25);
    this.minEr = numOr(config.SC_ORB_MIN_ER, 0.2);
    this.requireHtf = Math.round(numOr(config.SC_ORB_REQUIRE_HTF, 1)) === 1;
    this.slBufferAtr = numOr(config.SC_ORB_SL_BUFFER_ATR, 0.1);
    this.maxSlAtr = numOr(config.SC_ORB_MAX_SL_ATR, 2.0);
    this.maxWick = numOr(config.SC_ORB_MAX_WICK, 0.4);
    this.tp1R = numOr(config.SC_ORB_TP1_R, 1);
    this.tp2R = numOr(config.SC_ORB_TP2_R, 2);
    this.maxChaseAtr = 0.35;
    this.spreadHalf = numOr(config.SPREAD_HALF_USD, 0);
    this.minStop = numOr(config.MIN_STOP_USD, 0);
    this.tpPlan = Math.round(numOr(config.TP_PLAN, 3));
    this.partialPct = numOr(config.PARTIAL_PCT, 50);
    this.newsMode = Math.round(numOr(config.SC_NEWS_MODE, 1)) === 1;
    this.newsBefore = numOr(config.NEWS_BEFORE_MIN, 15);
    this.newsAfter = numOr(config.NEWS_AFTER_MIN, 5);
    this.minAtr = numOr(config.SC_MIN_ATR_PRICE, 0);
    this.maxAtr = numOr(config.SC_MAX_ATR_PRICE, 0);
  }

  atr(chrono, period = 14) {
    if (chrono.length < period + 1) return 0;
    let sum = 0;
    for (let i = chrono.length - period; i < chrono.length; i++) {
      const h = +chrono[i].high, l = +chrono[i].low, pc = +chrono[i - 1].close;
      sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    return sum / period;
  }

  // 1H trend from the 5m candles: hourly closes vs their EMA(8) and its slope.
  htfBias(chrono, tfMs) {
    const per = Math.max(1, Math.round(3600e3 / tfMs));
    const closes = [];
    for (let end = chrono.length; end - per >= 0; end -= per) closes.unshift(+chrono[end - 1].close);
    if (closes.length < 9) return { bias: 'neutral', note: 'not enough history' };
    const k = 2 / 9; let e = closes[0]; const emas = [e];
    for (let i = 1; i < closes.length; i++) { e = closes[i] * k + e * (1 - k); emas.push(e); }
    const n = closes.length - 1, slope = emas[n] - emas[n - 3];
    if (closes[n] > emas[n] && slope > 0) return { bias: 'bullish', note: '1H close above rising EMA' };
    if (closes[n] < emas[n] && slope < 0) return { bias: 'bearish', note: '1H close below falling EMA' };
    return { bias: 'neutral', note: '1H trend unclear' };
  }

  // Dashboard / credit-saver: ORB is only live from each session open until open + maxAge.
  getKillZoneStatus(now = new Date()) {
    const ms = now.getTime(), d = new Date(ms), y = d.getUTCFullYear(), mo = d.getUTCMonth(), da = d.getUTCDate();
    const list = [];
    if (this.london) list.push({ name: 'London open range', start: Date.UTC(y, mo, da, londonOpenHour(ms)) });
    if (this.ny) list.push({ name: 'New York open range', start: Date.UTC(y, mo, da, nyOpenHour(ms)) });
    const sessions = list.map(s => { const end = s.start + this.maxAgeMin * 60000;
      return { name: s.name, windowUtc: `${hhmm(s.start)}-${hhmm(end)} UTC`, active: ms >= s.start && ms < end }; });
    const active = sessions.find(s => s.active) || null;
    return { inZone: !!active, activeSession: active ? active.name : null,
      label: active ? `In Session (${active.name})` : 'Outside Opening-Range Windows',
      windowUtc: active ? active.windowUtc : null, sessions };
  }

  hold(base, stage, reason, extra = {}) {
    return { ...base, signal: 'HOLD', score: stage, rejectReason: reason, entryType: null, suggestedEntry: null, stopLoss: null,
      takeProfit: null, tp1: null, tp2: null, tp3: null, riskRewardRatio: null, signalKey: null, ...extra };
  }

  generateSetup(newestFirst, currentPrice, symbol = 'EUR/USD', options = {}) {
    const killZone = this.getKillZoneStatus(options.asOf ? parseCandleTime(options.asOf) : new Date());
    const base = { symbol, setupType: 'scalp', model: 'orb', engine: 'orb', currentPrice, killZone, passedCriteria: 0, totalCriteria: 7, criteria: [], timestamp: new Date().toISOString() };
    if (!killZone.inZone) return this.hold(base, 0, `ORB: outside the opening-range windows (${killZone.sessions.map(s => s.windowUtc).join(' | ')})`, { error: 'OUTSIDE_SESSION_HOURS' });
    if (!newestFirst || newestFirst.length < 60) return this.hold(base, 0, 'ORB: not enough candles yet', { error: 'INSUFFICIENT_DATA' });
    const chrono = [...newestFirst].reverse();
    const n = chrono.length;
    const t = i => parseCandleTime(chrono[i].datetime).getTime();
    const tfMs = t(n - 1) - t(n - 2);
    if (!(tfMs > 0) || Math.abs(tfMs - 300000) > 1000) return this.hold(base, 0, 'ORB: needs the 5min chart');
    const lastStart = t(n - 1);
    const asOf = options.asOf ? parseCandleTime(options.asOf) : new Date();
    const atr = this.atr(chrono);
    base.candleTime = chrono[n - 1].datetime;
    base.indicators = { atr: +atr.toFixed(5) };
    if (!(atr > 0)) return this.hold(base, 0, 'ORB: ATR unavailable');

    // ── which opening range is live? (most recent enabled session open, not older than maxAge) ──
    const day = new Date(lastStart); const y = day.getUTCFullYear(), mo = day.getUTCMonth(), d = day.getUTCDate();
    const opens = [];
    if (this.london) opens.push({ name: 'London', ms: Date.UTC(y, mo, d, londonOpenHour(lastStart)) });
    if (this.ny) opens.push({ name: 'New York', ms: Date.UTC(y, mo, d, nyOpenHour(lastStart)) });
    const live = opens.filter(o => o.ms <= lastStart && (lastStart - o.ms) / 60000 <= this.maxAgeMin).sort((a, b) => b.ms - a.ms)[0];
    if (!live) {
      const next = opens.filter(o => o.ms > lastStart).sort((a, b) => a.ms - b.ms)[0];
      return this.hold(base, 0, `ORB: no live opening range${next ? ` — next: ${next.name} open ${hhmm(next.ms)} UTC` : ' (London 07/08, NY 12/13 UTC)'}`);
    }
    let i0 = -1;
    for (let i = n - 1; i >= Math.max(0, n - 60); i--) { if (t(i) === live.ms) { i0 = i; break; } if (t(i) < live.ms) break; }
    if (i0 < 0) return this.hold(base, 0, `ORB: ${live.name} opening candle is missing from the data`);

    const c0 = chrono[i0];
    const rHigh = +c0.high, rLow = +c0.low, openPrint = +c0.open, rSize = rHigh - rLow;
    base.indicators = { ...base.indicators, session: live.name, rangeHigh: rHigh, rangeLow: rLow, openPrint };
    const tag = `${live.name} range ${rLow.toFixed(5)}–${rHigh.toFixed(5)} (${pips(rSize)} pips)`;
    if (rSize < this.minRangeAtr * atr) return this.hold(base, 5, `ORB: ${tag} is too small — noise, skipped`);
    if (rSize > this.maxRangeAtr * atr) return this.hold(base, 5, `ORB: ${tag} is too wide — the stop would be too big, skipped`);
    if (i0 === n - 1) return this.hold(base, 15, `ORB: ${tag} just printed — waiting for a 5m close beyond it`);

    // ── break ──
    let k = -1, dir = null;
    for (let i = i0 + 1; i < n; i++) {
      const c = +chrono[i].close;
      if (c > rHigh) { k = i; dir = 'BUY'; break; }
      if (c < rLow) { k = i; dir = 'SELL'; break; }
    }
    if (k < 0) return this.hold(base, 20, `ORB: ${tag} — waiting for a 5m close above ${rHigh.toFixed(5)} or below ${rLow.toFixed(5)}`);
    const buy = dir === 'BUY', sg = buy ? 1 : -1, level = buy ? rHigh : rLow;
    base.indicators.direction = dir;

    // Condition 2: price must not close back through the opening print
    for (let i = i0 + 1; i < n; i++) {
      const c = +chrono[i].close;
      if (buy ? c < openPrint : c > openPrint) return this.hold(base, 5, `ORB: price closed back through the opening print (${openPrint.toFixed(5)}) — setup invalid`);
    }
    // break must hold: no close back inside the range before the signal bar
    let s = -1;
    for (let j = k + 1; j < n; j++) {
      const cj = chrono[j], low = +cj.low, high = +cj.high, close = +cj.close;
      if (buy ? close <= level : close >= level) return this.hold(base, 5, 'ORB: breakout failed — closed back inside the opening range');
      const touched = buy ? low <= level + this.retestTolAtr * atr : high >= level - this.retestTolAtr * atr;
      if (touched) { s = j; break; }
    }
    const minsSinceBreak = (lastStart - t(k)) / 60000;
    if (s < 0) {
      if (minsSinceBreak > this.retestMaxMin) return this.hold(base, 5, `ORB: no retest within ${this.retestMaxMin} min of the break — momentum is gone, skipped`);
      return this.hold(base, 35, `ORB: broke ${buy ? 'up' : 'down'} at ${hhmm(t(k))} UTC — waiting for a pullback to retest ${level.toFixed(5)} (don't chase)`);
    }
    if ((t(s) - t(k)) / 60000 > this.retestMaxMin) return this.hold(base, 5, `ORB: retest came more than ${this.retestMaxMin} min after the break — skipped`);
    const sig = chrono[s];

    // ── confirmation: a candle that CLOSES beyond the signal bar's extreme ──
    let c = -1;
    for (let j = s + 1; j < n; j++) {
      const cl = +chrono[j].close;
      if (buy ? cl < +sig.low : cl > +sig.high) return this.hold(base, 5, 'ORB: price closed through the signal bar the wrong way — setup invalid');
      if (buy ? cl <= level : cl >= level) return this.hold(base, 5, 'ORB: closed back inside the opening range after the retest — skipped');
      if (buy ? cl > +sig.high : cl < +sig.low) { c = j; break; }
    }
    if (c < 0) return this.hold(base, 45, `ORB: retest signal bar at ${hhmm(t(s))} UTC — waiting for a candle to close ${buy ? 'above ' + (+sig.high).toFixed(5) : 'below ' + (+sig.low).toFixed(5)}`);
    if (n - 1 - c > 1) return this.hold(base, 10, `ORB: confirmation was ${n - 1 - c} candles ago — entry window passed, not chasing`);
    const conf = chrono[c];
    const cRange = +conf.high - +conf.low, cBody = Math.abs(+conf.close - +conf.open);
    const oppWick = buy ? +conf.high - Math.max(+conf.open, +conf.close) : Math.min(+conf.open, +conf.close) - +conf.low;
    const bodyRatio = cRange > 0 ? cBody / cRange : 0, wickRatio = cRange > 0 ? oppWick / cRange : 1;
    if ((buy ? +conf.close <= +conf.open : +conf.close >= +conf.open) || bodyRatio < 0.5 || wickRatio > this.maxWick)
      return this.hold(base, 50, `ORB: confirmation candle is weak (body ${(bodyRatio * 100).toFixed(0)}%, rejection wick ${(wickRatio * 100).toFixed(0)}%) — skipped per the no-big-wick rule`);
    if (Math.abs(currentPrice - +conf.close) > this.maxChaseAtr * atr) return this.hold(base, 50, 'ORB: price already ran from the confirmation close — not chasing');

    // ── context filters ──
    let er = 0; { const from = Math.max(1, n - 24); let net = Math.abs(+chrono[n - 1].close - +chrono[from - 1].close), path = 0;
      for (let i = from; i < n; i++) path += Math.abs(+chrono[i].close - +chrono[i - 1].close); er = path > 0 ? net / path : 0; }
    if (er < this.minEr) return this.hold(base, 50, `ORB: market is choppy (trend efficiency ${er.toFixed(2)} < ${this.minEr}) — the video's #1 rule is no chop`);
    const htf = this.htfBias(chrono, tfMs);
    base.indicators.htfBias = htf.bias;
    if (this.requireHtf && htf.bias !== (buy ? 'bullish' : 'bearish')) return this.hold(base, 50, `ORB: ${dir} setup is against / not backed by the 1H trend (${htf.bias}: ${htf.note})`);
    if (this.minAtr > 0 && atr < this.minAtr) return this.hold(base, 50, `ORB: market too quiet — 5m ATR ${pips(atr)} pips`);
    if (this.maxAtr > 0 && atr > this.maxAtr) return this.hold(base, 50, `ORB: market too volatile — 5m ATR ${pips(atr)} pips`);
    if (this.newsMode) {
      const nb = checkBlackout(asOf, this.newsBefore, this.newsAfter);
      if (nb.blocked) return this.hold(base, 50, `ORB: news blackout — ${nb.event} ${nb.minutes < 0 ? 'in ' + (-nb.minutes) + ' min' : nb.minutes + ' min ago'}`);
    }

    // ── stop / targets ──
    const entry = currentPrice;
    let stop = (buy ? +sig.low - this.slBufferAtr * atr : +sig.high + this.slBufferAtr * atr) - sg * this.spreadHalf;
    let risk = Math.abs(entry - stop);
    if (this.minStop > 0 && risk < this.minStop) { risk = this.minStop; stop = entry - sg * risk; }
    if (risk > this.maxSlAtr * atr) return this.hold(base, 50, `ORB: stop would be ${pips(risk)} pips (${(risk / atr).toFixed(1)} ATR) — too wide, skipped`);
    const tp = r => entry + sg * (r * risk - this.spreadHalf);
    const tp1 = tp(this.tp1R), tp2 = tp(this.tp2R), tp3 = tp(3);
    const rr = this.tp2R;

    let score = 65;
    score += 8;                                              // 1H aligned (or required off, still small credit)
    score += er >= 0.4 ? 5 : 0;
    score += bodyRatio >= 0.7 ? 4 : 0;
    score += (t(s) - t(k)) / 60000 <= 15 ? 3 : 0;
    score += (rSize >= 0.6 * atr && rSize <= 1.5 * atr) ? 5 : 0;
    score = Math.min(92, score);

    const signalAtMs = Math.min(lastStart + tfMs, asOf.getTime());
    const crit = [
      ['Opening range', true, tag],
      ['Clean break + retest', true, `Broke at ${hhmm(t(k))} UTC, retested ${level.toFixed(5)} at ${hhmm(t(s))} UTC`],
      ['Confirmation candle', true, `Closed ${buy ? 'above' : 'below'} the signal bar, body ${(bodyRatio * 100).toFixed(0)}%, wick ${(wickRatio * 100).toFixed(0)}%`],
      ['Not chop', true, `Efficiency ratio ${er.toFixed(2)}`],
      ['1H trend', true, `${htf.bias}: ${htf.note}`],
      ['Opening print respected', true, `No close beyond ${openPrint.toFixed(5)}`],
      ['Risk / reward', true, `Stop ${pips(risk)} pips, TP1 ${this.tp1R}R, TP2 ${this.tp2R}R`]
    ].map(([name, passed, detail]) => ({ name, passed, detail, weight: 0, score: 0 }));

    return {
      ...base, signal: dir, score: Math.round(score), rejectReason: null, passedCriteria: 7, criteria: crit,
      entryType: 'market', suggestedEntry: +entry.toFixed(5), stopLoss: +stop.toFixed(5), takeProfit: +tp2.toFixed(5),
      tp1: +tp1.toFixed(5), tp2: +tp2.toFixed(5), tp3: +tp3.toFixed(5), tpPlan: this.tpPlan, partialPct: this.partialPct,
      riskDistance: +risk.toFixed(5), riskRewardRatio: `1:${rr.toFixed(2)}`, rrActual: rr, tpBasis: 'r-multiple', tpAnchor: null,
      signalKey: `orb|${dir}|${live.name}|${c0.datetime}`,
      signalAt: new Date(signalAtMs).toISOString(), entryExpiresAt: new Date(signalAtMs + tfMs).toISOString(), entryTtlBars: 1, entryCancelAt: null,
      entryInvalidateAt: +(buy ? +sig.low : +sig.high).toFixed(5),
      indicators: { ...base.indicators, efficiency: +er.toFixed(2), htfBias: htf.bias }
    };
  }
}

module.exports = OrbEngine;
module.exports.londonOpenHour = londonOpenHour;
module.exports.nyOpenHour = nyOpenHour;
