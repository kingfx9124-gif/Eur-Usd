/**
 * server.js — EUR/USD Scalping bot (forked from Gold Bot V7)
 * ===================================================
 * Single pair: EUR/USD. Setups are generated either manually (the
 * "Generate Setup" button) or by the optional background watcher, which runs
 * on this server on a timer you set and pushes a notification to your devices
 * when a new setup appears — even if the website isn't open.
 */
// Load .env FIRST — settingsStore / jsonStore read SETTINGS_FILE_PATH and
// DATA_DIR at require-time, so loading it after them silently ignored .env values.
require('dotenv').config();

const SettingsStore = require('./settingsStore');
const BacktestEngine = require('./backtestEngine');
const signalLog = require('./signalLogStore');
const push = require('./pushService');
const { createWatcher } = require('./watcher');
const { dropFormingCandle, timeframeMinutes } = require('./timeUtils');
const express = require('express');
const cors = require('cors');
const path = require('path');

const { createEngine, modelFor } = require('./engineFactory');
const outcomeTracker = require('./outcomeTracker');
const eaStore = require('./eaStore');
const {
  verifyPassword,
  createSession,
  changeAccessPassword,
  revokeAllAccessSessions,
  requireAuth,
  requireAdmin
} = require('./auth');

// A background watcher must never be killed by one stray rejected promise
// (Node 15+ exits the process on unhandled rejections by default).
process.on('unhandledRejection', err => console.error('[SERVER] Unhandled rejection:', err));

// ── CONFIG ──
const API_KEY = process.env.TWELVE_DATA_API_KEY || '';
const SYMBOL = 'EUR/USD';
const DEMO_MODE = !API_KEY || API_KEY.length < 10;
let demoMode = DEMO_MODE;

// Entry timeframe. 15min matches what the kill-zone strategy videos use,
// and 4 of these aggregate cleanly into one synthetic 1H candle for the
// higher-timeframe bias check (see strategyEngine.js aggregateCandles).
const DEFAULT_TIMEFRAME = process.env.DEFAULT_TIMEFRAME || '15min';
// Scalping uses a faster chart by default. Set SCALP_TIMEFRAME=1min for
// tighter scalps; 5min is a sane default for EUR/USD noise vs signal.
const SCALP_TIMEFRAME = process.env.SCALP_TIMEFRAME || '5min';
const SCALP_CANDLE_LOOKBACK = parseInt(process.env.SCALP_CANDLE_LOOKBACK) || 600;

// How many candles the LIVE strategies look at. Needs to comfortably clear
// the strategy's own minimum (liquidityLookback + swingWidth*2 + 5 ≈ 49 with
// defaults) and leave room for the higher-timeframe aggregation.
const CANDLE_LOOKBACK = parseInt(process.env.CANDLE_LOOKBACK) || 300;

// How much history a BACKTEST replays. The old backtest reused the ~100 live
// candles (≈50 usable bars — a handful of trades, statistically meaningless).
// Twelve Data allows up to 5000 per request and it costs a single credit.
const BACKTEST_CANDLES = Math.min(5000, Math.max(200, parseInt(process.env.BACKTEST_CANDLES) || 1500));
const BACKTEST_CACHE_MS = 30 * 60 * 1000;

// Twelve Data's newest candle is still forming. Signals computed on a
// half-built candle can appear and then vanish ("repaint"); the backtest only
// ever sees closed candles, so by default live analysis does too.
const CLOSED_CANDLES_ONLY = String(process.env.USE_CLOSED_CANDLES_ONLY ?? 'true').toLowerCase() !== 'false';

console.log('[SERVER] ===========================================');
console.log('[SERVER] EUR/USD Scalping Bot');
console.log('[SERVER] Symbol:', SYMBOL);
console.log('[SERVER] Timeframe:', DEFAULT_TIMEFRAME);
console.log('[SERVER] Scalp timeframe:', SCALP_TIMEFRAME);
console.log('[SERVER] API Key:', API_KEY ? 'SET (' + API_KEY.substring(0, 6) + '...)' : 'MISSING');
console.log('[SERVER] Demo mode:', demoMode);
console.log('[SERVER] Closed candles only:', CLOSED_CANDLES_ONLY);
console.log('[SERVER] ===========================================');

let TwelveDataService, StrategyEngine, tdService, strategy;
let servicesLoaded = false;
let servicesError = null;

let strategyMode = 'scalp'; // 'ict' | 'scalp' | 'orb'  (what the manual Generate button runs)

const state = {
  lastPrice: null,
  lastPriceAt: 0,
  lastSetup: null
};

