/**
 * app.js — EUR/USD Scalping Bot
 * ====================================
 */

const API_BASE = '';
const SYMBOL = 'EUR/USD';

const state = {
  authToken: null,
  userRole: null,
  demoMode: false,
  strategyMode: 'ict',
  lastSetup: null,
  lastPrice: null
};

const els = {
  // Auth
  loginOverlay: document.getElementById('loginOverlay'),
  loginPassword: document.getElementById('loginPassword'),
  loginBtn: document.getElementById('loginBtn'),
  loginForm: document.getElementById('loginForm'),
  loginError: document.getElementById('loginError'),
  logoutBtn: document.getElementById('logoutBtn'),
  userBadge: document.getElementById('userBadge'),
  userRole: document.getElementById('userRole'),
  // Admin modal
  changePasswordModal: document.getElementById('changePasswordModal'),
  adminSettingsBtn: document.getElementById('adminSettingsBtn'),
  closePasswordModal: document.getElementById('closePasswordModal'),
  cancelPasswordChange: document.getElementById('cancelPasswordChange'),
  savePasswordChange: document.getElementById('savePasswordChange'),
  masterPasswordConfirm: document.getElementById('masterPasswordConfirm'),
  newAccessPassword: document.getElementById('newAccessPassword'),
  confirmAccessPassword: document.getElementById('confirmAccessPassword'),
  passwordModalError: document.getElementById('passwordModalError'),
  passwordModalSuccess: document.getElementById('passwordModalSuccess'),
  // Dashboard
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  demoToggle: document.getElementById('demoToggle'),
  demoStatus: document.getElementById('demoStatus'),
  liveBadge: document.getElementById('liveBadge'),
  modeBtn: document.getElementById('modeBtn'),
  generateBtn: document.getElementById('generateBtn'),
  setupResult: document.getElementById('setupResult'),
  signalBadge: document.getElementById('signalBadge'),
  scoreProgress: document.getElementById('scoreProgress'),
  scoreNumber: document.getElementById('scoreNumber'),
  setupDetails: document.getElementById('setupDetails'),
  signalList: document.getElementById('signalList'),
  toastContainer: document.getElementById('toastContainer'),
  killzoneLabel: document.getElementById('killzoneLabel'),
  killzoneWindow: document.getElementById('killzoneWindow'),
  htfBiasLabel: document.getElementById('htfBiasLabel'),
  htfBiasReason: document.getElementById('htfBiasReason'),
  currentPriceLabel: document.getElementById('currentPriceLabel'),
  priceChangeLabel: document.getElementById('priceChangeLabel'),
  apiUsed: document.getElementById('apiUsed'),
  apiRemaining: document.getElementById('apiRemaining'),
  apiPlan: document.getElementById('apiPlan'),
  apiPlanBadge: document.getElementById('apiPlanBadge'),
  apiDailyUsed: document.getElementById('apiDailyUsed'),
  apiDailyLimit: document.getElementById('apiDailyLimit'),
  apiResetIn: document.getElementById('apiResetIn'),
  apiReqPerMin: document.getElementById('apiReqPerMin'),
  creditBarFill: document.getElementById('creditBarFill'),
  creditBarText: document.getElementById('creditBarText'),
  creditBarLimit: document.getElementById('creditBarLimit'),
  backtestToggleBtn: document.getElementById('backtestToggleBtn'),
  btGoLiveBtn: document.getElementById('btGoLiveBtn'),
  btResetDefaultsBtn: document.getElementById('btResetDefaultsBtn'),
  btRunBtn: document.getElementById('btRunBtn'),
  
};

// ═══════════════════════════════════════════════════════════════
// AUTH HELPERS
// ═══════════════════════════════════════════════════════════════

function getToken() { return localStorage.getItem('authToken'); }
function setToken(token) {
  state.authToken = token;
  if (token) localStorage.setItem('authToken', token);
  else localStorage.removeItem('authToken');
}
function getAuthHeaders() {
  const token = getToken();
  return { 'Content-Type': 'application/json', ...(token ? { 'Authorization': `Bearer ${token}` } : {}) };
}

async function apiGet(endpoint) {
  const res = await fetch(`${API_BASE}${endpoint}`, { headers: getAuthHeaders() });
  let data = {};
  try { data = await res.json(); } catch (e) { data = { error: 'Invalid JSON response from server' }; }
  if (res.status === 401) { handleUnauthorized(); const err = new Error('Session expired. Please log in again.'); err.status = 401; throw err; }
  if (!res.ok) { const err = new Error(data.detail || data.error || data.message || `HTTP ${res.status}`); err.status = res.status; err.response = data; throw err; }
  return data;
}

async function apiPost(endpoint, body) {
  const res = await fetch(`${API_BASE}${endpoint}`, { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify(body) });
  let data = {};
  try { data = await res.json(); } catch (e) { data = { error: 'Invalid JSON response from server' }; }
  if (res.status === 401) { handleUnauthorized(); const err = new Error('Session expired. Please log in again.'); err.status = 401; throw err; }
  if (!res.ok) { const err = new Error(data.detail || data.error || data.message || `HTTP ${res.status}`); err.status = res.status; err.response = data; throw err; }
  return data;
}

function handleUnauthorized() {
  setToken(null);
  state.userRole = null;
  showLoginOverlay();
  showToast('Session expired. Please log in again.', 'warning');
}

function isRateLimitMessage(message) {
  if (!message) return false;
  const m = String(message).toLowerCase();
  return m.includes('429') || m.includes('rate limit') || m.includes('credits');
}

// ═══════════════════════════════════════════════════════════════
// LOGIN / LOGOUT
// ═══════════════════════════════════════════════════════════════

function showLoginOverlay() {
  els.loginOverlay.classList.remove('hidden');
  els.loginPassword.value = '';
  els.loginError.textContent = '';
  els.loginPassword.focus();
}
function hideLoginOverlay() { els.loginOverlay.classList.add('hidden'); }

async function attemptLogin() {
  const password = els.loginPassword.value.trim();
  if (!password) { els.loginError.textContent = 'Please enter a password'; return; }

  els.loginBtn.disabled = true;
  els.loginBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg> Checking...`;

  try {
    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password })
    });
    const data = await res.json();
    if (!res.ok || !data.token) {
      els.loginError.textContent = data.error || 'Invalid password';
      els.loginPassword.value = '';
      els.loginPassword.focus();
      return;
    }
    setToken(data.token);
    state.userRole = data.role;
    els.loginError.textContent = '';
    hideLoginOverlay();
    updateUserUI();
    showToast(`Welcome! Logged in as ${data.role.toUpperCase()}`, 'success');
    await initDashboard();
  } catch (err) {
    els.loginError.textContent = 'Connection error. Try again.';
    console.error('[FRONTEND] Login error:', err);
  } finally {
    els.loginBtn.disabled = false;
    els.loginBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg> Unlock`;
  }
}

function logout() { setToken(null); state.userRole = null; location.reload(); }

function updateUserUI() {
  if (state.userRole) {
    els.userBadge.style.display = 'flex';
    els.userRole.textContent = state.userRole;
    els.userRole.style.color = state.userRole === 'admin' ? 'var(--blue)' : 'var(--green)';
    els.adminSettingsBtn.style.display = state.userRole === 'admin' ? 'flex' : 'none';
    els.backtestToggleBtn.style.display = state.userRole === 'admin' ? 'flex' : 'none';
  } else {
    els.userBadge.style.display = 'none';
    els.adminSettingsBtn.style.display = 'none';
    els.backtestToggleBtn.style.display = 'none';
  }
}

// ═══════════════════════════════════════════════════════════════
// CHANGE PASSWORD MODAL
// ═══════════════════════════════════════════════════════════════

function openPasswordModal() {
  els.changePasswordModal.style.display = 'flex';
  els.masterPasswordConfirm.value = '';
  els.newAccessPassword.value = '';
  els.confirmAccessPassword.value = '';
  els.passwordModalError.textContent = '';
  els.passwordModalSuccess.textContent = '';
  els.newAccessPassword.focus();
}
function closePasswordModalFn() { els.changePasswordModal.style.display = 'none'; }

