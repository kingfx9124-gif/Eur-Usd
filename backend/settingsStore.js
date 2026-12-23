/**
 * settingsStore.js — Runtime strategy settings with defaults
 * ===========================================================
 * Three layers:
 *   DEFAULTS      → the settings the bot shipped with (immutable)
 *   activeSettings → what the LIVE bot is using right now
 *   draftSettings  → what you're tweaking in backtest mode (unsaved)
 *
 * "Go Live"   : draft → active  (live bot now uses your tweaked values)
 * "Reset"     : active → defaults
 */

const fs = require('fs');
const path = require('path');

const SETTINGS_FILE = process.env.SETTINGS_FILE_PATH || path.join(__dirname, 'settings.json');

const DEFAULTS = Object.freeze({
  SWING_WIDTH: 2,
  LIQUIDITY_LOOKBACK: 40,
  SWEEP_LOOKBACK: 10,
  PULLBACK_LOOKBACK: 12,
  FVG_LOOKBACK: 25,
  HTF_GROUP_SIZE: 4,
  RR_RATIO: 2,
  SL_BUFFER_ATR_MULT: 0.25,

  // Take-profit model: 1 = structural liquidity/ATR target (default), 2 = pure ATR target.
  // TP is intentionally not derived as SL x RR anymore.
  TP_MODE: 1,
  TP_ATR_MULT: 2.0,
  TP_MIN_ATR_MULT: 1.0,
  TP_MAX_ATR_MULT: 4.0,
  // Three separate active windows across the day — London-only (morning),
  // the London/NY overlap (afternoon), and New York-only after London
  // closes (evening). Outside all three, the bot is dormant: generateSetup
  // returns HOLD immediately without running the analysis.
  LONDON_START_UTC: 7,
  LONDON_END_UTC: 11,       // EUR/USD: London session 07-11 UTC; 11-12 is the lunch lull
  KILLZONE_START_UTC: 12,   // the overlap window (unchanged name/values — existing settings keep working)
  KILLZONE_END_UTC: 16,
  NEWYORK_START_UTC: 16,   // NY-only window DISABLED for EUR/USD (start = end): late NY is slow, spreads widen into the 21-22 UTC rollover
  NEWYORK_END_UTC: 16,
  SIGNAL_THRESHOLD: 57,   // score needed to fire BUY/SELL (was hardcoded 57)

  // Trade-quality gates: a pattern can score well and still be a bad trade.
  MIN_RR: 1.2,              // reject ICT setups whose reward:risk is below 1:MIN_RR
  MAX_SL_ATR_MULT: 3,     // reject ICT setups whose stop is wider than this many ATR

  // Entry model (applies to ICT and ICT-scalp). See StrategyEngine.resolveEntry.
  ENTRY_MARKET_ATR: 0.15,   // price within this many ATR of the FVG edge → enter at market now
  MAX_LIMIT_DIST_ATR: 1.0,  // FVG further than this many ATR from price → not a trade yet (stops far-away limits that never fill)
  ENTRY_SPREAD_ALLOW: 0.0001,  // price — BUY limits sit this far above the FVG edge so the ASK can reach them
  ENTRY_TTL_BARS: 3,        // a limit order is valid for this many candles, then it is void

  // Targets and the exit plan.
  //   TP_PLAN 1 = take everything at TP1 | 2 = hold everything to TP2 (original behaviour)
  //           3 = take PARTIAL_PCT % at TP1, stop to breakeven, rest to TP2 | 4 = same, rest runs to TP3
  TP_PLAN: 3,               // EUR/USD mean-reverts more than gold: bank half at TP1, stop to breakeven, rest to TP2
  PARTIAL_PCT: 50,
  TP1_R: 1.0,               // TP1 distance as a multiple of the stop distance
  TP3_MODE: 1,              // 1 = show a TP3 on longer, high-conviction setups (never on 5m scalps)
  TP3_MIN_SCORE: 70,
  TP3_MIN_R: 3,
  TP3_MAX_R: 6,
  TP3_MIN_TF_MIN: 15,       // TP3 only on charts of at least this many minutes per candle

  // Stop / entry protection.
  SPREAD_HALF_USD: 0.00005,    // half the typical gold spread: stops widened, targets pulled in by this much
  SL_ROUND_GUARD_USD: 0.00015,  // keep stops and targets this far on the safe side of round numbers (0 = off)
  ROUND_STEP_USD: 0.005,       // what counts as a round number
  MAX_SPREAD_RISK_PCT: 30,  // skip trades where the spread is more than this % of the stop distance (0 = off)
  MIN_STOP_USD: 0.0003,     // absolute minimum stop (price units): 0.0003 = 3 pips — anything tighter is inside EUR/USD noise + spread
  MIN_SL_ATR: 0.5,          // smallest stop allowed, in ATR (the original fixed value; raise to 1.0 to avoid tight noise stops)

  // Alert guards (they only decide which alerts you receive, never the strategy itself).
  OVERLAP_GUARD: 1,         // 1 = no new alert in a direction while a setup in that direction is still pending/running
  COOLDOWN_AFTER_SL_MIN: 15, // minutes to stay quiet in a direction after a setup there was stopped out (0 = off)

  // Strategy refinements — all OFF (0) by default = the original behaviour.
  // Turn them on one at a time and use "Compare filters" in the backtest to see if they help.
  KZ_MODE: 0,               // 1 = strict London/NY killzones in local market time (daylight-saving aware)
  KZ_LON_START: 8,          // London local hours
  KZ_LON_END: 10,
  KZ_NY_START: 8,           // New York local hours
  KZ_NY_END: 10,
  PD_MODE: 0,               // premium/discount vs the recent range: 1 = score bonus/penalty, 2 = hard filter
  PD_LOOKBACK_HOURS: 48,    // length of that range
  SOFT_POINTS: 10,          // score points used by the "soft" modes (PD_MODE 1, OB_MODE 1)
  MIN_SWEEP_USD: 0.00015,   // a sweep must go at least this far beyond the level (0.00015 = 1.5 pips) — filters spread-wick fake sweeps
  MSS_DISPLACEMENT_ATR: 0,  // the structure-shift candle body must be at least this many ATR (0 = off)
  OB_MODE: 0,               // order block: 1 = bonus when the FVG sits in one, 2 = required
  LIQ_POOLS: 1,             // 1 = Asian range + previous-day high/low count as liquidity (sweeps and targets)
  NEWS_MODE: 0,             // 1 = no new setups around CPI / NFP / FOMC
  NEWS_BEFORE_MIN: 15,
  NEWS_AFTER_MIN: 5,

  // Scalping mode.
  //   SCALP_MODEL 1 = ICT model on the scalp timeframe (what was backtested) — default
  //   SCALP_MODEL 2 = old EMA cross + RSI model
  SCALP_MODEL: 1,
  SCALP_HTF_GROUP_SIZE: 0,  // scalp candles per synthetic HTF candle; 0 = auto (60 / timeframe minutes → 12 on 5m)
  // EMA/RSI/ATR quick-trade model parameters (only used when SCALP_MODEL = 2)
  SCALP_EMA_FAST: 9,
  SCALP_EMA_SLOW: 21,
  SCALP_RSI_PERIOD: 14,
  SCALP_RSI_LONG_MIN: 52,
  SCALP_RSI_SHORT_MAX: 48,
  SCALP_SL_ATR_MULT: 0.8,
  SCALP_TP_ATR_MULT: 1.2,
  SCALP_MIN_SCORE: 60,
  SCALP_CROSS_LOOKBACK: 3,  // an EMA cross stays tradable for this many candles

  // ── SCALP v7 upgrade (5min structural scalper) — SCALP ONLY, never read by ICT ──
  // SC_UPGRADE 0 = scalp behaves exactly like V6 (instant rollback). 1 = upgraded rules below.
  SC_UPGRADE: 1,
  SC_SIGNAL_THRESHOLD: 65,      // scalp score needed (ICT keeps SIGNAL_THRESHOLD)
  SC_REQUIRE_CONFIRMED: 1,      // HARD gate: reversal needs sweep + CHoCH, continuation needs confirmed pullback-resume
  SC_MSS_DISPLACEMENT_ATR: 0.6, // structure-shift candle body must be >= this many ATR (0 = off)
  SC_FVG_RANK: 1,               // 1 = rank all FVGs (size, displacement, freshness, proximity) instead of taking the latest
  SC_FVG_MIN_ATR: 0.25,         // ignore gaps smaller than this many ATR (a sub-pip gap is inside the spread)
  SC_FVG_DISP_ATR: 0.5,         // the gap's middle (displacement) candle body must be >= this many ATR
  SC_FVG_FRESH: 1,              // 1 = reject gaps already filled past their 50% midpoint
  SC_MOMENTUM_MODE: 1,          // 1 = EMA9/21 + slope + RSI score adjust, and reject exhausted / chasing entries
  SC_EXTENDED_ATR: 2.5,         // reject if the last candle ran this many ATR in the trade direction
  SC_EMA_STRETCH_ATR: 3,        // reject if price is this many ATR beyond EMA21 in the trade direction
  SC_MAX_SL_ATR_MULT: 2,        // max stop width for scalps, in ATR (ICT keeps MAX_SL_ATR_MULT)
  SC_MIN_SL_ATR: 0.8,           // min stop width for scalps, in ATR
  SC_ENTRY_TTL_BARS: 2,         // scalp limit orders live this many 5m candles
  SC_MAX_LIMIT_DIST_ATR: 0.8,   // scalp zone must be within this many ATR of price
  SC_PD_MODE: 1,                // premium/discount as a score bonus/penalty for scalps (0 off, 2 hard)
  SC_NEWS_MODE: 1,              // no new scalps around CPI / NFP / FOMC
  SC_MIN_ATR_PRICE: 0.0003,     // EUR/USD: skip when 5m ATR is under this (0.0003 = 3 pips) — too quiet, the spread eats the move (0 = off)
  SC_MAX_ATR_PRICE: 0.0015,     // skip when 5m ATR is above this (0.0015 = 15 pips) — news spike / disorderly (0 = off)

  // ── ORB mode: opening-range retest scalper (first 5m candle of London / New York) ──
  SC_ORB_LONDON: 1,             // trade the London opening range
  SC_ORB_NY: 1,                 // trade the New York opening range (08:00 ET)
  SC_ORB_MIN_RANGE_ATR: 0.4,    // opening candle must be at least this many ATR (else noise)
  SC_ORB_MAX_RANGE_ATR: 2.5,    // ... and at most this many (else the stop is too wide)
  SC_ORB_RETEST_MAX_MIN: 30,    // the retest must come within this many minutes of the break (momentum fades)
  SC_ORB_MAX_AGE_MIN: 150,      // no new ORB entries later than this after the open
  SC_ORB_RETEST_TOL_ATR: 0.25,  // how close to the range edge counts as a retest
  SC_ORB_MIN_ER: 0.2,           // trend-vs-chop: efficiency ratio of the last 24 candles must be at least this
  SC_ORB_REQUIRE_HTF: 1,        // 1 = must agree with the 1H trend
  SC_ORB_SL_BUFFER_ATR: 0.1,    // stop sits this far beyond the signal bar
  SC_ORB_MAX_SL_ATR: 2,         // reject if the stop is wider than this many ATR
  SC_ORB_MAX_WICK: 0.4,         // confirmation candle: opposite wick at most this fraction of its range
  SC_ORB_TP1_R: 1,              // TP1 in R
  SC_ORB_TP2_R: 2               // TP2 in R (the video's 1.5-2R)
});