try {
  TwelveDataService = require('./twelveDataService');
  StrategyEngine = require('./strategyEngine');
  tdService = new TwelveDataService(API_KEY);
  strategy = new StrategyEngine(SettingsStore.toEngineConfig(SettingsStore.getActive()));
  servicesLoaded = true;
  console.log('[SERVER] Services loaded successfully');
} catch (err) {
  servicesError = err.message;
  console.error('[SERVER] FAILED to load services:', err.message);
}

// ── CANDLE CACHE ──
// One entry PER timeframe (a single shared slot meant the ICT and scalp
// strategies evicted each other's data on every alternation, refetching —
// and spending credits — each time). The TTL is what stops a filled cache
// from serving frozen candles forever: refresh a bit faster than one new
// candle forms.
function candleCacheTtlMs(timeframe) {
  const min = timeframeMinutes(timeframe);
  if (min <= 1) return 40 * 1000;
  if (min <= 5) return 3 * 60 * 1000;
  return 6 * 60 * 1000;
}

const isFastMode = m => m === 'scalp' || m === 'orb';   // both run on the 5min chart
const parseMode = m => (['ict', 'scalp', 'orb'].includes(m) ? m : 'ict');

function activeTimeframe(mode = strategyMode) {
  return isFastMode(mode) ? SCALP_TIMEFRAME : DEFAULT_TIMEFRAME;
}

function activeLookback(mode = strategyMode) {
  return isFastMode(mode) ? SCALP_CANDLE_LOOKBACK : CANDLE_LOOKBACK;
}

const candleCache = new Map();   // timeframe -> { candles, time, size }
const inflight = new Map();      // "tf:size" -> Promise (so overlapping calls share one fetch)

async function getCandles(timeframe, size, { maxAgeMs } = {}) {
  const ttl = maxAgeMs ?? candleCacheTtlMs(timeframe);
  const hit = candleCache.get(timeframe);
  if (hit && hit.size >= size && hit.candles.length >= Math.min(30, size) && (Date.now() - hit.time) <= ttl) return hit;

  const key = `${timeframe}:${size}`;
  if (inflight.has(key)) return inflight.get(key);

  const p = (async () => {
    const candles = demoMode
      ? generateDemoOHLCV(size, timeframeMinutes(timeframe))
      : await tdService.getTimeSeries(SYMBOL, timeframe, size);
    const entry = { candles, time: Date.now(), size };
    if (candles.length) candleCache.set(timeframe, entry);
    return entry;
  })().finally(() => inflight.delete(key));

  inflight.set(key, p);
  return p;
}

const backtestCache = new Map(); // timeframe -> { candles, time, size }

async function getBacktestCandles(timeframe, size) {
  const hit = backtestCache.get(timeframe);
  if (hit && hit.size >= size && (Date.now() - hit.time) <= BACKTEST_CACHE_MS) return hit.candles;
  const candles = demoMode
    ? generateDemoOHLCV(size, timeframeMinutes(timeframe))
    : await tdService.getTimeSeries(SYMBOL, timeframe, size);
  if (candles.length) backtestCache.set(timeframe, { candles, time: Date.now(), size });
  return candles;
}

function isRateLimitError(err) {
  return Number(err && err.code) === 429 || /credit|rate limit|429/i.test(String(err && err.message));
}

// ── DEMO DATA ──
function generateDemoQuote() {
  const base = 1.08500;
  const noise = (Math.random() - 0.5) * 0.0010;
  const price = base + noise;
  return {
    price: parseFloat(price.toFixed(5)),
    change: parseFloat(noise.toFixed(5)),
    changePercent: parseFloat(((noise / base) * 100).toFixed(3)),
    timestamp: new Date().toISOString()
  };
}

function generateDemoOHLCV(count = CANDLE_LOOKBACK, intervalMinutes = 15) {
  const data = [];
  let price = 1.08500;
  const now = new Date();
  for (let i = count; i >= 0; i--) {
    const t = new Date(now.getTime() - i * intervalMinutes * 60000);
    const change = (Math.random() - 0.5) * 0.00030;
    price += change;
    data.push({
      datetime: t.toISOString().slice(0, 19).replace('T', ' '),
      open: parseFloat((price - 0.00010).toFixed(5)),
      high: parseFloat((price + 0.00015).toFixed(5)),
      low: parseFloat((price - 0.00015).toFixed(5)),
      close: parseFloat(price.toFixed(5)),
      volume: Math.floor(Math.random() * 40000 + 10000).toString()
    });
  }
  // Twelve Data returns candles newest-first; match that here so the
  // strategy engines' own .reverse() lines up with real API behavior.
  return data.reverse();
}

