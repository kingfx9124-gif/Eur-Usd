/**
 * timeUtils.js — candle timestamp helpers
 * =======================================
 * Twelve Data returns candle times as "YYYY-MM-DD HH:MM:SS" with NO timezone
 * marker (we request timezone=UTC). `new Date("2026-10-21 12:00:00")` parses
 * that string as the *server's local time*, which silently shifted the
 * session gate (and therefore every backtest result) whenever the server
 * wasn't running in UTC. Always go through parseCandleTime() instead.
 */

function parseCandleTime(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  const s = String(value ?? '').trim();
  if (!s) return new Date(NaN);
  // Date only (daily candles)
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00Z`);
  // "YYYY-MM-DD HH:MM" or "YYYY-MM-DD HH:MM:SS" with no zone → treat as UTC
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/);
  if (m) return new Date(`${m[1]}T${m[2]}${m[3] || ':00'}Z`);
  // Anything else already carries its own zone (ISO with Z / offset)
  return new Date(s);
}

function timeframeMinutes(timeframe) {
  const s = String(timeframe || '').toLowerCase();
  const n = parseInt(s, 10);
  if (!Number.isFinite(n) || n <= 0) return 15;
  if (s.includes('day')) return n * 1440;
  if (s.includes('week')) return n * 10080;
  if (s.endsWith('h')) return n * 60;
  return n; // "1min", "5min", "15min", "30min"
}

/**
 * Twelve Data's newest candle is usually the one still forming. Detecting
 * sweeps / CHoCH / EMA crosses on a half-built candle "repaints" — a setup
 * can appear mid-candle and vanish when it closes. The backtest only ever
 * sees closed candles, so live analysis should too.
 *
 * @param {Array} newestFirst  candles, newest first
 * @returns {{ candles: Array, droppedForming: boolean }}
 */
function dropFormingCandle(newestFirst, timeframe, now = Date.now()) {
  if (!Array.isArray(newestFirst) || newestFirst.length < 2) {
    return { candles: newestFirst || [], droppedForming: false };
  }
  const start = parseCandleTime(newestFirst[0].datetime).getTime();
  if (!Number.isFinite(start)) return { candles: newestFirst, droppedForming: false };
  const tfMs = timeframeMinutes(timeframe) * 60000;
  const age = now - start;
  // Forming = started less than one full timeframe ago. A start time in the
  // future by more than a few minutes means a timezone mismatch — don't
  // guess, leave the data alone.
  if (age >= 0 && age < tfMs) return { candles: newestFirst.slice(1), droppedForming: true };
  return { candles: newestFirst, droppedForming: false };
}

module.exports = { parseCandleTime, timeframeMinutes, dropFormingCandle };
