/**
 * signalLogStore.js — persistent history of the most recent trade setups
 * ======================================================================
 * Keeps the last MAX_ENTRIES BUY/SELL setups (newest first), whether they came
 * from a manual "Generate Setup" tap or from the background watcher. Stored
 * server-side so it survives refreshes, is shared across your devices, and
 * keeps filling while the site is closed.
 *
 * HOLD results are deliberately NOT stored: the watcher produces one every
 * check, so they'd push real setups out of a 25-slot history within minutes.
 *
 * The same setup (same signalKey) is only ever recorded once, so repeated
 * taps on an unchanged setup don't fill the log with copies.
 *
 * Each entry also carries two things that make problems visible instead of
 * silent:
 *   notify  — did the push alert actually go out?
 *             status: 'pending' | 'sent' | 'failed' | 'no-devices' | 'n/a' (manual taps send no push)
 *   outcome — did price ever reach the entry, and what happened after?
 *             status: 'pending' (limit waiting) | 'open' | 'tp' | 'sl' |
 *                     'expired' | 'cancelled' | 'unknown'
 */
const crypto = require('crypto');
const { readJson, writeJson } = require('./jsonStore');

const FILE = 'signal-log.json';
const MAX_ENTRIES = 25;

let entries = (() => {
  const saved = readJson(FILE, []);
  return Array.isArray(saved) ? saved.slice(0, MAX_ENTRIES) : [];
})();

function persist() { writeJson(FILE, entries); }

function add(setup, meta = {}) {
  if (!setup || (setup.signal !== 'BUY' && setup.signal !== 'SELL')) {
    return { added: false, reason: 'not a trade signal' };
  }
  const key = setup.signalKey || null;
  if (key) {
    const existing = entries.find(e => e.signalKey === key);
    if (existing) return { added: false, duplicate: true, entry: existing };
  }

  const source = meta.source === 'watcher' ? 'watcher' : 'manual';
  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    loggedAt: new Date().toISOString(),
    source,
    mode: setup.strategyMode || (setup.setupType === 'scalp' ? 'scalp' : 'ict'),
    model: setup.model || null,
    symbol: setup.symbol || 'EUR/USD',
    signal: setup.signal,
    score: setup.score,
    setupType: setup.setupType || null,
    timeframe: setup.timeframe || null,
    entryType: setup.entryType || null,
    price: setup.currentPrice ?? null,
    entry: setup.suggestedEntry ?? null,
    stopLoss: setup.stopLoss ?? null,
    takeProfit: setup.takeProfit ?? null,
    tp1: setup.tp1 ?? null,
    tp2: setup.tp2 ?? null,
    tp3: setup.tp3 ?? null,
    tp3Note: setup.tp3Note ?? null,
    tpPlan: setup.tpPlan ?? null,
    partialPct: setup.partialPct ?? null,
    entryZone: setup.entryZone ?? null,
    rrTp1: setup.rrTp1 ?? null,
    rrTp2: setup.rrTp2 ?? null,
    rrTp3: setup.rrTp3 ?? null,
    riskRewardRatio: setup.riskRewardRatio || null,
    tpBasis: setup.tpBasis || null,
    session: setup.killZone?.activeSession || null,
    htfBias: setup.htfBias?.bias || null,
    candleTime: setup.candleTime || null,
    signalAt: setup.signalAt || null,
    entryExpiresAt: setup.entryExpiresAt || null,
    entryCancelAt: setup.entryCancelAt ?? null,
    // Scalp FVG invalidation boundary; consumed by outcome/backtest tracking.
    entryInvalidateAt: setup.entryInvalidateAt ?? null,
    signalKey: key,
    notify: { status: source === 'watcher' ? 'pending' : 'n/a', attempts: 0, sent: 0, lastAttemptAt: null, lastError: null },
    outcome: { status: 'pending' }
  };

  entries.unshift(entry);
  if (entries.length > MAX_ENTRIES) entries.length = MAX_ENTRIES;
  persist();
  return { added: true, entry };
}

// Shallow-merge `patch` into an entry (and one level deeper for notify/outcome).
function update(id, patch = {}) {
  const e = entries.find(x => x.id === id);
  if (!e) return null;
  for (const [k, v] of Object.entries(patch)) {
    if ((k === 'notify' || k === 'outcome') && v && typeof v === 'object') e[k] = { ...(e[k] || {}), ...v };
    else e[k] = v;
  }
  persist();
  return e;
}

function get(id) { return entries.find(x => x.id === id) || null; }

function list() { return entries.slice(); }

function clear() { entries = []; persist(); }

module.exports = { add, update, get, list, clear, MAX_ENTRIES };