// ── SETUP PIPELINE (shared by the Generate button and the watcher) ──
/**
 * Runs one strategy end to end. Returns a setup object, or an object with
 * `httpStatus` when it could not be produced (data / quote failure).
 */
async function runSetup(mode, { maxAgeMs } = {}) {
  if (!servicesLoaded) return { error: 'SERVICES_NOT_LOADED', detail: servicesError || 'Services not loaded', httpStatus: 503 };

  const timeframe = activeTimeframe(mode);
  const lookback = activeLookback(mode);
  const cfg = SettingsStore.toEngineConfig(SettingsStore.getActive());
  const model = modelFor(mode, cfg);
  const engine = createEngine(mode, cfg, timeframe);   // same factory the backtest uses
  const decorate = (setup, extra = {}) => Object.assign(setup, { strategyMode: mode, model, timeframe }, extra);

  // The ICT model (15m ICT and 5m ICT-scalp) is dormant outside its session
  // windows. Find that out BEFORE touching the API — it would otherwise burn
  // credits fetching candles whose result gets thrown away.
  if (typeof engine.getKillZoneStatus === 'function') {
    const kz = engine.getKillZoneStatus();
    if (!kz.inZone) return decorate(engine.generateSetup([], state.lastPrice, SYMBOL, { asOf: new Date() }));
  }

  let entry;
  try {
    entry = await getCandles(timeframe, lookback, { maxAgeMs });
  } catch (err) {
    return { error: 'DATA_ERROR', detail: err.message, httpStatus: isRateLimitError(err) ? 429 : 502 };
  }
  const raw = entry.candles;
  if (!raw || raw.length < 30) {
    return { error: 'INSUFFICIENT_DATA', detail: 'Not enough candle data returned yet — try again shortly.', httpStatus: 503 };
  }

  // Current price. If the candles were fetched moments ago, the newest
  // candle's close IS the current price — skip the extra quote request.
  // (Demo candles are an independent random walk, so always use them there.)
  let price;
  if (demoMode || (Date.now() - entry.time) < 45000) {
    price = parseFloat(raw[0].close);
  } else {
    const quote = await tdService.getQuote(SYMBOL);
    if (!quote || quote.error || !quote.price) {
      const detail = quote?.message || 'Unable to fetch current price';
      return { error: 'QUOTE_ERROR', detail, httpStatus: isRateLimitError({ message: detail, code: quote?.code }) ? 429 : 503 };
    }
    price = quote.price;
  }
  state.lastPrice = price;
  state.lastPriceAt = Date.now();

  const { candles, droppedForming } = CLOSED_CANDLES_ONLY
    ? dropFormingCandle(raw, timeframe)
    : { candles: raw, droppedForming: false };

  const setup = engine.generateSetup(candles, price, SYMBOL, { asOf: new Date() });
  return decorate(setup, { closedCandlesOnly: CLOSED_CANDLES_ONLY, droppedFormingCandle: droppedForming });
}

// ── OUTCOMES: did price reach the entry? did it hit TP / SL? ──
// Uses only candles already in the cache (no extra API credits). Called by the
// watcher after every check and whenever the history is requested.
function refreshOutcomes() {
  const half = parseFloat(process.env.OUTCOME_SPREAD) || 0.0001;
  const closedByTf = new Map();
  for (const e of signalLog.list()) {
    if (outcomeTracker.isFinal(e.outcome?.status) || !e.timeframe) continue;
    if (!closedByTf.has(e.timeframe)) {
      const hit = candleCache.get(e.timeframe);
      closedByTf.set(e.timeframe, hit && hit.candles.length ? dropFormingCandle(hit.candles, e.timeframe).candles : null);
    }
    const closed = closedByTf.get(e.timeframe);
    if (!closed) continue;
    const patch = outcomeTracker.evaluate(e, closed, { spread: half });
    if (patch && JSON.stringify(patch) !== JSON.stringify(e.outcome)) signalLog.update(e.id, { outcome: patch });
  }
}

// ── WATCHER ──
const watcher = createWatcher({
  runSetup,
  getSessionStatus: () => (servicesLoaded ? strategy.getKillZoneStatus() : { inZone: false }),
  signalLog,
  push,
  refreshOutcomes,
  getGuard: () => {
    const a = SettingsStore.getActive();
    return { overlap: Math.round(Number(a.OVERLAP_GUARD)) === 1, cooldownMin: Math.max(0, Number(a.COOLDOWN_AFTER_SL_MIN) || 0) };
  }
});

// ── APP ──
const app = express();
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json());