async function saveNewPassword() {
  const masterPass = els.masterPasswordConfirm.value;
  const newPass = els.newAccessPassword.value;
  const confirmPass = els.confirmAccessPassword.value;

  els.passwordModalError.textContent = '';
  els.passwordModalSuccess.textContent = '';

  if (!masterPass) { els.passwordModalError.textContent = 'Master password is required'; return; }
  if (!newPass || newPass.length < 4) { els.passwordModalError.textContent = 'Password must be at least 4 characters'; return; }
  if (newPass !== confirmPass) { els.passwordModalError.textContent = 'Passwords do not match'; return; }

  try {
    const data = await apiPost('/api/auth/change-password', { masterPassword: masterPass, newPassword: newPass });
    els.masterPasswordConfirm.value = '';
    if (data.success) {
      els.passwordModalSuccess.textContent = data.message;
      setTimeout(closePasswordModalFn, 1500);
      showToast('Access password updated — previous sessions revoked', 'success');
    } else {
      els.passwordModalError.textContent = data.error || 'Failed to update password';
    }
  } catch (err) {
    els.masterPasswordConfirm.value = '';
    els.passwordModalError.textContent = err.message || 'Failed to update password';
  }
}

// ═══════════════════════════════════════════════════════════════
// HEALTH & DEMO STATUS
// ═══════════════════════════════════════════════════════════════

async function checkHealth() {
  try {
    const data = await apiGet('/health');
    els.statusDot.className = 'status-dot online';
    els.statusText.textContent = data.apiKeyPresent ? 'Online' : 'No API Key';
    if (typeof data.demoMode === 'boolean') {
      state.demoMode = data.demoMode;
      els.demoToggle.checked = state.demoMode;
      updateDemoUI();
    }
    if (!data.apiKeyPresent && !state.demoMode) {
      showToast('TWELVE_DATA_API_KEY not set! Toggle Demo Mode to test.', 'warning', 8000);
    }
    return true;
  } catch (err) {
    els.statusDot.className = 'status-dot offline';
    els.statusText.textContent = 'Offline';
    console.error('[FRONTEND] Health check failed:', err.message);
    return false;
  }
}

function updateDemoUI() {
  els.demoStatus.textContent = state.demoMode ? 'ON' : 'OFF';
  els.demoStatus.className = 'toggle-status demo-status ' + (state.demoMode ? 'on' : '');
  els.liveBadge.textContent = state.demoMode ? '\u25CF DEMO' : '\u25CF LIVE';
  els.liveBadge.className = state.demoMode ? 'live-badge demo' : 'live-badge';
}

// Demo mode here is read-only from /health — this bot has no separate
// demo toggle endpoint since there's only one symbol and one data path;
// DEMO_MODE is decided server-side by whether TWELVE_DATA_API_KEY is set.
function toggleDemo() {
  els.demoToggle.checked = state.demoMode; // revert — not user-toggleable
  showToast('Demo mode is set by the server (on when no API key is configured), not toggleable here.', 'info', 5000);
}

// ═══════════════════════════════════════════════════════════════
// STATUS (kill zone + HTF bias + price)
// ═══════════════════════════════════════════════════════════════

async function loadStatus() {
  try {
    const status = await apiGet('/api/status');
    if (status.killZone) {
      els.killzoneLabel.textContent = status.killZone.inZone ? status.killZone.activeSession.toUpperCase() : 'DORMANT';
      els.killzoneLabel.style.color = status.killZone.inZone ? 'var(--green)' : 'var(--yellow)';
      els.killzoneWindow.style.whiteSpace = 'pre-line';
      els.killzoneWindow.textContent = kzWindowText(status.killZone);
      startClockLine();
    }
  } catch (err) {
    console.error('[FRONTEND] Status load error:', err);
  }
}

async function loadPrice() {
  try {
    const data = await apiGet('/api/market-data');
    if (data.anySuccess && data.quote) {
      state.lastPrice = data.quote.price;
      els.currentPriceLabel.textContent = data.quote.price.toFixed(5);
      const isUp = data.quote.change >= 0;
      els.priceChangeLabel.textContent = `${isUp ? '+' : ''}${data.quote.changePercent?.toFixed(2) ?? '0.00'}%`;
      els.priceChangeLabel.className = 'pair-change ' + (isUp ? 'up' : 'down');
    } else if (data.lastError) {
      els.currentPriceLabel.textContent = isRateLimitMessage(data.lastError) ? 'Limit Reached' : 'Error';
      els.priceChangeLabel.textContent = isRateLimitMessage(data.lastError) ? 'Daily data limit reached' : data.lastError;
    }
  } catch (err) {
    console.error('[FRONTEND] Price load error:', err);
  }
}

// ═══════════════════════════════════════════════════════════════
// STRATEGY MODE SWITCH (ICT / SCALPING)
// ═══════════════════════════════════════════════════════════════

function updateModeButton() {
  if (!els.modeBtn) return;
  const m = state.strategyMode;
  els.modeBtn.textContent = `Strategy: ${m === 'orb' ? 'ORB' : m === 'scalp' ? 'SCALPING' : 'ICT'}`;
  els.modeBtn.classList.toggle('scalp', m !== 'ict');
}

async function loadStrategyMode() {
  try {
    const mode = await apiGet('/api/mode');
    state.strategyMode = ['scalp', 'orb'].includes(mode.mode) ? mode.mode : 'ict';
    updateModeButton();
  } catch (err) {
    console.error('[FRONTEND] Mode load error:', err);
  }
}

async function toggleStrategyMode() {
  const next = state.strategyMode === 'ict' ? 'scalp' : state.strategyMode === 'scalp' ? 'orb' : 'ict';   // ICT → SCALP → ORB → ICT
  els.modeBtn.disabled = true;
  try {
    const res = await apiPost('/api/mode', { mode: next });
    state.strategyMode = ['scalp', 'orb'].includes(res.mode) ? res.mode : 'ict';
    updateModeButton();
    showToast(`Switched to ${state.strategyMode === 'orb' ? 'ORB opening-range' : state.strategyMode === 'scalp' ? 'scalping' : 'ICT kill-zone'} mode.`, 'success');
  } catch (err) {
    handleApiError(err, 'switch strategy mode');
  } finally {
    els.modeBtn.disabled = false;
  }
}

// ═══════════════════════════════════════════════════════════════
// SETUP GENERATION (manual trigger only)
// ═══════════════════════════════════════════════════════════════

async function generateSetup() {
  els.generateBtn.disabled = true;
  els.generateBtn.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg> Generating...`;

  try {
    const setup = await apiGet('/api/setup');

    if (setup.error) {
      if (setup.error === 'OUTSIDE_SESSION_HOURS') {
        if (setup.killZone) updateBiasDisplay(setup);
        showToast(`Outside active session hours. ${setup.detail}`, 'info', 7000);
        return;
      }
      if (setup.error === 'INSUFFICIENT_DATA') {
        showToast(`Not enough data: ${setup.detail}`, 'warning', 6000);
        return;
      }
      if (setup.error === 'QUOTE_ERROR') {
        if (isRateLimitMessage(setup.detail)) {
          showToast('Data limit reached: ' + setup.detail, 'warning', 8000);
        } else {
          showToast(`Data error: ${setup.detail}`, 'error', 6000);
        }
        return;
      }
      throw new Error(setup.detail || setup.error || 'Backend returned an error');
    }

    state.lastSetup = setup;
    renderSetup(setup);
    loadSignals();
    updateBiasDisplay(setup);

    showToast(`${setup.signal} (${setup.score}%) — ${setup.killZone?.label || ''}`, setup.signal !== 'HOLD' ? 'success' : 'warning');
  } catch (err) {
    handleApiError(err, 'generate setup');
  } finally {
    resetGenerateBtn();
  }
}

function resetGenerateBtn() {
  els.generateBtn.disabled = false;
  els.generateBtn.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg> Generate Setup`;
}

function updateBiasDisplay(setup) {
  if (setup.htfBias) {
    const bias = setup.htfBias.bias;
    els.htfBiasLabel.textContent = bias.toUpperCase();
    els.htfBiasLabel.style.color = bias === 'bullish' ? 'var(--green)' : bias === 'bearish' ? 'var(--red)' : 'var(--text-secondary)';
    els.htfBiasReason.textContent = setup.htfBias.reason;
  }
  if (setup.killZone) {
    els.killzoneLabel.textContent = setup.killZone.inZone ? setup.killZone.activeSession.toUpperCase() : 'DORMANT';
    els.killzoneLabel.style.color = setup.killZone.inZone ? 'var(--green)' : 'var(--yellow)';
    els.killzoneWindow.style.whiteSpace = 'pre-line';
    els.killzoneWindow.textContent = kzWindowText(setup.killZone);
    startClockLine();
  }
}

