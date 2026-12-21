/**
 * eaStore.js — MT5 Expert Advisor accounts, keys and delivery tracking
 * ====================================================================
 * Each MT5 account that is allowed to auto-trade your signals is a row here.
 * An account is identified by its MT5 login number, and authenticates with a
 * key the EA sends on every request.
 *
 * KEYS ARE NOT STORED. key = first 32 hex chars of HMAC-SHA256(EA_SECRET, login).
 * That means:
 *   - a redeploy that wipes the disk can never lose a key (it is recomputed);
 *   - you can always look a customer's key up again in the admin page;
 *   - changing EA_SECRET revokes every key at once.
 *
 * WHICH accounts are allowed (the whitelist) comes from two places, merged:
 *   - EA_ACCOUNTS env var:  "12345678:Client A,87654321:Client B"  (survives redeploys)
 *   - the admin page (/ea.html), saved to ea-accounts.json in DATA_DIR
 *     (survives redeploys only if DATA_DIR is on a persistent disk).
 *
 * Per account we also keep: which modes it may trade, last heartbeat
 * (balance/equity/open trades), the signals already handed to it (so one signal
 * is never delivered twice), and its last few trade events.
 */
const crypto = require('crypto');
const { readJson, writeJson } = require('./jsonStore');

const FILE = 'ea-accounts.json';
const MAX_DELIVERED = 150;
const MAX_EVENTS = 40;
const VALID_MODES = ['ict', 'scalp'];

let accounts = (() => {
  const saved = readJson(FILE, {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
})();

function persist() { writeJson(FILE, accounts); }

const secret = () => process.env.EA_SECRET || '';
const isConfigured = () => secret().length >= 16;

function cleanLogin(v) {
  const s = String(v ?? '').trim();
  return /^\d{4,12}$/.test(s) ? s : null;
}

function cleanModes(modes) {
  const arr = (Array.isArray(modes) ? modes : String(modes || '').split(/[,\s]+/)).map(m => String(m).toLowerCase());
  const ok = [...new Set(arr.filter(m => VALID_MODES.includes(m)))];
  return ok.length ? ok : ['scalp'];
}

function keyFor(login) {
  return crypto.createHmac('sha256', secret()).update(`eurusd-ea:${login}`).digest('hex').slice(0, 32);
}

// "login:Name,login2:Name2" → accounts not already known
function seedFromEnv() {
  const raw = process.env.EA_ACCOUNTS || '';
  let changed = false;
  for (const part of raw.split(',').map(p => p.trim()).filter(Boolean)) {
    const [loginRaw, ...nameParts] = part.split(':');
    const login = cleanLogin(loginRaw);
    if (!login || accounts[login]) continue;
    accounts[login] = blank(login, nameParts.join(':').trim() || `Account ${login}`, ['scalp'], 'env');
    changed = true;
  }
  if (changed) persist();
}

function blank(login, name, modes, origin) {
  return { login, name, active: true, modes, origin, createdAt: new Date().toISOString(), lastSeenAt: null, lastSeen: null, delivered: {}, events: [] };
}

function addAccount({ login, name, modes }) {
  const l = cleanLogin(login);
  if (!l) return { error: 'MT5 login must be 4-12 digits' };
  if (accounts[l]) return { error: 'That account already exists' };
  accounts[l] = blank(l, String(name || '').trim().slice(0, 60) || `Account ${l}`, cleanModes(modes), 'admin');
  persist();
  return { account: accounts[l] };
}

function updateAccount(login, patch = {}) {
  const a = accounts[cleanLogin(login)];
  if (!a) return null;
  if (typeof patch.active === 'boolean') a.active = patch.active;
  if (patch.modes !== undefined) a.modes = cleanModes(patch.modes);
  if (typeof patch.name === 'string' && patch.name.trim()) a.name = patch.name.trim().slice(0, 60);
  persist();
  return a;
}

function removeAccount(login) {
  const l = cleanLogin(login);
  if (!l || !accounts[l]) return false;
  delete accounts[l];
  persist();
  return true;
}

// Returns the account if login+key are valid (constant-time compare), else null.
function authenticate(login, key) {
  if (!isConfigured()) return null;
  const l = cleanLogin(login);
  const a = l && accounts[l];
  if (!a || typeof key !== 'string') return null;
  const want = Buffer.from(keyFor(l));
  const got = Buffer.from(key);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return a;
}

function recordSeen(a, info = {}) {
  a.lastSeenAt = new Date().toISOString();
  a.lastSeen = {
    balance: Number.isFinite(info.balance) ? info.balance : null,
    equity: Number.isFinite(info.equity) ? info.equity : null,
    open: Number.isFinite(info.open) ? info.open : null,
    symbol: info.symbol ? String(info.symbol).slice(0, 20) : null,
    version: info.version ? String(info.version).slice(0, 12) : null
  };
  persist();
}

const wasDelivered = (a, signalKey) => !!a.delivered[signalKey];

// A signal counts as "handled" once the EA reports placed / skipped / filled / closed.
function markReport(a, { signalKey, id8, event, ticket, price, profit, note }) {
  const at = new Date().toISOString();
  const d = a.delivered[signalKey] || (a.delivered[signalKey] = { firstAt: at });
  if (id8) d.id8 = String(id8).slice(0, 8);
  // A late 'filled'/'closed' must never un-handle a signal, so only advance the status.
  d.lastEvent = event; d.lastAt = at;
  if (ticket) d.ticket = String(ticket);
  if (note) d.note = String(note).slice(0, 160);
  a.events.unshift({ at, signalKey, event, ticket: ticket ? String(ticket) : null, price: price ?? null, profit: profit ?? null, note: note ? String(note).slice(0, 160) : null });
  if (a.events.length > MAX_EVENTS) a.events.length = MAX_EVENTS;
  const keys = Object.keys(a.delivered);
  if (keys.length > MAX_DELIVERED) {
    keys.sort((x, y) => a.delivered[x].firstAt.localeCompare(a.delivered[y].firstAt))
        .slice(0, keys.length - MAX_DELIVERED).forEach(k => delete a.delivered[k]);
  }
  persist();
}

// Fills/closes arrive from the EA tagged only with the 8-char id from the order comment.
function keyForId(a, id8) {
  const want = String(id8 || '').slice(0, 8);
  if (!want) return null;
  return Object.keys(a.delivered).find(k => a.delivered[k].id8 === want) || null;
}

const HANDLED = new Set(['placed', 'skipped', 'filled', 'closed', 'cancelled']);
const isHandled = (a, signalKey) => !!a.delivered[signalKey] && HANDLED.has(a.delivered[signalKey].lastEvent);

function list({ withKeys = false } = {}) {
  return Object.values(accounts).map(a => ({
    login: a.login, name: a.name, active: a.active, modes: a.modes, origin: a.origin,
    createdAt: a.createdAt, lastSeenAt: a.lastSeenAt, lastSeen: a.lastSeen,
    recentEvents: a.events.slice(0, 8),
    ...(withKeys && isConfigured() ? { key: keyFor(a.login) } : {})
  }));
}

module.exports = {
  isConfigured, seedFromEnv, addAccount, updateAccount, removeAccount, authenticate,
  recordSeen, markReport, keyForId, isHandled, wasDelivered, list, VALID_MODES
};