// Deep-copy helper so mutations never touch DEFAULTS
function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

let activeSettings = clone(DEFAULTS);
let draftSettings  = clone(DEFAULTS);

// Load persisted settings on startup. Invalid/missing files safely fall back
// to defaults; known keys are validated so old or malformed files are safe.
function cleanSettings(input, fallback) {
  const clean = clone(fallback);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return clean;
  for (const key of Object.keys(DEFAULTS)) {
    const value = Number(input[key]);
    if (Object.prototype.hasOwnProperty.call(input, key) && Number.isFinite(value)) {
      clean[key] = value;
    }
  }
  return clean;
}

function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    activeSettings = cleanSettings(saved.active, DEFAULTS);
    draftSettings = cleanSettings(saved.draft, activeSettings);
    console.log('[SETTINGS] Loaded persisted settings from', SETTINGS_FILE);
  } catch (err) {
    console.error('[SETTINGS] Could not load saved settings; using defaults:', err.message);
  }
}

function saveSettings() {
  try {
    const dir = path.dirname(SETTINGS_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const tempFile = `${SETTINGS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify({
      version: 1,
      active: activeSettings,
      draft: draftSettings,
      savedAt: new Date().toISOString()
    }, null, 2), 'utf8');
    fs.renameSync(tempFile, SETTINGS_FILE);
  } catch (err) {
    console.error('[SETTINGS] FAILED to persist settings:', err.message);
    throw new Error(`Could not save settings to ${SETTINGS_FILE}: ${err.message}`);
  }
}

loadSettings();

function getDefaults()     { return clone(DEFAULTS); }
function getActive()       { return clone(activeSettings); }
function getDraft()        { return clone(draftSettings); }

function setDraft(partial) {
  // Only accept known keys, coerce to numbers
  const clean = {};
  for (const [k, v] of Object.entries(partial || {})) {
    if (!(k in DEFAULTS)) continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    clean[k] = n;
  }
  draftSettings = { ...draftSettings, ...clean };
  saveSettings();
  return clone(draftSettings);
}

function resetDraft()      { draftSettings = clone(DEFAULTS); saveSettings(); return clone(draftSettings); }

function goLive() {
  activeSettings = clone(draftSettings);
  saveSettings();
  return clone(activeSettings);
}

function resetActiveToDefaults() {
  activeSettings = clone(DEFAULTS);
  draftSettings  = clone(DEFAULTS);
  saveSettings();
  return clone(activeSettings);
}

// Build the env-shaped config the StrategyEngine constructor expects
function toEngineConfig(settings) {
  const s = settings || activeSettings;
  return {
    SWING_WIDTH:            s.SWING_WIDTH,
    LIQUIDITY_LOOKBACK:     s.LIQUIDITY_LOOKBACK,
    SWEEP_LOOKBACK:         s.SWEEP_LOOKBACK,
    PULLBACK_LOOKBACK:      s.PULLBACK_LOOKBACK,
    FVG_LOOKBACK:           s.FVG_LOOKBACK,
    HTF_GROUP_SIZE:         s.HTF_GROUP_SIZE,
    RR_RATIO:               s.RR_RATIO,
    SL_BUFFER_ATR_MULT:     s.SL_BUFFER_ATR_MULT,
    TP_MODE:                s.TP_MODE,
    TP_ATR_MULT:            s.TP_ATR_MULT,
    TP_MIN_ATR_MULT:        s.TP_MIN_ATR_MULT,
    TP_MAX_ATR_MULT:        s.TP_MAX_ATR_MULT,
    SCALP_EMA_FAST:         s.SCALP_EMA_FAST,
    SCALP_EMA_SLOW:         s.SCALP_EMA_SLOW,
    SCALP_RSI_PERIOD:       s.SCALP_RSI_PERIOD,
    SCALP_RSI_LONG_MIN:     s.SCALP_RSI_LONG_MIN,
    SCALP_RSI_SHORT_MAX:    s.SCALP_RSI_SHORT_MAX,
    SCALP_SL_ATR_MULT:      s.SCALP_SL_ATR_MULT,
    SCALP_TP_ATR_MULT:      s.SCALP_TP_ATR_MULT,
    SCALP_MIN_SCORE:        s.SCALP_MIN_SCORE,
    LONDON_START_UTC:       s.LONDON_START_UTC,
    LONDON_END_UTC:         s.LONDON_END_UTC,
    KILLZONE_START_UTC:     s.KILLZONE_START_UTC,
    KILLZONE_END_UTC:       s.KILLZONE_END_UTC,
    NEWYORK_START_UTC:      s.NEWYORK_START_UTC,
    NEWYORK_END_UTC:        s.NEWYORK_END_UTC,
    SIGNAL_THRESHOLD:       s.SIGNAL_THRESHOLD,
    MIN_RR:                 s.MIN_RR,
    MAX_SL_ATR_MULT:        s.MAX_SL_ATR_MULT,
    SCALP_CROSS_LOOKBACK:   s.SCALP_CROSS_LOOKBACK,
    SCALP_MODEL:            s.SCALP_MODEL,
    SCALP_HTF_GROUP_SIZE:   s.SCALP_HTF_GROUP_SIZE,
    ENTRY_MARKET_ATR:       s.ENTRY_MARKET_ATR,
    MAX_LIMIT_DIST_ATR:     s.MAX_LIMIT_DIST_ATR,
    ENTRY_SPREAD_ALLOW:     s.ENTRY_SPREAD_ALLOW,
    ENTRY_TTL_BARS:         s.ENTRY_TTL_BARS,
    KZ_MODE: s.KZ_MODE, KZ_LON_START: s.KZ_LON_START, KZ_LON_END: s.KZ_LON_END, KZ_NY_START: s.KZ_NY_START, KZ_NY_END: s.KZ_NY_END,
    PD_MODE: s.PD_MODE, PD_LOOKBACK_HOURS: s.PD_LOOKBACK_HOURS, SOFT_POINTS: s.SOFT_POINTS,
    MIN_SWEEP_USD: s.MIN_SWEEP_USD, MSS_DISPLACEMENT_ATR: s.MSS_DISPLACEMENT_ATR, OB_MODE: s.OB_MODE,
    LIQ_POOLS: s.LIQ_POOLS, NEWS_MODE: s.NEWS_MODE, NEWS_BEFORE_MIN: s.NEWS_BEFORE_MIN, NEWS_AFTER_MIN: s.NEWS_AFTER_MIN,
    TP_PLAN: s.TP_PLAN, PARTIAL_PCT: s.PARTIAL_PCT, TP1_R: s.TP1_R, TP3_MODE: s.TP3_MODE, TP3_MIN_SCORE: s.TP3_MIN_SCORE,
    TP3_MIN_R: s.TP3_MIN_R, TP3_MAX_R: s.TP3_MAX_R, TP3_MIN_TF_MIN: s.TP3_MIN_TF_MIN,
    SPREAD_HALF_USD: s.SPREAD_HALF_USD, SL_ROUND_GUARD_USD: s.SL_ROUND_GUARD_USD, ROUND_STEP_USD: s.ROUND_STEP_USD,
    MAX_SPREAD_RISK_PCT: s.MAX_SPREAD_RISK_PCT, MIN_STOP_USD: s.MIN_STOP_USD, MIN_SL_ATR: s.MIN_SL_ATR,
    SC_UPGRADE: s.SC_UPGRADE, SC_SIGNAL_THRESHOLD: s.SC_SIGNAL_THRESHOLD, SC_REQUIRE_CONFIRMED: s.SC_REQUIRE_CONFIRMED,
    SC_MSS_DISPLACEMENT_ATR: s.SC_MSS_DISPLACEMENT_ATR, SC_FVG_RANK: s.SC_FVG_RANK, SC_FVG_MIN_ATR: s.SC_FVG_MIN_ATR,
    SC_FVG_DISP_ATR: s.SC_FVG_DISP_ATR, SC_FVG_FRESH: s.SC_FVG_FRESH, SC_MOMENTUM_MODE: s.SC_MOMENTUM_MODE,
    SC_EXTENDED_ATR: s.SC_EXTENDED_ATR, SC_EMA_STRETCH_ATR: s.SC_EMA_STRETCH_ATR, SC_MAX_SL_ATR_MULT: s.SC_MAX_SL_ATR_MULT,
    SC_MIN_SL_ATR: s.SC_MIN_SL_ATR, SC_ENTRY_TTL_BARS: s.SC_ENTRY_TTL_BARS, SC_MAX_LIMIT_DIST_ATR: s.SC_MAX_LIMIT_DIST_ATR,
    SC_PD_MODE: s.SC_PD_MODE, SC_NEWS_MODE: s.SC_NEWS_MODE,
    SC_MIN_ATR_PRICE: s.SC_MIN_ATR_PRICE, SC_MAX_ATR_PRICE: s.SC_MAX_ATR_PRICE,
    SC_ORB_LONDON: s.SC_ORB_LONDON, SC_ORB_NY: s.SC_ORB_NY, SC_ORB_MIN_RANGE_ATR: s.SC_ORB_MIN_RANGE_ATR, SC_ORB_MAX_RANGE_ATR: s.SC_ORB_MAX_RANGE_ATR,
    SC_ORB_RETEST_MAX_MIN: s.SC_ORB_RETEST_MAX_MIN, SC_ORB_MAX_AGE_MIN: s.SC_ORB_MAX_AGE_MIN, SC_ORB_RETEST_TOL_ATR: s.SC_ORB_RETEST_TOL_ATR,
    SC_ORB_MIN_ER: s.SC_ORB_MIN_ER, SC_ORB_REQUIRE_HTF: s.SC_ORB_REQUIRE_HTF, SC_ORB_SL_BUFFER_ATR: s.SC_ORB_SL_BUFFER_ATR,
    SC_ORB_MAX_SL_ATR: s.SC_ORB_MAX_SL_ATR, SC_ORB_MAX_WICK: s.SC_ORB_MAX_WICK, SC_ORB_TP1_R: s.SC_ORB_TP1_R, SC_ORB_TP2_R: s.SC_ORB_TP2_R
  };
}

module.exports = {
  getDefaults, getActive, getDraft,
  setDraft, resetDraft, goLive, resetActiveToDefaults,
  toEngineConfig
};

  
