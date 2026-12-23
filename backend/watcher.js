/**
 * watcher.js — background setup watcher
 * =====================================
 * Runs on the SERVER on a timer you control (every N minutes). Each check
 * runs the selected strategies; when one produces a BUY/SELL setup it hasn't
 * seen before, the setup is recorded in the signal log and pushed to every
 * subscribed device — whether or not the website is open.
 *
 * Credit use: each check costs at most 1 candle request (+1 quote if the
 * candles are older than ~45s) per selected strategy, and candle data is
 * shared/cached per timeframe. With "only during sessions" on (default), no
 * API calls are made at all outside the London / overlap / New York windows.
 *
 * Alerts are de-duplicated by the engine's signalKey — the same FVG setup or
 * the same EMA cross never alerts twice.
 *
 * Delivery is tracked, not assumed. Every logged setup carries a `notify`
 * status (pending / sent / failed / no-devices). The old flow logged the setup
 * FIRST and pushed second, so one failed push (flaky network, push service
 * hiccup, no device subscribed yet) left the setup in the log as "already
 * alerted" and it was never sent again. Now:
 *   - a setup that is logged but not delivered is retried on every check
 *     (up to RETRY_MAX_ATTEMPTS, while the entry is still actionable);
 *   - a setup you tapped "Generate" on first (so it was logged as manual and
 *     never pushed) is pushed by the watcher the next time it sees it;
 *   - after each check the history's entry/fill outcomes are refreshed.
 */
const { readJson, writeJson } = require('./jsonStore');

const CONFIG_FILE = 'watcher-config.json';
const VALID_MODES = ['ict', 'scalp', 'orb'];
const MIN_INTERVAL = 1;
const MAX_INTERVAL = 240;
const { timeframeMinutes } = require('./timeUtils');
const FIRST_RUN_DELAY_MS = 5000;
const RETRY_MAX_ATTEMPTS = 5;
const RETRY_FALLBACK_WINDOW_MS = 20 * 60000; // for entries with no expiry of their own

const DEFAULT_CONFIG = { enabled: false, intervalMin: 5, modes: ['scalp'], sessionOnly: true };

function sanitize(input, prev = DEFAULT_CONFIG) {
  const out = { ...prev };
  if (input && typeof input === 'object') {
    if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
    if (typeof input.sessionOnly === 'boolean') out.sessionOnly = input.sessionOnly;
    if (input.intervalMin !== undefined) {
      const n = Math.round(Number(input.intervalMin));
      if (Number.isFinite(n)) out.intervalMin = Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, n));
    }
    if (Array.isArray(input.modes)) {
      const modes = [...new Set(input.modes.filter(m => VALID_MODES.includes(m)))];
      if (modes.length) out.modes = modes;
    }
  }
  return out;
}

/**
 * @param {object} deps
 * @param {(mode:string, opts:object)=>Promise<object>} deps.runSetup      runs one strategy, returns a setup (or {error})
 * @param {()=>{inZone:boolean}} deps.getSessionStatus                       is any trading session active right now?
 * @param {object} deps.signalLog                                            signalLogStore
 * @param {object} deps.push                                                 pushService
 * @param {()=>void} [deps.refreshOutcomes]                                  re-evaluates fill/TP/SL status of logged setups
 * @param {()=>{overlap:boolean,cooldownMin:number}} [deps.getGuard]         alert-spam guards (see overlapReason)
 */