// Serve the frontend (index.html, app.js, style.css, PWA files). The service
// worker must never be cached so updates reach installed copies.
const FRONTEND_DIR = path.join(__dirname, '../frontend');
app.use(express.static(FRONTEND_DIR, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    if (filePath.endsWith('manifest.json')) res.setHeader('Content-Type', 'application/manifest+json');
  }
}));
app.get('/', (req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    apiKeyPresent: !!API_KEY,
    demoMode,
    servicesLoaded,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/test', (req, res) => {
  res.json({ message: 'Server is running', symbol: SYMBOL, demoMode });
});

// ── AUTH ──
app.post('/api/auth/login', (req, res) => {
  const { password } = req.body || {};
  const result = verifyPassword(password);
  if (!result.valid) {
    return res.status(401).json({ error: 'Invalid password' });
  }
  const token = createSession(result.role);
  res.json({ token, role: result.role });
});

app.post('/api/auth/change-password', requireAdmin, (req, res) => {
  const { masterPassword, newPassword } = req.body || {};
  const result = changeAccessPassword(masterPassword, newPassword);
  if (result.success) res.json(result);
  else res.status(400).json(result);
});

app.post('/api/auth/revoke-all', requireAdmin, (req, res) => {
  const { masterPassword } = req.body || {};
  const result = revokeAllAccessSessions(masterPassword);
  if (result.success) res.json(result);
  else res.status(400).json(result);
});

// ── STATUS ──
app.get('/api/status', requireAuth, (req, res) => {
  const killZone = servicesLoaded ? strategy.getKillZoneStatus() : null;
  res.json({
    symbol: SYMBOL,
    timeframe: DEFAULT_TIMEFRAME,
    demoMode,
    userRole: req.user.role,
    killZone,
    strategyMode,
    closedCandlesOnly: CLOSED_CANDLES_ONLY,
    strategy: {
      name: strategyMode === 'orb'
        ? `ORB Scalping (${SCALP_TIMEFRAME}: opening-range break + retest + confirmation)`
        : strategyMode === 'scalp'
        ? (modelFor('scalp', SettingsStore.toEngineConfig(SettingsStore.getActive())) === 'ema'
            ? 'Scalping (EMA Cross + RSI + ATR TP)'
            : `ICT Scalping (${SCALP_TIMEFRAME}: Liquidity Sweep + CHoCH + FVG/IFVG)`)
        : 'ICT Kill Zone (Liquidity Sweep + CHoCH + FVG/IFVG)',
      riskRewardRatio: null // R:R is now computed per setup, not a fixed setting
    },
    serverTime: new Date().toISOString()
  });
});

app.get('/api/usage', requireAuth, (req, res) => {
  if (!servicesLoaded || demoMode) {
    return res.json({ plan: demoMode ? 'Demo Mode' : 'Unknown', apiCreditsUsed: 0, apiCreditsRemaining: 0, requestsThisMinute: 0 });
  }
  const stats = tdService.creditStats;
  res.json({
    plan: stats.plan,
    apiCreditsUsed: stats.used,
    apiCreditsRemaining: stats.remaining,
    apiCreditsLimit: stats.total,
    requestsThisMinute: stats.requestsThisMinute
  });
});

// ── MARKET DATA (price ticker — only called once on page load, not polled) ──
app.get('/api/market-data', requireAuth, async (req, res) => {
  if (!servicesLoaded) return res.status(503).json({ error: 'Services not loaded', message: servicesError });
  try {
    const quote = demoMode ? generateDemoQuote() : await tdService.getQuote(SYMBOL);
    if (quote?.error) {
      return res.json({ anySuccess: false, lastError: quote.message });
    }
    state.lastPrice = quote.price;
    state.lastPriceAt = Date.now();
    res.json({ anySuccess: true, quote, symbol: SYMBOL, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ anySuccess: false, lastError: err.message });
  }
});

// ── STRATEGY MODE SWITCH ──
app.get('/api/mode', requireAuth, (req, res) => {
  res.json({ mode: strategyMode, ictTimeframe: DEFAULT_TIMEFRAME, scalpTimeframe: SCALP_TIMEFRAME, scalpModel: modelFor('scalp', SettingsStore.toEngineConfig(SettingsStore.getActive())) });
});

app.post('/api/mode', requireAuth, (req, res) => {
  const mode = req.body?.mode;
  if (!['ict', 'scalp', 'orb'].includes(mode)) {
    return res.status(400).json({ error: 'mode must be ict, scalp or orb' });
  }
  strategyMode = mode;
  console.log('[SERVER] Strategy mode switched to', strategyMode);
  res.json({ mode: strategyMode, ictTimeframe: DEFAULT_TIMEFRAME, scalpTimeframe: SCALP_TIMEFRAME });
});