function handleApiError(err, context) {
  const msg = err.message || 'Unknown error';
  const status = err.status || err.response?.status || 0;
  console.error(`[FRONTEND] ${context} error:`, { status, message: msg, response: err.response });

  if (status === 401) {
    // handled by handleUnauthorized already
  } else if (status === 429 || msg.includes('429') || msg.includes('rate') || msg.includes('credits')) {
    showToast('Data limit reached: ' + msg, 'warning', 8000);
  } else if (status === 503) {
    showToast('Service unavailable: ' + msg, 'error', 6000);
  } else {
    showToast(`Failed to ${context}: ${msg}`, 'error', 6000);
  }
}

// ═══════════════════════════════════════════════════════════════
// RENDER SETUP (entry / SL / TP)
// ═══════════════════════════════════════════════════════════════

const PLAN_LABELS = {
  1: 'Take everything at TP1',
  2: 'Hold everything to TP2',
  3: 'Half at TP1, move stop to breakeven, rest to TP2',
  4: 'Half at TP1, move stop to breakeven, rest to TP3 (TP2 if no TP3)'
};

function renderSetup(setup) {
  els.setupResult.style.display = 'block';
  els.signalBadge.textContent = setup.signal;
  els.signalBadge.className = 'signal-badge ' + setup.signal.toLowerCase();

  const circumference = 2 * Math.PI * 50;
  const offset = circumference - (setup.score / 100) * circumference;
  els.scoreProgress.style.strokeDashoffset = offset;
  els.scoreProgress.className = 'score-progress ' + (setup.score >= 70 ? 'high' : setup.score >= 45 ? 'medium' : 'low');

  animateNumber(els.scoreNumber, setup.score);

  const isOrb = setup.strategyMode === 'orb' || setup.model === 'orb';
  const isScalp = setup.strategyMode === 'scalp' || setup.setupType === 'scalp';
  const stratLabel = isOrb ? 'ORB · OPENING RANGE' : isScalp
    ? (setup.model === 'ema' ? 'SCALP · EMA' : 'SCALP · ICT')
    : 'ICT';
  const isTrade = setup.signal === 'BUY' || setup.signal === 'SELL';
  const entryTypeLabel = setup.entryType === 'limit' ? 'LIMIT — wait for price to come to entry'
    : setup.entryType === 'market' ? 'MARKET — price is at the zone, enter now' : null;
  const validUntil = setup.entryExpiresAt
    ? new Date(setup.entryExpiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;

  const rows = [
    ['Current Price', setup.currentPrice?.toFixed(5)],
    ['Strategy', stratLabel + (setup.timeframe ? ' ' + setup.timeframe : '')],
    ['Direction', setup.signal],
    ['Setup %', setup.score + '%'],
    ['Entry', setup.suggestedEntry?.toFixed(5)],
    ['Entry Type', entryTypeLabel],
    ['Valid Until', validUntil ? validUntil + (setup.entryType === 'limit' ? ' (void after this)' : '') : null],
    ['Cancel If', setup.entryType === 'limit' && setup.entryCancelAt ? `price hits ${Number(setup.entryCancelAt).toFixed(5)} before filling` : null],
    ['Entry Zone', setup.entryZone && setup.entryZone.from !== setup.entryZone.to ? `${setup.entryZone.from.toFixed(5)} → ${setup.entryZone.to.toFixed(5)} (same stop, deeper = better R)` : null],
    ['Stop Loss', setup.stopLoss ? `${setup.stopLoss.toFixed(5)}  (${(setup.riskDistance / 0.0001).toFixed(1)} pips risk)` : null],
    ['TP1', setup.tp1 ? `${setup.tp1.toFixed(5)}  (+${setup.rrTp1}R)` : null],
    ['TP2', setup.tp2 ? `${setup.tp2.toFixed(5)}  (+${setup.rrTp2}R)` : null],
    ['TP3', setup.tp3 ? `${setup.tp3.toFixed(5)}  (+${setup.rrTp3}R)` : (isTrade ? (setup.tp3Note || 'none') : null)],
    ['Exit Plan', isTrade ? PLAN_LABELS[setup.tpPlan] || null : null],
    ['TP Basis', setup.tpBasis],
    ['Kill Zone', setup.killZone?.label],
    ['HTF Bias', setup.htfBias?.bias?.toUpperCase()]
  ];
  if (!isTrade && setup.rejectReason) rows.splice(4, 0, ['Why no trade', setup.rejectReason]);

  els.setupDetails.innerHTML = rows.map(([label, value]) => `
    <div class="detail-item"><span class="detail-label">${label}</span><span class="detail-value">${escHtml(value ?? '--')}</span></div>
  `).join('');

  if (setup.criteria) {
    const criteriaHTML = setup.criteria.map(c => `
      <div class="criteria-item ${c.passed ? 'passed' : 'failed'}">
        <div class="criteria-icon">${c.passed ? '&#10003;' : '&#10005;'}</div>
        <div class="criteria-info">
          <span class="criteria-name">${c.name}</span>
          <span class="criteria-desc">${c.detail || ''}</span>
        </div>
      </div>
    `).join('');
    els.setupDetails.innerHTML += `<div class="criteria-list">${criteriaHTML}</div>`;
  }
}

function animateNumber(el, target) {
  let current = 0;
  const step = target / 20;
  const timer = setInterval(() => {
    current += step;
    if (current >= target) { current = target; clearInterval(timer); }
    el.textContent = Math.round(current);
  }, 20);
}

// ═══════════════════════════════════════════════════════════════
// SIGNAL LOG
// ═══════════════════════════════════════════════════════════════

const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ── Session times shown in BOTH UTC and the phone's own time ──
const _hh = n => String(n).padStart(2, '0');
function utcHourToLocal(h, m = 0) {
  const d = new Date(); d.setUTCHours(h, m, 0, 0);
  return `${_hh(d.getHours())}:${_hh(d.getMinutes())}`;
}
// "07:00-11:00 UTC"  ->  "07:00–11:00 UTC  =  08:00–12:00 your time"
function dualWindow(str) {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2}) UTC$/.exec(String(str || '').trim());
  if (!m) return str;
  const a = utcHourToLocal(+m[1], +m[2]), b = utcHourToLocal(+m[3], +m[4]);
  return `${_hh(m[1])}:${m[2]}–${_hh(m[3])}:${m[4]} UTC  =  ${a}–${b} your time`;
}
function kzWindowText(kz) {
  if (!kz) return '';
  if (kz.inZone) return dualWindow(kz.windowUtc);
  return (kz.sessions || []).filter(x => x.windowUtc && !/^(\d+):00-\1:00 UTC$/.test(x.windowUtc))
    .map(x => `${x.name}\n${dualWindow(x.windowUtc)}`).join('\n\n');
}
function startClockLine() {
  const anchor = els.killzoneWindow; if (!anchor || document.getElementById('clockLine')) return;
  anchor.style.whiteSpace = 'pre-line';
  const el = document.createElement('div'); el.id = 'clockLine';
  el.style.cssText = 'margin-top:10px;font-size:13px;opacity:.9;white-space:pre-line';
  anchor.insertAdjacentElement('afterend', el);
  const tz = (Intl.DateTimeFormat().resolvedOptions().timeZone || 'your time').replace('_', ' ');
  const tick = () => {
    const n = new Date();
    el.textContent = `Now: ${_hh(n.getUTCHours())}:${_hh(n.getUTCMinutes())} UTC  =  ${_hh(n.getHours())}:${_hh(n.getMinutes())} (${tz})`;
  };
  tick(); setInterval(tick, 15000);
}

const fx = v => (v === null || v === undefined) ? '--' : Number(v).toFixed(5);

async function loadSignals() {
  try {
    const data = await apiGet('/api/signals');
    renderSignals(data.signals || [], data.max || 25);
  } catch (err) { console.error('[FRONTEND] signal log load error:', err); }
}

const fmtClock = iso => {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
};

// Did the alert actually go out?
function notifyBadge(s) {
  const n = s.notify || {};
  const tip = n.lastError ? ` title="${escHtml(n.lastError)}"` : '';
  switch (n.status) {
    case 'sent':       return `<span class="sig-badge ok">🔔 Alert sent</span>`;
    case 'pending':    return `<span class="sig-badge wait">⏳ Alert pending</span>`;
    case 'failed':     return `<span class="sig-badge bad"${tip}>⚠ Alert failed${n.attempts ? ` (try ${n.attempts})` : ''} — retrying</span>`;
    case 'no-devices': return `<span class="sig-badge bad"${tip}>🔕 No device subscribed</span>`;
    default:           return `<span class="sig-badge muted">Manual — no alert</span>`;
  }
}