function createWatcher({ runSetup, getSessionStatus, signalLog, push, refreshOutcomes = () => {}, getGuard = () => ({ overlap: false, cooldownMin: 0 }) }) {
  let config = sanitize(readJson(CONFIG_FILE, DEFAULT_CONFIG), DEFAULT_CONFIG);
  let timer = null;
  let busy = false;
  const status = { lastRunAt: null, nextRunAt: null, lastResults: {}, lastError: null, checks: 0, lastRetry: null };

  function clearTimer() { if (timer) { clearTimeout(timer); timer = null; } }

  function schedule(delayMs) {
    clearTimer();
    if (!config.enabled) { status.nextRunAt = null; return; }
    const wait = delayMs ?? config.intervalMin * 60000;
    status.nextRunAt = new Date(Date.now() + wait).toISOString();
    timer = setTimeout(() => { tick().catch(err => console.error('[WATCHER] tick crashed:', err)); }, wait);
    if (timer.unref) timer.unref(); // never keep the process alive just for the timer (the HTTP server does that)
  }

  // Is it still worth alerting about this entry?
  function stillActionable(entry, now = Date.now()) {
    const st = entry.outcome && entry.outcome.status;
    if (st && st !== 'pending' && st !== 'open') return false;       // already filled & closed / expired / cancelled
    const expires = Date.parse(entry.entryExpiresAt);
    if (Number.isFinite(expires)) return now < expires;
    return now - Date.parse(entry.loggedAt) < RETRY_FALLBACK_WINDOW_MS;
  }

  // Push one logged entry and record exactly what happened on it.
  async function deliver(entry) {
    const attempts = (entry.notify?.attempts || 0) + 1;
    const lastAttemptAt = new Date().toISOString();
    const done = (status, extra = {}) => {
      const updated = signalLog.update(entry.id, { notify: { status, attempts, lastAttemptAt, ...extra } });
      return { status, entry: updated || entry, ...extra };
    };

    if (!push.isAvailable()) return done('failed', { lastError: 'Push service unavailable on the server (web-push missing or failed to start)' });
    if (push.count() === 0) return done('no-devices', { lastError: 'No device is subscribed to notifications' });

    let r;
    try { r = await push.notifyEntry(entry); }
    catch (err) { return done('failed', { lastError: err.message }); }

    if (r.sent > 0) {
      console.log(`[WATCHER] ${String(entry.mode).toUpperCase()} ${entry.signal} ${entry.score}% — pushed to ${r.sent}/${push.count() + r.removed} device(s)${r.failed ? ` (${r.failed} failed)` : ''}`);
      return done('sent', { sent: r.sent, lastError: r.failed ? `${r.failed} device(s) failed` : null });
    }
    const why = r.errors && r.errors[0] ? `${r.errors[0].code || ''} ${r.errors[0].message || ''}`.trim() : (r.skipped || 'no device accepted the push');
    return done('failed', { sent: 0, lastError: why });
  }

  // Setups that were logged but never delivered (failed push, server restarted
  // mid-send, no device yet). Runs every check, in or out of session.
  async function retryUndelivered() {
    const now = Date.now();
    const due = signalLog.list().filter(e =>
      e.source === 'watcher' &&
      ['pending', 'failed', 'no-devices'].includes(e.notify?.status) &&
      (e.notify?.attempts || 0) < RETRY_MAX_ATTEMPTS &&
      stillActionable(e, now));
    let delivered = 0;
    for (const e of due) {
      const r = await deliver(e);
      if (r.status === 'sent') delivered++;
    }
    if (due.length) status.lastRetry = { at: new Date().toISOString(), tried: due.length, delivered };
    return delivered;
  }

  function notifyNote(entry) {
    const n = entry.notify || {};
    if (n.status === 'sent') return `Alert sent to ${n.sent || 1} device(s)`;
    if (n.status === 'no-devices') return 'Setup logged but NO device is subscribed — enable notifications';
    if (n.status === 'failed') return `Alert failed (${n.lastError || 'unknown'}) — will retry (${n.attempts}/${RETRY_MAX_ATTEMPTS})`;
    return 'Alert pending';
  }

  // ── One idea at a time ──
  // The same move keeps producing new FVG zones, so the bot can announce 4-5 "different"
  // setups within an hour that are really ONE idea (same direction, same target). Taking
  // them all stacks your risk. A new setup is held back (not logged, no alert) when:
  //   - overlap guard: this mode already has a pending or running setup in the same direction, or
  //   - cooldown: the last setup in this direction was stopped out less than cooldownMin ago
  //     (stops the "chase the same idea three times in a row" pattern).
  const ACTIVE_WINDOW_MS = 3 * 60 * 60000;   // a setup that has sat "open" longer than this no longer blocks new ones
  function overlapReason(setup, guard) {
    if (!guard || (!guard.overlap && !(guard.cooldownMin > 0))) return null;
    const now = Date.now();
    const mine = signalLog.list().filter(e => e.source === 'watcher' && e.mode === setup.strategyMode && e.signal === setup.signal);
    const hhmm = iso => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC` : 'earlier'; };
    if (guard.overlap) {
      const active = mine.find(e => {
        const st = (e.outcome && e.outcome.status) || 'pending';
        if (now - Date.parse(e.loggedAt) > ACTIVE_WINDOW_MS) return false;
        if (st === 'open') return true;
        if (st === 'pending') { const exp = Date.parse(e.entryExpiresAt); return !Number.isFinite(exp) || now < exp; }
        return false;
      });
      if (active) return `Held back: a ${setup.signal} ${setup.strategyMode} setup from ${hhmm(active.loggedAt)} (${active.entryType || 'order'} ${active.entry}) is still active - one idea at a time`;
    }
    if (guard.cooldownMin > 0) {
      let last = null;
      for (const e of mine) {
        if (!e.outcome || e.outcome.status !== 'sl' || !e.outcome.closedAt) continue;
        const startMs = Date.parse(String(e.outcome.closedAt).replace(' ', 'T') + 'Z');
        if (!Number.isFinite(startMs)) continue;
        const endMs = startMs + (timeframeMinutes(e.timeframe) || 15) * 60000;   // the candle that stopped it, closed
        if (!last || endMs > last) last = endMs;
      }
      if (last !== null) {
        const mins = (now - last) / 60000;
        if (mins < guard.cooldownMin) return `Held back: cooling off - the last ${setup.signal} ${setup.strategyMode} setup was stopped out ${Math.max(0, Math.round(mins))} min ago (cooldown ${guard.cooldownMin} min)`;
      }
    }
    return null;
  }

  async function checkMode(mode) {
    const at = new Date().toISOString();
    try {
      // maxAgeMs: make sure the candles are no older than half an interval
      // (but never force a refetch more often than every 30s).
      const maxAgeMs = Math.max(30000, Math.min(config.intervalMin * 30000, 5 * 60000));
      const setup = await runSetup(mode, { source: 'watcher', maxAgeMs });

      if (setup.error === 'OUTSIDE_SESSION_HOURS') return { at, status: 'skipped', note: 'Outside session hours' };
      if (setup.error) return { at, status: 'error', note: setup.detail || setup.error };

      if (setup.signal === 'BUY' || setup.signal === 'SELL') {
        // A setup already in the log is the same setup seen again (handled below) - never "held back".
        const seenBefore = setup.signalKey && signalLog.list().some(e => e.signalKey === setup.signalKey);
        if (!seenBefore) {
          const why = overlapReason(setup, getGuard());
          if (why) return { at, status: 'held-back', signal: setup.signal, score: setup.score, notified: false, note: why };
        }
        const logged = signalLog.add(setup, { source: 'watcher' });
        let entry = logged.entry;

        if (logged.duplicate) {
          // Seen before. Only (re)alert when it was never actually pushed:
          //  - 'n/a'  → logged by a manual "Generate" tap, which sends no push
          //  - failed / no-devices / pending → handled by retryUndelivered(), same rules
          const st = entry.notify?.status;
          if (st === 'n/a' && stillActionable(entry)) {
            signalLog.update(entry.id, { source: 'watcher', notify: { status: 'pending', attempts: 0 } });
            const r = await deliver(signalLog.get(entry.id));
            return { at, status: 'signal', signal: setup.signal, score: setup.score, notified: r.status === 'sent', note: notifyNote(r.entry) };
          }
          return { at, status: 'signal', signal: setup.signal, score: setup.score, notified: st === 'sent', note: st === 'sent' ? 'Already alerted for this setup' : notifyNote(entry) };
        }

        const r = await deliver(entry);
        return { at, status: 'signal', signal: setup.signal, score: setup.score, notified: r.status === 'sent', note: `New setup — ${notifyNote(r.entry)}` };
      }
      return { at, status: 'hold', signal: 'HOLD', score: setup.score, note: setup.rejectReason || 'No setup right now' };
    } catch (err) {
      console.error(`[WATCHER] ${mode} check failed:`, err.message);
      return { at, status: 'error', note: err.message };
    }
  }

  async function tick() {
    if (busy) return status;
    busy = true;
    try {
      status.lastError = null;
      try { await retryUndelivered(); } catch (err) { console.error('[WATCHER] retry failed:', err.message); }
      try { refreshOutcomes(); } catch (err) { console.error('[WATCHER] outcome refresh failed:', err.message); }
      const session = getSessionStatus();
      for (const mode of config.modes) {
        if (config.sessionOnly && !session.inZone) {
          status.lastResults[mode] = { at: new Date().toISOString(), status: 'skipped', note: 'Outside session hours (no API call made)' };
          continue;
        }
        status.lastResults[mode] = await checkMode(mode);
      }
      try { refreshOutcomes(); } catch (err) { console.error('[WATCHER] outcome refresh failed:', err.message); }
      status.lastRunAt = new Date().toISOString();
      status.checks += 1;
    } catch (err) {
      status.lastError = err.message;
      console.error('[WATCHER] tick error:', err);
    } finally {
      busy = false;
      schedule(); // always plan the next one, even after an error
    }
    return status;
  }

  function getState() {
    return {
      config: { ...config },
      running: !!timer || busy,
      busy,
      lastRunAt: status.lastRunAt,
      nextRunAt: status.nextRunAt,
      lastResults: status.lastResults,
      lastError: status.lastError,
      checks: status.checks,
      lastRetry: status.lastRetry,
      push: { available: push.isAvailable(), devices: push.count(), health: push.getHealth ? push.getHealth() : null }
    };
  }

  function update(partial) {
    const wasEnabled = config.enabled;
    const prev = config;
    config = sanitize(partial, config);
    writeJson(CONFIG_FILE, config);
    if (!config.enabled) {
      clearTimer(); status.nextRunAt = null;
    } else if (!wasEnabled || config.intervalMin !== prev.intervalMin ||
               config.modes.join() !== prev.modes.join() || config.sessionOnly !== prev.sessionOnly) {
      // Newly enabled or the plan changed → first check shortly, then on the new cadence
      schedule(FIRST_RUN_DELAY_MS);
    }
    return getState();
  }

  function start() {
    if (config.enabled) {
      console.log(`[WATCHER] Resuming: every ${config.intervalMin} min, modes=${config.modes.join('+')}, sessionOnly=${config.sessionOnly}`);
      schedule(FIRST_RUN_DELAY_MS);
    } else {
      console.log('[WATCHER] Disabled (enable it from the dashboard).');
    }
  }

  return { start, update, getState, runNow: tick };
}

module.exports = { createWatcher, sanitize };