// ── SETUP GENERATION (manual trigger) ──
app.get('/api/setup', requireAuth, async (req, res) => {
  try {
    const setup = await runSetup(strategyMode);
    if (setup.httpStatus) {
      return res.status(setup.httpStatus).json({ error: setup.error, detail: setup.detail });
    }
    // BUY/SELL setups go into the persistent history (HOLDs don't — see signalLogStore).
    const logged = signalLog.add(setup, { source: 'manual' });
    setup.logged = !!logged.added;
    state.lastSetup = setup;
    res.json(setup);
  } catch (err) {
    console.error('[SERVER] Setup error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── SIGNAL LOG (last 25 BUY/SELL setups, manual + watcher) ──
app.get('/api/signals', requireAuth, (req, res) => {
  try { refreshOutcomes(); } catch (err) { console.error('[SERVER] outcome refresh failed:', err.message); }
  res.json({ max: signalLog.MAX_ENTRIES, signals: signalLog.list() });
});

app.post('/api/signals/clear', requireAdmin, (req, res) => {
  signalLog.clear();
  res.json({ signals: [] });
});

// ── WATCHER + PUSH (admin only: the watcher spends API credits and
// notifications go to the owner's devices) ──
app.get('/api/watcher', requireAdmin, (req, res) => {
  res.json({ ...watcher.getState(), serverTime: new Date().toISOString() });
});

app.post('/api/watcher', requireAdmin, (req, res) => {
  res.json({ ...watcher.update(req.body || {}), serverTime: new Date().toISOString() });
});

app.post('/api/watcher/run', requireAdmin, async (req, res) => {
  await watcher.runNow();
  res.json({ ...watcher.getState(), serverTime: new Date().toISOString() });
});

app.get('/api/push/public-key', requireAdmin, (req, res) => {
  res.json({ available: push.isAvailable(), publicKey: push.getPublicKey() });
});

app.post('/api/push/subscribe', requireAdmin, (req, res) => {
  if (!push.isAvailable()) return res.status(503).json({ error: 'Push is not available on the server (is the "web-push" package installed?)' });
  const result = push.addSubscription(req.body?.subscription, { userAgent: req.headers['user-agent'] });
  if (result.ok) res.json(result);
  else res.status(400).json(result);
});

app.post('/api/push/unsubscribe', requireAdmin, (req, res) => {
  res.json(push.removeSubscription(req.body?.endpoint));
});

app.post('/api/push/test', requireAdmin, async (req, res) => {
  const result = await push.send({
    title: '✅ Test notification',
    body: "Alerts are working. You'll get one like this when a setup is found.",
    tag: `test-${Date.now()}`,
    url: '/'
  }, { onlyEndpoint: req.body?.endpoint || null });
  res.json(result);
});


// ═══════════════════════════════════════════════════════════════
// MT5 EXPERT ADVISOR FEED (Phase 2 — automated execution)
// ═══════════════════════════════════════════════════════════════
// The EA authenticates with its MT5 login + a key derived from EA_SECRET (see
// eaStore.js). Responses are plain text, one pipe-delimited line each, so the
// EA can parse them without a JSON library:
//   GB1
//   STATUS|ok                      (or STATUS|inactive)
//   NOW|<epoch>|<feedPrice>|<feedAgeSec>
//   SIG|id|BUY|limit|entry|sl|tp|expiresEpoch|signalPrice|ageSec|mode
// (signal keys contain '|', so the EA only ever sees the short id; reports are matched back by it)
eaStore.seedFromEnv();

function eaAuth(req, res) {
  if (!eaStore.isConfigured()) {
    res.status(503).type('text/plain').send('ERR|EA_SECRET is not set on the server (needs 16+ characters)');
    return null;
  }
  const account = eaStore.authenticate(req.headers['x-ea-login'], req.headers['x-ea-key']);
  if (!account) {
    res.status(401).type('text/plain').send('ERR|unknown account or wrong key');
    return null;
  }
  return account;
}

const epoch = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.floor(t / 1000) : 0; };
const num2 = v => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : '0');

function eaSignalsFor(account) {
  const now = Date.now();
  return signalLog.list().filter(e =>
    e.source === 'watcher' &&
    e.signalKey &&
    account.modes.includes(e.mode) &&
    !eaStore.isHandled(account, e.signalKey) &&
    ['pending', 'open'].includes((e.outcome && e.outcome.status) || 'pending') &&
    now < Date.parse(e.entryExpiresAt)
  );
}

app.get('/api/ea/signals', (req, res) => {
  const account = eaAuth(req, res);
  if (!account) return;
  const q = req.query || {};
  eaStore.recordSeen(account, {
    balance: parseFloat(q.bal), equity: parseFloat(q.eq), open: parseInt(q.open),
    symbol: q.sym, version: q.v
  });

  const lines = ['GB1'];
  if (!account.active) {
    lines.push('STATUS|inactive');
  } else {
    lines.push('STATUS|ok');
    try { refreshOutcomes(); } catch (err) { console.error('[EA] outcome refresh failed:', err.message); }
    const feedAge = state.lastPriceAt ? Math.round((Date.now() - state.lastPriceAt) / 1000) : -1;
    lines.push(`NOW|${Math.floor(Date.now() / 1000)}|${state.lastPrice ? num2(state.lastPrice) : '0'}|${feedAge}`);
    for (const e of eaSignalsFor(account)) {
      const ageSec = Math.max(0, Math.round((Date.now() - Date.parse(e.signalAt || e.loggedAt)) / 1000));
      lines.push(['SIG', e.id, e.signal, e.entryType || 'market', num2(e.entry), num2(e.stopLoss), num2(e.takeProfit),
        epoch(e.entryExpiresAt), num2(e.price), ageSec, e.mode].join('|'));
    }
  }
  res.type('text/plain').send(lines.join('\n') + '\n');
});

app.post('/api/ea/report', (req, res) => {
  const account = eaAuth(req, res);
  if (!account) return;
  const b = req.body || {};
  const event = String(b.event || '');
  const id8 = String(b.id || '').slice(0, 8);
  // The EA always knows the 8-char id (it is in the order comment); the full key
  // is only known when it first receives the signal. Resolve it either way.
  let signalKey = b.signalKey ? String(b.signalKey) : '';
  if (!signalKey && id8) {
    signalKey = eaStore.keyForId(account, id8) || (signalLog.list().find(e => e.id.startsWith(id8)) || {}).signalKey || '';
  }
  if (!['placed', 'skipped', 'filled', 'closed', 'cancelled', 'error'].includes(event) || !signalKey) {
    return res.status(400).type('text/plain').send('ERR|bad report');
  }
  eaStore.markReport(account, {
    signalKey, id8, event, ticket: b.ticket, price: Number.isFinite(Number(b.price)) ? Number(b.price) : null,
    profit: Number.isFinite(Number(b.profit)) ? Number(b.profit) : null, note: b.note
  });
  console.log(`[EA] ${account.login} ${event} ${signalKey}${b.note ? ' — ' + b.note : ''}`);
  res.type('text/plain').send('OK\n');
});

// ── Admin (dashboard login required) ──
app.get('/api/ea/accounts', requireAdmin, (req, res) => {
  res.json({ configured: eaStore.isConfigured(), modes: eaStore.VALID_MODES, accounts: eaStore.list({ withKeys: true }) });
});
app.post('/api/ea/accounts', requireAdmin, (req, res) => {
  const r = eaStore.addAccount(req.body || {});
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true });
});
app.post('/api/ea/accounts/update', requireAdmin, (req, res) => {
  const { login, active, modes, name } = req.body || {};
  const a = eaStore.updateAccount(login, { active, modes, name });
  if (!a) return res.status(404).json({ error: 'Unknown account' });
  res.json({ ok: true });
});
app.post('/api/ea/accounts/delete', requireAdmin, (req, res) => {
  res.json({ ok: eaStore.removeAccount((req.body || {}).login) });
});