// Did price actually reach the entry, and what happened next?
function outcomeBadge(s) {
  const o = s.outcome || { status: 'pending' };
  const r = o.rMultiple !== undefined ? ` ${o.rMultiple > 0 ? '+' : ''}${o.rMultiple}R` : '';
  switch (o.status) {
    case 'pending':
      return s.entryType === 'limit'
        ? `<span class="sig-badge wait">⏳ Waiting for entry${s.entryExpiresAt ? ' · until ' + fmtClock(s.entryExpiresAt) : ''}</span>`
        : `<span class="sig-badge wait">▶ Market entry</span>`;
    case 'open':      return `<span class="sig-badge ok">▶ Filled${o.fillPrice ? ' @ ' + fx(o.fillPrice) : ''} · ${o.stage === 'breakeven' ? 'TP1 banked, stop at breakeven' : o.tp1Hit ? 'TP1 reached, running' : 'running'}</span>`;
    case 'tp':        return `<span class="sig-badge ok">✅ ${escHtml(o.exitType || 'TP')} hit${r}</span>`;
    case 'be':        return `<span class="sig-badge ok">🟰 TP1 banked, rest stopped at breakeven${r}</span>`;
    case 'sl':        return `<span class="sig-badge bad">❌ SL hit${r}${o.tp1Hit ? ' · TP1 was reached first' : ''}</span>`;
    case 'expired':   return `<span class="sig-badge bad" title="${escHtml(o.note || '')}">⌛ Price never reached entry</span>`;
    case 'cancelled': {
      const ranToTp1 = /TP1|target/i.test(o.note || '');
      return `<span class="sig-badge muted" title="${escHtml(o.note || '')}">🚫 ${ranToTp1 ? 'Missed: price ran to TP1 without filling the limit' : 'Voided: price jumped past the stop before filling'}</span>`;
    }
    default:          return `<span class="sig-badge muted">outcome unknown</span>`;
  }
}

