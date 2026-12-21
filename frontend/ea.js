'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const token = () => localStorage.getItem('authToken');

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
  return data;
}

function note(text, warn) { $('msg').innerHTML = text ? `<div class="card ${warn ? 'warn' : ''}">${text}</div>` : ''; }
const ago = iso => {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

async function load() {
  if (!token()) { note('Log in as admin on the <a href="/">main page</a> first, then come back here.', true); return; }
  try {
    const d = await api('/api/ea/accounts');
    note(d.configured ? '' : 'EA_SECRET is not set on the server (16+ random characters). Add it in your host\'s environment variables — until then no EA can connect and no keys can be shown.', !d.configured);
    render(d);
  } catch (e) { note(esc(e.message) + ' — are you logged in as admin?', true); }
}

function render(d) {
  if (!d.accounts.length) { $('list').innerHTML = '<div class="card small">No accounts yet. Add the MT5 login number above.</div>'; return; }
  $('list').innerHTML = d.accounts.map(a => {
    const seen = a.lastSeen ? `Balance ${a.lastSeen.balance ?? '–'} · Equity ${a.lastSeen.equity ?? '–'} · Open ${a.lastSeen.open ?? '–'} · ${esc(a.lastSeen.symbol || '')}` : 'No heartbeat yet';
    const live = a.lastSeenAt && (Date.now() - Date.parse(a.lastSeenAt)) < 60000;
    const events = (a.recentEvents || []).map(e => `<div class="ev">${esc(ago(e.at))} · <b>${esc(e.event)}</b>${e.profit != null ? ' · P/L ' + esc(e.profit) : ''}${e.note ? ' · ' + esc(e.note) : ''}</div>`).join('');
    return `<div class="card" data-login="${esc(a.login)}">
      <div class="row" style="justify-content:space-between">
        <div><strong>${esc(a.name)}</strong><div class="small">MT5 ${esc(a.login)}</div></div>
        <div class="row"><span class="pill ${a.active ? 'on' : 'off'}">${a.active ? 'ACTIVE' : 'OFF'}</span><span class="pill ${live ? 'on' : 'mute'}">${live ? 'ONLINE' : 'offline'}</span></div>
      </div>
      <div class="small" style="margin-top:6px">Last seen ${esc(ago(a.lastSeenAt))} · ${seen}</div>
      ${a.key ? `<div class="key">${esc(a.key)}</div><div class="small">EA key for this account. Paste into the EA's ApiKey input.</div>` : ''}
      <div class="row" style="margin:10px 0">
        <label class="chk"><input type="checkbox" data-act="scalp" ${a.modes.includes('scalp') ? 'checked' : ''}> Scalp</label>
        <label class="chk"><input type="checkbox" data-act="ict" ${a.modes.includes('ict') ? 'checked' : ''}> ICT 15m</label>
      </div>
      <div class="row">
        <button class="${a.active ? 'sec' : 'ok'}" data-act="toggle">${a.active ? 'Switch off' : 'Switch on'}</button>
        ${a.key ? '<button class="sec" data-act="copy">Copy key</button>' : ''}
        <button class="bad" data-act="delete">Remove</button>
      </div>
      ${events ? `<div style="margin-top:10px"><div class="small">Recent activity</div>${events}</div>` : ''}
    </div>`;
  }).join('');
  window.__accounts = Object.fromEntries(d.accounts.map(a => [a.login, a]));
}

$('addBtn').onclick = async () => {
  const modes = [$('mScalp').checked && 'scalp', $('mIct').checked && 'ict'].filter(Boolean);
  try {
    await api('/api/ea/accounts', { login: $('newLogin').value, name: $('newName').value, modes });
    $('newLogin').value = ''; $('newName').value = ''; load();
  } catch (e) { note(esc(e.message), true); }
};

$('list').addEventListener('click', async ev => {
  const btn = ev.target.closest('button[data-act]'); if (!btn) return;
  const card = btn.closest('[data-login]'); const login = card.dataset.login; const a = window.__accounts[login];
  try {
    if (btn.dataset.act === 'toggle') { await api('/api/ea/accounts/update', { login, active: !a.active }); load(); }
    else if (btn.dataset.act === 'delete') { if (confirm(`Remove MT5 ${login}? Its EA will stop receiving signals.`)) { await api('/api/ea/accounts/delete', { login }); load(); } }
    else if (btn.dataset.act === 'copy') { await navigator.clipboard.writeText(a.key); btn.textContent = 'Copied ✓'; setTimeout(() => (btn.textContent = 'Copy key'), 1500); }
  } catch (e) { note(esc(e.message), true); }
});
$('list').addEventListener('change', async ev => {
  const cb = ev.target.closest('input[data-act]'); if (!cb) return;
  const card = cb.closest('[data-login]'); const login = card.dataset.login;
  const modes = [...card.querySelectorAll('input[data-act]')].filter(i => i.checked).map(i => i.dataset.act);
  try { await api('/api/ea/accounts/update', { login, modes: modes.length ? modes : ['scalp'] }); load(); } catch (e) { note(esc(e.message), true); }
});

load(); setInterval(load, 20000);