app.get('/api/push/health', requireAdmin, (req, res) => {
  res.json(push.getHealth());
});

// ── SETTINGS ──
// Return defaults, active live settings, and the editable backtest draft.
app.get('/api/settings', requireAuth, (req, res) => {
  res.json({
    defaults: SettingsStore.getDefaults(),
    active: SettingsStore.getActive(),
    draft: SettingsStore.getDraft(),
    isLiveDefault: JSON.stringify(SettingsStore.getActive()) === JSON.stringify(SettingsStore.getDefaults())
  });
});

// Update the backtest draft only; live strategy remains unchanged.
app.post('/api/settings/draft', requireAuth, (req, res) => {
  const updated = SettingsStore.setDraft(req.body || {});
  res.json({ draft: updated });
});

app.post('/api/settings/draft/reset', requireAuth, (req, res) => {
  res.json({ draft: SettingsStore.resetDraft() });
});

app.post('/api/settings/go-live', requireAuth, (req, res) => {
  const newActive = SettingsStore.goLive();
  strategy = new StrategyEngine(SettingsStore.toEngineConfig(newActive));
  console.log('[SERVER] Settings went live:', newActive);
  res.json({ active: newActive, message: 'Settings are now live.' });
});

app.post('/api/settings/reset-defaults', requireAuth, (req, res) => {
  const restored = SettingsStore.resetActiveToDefaults();
  strategy = new StrategyEngine(SettingsStore.toEngineConfig(restored));
  console.log('[SERVER] Settings reset to defaults');
  res.json({ active: restored, draft: SettingsStore.getDraft(), message: 'Settings reset to defaults.' });
});

