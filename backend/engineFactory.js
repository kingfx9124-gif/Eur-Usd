/**
 * engineFactory.js — one place that decides WHICH engine a mode runs
 * ===================================================================
 * The dashboard has two modes, and the live bot, the watcher and the backtest
 * must all build them the same way (otherwise the backtest tests one thing and
 * the live bot trades another — which is exactly what had happened to Scalping).
 *
 *   ict    → StrategyEngine on the ICT timeframe (15min)
 *   scalp  → by default the SAME ICT model (sweep + CHoCH / pullback + FVG/IFVG,
 *            HTF bias, kill-zone sessions) run on the fast scalp timeframe (5min),
 *            with the higher-timeframe bias re-scaled so 12 x 5min = 1H.
 *            That is the strategy that was actually backtested.
 *            Set SCALP_MODEL = 2 in the settings to use the old EMA-cross + RSI
 *            model instead.
 */
const StrategyEngine = require('./strategyEngine');
const ScalpStrategyEngine = require('./scalpStrategyEngine');
const OrbEngine = require('./orbEngine');
const { timeframeMinutes } = require('./timeUtils');

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

function scalpUsesEma(cfg = {}) {
  return Math.round(num(cfg.SCALP_MODEL, 1)) === 2;
}

/**
 * Scalp v7 settings → engine keys. Only called from the scalp branch, so the 15min ICT
 * engine can never be changed by any SC_* setting. SC_UPGRADE = 0 returns {} = exact V6 behaviour.
 */
function scalpOverrides(cfg = {}) {
  if (Math.round(num(cfg.SC_UPGRADE, 0)) !== 1) return {};
  return {
    SIGNAL_THRESHOLD: num(cfg.SC_SIGNAL_THRESHOLD, 65),
    MSS_DISPLACEMENT_ATR: num(cfg.SC_MSS_DISPLACEMENT_ATR, 0.6),
    MAX_SL_ATR_MULT: num(cfg.SC_MAX_SL_ATR_MULT, 2),
    MIN_SL_ATR: num(cfg.SC_MIN_SL_ATR, 0.8),
    ENTRY_TTL_BARS: num(cfg.SC_ENTRY_TTL_BARS, 2),
    MAX_LIMIT_DIST_ATR: num(cfg.SC_MAX_LIMIT_DIST_ATR, 0.8),
    PD_MODE: num(cfg.SC_PD_MODE, 1),
    NEWS_MODE: num(cfg.SC_NEWS_MODE, 1),
    // new engine rules (all default OFF inside the engine, so ICT is untouched)
    REQUIRE_CONFIRMED: num(cfg.SC_REQUIRE_CONFIRMED, 1),
    FVG_RANK: num(cfg.SC_FVG_RANK, 1),
    FVG_MIN_ATR: num(cfg.SC_FVG_MIN_ATR, 0.15),
    FVG_DISP_ATR: num(cfg.SC_FVG_DISP_ATR, 0.5),
    FVG_FRESH: num(cfg.SC_FVG_FRESH, 1),
    MOMENTUM_MODE: num(cfg.SC_MOMENTUM_MODE, 1),
    EXTENDED_ATR: num(cfg.SC_EXTENDED_ATR, 2.5),
    EMA_STRETCH_ATR: num(cfg.SC_EMA_STRETCH_ATR, 3),
    MIN_ATR_PRICE: num(cfg.SC_MIN_ATR_PRICE, 0),
    MAX_ATR_PRICE: num(cfg.SC_MAX_ATR_PRICE, 0),
    ENGINE_TAG: 'scalp-v7'
  };
}

/**
 * @param {'ict'|'scalp'|'orb'} mode
 * @param {object} cfg        engine config (SettingsStore.toEngineConfig output)
 * @param {string} timeframe  e.g. '15min' / '5min'
 */
function createEngine(mode, cfg = {}, timeframe = '15min') {
  const tfMin = timeframeMinutes(timeframe);

  if (mode === 'orb') return new OrbEngine(cfg);   // opening-range retest scalper (5min)

  if (mode === 'scalp') {
    if (scalpUsesEma(cfg)) return new ScalpStrategyEngine(cfg);
    // 0 / unset = automatic: as many scalp candles as make one hour.
    const configured = Math.round(num(cfg.SCALP_HTF_GROUP_SIZE, 0));
    const group = configured > 0 ? configured : Math.max(1, Math.round(60 / tfMin));
    return new StrategyEngine({
      ...cfg,
      ...scalpOverrides(cfg),   // SCALP-ONLY upgrade rules; the ICT branch below never sees these
      HTF_GROUP_SIZE: group,
      BIAS_WINDOW: 200,          // bias always read from the last 200 scalp candles (as originally backtested), however long the window is
      TIMEFRAME_MIN: tfMin,
      KEY_PREFIX: `scalp-ict-${timeframe}`
    });
  }

  return new StrategyEngine({ ...cfg, BIAS_WINDOW: 100, TIMEFRAME_MIN: tfMin, KEY_PREFIX: 'ict' });
}

/** Which model a mode resolves to — used for labels in the UI. */
function modelFor(mode, cfg = {}) {
  if (mode === 'orb') return 'orb';
  if (mode === 'scalp') return scalpUsesEma(cfg) ? 'ema' : 'ict';
  return 'ict';
}

module.exports = { createEngine, modelFor, scalpUsesEma };