function renderSignals(list, max) {
  const countEl = document.getElementById('logCount');
  if (countEl) countEl.textContent = `(${list.length}/${max})`;
  if (!list.length) { els.signalList.innerHTML = '<div class="signal-empty">BUY/SELL setups will appear here (manual and from the watcher).</div>'; return; }
  els.signalList.innerHTML = list.map(s => {
    const when = new Date(s.loggedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const modeTag = s.mode === 'orb' ? 'ORB' : s.mode === 'scalp' ? (s.model === 'ema' ? 'SCALP·EMA' : 'SCALP') : 'ICT';
    const tag = modeTag + (s.timeframe ? ' ' + s.timeframe : '') + (s.source === 'watcher' ? ' · AUTO' : '');
    return `<div class="signal-item ${escHtml(s.signal).toLowerCase()}">
      <span class="signal-time">${escHtml(when)}</span>
      <div class="signal-info">
        <div class="signal-symbol">${escHtml(s.symbol)} &mdash; ${escHtml(s.signal)} &middot; ${escHtml(tag)}</div>
        <div class="signal-detail">Entry: ${fx(s.entry)}${s.entryType === 'limit' ? ' (limit)' : s.entryType === 'market' ? ' (market)' : ''} | SL: ${fx(s.stopLoss)} | ${s.tp1 ? `TP1: ${fx(s.tp1)} | TP2: ${fx(s.tp2)}${s.tp3 ? ' | TP3: ' + fx(s.tp3) : ''}` : `TP: ${fx(s.takeProfit)}`}</div>
        <div class="signal-meta">${notifyBadge(s)}${outcomeBadge(s)}</div>
      </div>
      <span class="signal-score ${s.score >= 70 ? 'high' : s.score >= 45 ? 'medium' : 'low'}">${s.score}%</span>
    </div>`;
  }).join('');
}

// ═══════════════════════════════════════════════════════════════
// API USAGE
// ═══════════════════════════════════════════════════════════════

async function loadApiUsage() {
  try {
    const data = await apiGet('/api/usage');
    renderApiUsage(data);
  } catch (err) {
    console.error('[FRONTEND] API usage load error:', err);
  }
}

function renderApiUsage(data) {
  const plan = data.plan || 'Unknown';
  const used = data.apiCreditsUsed || 0;
  const remaining = data.apiCreditsRemaining || 0;
  const total = data.apiCreditsLimit || (used + remaining) || 100;
  const reqPerMin = data.requestsThisMinute || 0;

els.apiPlanBadge.textContent = plan;
  els.apiPlan.textContent = plan;
  els.apiUsed.textContent = reqPerMin;
  els.apiRemaining.textContent = Math.max(0, 8 - reqPerMin);
  els.apiDailyUsed.textContent = used;
  els.apiDailyLimit.textContent = total;
  els.apiResetIn.textContent = 'Every minute';
  els.apiReqPerMin.textContent = reqPerMin;

  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  els.creditBarFill.style.width = pct + '%';
  els.creditBarLimit.textContent = total;
  els.creditBarText.textContent = `${used} / ${total} used (${pct.toFixed(0)}%)`;
}

// ═══════════════════════════════════════════════════════════════
// TOASTS
// ═══════════════════════════════════════════════════════════════

function showToast(message, type = 'info', duration = 4000) {
  const toast = document.createElement('div');
  toast.className = `toast ${type} toast-${type}`;
  toast.textContent = message;
  els.toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('toast-out');
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

// ═══════════════════════════════════════════════════════════════
// BACKTEST MODE
// ═══════════════════════════════════════════════════════════════

const BT_FIELDS = [
  { key: 'SWING_WIDTH',            label: 'Swing Width',           hint: 'Candles each side to confirm swing' },
  { key: 'LIQUIDITY_LOOKBACK',     label: 'Liquidity Lookback',    hint: 'How far back to find sweep levels' },
  { key: 'SWEEP_LOOKBACK',         label: 'Sweep Lookback',        hint: 'Recent candles that can contain sweep' },
  { key: 'PULLBACK_LOOKBACK',      label: 'Pullback Lookback',     hint: 'Window for continuation entries' },
  { key: 'FVG_LOOKBACK',           label: 'FVG Lookback',          hint: 'Candles to scan for FVGs' },
  { key: 'HTF_GROUP_SIZE',         label: 'HTF Group Size',        hint: 'Entry candles per HTF candle (4=1H from 15m)' },
  { key: 'SL_BUFFER_ATR_MULT',     label: 'SL Buffer (ATR x)',     hint: 'Buffer beyond invalidation', step: '0.05' },
  { key: 'TP_MODE',                label: 'TP Mode',               hint: '1 = structural, 2 = ATR' },
  { key: 'TP_ATR_MULT',            label: 'TP ATR Mult',           hint: 'ATR fallback target', step: '0.1' },
  { key: 'TP_MIN_ATR_MULT',        label: 'TP Min ATR',            hint: 'Minimum TP distance', step: '0.1' },
  { key: 'TP_MAX_ATR_MULT',        label: 'TP Max ATR',            hint: 'Maximum TP distance', step: '0.1' },
  { key: 'OVERLAP_GUARD',          label: 'One Idea At A Time', hint: '1 = no new alert in a direction while one is still pending/running (stops stacking the same idea)' },
  { key: 'COOLDOWN_AFTER_SL_MIN',  label: 'Cooldown After Stop (min)', hint: '0 = off. Stay quiet in that direction this long after a stop-out' },
  { key: 'TP_PLAN',                label: 'Exit Plan', hint: '1 = all at TP1, 2 = hold to TP2, 3 = half at TP1 + breakeven then TP2, 4 = same but runner to TP3' },
  { key: 'PARTIAL_PCT',            label: 'Partial % at TP1', hint: 'Plans 3 and 4: share of the trade closed at TP1' },
  { key: 'TP1_R',                  label: 'TP1 Distance (R)', hint: 'TP1 as a multiple of the stop distance', step: '0.1' },
  { key: 'TP3_MODE',               label: 'Show TP3 (longer setups)', hint: '1 = TP3 on high-conviction 15m+ setups with a real level 3R+ away' },
  { key: 'TP3_MIN_SCORE',          label: 'TP3 Min Score %', hint: 'Only offer TP3 above this setup score' },
  { key: 'TP3_MIN_R',              label: 'TP3 Min Distance (R)', hint: 'Next liquidity level must be at least this far', step: '0.5' },
  { key: 'TP3_MAX_R',              label: 'TP3 Max Distance (R)', hint: 'Cap on how far TP3 can be', step: '0.5' },
  { key: 'TP3_MIN_TF_MIN',         label: 'TP3 Min Chart (minutes)', hint: '15 = no TP3 on 5m scalps' },
  { key: 'SPREAD_HALF_USD',        label: 'Half Spread (price)', hint: 'Stops are widened and targets pulled in by this much (0.00005 = 0.5 pip)', step: '0.00001' },
  { key: 'SL_ROUND_GUARD_USD',     label: 'Round-Number Guard ($)', hint: '0 = off. Keeps stops/targets clear of round numbers where stops get hunted', step: '0.1' },
  { key: 'ROUND_STEP_USD',         label: 'Round Number Step ($)', hint: 'What counts as a round number (10 = 3670, 3680...)' },
  { key: 'MAX_SPREAD_RISK_PCT',    label: 'Max Spread vs Stop (%)', hint: '0 = off. Skip trades whose stop is so tight the spread eats this % of it' },
  { key: 'MIN_SL_ATR',             label: 'Min Stop (ATR)', hint: '0.5 = original. 1.0 = no stop tighter than one ATR (fewer noise stop-outs, smaller position)', step: '0.1' },
  { key: 'MIN_STOP_USD',           label: 'Min Stop ($)', hint: '0 = off. Absolute minimum stop distance', step: '0.1' },
  { key: 'KZ_MODE',                label: 'Killzones: 1 = strict London/NY', hint: '0 = the wide session windows, 1 = strict killzones in local market time (DST-aware)' },
  { key: 'KZ_LON_START',           label: 'Killzone London Start (London time)', hint: 'Hour, decimals ok (8.5 = 08:30)', step: '0.5' },
  { key: 'KZ_LON_END',             label: 'Killzone London End (London time)', hint: 'Hour', step: '0.5' },
  { key: 'KZ_NY_START',            label: 'Killzone NY Start (New York time)', hint: 'Hour', step: '0.5' },
  { key: 'KZ_NY_END',              label: 'Killzone NY End (New York time)', hint: 'Hour', step: '0.5' },
  { key: 'PD_MODE',                label: 'Premium/Discount', hint: '0 off, 1 score bonus/penalty, 2 hard filter (buys only in discount, sells only in premium)' },
  { key: 'PD_LOOKBACK_HOURS',      label: 'P/D Range (hours)', hint: 'Length of the dealing range' },
  { key: 'SOFT_POINTS',            label: 'Soft-Filter Points', hint: 'Score points for PD_MODE 1 / OB_MODE 1' },
  { key: 'MIN_SWEEP_USD',          label: 'Min Sweep Depth ($)', hint: '0 = off. A sweep must go this far past the level', step: '0.5' },
  { key: 'MSS_DISPLACEMENT_ATR',   label: 'Shift Displacement (ATR)', hint: '0 = off. The structure-shift candle body must be this big', step: '0.1' },
  { key: 'OB_MODE',                label: 'Order Block', hint: '0 off, 1 bonus when the FVG sits in an order block, 2 required' },
  { key: 'LIQ_POOLS',              label: 'Asian + Prev-Day Liquidity', hint: '1 = Asian range and previous-day high/low count as liquidity and targets' },
  { key: 'NEWS_MODE',              label: 'News Blackout', hint: '1 = no new setups around CPI / NFP / FOMC' },
  { key: 'NEWS_BEFORE_MIN',        label: 'News: Minutes Before', hint: 'Stay out this long before a release' },
  { key: 'NEWS_AFTER_MIN',         label: 'News: Minutes After', hint: 'And this long after it' },
  { key: 'ENTRY_MARKET_ATR',       label: 'Entry: Market Within (ATR)', hint: 'Price this close to the FVG edge → enter now', step: '0.05' },
  { key: 'MAX_LIMIT_DIST_ATR',     label: 'Entry: Max Wait (ATR)', hint: 'FVG further than this → no trade yet', step: '0.1' },
  { key: 'ENTRY_SPREAD_ALLOW',     label: 'Entry: BUY Spread Allow (price)', hint: 'BUY limits sit this far above the edge (0.0001 = 1 pip)', step: '0.00001' },
  { key: 'ENTRY_TTL_BARS',         label: 'Entry: Limit Lifetime (candles)', hint: 'Limit order is void after this many candles' },
  { key: 'SC_UPGRADE',             label: 'Scalp v7 Upgrade',      hint: '1 = upgraded scalp rules, 0 = exact V6 scalp (rollback). ICT never affected' },
  { key: 'SC_SIGNAL_THRESHOLD',    label: 'Scalp v7: Min Score',   hint: 'Score needed for a scalp (ICT keeps its own)', step: '1' },
  { key: 'SC_REQUIRE_CONFIRMED',   label: 'Scalp v7: Require Confirmed Structure', hint: '1 = no signal without confirmed CHoCH / pullback-resume' },
  { key: 'SC_MSS_DISPLACEMENT_ATR',label: 'Scalp v7: Shift Displacement (ATR)', hint: '0 = off', step: '0.1' },
  { key: 'SC_FVG_RANK',            label: 'Scalp v7: Rank FVGs',   hint: '1 = best-ranked gap, not just the latest' },
  { key: 'SC_FVG_MIN_ATR',         label: 'Scalp v7: Min FVG Size (ATR)', hint: 'Ignore smaller gaps', step: '0.05' },
  { key: 'SC_FVG_DISP_ATR',        label: 'Scalp v7: FVG Displacement (ATR)', hint: 'Middle candle body minimum', step: '0.1' },
  { key: 'SC_FVG_FRESH',           label: 'Scalp v7: Fresh FVG Only', hint: '1 = reject gaps filled past 50%' },
  { key: 'SC_MOMENTUM_MODE',       label: 'Scalp v7: Momentum Filter', hint: '1 = EMA9/21 + RSI score, reject exhausted/chasing entries' },
  { key: 'SC_EXTENDED_ATR',        label: 'Scalp v7: Extended Candle (ATR)', hint: 'Reject if last candle ran this far', step: '0.1' },
  { key: 'SC_EMA_STRETCH_ATR',     label: 'Scalp v7: EMA Stretch (ATR)', hint: 'Reject if price this far past EMA21', step: '0.1' },
  { key: 'SC_MAX_SL_ATR_MULT',     label: 'Scalp v7: Max Stop (ATR)', hint: 'Reject wider stops', step: '0.1' },
  { key: 'SC_MIN_SL_ATR',          label: 'Scalp v7: Min Stop (ATR)', hint: 'Avoid stops inside the noise', step: '0.1' },
  { key: 'SC_ENTRY_TTL_BARS',      label: 'Scalp v7: Limit Lifetime (candles)', hint: 'Limit void after this many 5m candles' },
  { key: 'SC_MAX_LIMIT_DIST_ATR',  label: 'Scalp v7: Max Wait (ATR)', hint: 'Zone must be this close to price', step: '0.1' },
  { key: 'SC_PD_MODE',             label: 'Scalp v7: Premium/Discount', hint: '0 off, 1 score, 2 hard filter' },
  { key: 'SC_MIN_ATR_PRICE',       label: 'Scalp v7: Min ATR (price)', hint: 'Skip quiet markets. 0.0003 = 3 pips, 0 = off', step: '0.00005' },
  { key: 'SC_MAX_ATR_PRICE',       label: 'Scalp v7: Max ATR (price)', hint: 'Skip news spikes. 0.0015 = 15 pips, 0 = off', step: '0.00005' },
  { key: 'SC_NEWS_MODE',           label: 'Scalp v7: News Blackout', hint: '1 = no scalps around CPI / NFP / FOMC' },
  { key: 'SC_ORB_LONDON',          label: 'ORB: Trade London Open',  hint: '1 = first 5m candle of London' },
  { key: 'SC_ORB_NY',              label: 'ORB: Trade New York Open', hint: '1 = first 5m candle at 08:00 ET' },
  { key: 'SC_ORB_MIN_RANGE_ATR',   label: 'ORB: Min Range (ATR)',   hint: 'Opening candle too small = noise', step: '0.1' },
  { key: 'SC_ORB_MAX_RANGE_ATR',   label: 'ORB: Max Range (ATR)',   hint: 'Too big = stop too wide', step: '0.1' },
  { key: 'SC_ORB_RETEST_MAX_MIN',  label: 'ORB: Retest Within (min)', hint: 'Retest later than this after the break = skipped' },
  { key: 'SC_ORB_MAX_AGE_MIN',     label: 'ORB: Window After Open (min)', hint: 'No new ORB entries after this' },
  { key: 'SC_ORB_RETEST_TOL_ATR',  label: 'ORB: Retest Tolerance (ATR)', hint: 'How close to the edge counts', step: '0.05' },
  { key: 'SC_ORB_MIN_ER',          label: 'ORB: Min Trend Efficiency', hint: 'Below this = chop, skipped (0-1)', step: '0.05' },
  { key: 'SC_ORB_REQUIRE_HTF',     label: 'ORB: Require 1H Trend',  hint: '1 = must agree with the 1H trend' },
  { key: 'SC_ORB_SL_BUFFER_ATR',   label: 'ORB: Stop Buffer (ATR)', hint: 'Beyond the signal bar', step: '0.05' },
  { key: 'SC_ORB_MAX_SL_ATR',      label: 'ORB: Max Stop (ATR)',    hint: 'Reject wider stops', step: '0.1' },
  { key: 'SC_ORB_MAX_WICK',        label: 'ORB: Max Rejection Wick', hint: 'Fraction of the confirmation candle', step: '0.05' },
  { key: 'SC_ORB_TP1_R',           label: 'ORB: TP1 (R)',           hint: 'Partial target', step: '0.1' },
  { key: 'SC_ORB_TP2_R',           label: 'ORB: TP2 (R)',           hint: 'Final target (1.5-2R)', step: '0.1' },
  { key: 'SCALP_MODEL',            label: 'Scalp Model',           hint: '1 = ICT on scalp timeframe (default), 2 = EMA cross + RSI' },
  { key: 'SCALP_HTF_GROUP_SIZE',   label: 'Scalp HTF Group',       hint: '0 = auto (12 on 5m = 1H bias)' },
  { key: 'SCALP_EMA_FAST',         label: 'Scalp EMA Fast',        hint: 'EMA model only — fast EMA period' },
  { key: 'SCALP_EMA_SLOW',         label: 'Scalp EMA Slow',        hint: 'Slow EMA period' },
  { key: 'SCALP_RSI_PERIOD',       label: 'Scalp RSI Period',      hint: 'RSI lookback' },
  { key: 'SCALP_RSI_LONG_MIN',     label: 'Scalp RSI Long Min',    hint: 'Long filter', step: '1' },
  { key: 'SCALP_RSI_SHORT_MAX',    label: 'Scalp RSI Short Max',   hint: 'Short filter', step: '1' },
  { key: 'SCALP_SL_ATR_MULT',      label: 'Scalp SL ATR x',        hint: 'Scalp stop distance', step: '0.1' },
  { key: 'SCALP_TP_ATR_MULT',      label: 'Scalp TP ATR x',        hint: 'Scalp target distance', step: '0.1' },
  { key: 'MIN_RR',                 label: 'ICT Min R:R',           hint: 'Reject setups with reward below 1:this', step: '0.1' },
  { key: 'MAX_SL_ATR_MULT',        label: 'ICT Max Stop (ATR)',    hint: 'Reject setups with a wider stop', step: '0.1' },
  { key: 'SCALP_CROSS_LOOKBACK',   label: 'Scalp Cross Lookback',  hint: 'Candles an EMA cross stays valid', step: '1' },
  { key: 'SCALP_MIN_SCORE',        label: 'Scalp Min Score',       hint: 'Score needed to fire', step: '1' },
  { key: 'LONDON_START_UTC',       label: 'London Start (UTC)',    hint: '0-23 — morning session' },
  { key: 'LONDON_END_UTC',         label: 'London End (UTC)',      hint: '0-23' },
  { key: 'KILLZONE_START_UTC',     label: 'Overlap Start (UTC)',   hint: '0-23 — afternoon session' },
  { key: 'KILLZONE_END_UTC',       label: 'Overlap End (UTC)',     hint: '0-23' },
  { key: 'NEWYORK_START_UTC',      label: 'New York Start (UTC)',  hint: '0-23 — evening session' },
  { key: 'NEWYORK_END_UTC',        label: 'New York End (UTC)',    hint: '0-23' },
  { key: 'SIGNAL_THRESHOLD',       label: 'Signal Threshold (%)',  hint: 'Score needed to fire (default 57)' }
];

let btSettings = null;   // local copy of draft while editing
let btDefaults = null;
let btActive   = null;

// ICT view: everything except SCALP_*. Scalp view: the SCALP_* keys first, then the
// ICT keys too — the default scalp model IS the ICT model on the 5m chart, so it
// shares the swing / FVG / TP / session / entry settings with the ICT view.
const btFieldMode = f => ((f.key.startsWith('SCALP_') || f.key.startsWith('SC_')) ? 'scalp' : 'ict');
const btFieldsFor = selected => (selected === 'scalp' || selected === 'orb')
  ? [...BT_FIELDS.filter(f => btFieldMode(f) === 'scalp'), ...BT_FIELDS.filter(f => btFieldMode(f) === 'ict').map(f => ({ ...f, hint: f.hint + ' (shared with ICT)' }))]
  : BT_FIELDS.filter(f => btFieldMode(f) === 'ict');

function buildSettingsGrid() {
  const grid = document.getElementById('btSettingsGrid');
  grid.innerHTML = '';
  const selected = document.getElementById('btMode')?.value || 'ict';
  btFieldsFor(selected).forEach(f => {
    const val = btSettings?.[f.key] ?? '';
    const div = document.createElement('div');
    div.className = 'bt-field';
    div.innerHTML = `
      <label>${f.label}</label>
      <input type="number" class="bt-input" data-key="${f.key}"
             value="${val}" step="${f.step || '1'}" min="0">
      <span class="bt-hint">${f.hint}</span>
    `;
    grid.appendChild(div);
  });

  grid.querySelectorAll('.bt-input').forEach(inp => {
    inp.addEventListener('change', async () => {
      const key = inp.dataset.key;
      const val = parseFloat(inp.value);
      if (!Number.isFinite(val)) return;
      btSettings[key] = val;
      // Auto-save draft to server
      try {
        await apiPost('/api/settings/draft', { [key]: val });
        updateBtModeBadge('DRAFT (unsaved)');
      } catch (e) { showToast('Failed to save draft', 'error'); }
    });
  });
}

function updateBtModeBadge(text) {
  const badge = document.getElementById('btModeBadge');
  badge.textContent = text;
  badge.className = 'bt-mode-badge ' + (text.includes('LIVE') ? 'live' : text.includes('DRAFT') ? 'draft' : '');
}

async function openBacktestMode() {
  document.getElementById('backtestSection').style.display = 'block';
  document.getElementById('backtestSection').scrollIntoView({ behavior: 'smooth' });
  await loadSettings();
}

async function loadSettings() {
  try {
    const data = await apiGet('/api/settings');
    btSettings = data.draft;
    btDefaults = data.defaults;
    btActive   = data.active;
    buildSettingsGrid();
    updateBtModeBadge(data.isLiveDefault ? 'DEFAULTS' : 'CUSTOM LIVE');
    document.getElementById('btGoLiveBtn').style.display = 'inline-flex';
  } catch (e) {
    showToast('Failed to load settings', 'error');
  }
}

async function resetToDefaults() {
  if (!confirm('Reset ALL settings (live + draft) back to defaults?')) return;
  try {
    const data = await apiPost('/api/settings/reset-defaults', {});
    btSettings = data.draft;
    btActive   = data.active;
    buildSettingsGrid();
    updateBtModeBadge('DEFAULTS');
    showToast('Settings reset to defaults', 'success');
  } catch (e) { showToast('Reset failed', 'error'); }
}

async function goLive() {
  // Push current local draft first
  try { await apiPost('/api/settings/draft', btSettings); } catch(e) {}
  if (!confirm('Go live with these settings? The running bot will use them immediately.')) return;
  try {
    const data = await apiPost('/api/settings/go-live', {});
    btActive = data.active;
    updateBtModeBadge('LIVE ✓');
    showToast('Settings are now LIVE', 'success', 6000);
    setTimeout(() => updateBtModeBadge('CUSTOM LIVE'), 3000);
  } catch (e) { showToast('Go live failed', 'error'); }
    }
(function syncBtMode() {
  const btn = document.getElementById('backtestToggleBtn');
  if (btn) btn.addEventListener('click', () => { const s = document.getElementById('btMode'); if (s && state.strategyMode) s.value = state.strategyMode; });
  const sel = document.getElementById('btMode');
  if (sel) sel.addEventListener('change', () => { if (btSettings) buildSettingsGrid(); });
})();

async function runCompare() {
  const btn = document.getElementById('btCompareBtn');
  const box = document.getElementById('btCompare');
  btn.disabled = true; const label = btn.textContent; btn.textContent = 'Comparing... (can take a minute)';
  try {
    const r = await apiPost('/api/backtest/compare', {
      spread: parseFloat(document.getElementById('btSpread').value) || 0.0001,
      slippage: parseFloat(document.getElementById('btSlippage').value) || 0.00002,
      riskPerTrade: parseFloat(document.getElementById('btRisk').value) || 1,
      mode: document.getElementById('btMode').value
    });
    if (r.error) { showToast(r.detail || r.error, 'warning'); return; }
    const base = r.rows[0];
    const cell = (v, suffix = '') => (v === null || v === undefined ? '-' : v + suffix);
    box.style.display = 'block';
    box.innerHTML = `<h3 style="margin:12px 0 4px">Filter comparison</h3>
      <div class="small" style="color:var(--text-secondary);margin-bottom:8px">${escHtml(r.mode)} ${escHtml(r.timeframe)} · ${r.candlesTested} candles · ${escHtml(String(r.periodFrom).slice(0, 10))} to ${escHtml(String(r.periodTo).slice(0, 10))}</div>
      <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px;min-width:430px">
      <tr style="text-align:left;color:var(--text-secondary)"><th>Variant</th><th>Trades</th><th>Win%</th><th>PF</th><th>Exp (R)</th><th>Return%</th><th>MaxDD%</th><th>Filled%</th></tr>
      ${r.rows.map((x, i) => {
        const better = i > 0 && x.trades >= 30 && x.expectancyR > base.expectancyR;
        return `<tr style="border-top:1px solid var(--border,#26324a);${better ? 'background:rgba(16,185,129,.12)' : ''}">
          <td style="padding:6px 4px">${escHtml(x.label)}</td><td>${x.trades}</td><td>${cell(x.winRate, '%')}</td><td>${escHtml(String(x.profitFactor))}</td>
          <td>${cell(x.expectancyR)}</td><td>${cell(x.returnPct)}</td><td>${cell(x.maxDrawdownPct)}</td><td>${cell(x.fillRatePct, '%')}</td></tr>`;
      }).join('')}
      </table></div>
      ${r.scoreBuckets ? `<h3 style="margin:14px 0 4px">Does a higher score win more? (baseline)</h3><table style="width:100%;border-collapse:collapse;font-size:12px"><tr style="text-align:left;color:var(--text-secondary)"><th>Score</th><th>Trades</th><th>Win%</th><th>Avg R</th></tr>${r.scoreBuckets.map(b => `<tr style="border-top:1px solid var(--border,#26324a)"><td style="padding:6px 4px">${escHtml(b.label)}</td><td>${b.trades}</td><td>${cell(b.winRate, '%')}</td><td>${cell(b.avgR)}</td></tr>`).join('')}</table>` : ''}
      <div class="small" style="margin-top:8px;color:var(--text-secondary)">Green = better expectancy than baseline with 30+ trades. ${r.notes.map(n => escHtml(n)).join(' ')}</div>`;
  } catch (e) {
    showToast('Compare failed: ' + e.message, 'error');
  } finally {
    btn.disabled = false; btn.textContent = label;
  }
}

async function runBacktest() {
  const btn = document.getElementById('btRunBtn');
  btn.disabled = true;
  btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg> Running...`;

  try {
    const body = {
      spread:       parseFloat(document.getElementById('btSpread').value) || 0.0001,
      slippage:     parseFloat(document.getElementById('btSlippage').value) || 0.00002,
      startingBalance: parseFloat(document.getElementById('btStartBal').value) || 10000,
      riskPerTrade: parseFloat(document.getElementById('btRisk').value) || 1,
      mode: document.getElementById('btMode').value
    };
    const report = await apiPost('/api/backtest', body);
    if (report.error) { showToast(report.error, 'warning'); return; }
    renderBacktestResults(report);
  } catch (e) {
    showToast('Backtest failed: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg> Run Backtest`;
  }
}

function renderBacktestResults(r) {
  document.getElementById('btResults').style.display = 'block';

  const stats = [
    { label: 'Return',    value: `${r.totalReturnPct}%`,  color: r.totalReturnPct >= 0 ? 'green' : 'red' },
    { label: 'End Balance', value: `$${r.endingBalance.toLocaleString()}`, color: '' },
    { label: 'Trades',    value: r.totalTrades,           color: '' },
    { label: 'Win Rate',  value: `${r.winRate}%`,         color: r.winRate >= 50 ? 'green' : 'yellow' },
    { label: 'Profit Factor', value: r.profitFactor === null || r.profitFactor === undefined ? (r.profitFactorLabel || '∞') : r.profitFactor, color: (r.profitFactor === null || r.profitFactor >= 1) ? 'green' : 'red' },
    { label: 'Max Drawdown',  value: `${r.maxDrawdownPct}%`, color: r.maxDrawdownPct > 15 ? 'red' : 'yellow' },
    { label: 'Avg Win',   value: `$${r.avgWin}`,          color: 'green' },
    { label: 'Avg Loss',  value: `$${r.avgLoss}`,         color: 'red' },
  ];

  document.getElementById('btStatsRow').innerHTML = stats.map(s => `
    <div class="bt-stat">
      <span class="bt-stat-value ${s.color}">${s.value}</span>
      <span class="bt-stat-label">${s.label}</span>
    </div>
  `).join('');

  const list = document.getElementById('btTradesList');
  if (!r.trades.length) {
    list.innerHTML = '<div class="signal-empty">No trades fired in this period.</div>';
    return;
  }
  list.innerHTML = r.trades.slice().reverse().map(t => `
    <div class="bt-trade ${t.pnl >= 0 ? 'win' : 'loss'}">
      <span class="bt-trade-dir ${t.direction.toLowerCase()}">${t.direction}</span>
      <span class="bt-trade-entry">${t.entry}</span>
      <span class="bt-trade-exit">${t.exitPrice} (${t.exitReason})</span>
      <span class="bt-trade-pnl ${t.pnl >= 0 ? 'pos' : 'neg'}">${t.pnl >= 0 ? '+' : ''}$${t.pnl}</span>
      <span class="bt-trade-time">${t.entryTime}</span>
    </div>
  `).join('');
  }
                    
// ═══════════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════════════


// ═══════════════════════════════════════════════════════════════
// WATCHER, PUSH NOTIFICATIONS, INSTALL
// ═══════════════════════════════════════════════════════════════
const $w = id => document.getElementById(id);
let swReg = null, deferredInstall = null;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(r => { swReg = r; }).catch(e => console.warn('SW registration failed', e));
}
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); deferredInstall = e;
  const b = $w('installBtn'); if (b) b.style.display = '';
});
window.addEventListener('appinstalled', () => { const b = $w('installBtn'); if (b) b.style.display = 'none'; });

