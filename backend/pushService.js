/**
 * pushService.js — Web Push notifications (fire even when the site is closed)
 * ============================================================================
 * How it works: the browser/phone registers a push subscription with its OS
 * push service (FCM / Apple / Mozilla) and hands it to this server. When the
 * watcher finds a setup, THIS SERVER sends the push to that service, which
 * wakes the installed app's service worker and shows the notification — no
 * page or tab needs to be open.
 *
 * Delivery is retried: a transient failure (network blip, push-service 5xx/429)
 * is retried twice before the device counts as failed, and the outcome of every
 * send is kept in getHealth() so the dashboard can show why an alert didn't land.
 * Subscriptions the push service rejects for good (401/403/404/410 — expired, or
 * made under different VAPID keys) are pruned; the app re-subscribes on next open.
 *
 * Needs the `web-push` package (npm install). If it's missing the rest of the
 * bot still runs; push is just reported as unavailable.
 *
 * VAPID keys identify this server to the push services. Set VAPID_PUBLIC_KEY /
 * VAPID_PRIVATE_KEY in the environment (recommended — they survive redeploys).
 * If unset, a pair is generated once and saved in DATA_DIR, and printed to the
 * log so you can copy them into your env. Changing keys invalidates every
 * existing subscription (devices must tap "Enable notifications" again).
 */
const { readJson, writeJson } = require('./jsonStore');

let webpush = null;
try {
  webpush = require('web-push');
} catch (err) {
  console.warn('[PUSH] "web-push" is not installed — run `npm install` in /backend. Push notifications are disabled until then.');
}

const SUBS_FILE = 'push-subscriptions.json';
const KEYS_FILE = 'vapid-keys.json';

let ready = false;
let publicKey = null;
let vapidSource = null;        // 'env' | 'file' | 'generated'
let lastDelivery = null;       // outcome of the most recent send, for the dashboard
let subscriptions = (() => {
  const saved = readJson(SUBS_FILE, []);
  return Array.isArray(saved) ? saved : [];
})();