// ── BACKTEST ──
app.post('/api/backtest', requireAuth, async (req, res) => {
  if (!servicesLoaded) return res.status(503).json({ error: 'Services not loaded' });

  try {
    const body = req.body || {};
    const num = (v, min, max, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
    const spread = num(body.spread, 0, 0.01, 0.0001);
    const slippage = num(body.slippage, 0, 0.01, 0.00002);
    const startingBalance = num(body.startingBalance, 100, 1e9, 10000);
    const riskPerTrade = num(body.riskPerTrade, 0.1, 10, 1);
    const mode = parseMode(body.mode);
    const timeframe = activeTimeframe(mode);

    let raw;
    try {
      raw = await getBacktestCandles(timeframe, BACKTEST_CANDLES);
    } catch (err) {
      return res.status(isRateLimitError(err) ? 429 : 502).json({ error: 'DATA_ERROR', detail: err.message });
    }

    // Only closed candles, same as the live bot.
    const candles = CLOSED_CANDLES_ONLY ? dropFormingCandle(raw, timeframe).candles : raw;
    if (!candles || candles.length < 60) {
      return res.status(503).json({ error: 'INSUFFICIENT_DATA', detail: 'Need at least 60 candles.' });
    }

    const draftConfig = SettingsStore.toEngineConfig(SettingsStore.getDraft());
    const engine = new BacktestEngine(draftConfig, {
      spread, slippage, startingBalance, riskPerTrade, mode, timeframe,
      viewWindow: activeLookback(mode)
    });
    res.json(engine.run(candles));
  } catch (err) {
    console.error('[SERVER] Backtest error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Run the same candles through the baseline and through each strategy refinement,
// one at a time, so "does this filter actually help?" is answered by your own data
// instead of by opinion. Results are comparable because every run sees identical candles,
// costs, and base settings.
const COMPARE_VARIANTS = [
  { id: 'base',   label: 'Baseline (your current draft settings)', patch: {} },
  { id: 'kz',     label: 'Strict killzones (London/NY, DST-aware)', patch: { KZ_MODE: 1 } },
  { id: 'pd1',    label: 'Premium/discount - soft', patch: { PD_MODE: 1 } },
  { id: 'pd2',    label: 'Premium/discount - hard', patch: { PD_MODE: 2 } },
  { id: 'sweep',  label: 'Sweep must reach 2+ pips', patch: { MIN_SWEEP_USD: 0.0002 } },
  { id: 'disp',   label: 'Structure-shift displacement 0.8 ATR', patch: { MSS_DISPLACEMENT_ATR: 0.8 } },
  { id: 'noatr',  label: 'EUR/USD: without the quiet/volatile ATR band', patch: { SC_MIN_ATR_PRICE: 0, SC_MAX_ATR_PRICE: 0 } },
  { id: 'nopool', label: 'EUR/USD: without Asian + previous-day liquidity', patch: { LIQ_POOLS: 0 } },
  { id: 'plan2e', label: 'EUR/USD: hold everything to TP2 (no partial)', patch: { TP_PLAN: 2 } },
  { id: 'nyall',  label: 'EUR/USD: also trade late New York (16-21 UTC)', patch: { NEWYORK_END_UTC: 21 } },
  { id: 'kz1e',   label: 'EUR/USD: strict killzones only (London/NY open)', patch: { KZ_MODE: 1, KZ_LON_START: 7, KZ_LON_END: 11, KZ_NY_START: 7, KZ_NY_END: 11 } },
  { id: 'ob1',    label: 'Order block - bonus', patch: { OB_MODE: 1 } },
  { id: 'ob2',    label: 'Order block - required', patch: { OB_MODE: 2 } },
  { id: 'pools',  label: 'Asian + previous-day liquidity', patch: { LIQ_POOLS: 1 } },
  { id: 'news',   label: 'News blackout', patch: { NEWS_MODE: 1 } },
  { id: 'plan1',  label: 'Exit plan 1: everything at TP1', patch: { TP_PLAN: 1 } },
  { id: 'plan3',  label: 'Exit plan 3: half at TP1, breakeven, rest to TP2', patch: { TP_PLAN: 3 } },
  { id: 'plan4',  label: 'Exit plan 4: half at TP1, breakeven, runner to TP3', patch: { TP_PLAN: 4 } },
  { id: 'nospread', label: 'Without the spread-vs-stop gate', patch: { MAX_SPREAD_RISK_PCT: 0 } },
  { id: 'noround', label: 'Without the round-number guard', patch: { SL_ROUND_GUARD_USD: 0 } },
  { id: 'mkt05',  label: 'Entry: market when within 0.5 ATR of the zone', patch: { ENTRY_MARKET_ATR: 0.5 } },
  { id: 'mkt1',   label: 'Entry: always at market (no waiting for limits)', patch: { ENTRY_MARKET_ATR: 1.0 } },
  { id: 'ttl6',   label: 'Entry: limit order lives 6 candles', patch: { ENTRY_TTL_BARS: 6 } },
  { id: 'minsl1',  label: 'Stops at least 1.0 ATR wide (fewer noise stop-outs)', patch: { MIN_SL_ATR: 1.0 } },
  { id: 'minsl15', label: 'Stops at least 1.5 ATR wide', patch: { MIN_SL_ATR: 1.5 } },
  { id: 'combo',  label: 'Combo: killzones + P/D soft + sweep 2 pips + pools + news', patch: { KZ_MODE: 1, PD_MODE: 1, MIN_SWEEP_USD: 0.0002, LIQ_POOLS: 1, NEWS_MODE: 1 } }
];

app.post('/api/backtest/compare', requireAuth, async (req, res) => {
  if (!servicesLoaded) return res.status(503).json({ error: 'Services not loaded' });
  try {
    const body = req.body || {};
    const num = (v, min, max, d) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
    const spread = num(body.spread, 0, 0.01, 0.0001);
    const slippage = num(body.slippage, 0, 0.01, 0.00002);
    const riskPerTrade = num(body.riskPerTrade, 0.1, 10, 1);
    const mode = parseMode(body.mode);
    const timeframe = activeTimeframe(mode);

    let raw;
    try { raw = await getBacktestCandles(timeframe, BACKTEST_CANDLES); }
    catch (err) { return res.status(isRateLimitError(err) ? 429 : 502).json({ error: 'DATA_ERROR', detail: err.message }); }
    const candles = CLOSED_CANDLES_ONLY ? dropFormingCandle(raw, timeframe).candles : raw;
    if (!candles || candles.length < 60) return res.status(503).json({ error: 'INSUFFICIENT_DATA', detail: 'Need at least 60 candles.' });

    const base = SettingsStore.toEngineConfig(SettingsStore.getDraft());
    const rows = [];
    let baseScoreBuckets = null;
    for (const v of COMPARE_VARIANTS) {
      const r = new BacktestEngine({ ...base, ...v.patch }, { spread, slippage, startingBalance: 10000, riskPerTrade, mode, timeframe, viewWindow: activeLookback(mode) }).run(candles);
      rows.push({
        id: v.id, label: v.label, trades: r.totalTrades, winRate: r.winRate, profitFactor: r.profitFactorLabel,
        expectancyR: r.expectancyR, returnPct: r.totalReturnPct, maxDrawdownPct: r.maxDrawdownPct,
        signals: r.signalsGenerated, filled: r.ordersFilled, expired: r.ordersExpired, cancelled: r.ordersCancelled,
        fillRatePct: r.entryStats ? r.entryStats.fillRatePct : null
      });
      if (v.id === 'base') baseScoreBuckets = r.scoreBuckets;
    }
    const baseRow = rows[0];
    const notes = [];
    if (baseRow.trades < 30) notes.push(`The baseline made only ${baseRow.trades} trades. Anything under ~30 trades is mostly luck, so don't trust the differences yet.`);
    notes.push('A filter only earns its place if it improves expectancy (R per trade) without cutting trades so much that the sample is too small to trust. More filters can also just fit the past — re-test on a different period before relying on one.');
    notes.push('News blackout only has dates from 2026 onwards, so it can only show an effect inside that period.');
    res.json({ mode, timeframe, candlesTested: candles.length, periodFrom: candles[candles.length - 1].datetime, periodTo: candles[0].datetime, rows, scoreBuckets: baseScoreBuckets, notes });
  } catch (err) {
    console.error('[SERVER] Compare error:', err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[SERVER] Listening on port ${PORT}`);
  push.init();
  watcher.start();
});