const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);

function urlB64ToUint8(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

function fmtAgo(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

function renderWatcher(w) {
  const c = w.config;
  $w('watchBadge').textContent = c.enabled ? 'ON' : 'OFF';
  $w('watchBadge').className = 'watch-badge ' + (c.enabled ? 'on' : 'off');
  if (document.activeElement !== $w('watchInterval')) $w('watchInterval').value = c.intervalMin;
  if (!watcherDirty) {
    $w('watchEnabled').checked = c.enabled;
    $w('watchModeIct').checked = c.modes.includes('ict');
    $w('watchModeScalp').checked = c.modes.includes('scalp');
    $w('watchModeOrb').checked = c.modes.includes('orb');
    $w('watchSessionOnly').checked = c.sessionOnly;
  }
  const res = Object.entries(w.lastResults || {}).map(([m, r]) => `${m.toUpperCase()}: ${r.status}${r.signal && r.signal !== 'HOLD' ? ' ' + r.signal : ''} — ${r.note || ''} (${fmtAgo(r.at)})`).join('<br>');
  const next = c.enabled && w.nextRunAt ? `Next check in ~${Math.max(0, Math.round((new Date(w.nextRunAt) - Date.now()) / 60000))} min` : 'Not scheduled';
  $w('watchStatus').innerHTML = `Last check: ${fmtAgo(w.lastRunAt)} · ${next} · ${w.push.devices} device(s) subscribed${res ? '<br>' + res : ''}`;
  $w('pushTestBtn').style.display = w.push.devices > 0 ? '' : 'none';
  const h = w.push.health;
  if (h && h.lastDelivery) {
    const d = h.lastDelivery;
    $w('watchStatus').innerHTML += `<br>Last push: ${d.sent} delivered, ${d.failed} failed${d.removed ? ', ' + d.removed + ' stale device(s) removed' : ''} (${fmtAgo(d.at)})`;
  }
  if (!w.push.available) $w('pushHint').textContent = 'Server push is unavailable — run "npm install" in /backend (needs the web-push package) and restart.';
  else if (h && h.warnings && h.warnings.length) $w('pushHint').textContent = '⚠ ' + h.warnings.join(' ⚠ ');
}

let watcherDirty = false;
async function loadWatcher() {
  if (state.userRole !== 'admin') return;
  try { renderWatcher(await apiGet('/api/watcher')); } catch (e) { console.error('watcher load', e); }
}

async function saveWatcher() {
  const modes = [$w('watchModeIct').checked && 'ict', $w('watchModeScalp').checked && 'scalp', $w('watchModeOrb').checked && 'orb'].filter(Boolean);
  if (!modes.length) { showToast('Pick at least one strategy to watch.', 'warning'); return; }
  try {
    const w = await apiPost('/api/watcher', { enabled: $w('watchEnabled').checked, intervalMin: Number($w('watchInterval').value), modes, sessionOnly: $w('watchSessionOnly').checked });
    watcherDirty = false; renderWatcher(w);
    showToast(w.config.enabled ? `Watcher on — checking every ${w.config.intervalMin} min` : 'Watcher off', 'success');
  } catch (e) { handleApiError(e, 'save watcher'); }
}

async function runWatcherNow() {
  $w('watchRunNow').disabled = true; $w('watchRunNow').textContent = 'Checking…';
  try { renderWatcher(await apiPost('/api/watcher/run', {})); loadSignals(); } catch (e) { handleApiError(e, 'run check'); }
  $w('watchRunNow').disabled = false; $w('watchRunNow').textContent = 'Check now';
}

const sameBytes = (a, b) => {
  if (!a || !b) return false;
  const x = new Uint8Array(a), y = new Uint8Array(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

// Make sure THIS device has a push subscription the server knows about, made with
// the server's CURRENT VAPID key. Safe to call repeatedly (the server upserts).
// This is what repairs "alerts silently stopped": a redeploy that reset the
// server's disk (lost subscriptions) or changed its VAPID keys is fixed just by
// opening the app — no need to remember to tap "Enable notifications" again.
async function syncPushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;
  const reg = swReg || await navigator.serviceWorker.ready;
  const { available, publicKey } = await apiGet('/api/push/public-key');
  if (!available) return false;
  const wantKey = urlB64ToUint8(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameBytes(sub.options && sub.options.applicationServerKey, wantKey)) {
    await sub.unsubscribe();   // made under old keys — the push service would reject the server's sends
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wantKey });
  await apiPost('/api/push/subscribe', { subscription: sub.toJSON() });
  return true;
}

async function enablePush() {
  const hint = $w('pushHint');
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    hint.textContent = isIOS() && !isStandalone()
      ? 'On iPhone/iPad: tap Share → "Add to Home Screen", open the app from your home screen, then tap this button again.'
      : 'This browser does not support push notifications.';
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { hint.textContent = 'Notifications were blocked. Allow them in your browser/site settings, then try again.'; return; }
    const ok = await syncPushSubscription();
    if (!ok) { hint.textContent = 'Server push is unavailable (web-push not installed on the server).'; return; }
    hint.textContent = 'Notifications enabled on this device. Tap "Send test" to confirm.';
    showToast('Notifications enabled', 'success'); loadWatcher();
  } catch (e) { console.error(e); hint.textContent = 'Could not enable notifications: ' + e.message; }
}

async function sendTestPush() {
  try {
    const r = await apiPost('/api/push/test', {});
    if (r.sent) { showToast(`Test notification sent to ${r.sent} device(s)`, 'success'); }
    else if (r.removed) {
      // The push service said this subscription is dead. Re-register it right now.
      let fixed = false;
      try { fixed = await syncPushSubscription(); } catch (e) { console.warn('resubscribe failed', e); }
      showToast(fixed ? 'This device had a stale subscription — it has been re-registered. Tap "Send test" again.' : 'Subscription was stale — tap "Enable notifications" again.', 'warning', 8000);
    } else {
      const err = r.errors && r.errors[0];
      showToast(err ? `Not delivered: ${err.code ? 'HTTP ' + err.code + ' — ' : ''}${err.message}` : 'No device is subscribed — tap "Enable notifications".', 'warning', 8000);
    }
    loadWatcher();
  } catch (e) { handleApiError(e, 'send test'); }
}

function initWatcherUI() {
  if (state.userRole !== 'admin') return;
  $w('watcherSection').style.display = '';
  $w('clearLogBtn').style.display = 'flex';
  if (isIOS() && !isStandalone()) $w('pushHint').textContent = 'iPhone/iPad: add this site to your Home Screen (Share → Add to Home Screen) and open it from there — iOS only allows notifications for installed apps.';
  ['watchEnabled', 'watchModeIct', 'watchModeScalp', 'watchSessionOnly', 'watchInterval'].forEach(id => $w(id).addEventListener('input', () => { watcherDirty = true; }));
  $w('watchSave').addEventListener('click', saveWatcher);
  $w('watchRunNow').addEventListener('click', runWatcherNow);
  $w('pushEnableBtn').addEventListener('click', enablePush);
  $w('pushTestBtn').addEventListener('click', sendTestPush);
  $w('installBtn').addEventListener('click', async () => { if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; $w('installBtn').style.display = 'none'; } });
  $w('clearLogBtn').addEventListener('click', async () => { if (confirm('Clear the signal history?')) { await apiPost('/api/signals/clear', {}); loadSignals(); } });
  loadWatcher(); setInterval(loadWatcher, 20000);
  let lastPushSync = 0;
  const repairPush = () => {
    if (Date.now() - lastPushSync < 10 * 60000) return;
    lastPushSync = Date.now();
    syncPushSubscription().then(ok => { if (ok) loadWatcher(); }).catch(e => console.warn('push sync failed', e));
  };
  repairPush();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') repairPush(); });
}