function init() {
  if (!webpush) return;
  try {
    let pub = process.env.VAPID_PUBLIC_KEY;
    let priv = process.env.VAPID_PRIVATE_KEY;
    vapidSource = 'env';
    if (!pub || !priv) {
      const saved = readJson(KEYS_FILE, null);
      if (saved && saved.publicKey && saved.privateKey) {
        pub = saved.publicKey; priv = saved.privateKey;
        vapidSource = 'file';
      } else {
        const generated = webpush.generateVAPIDKeys();
        pub = generated.publicKey; priv = generated.privateKey;
        vapidSource = 'generated';
        writeJson(KEYS_FILE, generated);
        console.warn('[PUSH] Generated new VAPID keys. To keep notifications working across redeploys, set these env vars:');
        console.warn(`[PUSH]   VAPID_PUBLIC_KEY=${pub}`);
        console.warn(`[PUSH]   VAPID_PRIVATE_KEY=${priv}`);
      }
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', pub, priv);
    publicKey = pub;
    ready = true;
    console.log(`[PUSH] Ready — ${subscriptions.length} subscribed device(s)`);
  } catch (err) {
    console.error('[PUSH] Failed to initialise:', err.message);
  }
}

function isAvailable() { return ready; }
function getPublicKey() { return publicKey; }
function count() { return subscriptions.length; }
function persist() { writeJson(SUBS_FILE, subscriptions); }

function addSubscription(sub, meta = {}) {
  let url;
  try { url = new URL(sub && sub.endpoint); } catch { url = null; }
  if (!url || url.protocol !== 'https:' ||
      !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
    return { ok: false, error: 'Invalid push subscription' };
  }
  const record = {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    createdAt: new Date().toISOString(),
    userAgent: String(meta.userAgent || '').slice(0, 200)
  };
  subscriptions = subscriptions.filter(s => s.endpoint !== record.endpoint);
  subscriptions.push(record);
  persist();
  return { ok: true, count: subscriptions.length };
}

function removeSubscription(endpoint) {
  const before = subscriptions.length;
  subscriptions = subscriptions.filter(s => s.endpoint !== endpoint);
  if (subscriptions.length !== before) persist();
  return { ok: true, count: subscriptions.length };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const RETRY_DELAYS_MS = [1500, 4000];                   // two retries on transient errors
const PERMANENT = new Set([401, 403, 404, 410]);        // this subscription will never work again

async function sendOne(sub, body) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      // TTL: drop if undelivered after 15 min — stale setups are worse than none
      await webpush.sendNotification(sub, body, { TTL: 900, urgency: 'high' });
      return { ok: true };
    } catch (err) {
      lastErr = err;
      const code = err && err.statusCode;
      if (PERMANENT.has(code)) break;                   // retrying can't help
      if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  return { ok: false, code: (lastErr && lastErr.statusCode) || null, message: (lastErr && lastErr.message) || 'unknown error' };
}

/**
 * Send a payload to every subscribed device (or just `onlyEndpoint`).
 * Returns { sent, failed, removed, errors[] } and records it as the latest delivery.
 */
async function send(payload, { onlyEndpoint = null } = {}) {
  if (!ready) return { sent: 0, failed: 0, removed: 0, errors: [], skipped: 'push unavailable' };
  const targets = onlyEndpoint ? subscriptions.filter(s => s.endpoint === onlyEndpoint) : subscriptions.slice();
  const body = JSON.stringify(payload);
  let sent = 0, failed = 0;
  const dead = [];
  const errors = [];

  await Promise.all(targets.map(async sub => {
    const r = await sendOne(sub, body);
    if (r.ok) {
      sent++;
      sub.lastOkAt = new Date().toISOString();
      sub.lastError = null;
    } else {
      failed++;
      sub.lastError = `${r.code || 'ERR'}: ${r.message}`.slice(0, 200);
      errors.push({ device: shortUa(sub.userAgent), code: r.code, message: r.message });
      if (PERMANENT.has(r.code)) dead.push(sub.endpoint);
      console.error('[PUSH] send failed:', r.code || r.message);
    }
  }));

  if (dead.length) subscriptions = subscriptions.filter(s => !dead.includes(s.endpoint));
  persist();

  const result = { sent, failed, removed: dead.length, errors };
  lastDelivery = { at: new Date().toISOString(), title: payload && payload.title, sent, failed, removed: dead.length, errors: errors.slice(0, 3) };
  return result;
}

function shortUa(ua) {
  const u = String(ua || '');
  const os = /android/i.test(u) ? 'Android' : /iphone|ipad/i.test(u) ? 'iOS' : /windows/i.test(u) ? 'Windows' : /mac/i.test(u) ? 'Mac' : /linux/i.test(u) ? 'Linux' : 'device';
  const br = /edg/i.test(u) ? 'Edge' : /firefox/i.test(u) ? 'Firefox' : /chrome/i.test(u) ? 'Chrome' : /safari/i.test(u) ? 'Safari' : '';
  return `${os}${br ? ' ' + br : ''}`;
}

// What the dashboard shows so a missing alert has a visible reason.
function getHealth() {
  const warnings = [];
  if (!webpush) warnings.push('web-push is not installed on the server.');
  if (ready && vapidSource !== 'env') {
    warnings.push('VAPID keys are stored on disk, not in environment variables. If the host disk resets on redeploy, new keys are generated and every device stops receiving alerts until it re-opens the app. Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in the host env.');
  }
  if (ready && subscriptions.length === 0) warnings.push('No device is subscribed — tap "Enable notifications" on your phone.');
  return {
    available: ready,
    devices: subscriptions.length,
    vapidSource,
    lastDelivery,
    devicesDetail: subscriptions.map(s => ({ device: shortUa(s.userAgent), since: s.createdAt, lastOkAt: s.lastOkAt || null, lastError: s.lastError || null })),
    warnings
  };
}

function fmt(v) { return (v === null || v === undefined) ? '--' : Number(v).toFixed(5); }

function hhmmUtc(iso) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC` : null;
}

// Accepts a signal-log entry (preferred — retries then send identical numbers)
// or a raw setup object.
const PLAN_TEXT = { 1: 'take all at TP1', 2: 'hold to TP2', 3: 'half at TP1, SL to breakeven, rest to TP2', 4: 'half at TP1, SL to breakeven, rest to TP3' };

function notifyEntry(e) {
  const buy = e.signal === 'BUY';
  const mode = e.mode || e.strategyMode;
  const modeLabel = mode === 'orb' ? 'ORB' : mode === 'scalp' ? (e.model === 'ema' ? 'Scalp·EMA' : 'Scalp') : 'ICT';
  const entryPx = e.entry ?? e.suggestedEntry;
  const limit = e.entryType === 'limit';
  const until = e.entryExpiresAt ? hhmmUtc(e.entryExpiresAt) : null;
  let how = '';
  if (limit) how = ` LIMIT${until ? ' (void after ' + until + ')' : ''}`;
  else if (e.entryType === 'market') how = ' MARKET now';

  const tp1 = e.tp1 ?? null, tp2 = e.tp2 ?? e.takeProfit, tp3 = e.tp3 ?? null;
  const targets = tp1 !== null
    ? `TP1 ${fmt(tp1)} · TP2 ${fmt(tp2)}${tp3 ? ' · TP3 ' + fmt(tp3) : ''}`
    : `TP ${fmt(e.takeProfit ?? e.takeProfit)}`;
  const plan = PLAN_TEXT[e.tpPlan] ? ` · Plan: ${PLAN_TEXT[e.tpPlan]}` : '';
  const zone = limit && e.entryZone && e.entryZone.from !== e.entryZone.to ? ` (zone ${fmt(e.entryZone.from)}–${fmt(e.entryZone.to)})` : '';
  const cancel = limit && (e.entryCancelAt ?? null) !== null ? ` · cancel if ${fmt(e.entryCancelAt)} hits first` : '';

  return send({
    title: `${buy ? '🟢' : '🔴'} ${e.signal}${limit ? ' LIMIT' : ''} EUR/USD — ${e.score}%`,
    body: `${modeLabel}${e.timeframe ? ' ' + e.timeframe : ''} · Entry ${fmt(entryPx)}${how}${zone} · SL ${fmt(e.stopLoss)} · ${targets}${plan}${cancel}`,
    tag: e.signalKey || `setup-${Date.now()}`,
    url: '/',
    signalKey: e.signalKey || null
  });
}

const notifySetup = notifyEntry;

module.exports = { init, isAvailable, getPublicKey, count, getHealth, addSubscription, removeSubscription, send, notifySetup, notifyEntry };