async function initDashboard() {
  console.log('[FRONTEND] Initializing dashboard...');

  const health = await checkHealth();
  if (!health) {
    showToast('Cannot connect to backend. Is the server running?', 'error', 10000);
  }

  await loadStrategyMode();
  await loadStatus();
  await loadPrice(); // one-time fetch on load only — no recurring interval, to conserve API credits
  await loadApiUsage();
  await loadSignals();
  initWatcherUI();

  setInterval(loadSignals, 30000); // picks up setups the background watcher found
  setInterval(checkHealth, 30000);
  setInterval(loadStatus, 30000); // kill-zone/HTF status only — no Twelve Data call, cheap to refresh
  setInterval(loadApiUsage, 10000);

  console.log('[FRONTEND] Dashboard initialized');
}

// ═══════════════════════════════════════════════════════════════
// EVENT LISTENERS
// ═══════════════════════════════════════════════════════════════

els.loginBtn.addEventListener('click', attemptLogin);
els.loginForm.addEventListener('submit', (e) => { e.preventDefault(); attemptLogin(); });
els.logoutBtn.addEventListener('click', logout);
els.modeBtn.addEventListener('click', toggleStrategyMode);
els.generateBtn.addEventListener('click', generateSetup);
els.demoToggle.addEventListener('change', toggleDemo);
els.adminSettingsBtn.addEventListener('click', openPasswordModal);
els.closePasswordModal.addEventListener('click', closePasswordModalFn);
els.cancelPasswordChange.addEventListener('click', closePasswordModalFn);
els.savePasswordChange.addEventListener('click', saveNewPassword);
els.backtestToggleBtn.addEventListener('click', openBacktestMode);
els.btGoLiveBtn.addEventListener('click', goLive);
els.btResetDefaultsBtn.addEventListener('click', resetToDefaults);
els.btRunBtn.addEventListener('click', runBacktest);
document.getElementById('btCompareBtn').addEventListener('click', runCompare);

// ═══════════════════════════════════════════════════════════════
// STARTUP
// ═══════════════════════════════════════════════════════════════

(function start() {
  const token = getToken();
  if (token) {
    state.authToken = token;
    hideLoginOverlay();
    apiGet('/api/status').then(status => {
      state.userRole = status.userRole;
      updateUserUI();
      initDashboard();
    }).catch(() => {
      showLoginOverlay();
    });
  } else {
    showLoginOverlay();
  }
})();
      
