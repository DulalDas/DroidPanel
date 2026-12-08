
// In-page dialogs (replace the browser's alert/confirm/prompt, which are confusing on phones).
function dlg({ title, text = '', input = false, value = '', okText = 'OK', cancel = true, danger = false }) {
  return new Promise((resolve) => {
    const el = document.createElement('dialog');
    el.className = 'dp-dialog';
    el.innerHTML = `<form method="dialog"><h3></h3><p class="dlg-text"></p>${input ? '<input class="dlg-in" autocapitalize="off" autocomplete="off" spellcheck="false">' : ''}<div class="dlg-btns">${cancel ? '<button value="cancel" class="dlg-cancel" formnovalidate>Cancel</button>' : ''}<button value="ok" class="${danger ? 'danger' : 'primary'} dlg-ok"></button></div></form>`;
    el.querySelector('h3').textContent = title;
    el.querySelector('.dlg-text').textContent = text;
    el.querySelector('.dlg-ok').textContent = okText;
    const inp = el.querySelector('.dlg-in'); if (inp) inp.value = value;
    el.addEventListener('close', () => { const ok = el.returnValue === 'ok'; el.remove(); resolve(ok ? (input ? inp.value : true) : (input ? null : false)); });
    document.body.appendChild(el);
    el.showModal();
    if (inp) { inp.focus(); inp.select(); }
  });
}
const say = (text, title = 'DroidPanel') => String(text) === 'session ended' ? undefined : dlg({ title, text: String(text), cancel: false });
const ask = (text, okText = 'Yes, continue', danger = false) => dlg({ title: 'Are you sure?', text, okText, danger });
const askText = (title, text, value = '', okText = 'OK') => dlg({ title, text, input: true, value, okText });
// DroidPanel UI shell — vanilla JS, no build step.
const state = { user: null, csrfToken: null, statsTimer: null };

const app = document.getElementById('app');

// ---- toast: a visible result line for every action button
let toastTimer = null;
function toast(text, bad = false) {
  let el = document.getElementById('dp-toast');
  if (!el) { el = document.createElement('div'); el.id = 'dp-toast'; el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite'); document.body.appendChild(el); }
  el.textContent = text;
  el.className = bad ? 'dp-toast bad show' : 'dp-toast show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'dp-toast'; }, bad ? 7000 : 3500);
}
let lastClick = { at: 0, label: '' };
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('button');
  if (b && !b.closest('dialog')) lastClick = { at: Date.now(), label: (b.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40) };
}, true);
const QUIET = /^\/api\/auth\/(login|logout|passkey\/(options|verify))/;

async function api(path, { method = 'GET', body } = {}) {
  const tap = method !== 'GET' && !QUIET.test(path) && Date.now() - lastClick.at < 3000 ? lastClick.label : null;
  const headers = { 'Content-Type': 'application/json' };
  if (state.csrfToken && method !== 'GET') headers['X-CSRF-Token'] = state.csrfToken;
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (tap) toast(`${tap}: could not reach the panel. Is it still running?`, true);
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user && !QUIET.test(path) && path !== '/api/auth/me') {
    // The session ended (restart, expiry, other browser). Go to the login screen instead of a bare popup.
    state.user = null;
    renderLogin('Your session ended, so please sign in again. Reason: ' + String(data.error || 'not signed in').replace(/^not signed in\s*/, '').replace(/^\(|\)$/g, ''));
    const e = new Error('session ended'); e.sessionEnded = true; throw e;
  }
  if (!res.ok) {
    const msg = data.error || `request failed (${res.status})`;
    if (tap) toast(`${tap}: failed. ${msg}`, true);
    const err = new Error(msg); err.data = data; throw err;
  }
  if (tap) toast(`${tap}: done`);
  return data;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log2(n) / 10));
  return `${(n / 2 ** (10 * i)).toFixed(i ? 1 : 0)} ${units[i]}`;
}

// ------------------------------------------------------------------ login

function renderLogin(message = '') {
  clearInterval(state.statsTimer);
  app.innerHTML = `
    <div class="login-wrap">
      <form class="login-card" id="login-form">
        <img class="login-logo" src="/icon.svg" alt="" width="52" height="52">
        <h1>DroidPanel</h1>
        <p>Sign in to manage this server.</p>
        <label for="username">Username</label>
        <input id="username" autocomplete="username" required>
        <label for="password">Password</label>
        <input id="password" type="password" autocomplete="current-password" required>
        <button class="primary" type="submit">Sign in</button>
        <button type="button" id="passkey-login">Sign in with a passkey</button>
        <div class="error" id="login-error">${esc(message)}</div>
      </form>
    </div>`;
  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.textContent = '';
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: { username: document.getElementById('username').value.trim(), password: document.getElementById('password').value },
      });
      if (data.needs2fa) return renderTwoFactor(data.ticket);
      state.user = data.user;
      state.csrfToken = data.csrfToken;
      renderApp();
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
  document.getElementById('passkey-login').addEventListener('click', async () => {
    const errEl = document.getElementById('login-error');
    errEl.textContent = '';
    try {
      const data = await passkeyLogin();
      state.user = data.user;
      state.csrfToken = data.csrfToken;
      renderApp();
    } catch (err) {
      errEl.textContent = err.message || 'Passkey sign-in failed';
    }
  });
}

function renderTwoFactor(ticket) {
  app.innerHTML = `
    <div class="login-wrap">
      <form class="login-card" id="tf-form">
        <h1>Two-step check</h1>
        <p>Enter the 6-digit code from your authenticator app, or a recovery code.</p>
        <input id="tf-code" autocomplete="one-time-code" inputmode="text" required>
        <button class="primary" type="submit">Verify</button>
        <div class="error" id="tf-error"></div>
      </form>
    </div>`;
  document.getElementById('tf-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const data = await api('/api/auth/login/2fa', { method: 'POST', body: { ticket, code: document.getElementById('tf-code').value.trim() } });
      state.user = data.user;
      state.csrfToken = data.csrfToken;
      renderApp();
    } catch (err) {
      document.getElementById('tf-error').textContent = err.message;
    }
  });
}

// --------------------------------------------------------------- dashboard

async function renderApp() {
  app.innerHTML = `
    <div class="topbar">
      <h1>DroidPanel</h1>
      <span class="user">${esc(state.user.username)}${state.user.username === state.user.role ? '' : ` · ${esc(state.user.role)}`}</span>
      <button id="logout">Log out</button>
    </div>
    <div class="main">
      <div class="cards">
        <div class="card"><div class="k">Memory</div><div class="v" id="mem-v">–</div><div class="bar"><div id="mem-bar"></div></div></div>
        <div class="card"><div class="k">Storage</div><div class="v" id="disk-v">–</div><div class="bar"><div id="disk-bar"></div></div></div>
        <div class="card"><div class="k">CPU load</div><div class="v" id="cpu-v">–</div><div class="bar"><div id="cpu-bar"></div></div></div>
        <div class="card"><div class="k">Uptime</div><div class="v" id="up-v">–</div></div>
      </div>
      <div class="section">
        <h2>Websites</h2>
        <div class="row-form">
          <input id="site-name" placeholder="site-name">
          <select id="site-type">
            <option value="static">Static</option>
            <option value="node">Node.js</option>
            <option value="php">PHP</option>
            <option value="react">React / Vite</option>
          </select>
          <button class="primary" id="add-site">Add site</button>
        </div>
        <div class="error" id="sites-error"></div>
        <table>
          <thead><tr><th>Name</th><th>Type</th><th>Port</th><th>Status</th><th></th></tr></thead>
          <tbody id="sites-body"></tbody>
        </table>
      </div>
      <div class="section">
        <h2>Logs</h2>
        <div class="row-form">
          <select id="log-select"></select>
          <input id="log-q" placeholder="search">
          <button id="log-load">View</button>
        </div>
        <pre id="log-view" class="log-view"></pre>
      </div>
      <div class="section" id="files-section" style="display:none">
        <h2>Files · <span id="files-site-name"></span></h2>
        <div class="row-form">
          <input id="files-path" value="/" title="directory">
          <button id="files-up">Up</button>
          <button id="files-refresh">Refresh</button>
        </div>
        <div class="row-form">
          <button id="file-new">New file</button>
          <button id="folder-new">New folder</button>
          <button id="file-upload">Upload file</button>
          <input type="file" id="file-pick" hidden>
        </div>
        <p class="muted" id="files-hint">New files and folders are created in the folder shown above.</p>
        <div class="row-form"><input id="files-q" placeholder="search by name in this folder and below"><button id="files-search">Search</button><button id="files-clear-search" hidden>Back to folder</button></div>
        <div class="row-form" id="files-bulk">
          <span class="muted" id="files-count">Nothing selected</span>
          <button id="fm-all">Select all</button><button id="fm-none">Clear</button>
          <button id="fm-rename">Rename</button><button id="fm-download">Download</button>
          <button id="fm-copy">Copy to...</button><button id="fm-move">Move to...</button>
          <button id="fm-zip">Zip</button><button id="fm-unzip">Unzip</button>
          <button id="fm-chmod">Permissions</button><button id="fm-size">Size</button>
          <button class="danger" id="fm-delete">Delete</button>
        </div>
        <div class="muted" id="files-info"></div>
        <table>
          <thead><tr><th></th><th>Name</th><th>Size</th></tr></thead>
          <tbody id="files-body"></tbody>
        </table>
        <div id="file-binary" style="display:none">
          <p id="file-binary-label"></p>
          <div id="file-preview"></div>
          <div class="row-form"><button id="fb-download">Download</button><button id="fb-unzip" hidden>Unzip...</button><button id="fb-close">Close</button></div>
        </div>
        <div id="file-editor-wrap" style="display:none">
          <label id="file-editor-label"></label>
          <textarea id="file-editor" rows="14" style="width:100%;background:var(--panel-2);color:var(--text);border:1px solid var(--border);border-radius:8px;font-family:ui-monospace,monospace"></textarea>
          <div class="row-form">
            <button class="primary" id="file-save">Save</button>
            <button id="file-close">Close</button>
          </div>
        </div>
      </div>
      <div id="tools-root"></div>
      <div id="features-root"></div>
      <div id="account-root"></div>
      <div class="section">
        <h2>Recent activity</h2>
        <table>
          <thead><tr><th>When</th><th>Event</th></tr></thead>
          <tbody id="activity-body"></tbody>
        </table>
      </div>
    </div>`;

  document.getElementById('logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    state.csrfToken = null;
    renderLogin();
  });

  document.getElementById('add-site').addEventListener('click', async () => {
    const errEl = document.getElementById('sites-error');
    errEl.textContent = '';
    try {
      await api('/api/sites', {
        method: 'POST',
        body: { name: document.getElementById('site-name').value.trim(), type: document.getElementById('site-type').value },
      });
      await refreshSites();
      await refreshActivity();
    } catch (err) {
      errEl.textContent = err.message;
    }
  });

  async function tick() {
    try {
      const s = await api('/api/system/stats');
      const memPct = s.memory.total ? (s.memory.used / s.memory.total) * 100 : 0;
      document.getElementById('mem-v').textContent = `${fmtBytes(s.memory.used)} / ${fmtBytes(s.memory.total)}`;
      document.getElementById('mem-bar').style.width = `${memPct}%`;
      const diskUsed = s.disk.total - s.disk.free;
      const diskPct = s.disk.total ? (diskUsed / s.disk.total) * 100 : 0;
      document.getElementById('disk-v').textContent = `${fmtBytes(diskUsed)} / ${fmtBytes(s.disk.total)}`;
      document.getElementById('disk-bar').style.width = `${diskPct}%`;
      const load = s.cpu.loadavg[0] || 0;
      const cpuPct = s.cpu.cores ? Math.min(100, (load / s.cpu.cores) * 100) : 0;
      document.getElementById('cpu-v').textContent = load.toFixed(2);
      document.getElementById('cpu-bar').style.width = `${cpuPct}%`;
      const h = Math.floor(s.uptimeSeconds / 3600);
      const m = Math.floor((s.uptimeSeconds % 3600) / 60);
      document.getElementById('up-v').textContent = `${h}h ${m}m`;
    } catch { /* panel restarted etc.; next tick recovers */ }
  }

  await refreshSites();
  await refreshActivity();
  await refreshLogs();
  wireLogs();
  wireFiles();
  Promise.allSettled([
    renderToolsUi(document.getElementById('tools-root')),
    renderAccountUi(document.getElementById('account-root')),
    renderFeaturesUi(document.getElementById('features-root')),
  ]).then(() => setupTabs());
  await tick();
  clearInterval(state.statsTimer);
  state.statsTimer = setInterval(tick, 5000);
}

async function refreshSites() {
  const { sites } = await api('/api/sites');
  let body = document.getElementById('sites-body');
  const sig = JSON.stringify(sites.map((s) => [s.id, s.name, s.type, s.port, s.desiredStatus, s.status]));
  if (body.dataset.sig === sig && body.children.length) return; // nothing changed: leave the DOM alone, no flash
  body.dataset.sig = sig;
  const keepY = window.scrollY;
  const fresh = document.createDocumentFragment();
  const realBody = body;
  body = { appendChild: (n) => fresh.appendChild(n) };
  if (!sites.length) { const tr = document.createElement('tr'); tr.innerHTML = '<td colspan="5" class="muted">No sites yet.</td>'; fresh.appendChild(tr); }
  for (const s of sites) {
    try {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${esc(s.name)}</td>
      <td>${esc(s.type)}</td>
      <td>${s.port}</td>
      <td><span class="badge ${esc(s.desiredStatus === 'running' ? 'running' : 'stopped')}">${esc(s.desiredStatus || s.status)}</span></td>
      <td>
        <button class="toggle" data-id="${s.id}" data-status="${esc(s.desiredStatus || 'stopped')}">${s.desiredStatus === 'running' ? 'Stop' : 'Start'}</button>
        <a class="btn-link" target="_blank" rel="noopener" href="http://${location.hostname}:${Number(s.port)}/">Open</a>
        <button class="files" data-id="${s.id}" data-name="${esc(s.name)}">Files</button>
        <button class="danger" data-id="${s.id}">Delete</button>
      </td>`;
    tr.querySelector('button.danger').addEventListener('click', async (e) => {
      await api(`/api/sites/${e.target.dataset.id}`, { method: 'DELETE' });
      await refreshSites();
      await refreshActivity();
    });
    tr.querySelector('button.toggle').addEventListener('click', async (e) => {
      const action = e.target.dataset.status === 'running' ? 'stop' : 'start';
      e.target.disabled = true;
      await api(`/api/sites/${e.target.dataset.id}/${action}`, { method: 'POST' }).catch((err) => say(err.message));
      await refreshSites();
    });
    tr.querySelector('button.files').addEventListener('click', (e) => {
      openFiles(e.target.dataset.id, e.target.dataset.name);
    });
    body.appendChild(tr);
    } catch (e) { console.error('site row failed', s, e); }
  }
  realBody.replaceChildren(fresh);
  if (window.scrollY !== keepY) scrollTo(0, keepY);
}
// Keep the list fresh: after installs, tab switches and every few seconds while the page is open.
window.refreshSites = refreshSites;
setInterval(() => { if (document.visibilityState === 'visible' && document.getElementById('sites-body') && !document.querySelector('dialog[open]')) refreshSites().catch(() => {}); }, 6000);

// -------------------------------------------------------------------- logs

async function refreshLogs() {
  const { logs } = await api('/api/logs');
  const sel = document.getElementById('log-select');
  sel.innerHTML = logs.length ? '' : '<option value="">(no logs yet)</option>';
  for (const l of logs) {
    const opt = document.createElement('option');
    opt.value = l.name;
    opt.textContent = `${l.name} (${fmtBytes(l.size)})`;
    sel.appendChild(opt);
  }
}

function wireLogs() {
  document.getElementById('log-load').addEventListener('click', async () => {
    const name = document.getElementById('log-select').value;
    if (!name) return;
    const q = document.getElementById('log-q').value.trim();
    const data = await api(`/api/logs/${encodeURIComponent(name)}?tail=200${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    document.getElementById('log-view').textContent = data.lines.join('\n');
  });
}

// ------------------------------------------------------------------- files

const filesState = { site: null, path: '/', editing: null, sel: new Set(), items: [], searching: false };

function openFiles(siteId, siteName) {
  filesState.site = siteId;
  filesState.path = '/';
  document.getElementById('files-section').style.display = '';
  document.getElementById('files-site-name').textContent = siteName;
  document.getElementById('file-editor-wrap').style.display = 'none';
  refreshFiles();
  document.getElementById('files-section').scrollIntoView({ behavior: 'smooth' });
}

const FM_ICON = { dir: '<svg class="fi" viewBox="0 0 24 24"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2h9A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>', file: '<svg class="fi" viewBox="0 0 24 24"><path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5"/></svg>' };
const relJoin = (dir, name) => (dir.replace(/\/$/, '') + '/' + name).replace(/^\/\//, '/');
const fmQuiet = (fn) => async (...a) => { try { await fn(...a); } catch (e) { if (!e.sessionEnded) say(e.message); } };

function renderFileRows(rows) {
  const body = document.getElementById('files-body');
  body.innerHTML = rows.length ? '' : `<tr><td colspan="3" class="muted">${filesState.searching ? 'Nothing found.' : 'Empty directory.'}</td></tr>`;
  for (const item of rows) {
    const rel = item.rel;
    const tr = document.createElement('tr');
    const where = filesState.searching ? `<div class="muted">${esc(rel)}</div>` : `<div class="muted">${item.mode ? esc(item.mode) + ' · ' : ''}${item.mtime ? esc(new Date(item.mtime).toLocaleString()) : ''}${item.link ? ' · link' : ''}</div>`;
    tr.innerHTML = `<td><input type="checkbox" class="fm-sel" aria-label="select ${esc(item.name)}"${filesState.sel.has(rel) ? ' checked' : ''}></td>
      <td>${FM_ICON[item.type]} <a href="#" class="open">${esc(item.name)}</a>${where}</td>
      <td class="muted">${item.type === 'dir' ? '' : fmtBytes(item.size)}</td>`;
    tr.querySelector('.fm-sel').addEventListener('change', (e) => { if (e.target.checked) filesState.sel.add(rel); else filesState.sel.delete(rel); updateFileBar(); });
    tr.querySelector('.open').addEventListener('click', fmQuiet(async (e) => {
      e.preventDefault();
      if (item.type === 'dir') { filesState.searching = false; filesState.path = rel; await refreshFiles(); return; }
      if (filesState.searching) { filesState.searching = false; filesState.path = rel.replace(/\/[^/]+$/, '') || '/'; await refreshFiles(); }
      const data = await api(`/api/files/read?site=${filesState.site}&path=${encodeURIComponent(rel)}`);
      document.getElementById('file-editor-wrap').style.display = 'none';
      document.getElementById('file-binary').style.display = 'none';
      if (data.binary) { showBinary(item, rel, data); return; }
      filesState.editing = rel;
      document.getElementById('file-editor-label').textContent = rel;
      document.getElementById('file-editor').value = data.content;
      document.getElementById('file-editor-wrap').style.display = '';
    }));
    body.appendChild(tr);
  }
  updateFileBar();
}

function showBinary(item, rel, data) {
  filesState.editing = null;
  filesState.binary = { item, rel };
  const box = document.getElementById('file-binary');
  document.getElementById('file-binary-label').textContent = `${rel}: binary file (${fmtBytes(data.size)}), it cannot be edited here. Use Download${/\.zip$/i.test(item.name) ? ' or Unzip' : ''}.`;
  document.getElementById('fb-unzip').hidden = !/\.zip$/i.test(item.name);
  const pv = document.getElementById('file-preview');
  pv.textContent = '';
  const url = `/api/files/raw?site=${encodeURIComponent(filesState.site)}&path=${encodeURIComponent(rel)}`;
  const t = data.type || '';
  let el = null;
  if (t.startsWith('image/')) { el = document.createElement('img'); el.alt = item.name; el.style.maxWidth = '100%'; el.style.borderRadius = '10px'; }
  else if (t.startsWith('video/')) { el = document.createElement('video'); el.controls = true; el.style.maxWidth = '100%'; }
  else if (t.startsWith('audio/')) { el = document.createElement('audio'); el.controls = true; }
  else if (t === 'application/pdf') { el = document.createElement('a'); el.textContent = 'Open the PDF in a new tab'; el.target = '_blank'; el.rel = 'noopener'; }
  if (el) { if (el.tagName === 'A') el.href = url; else el.src = url; pv.appendChild(el); }
  box.style.display = '';
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function selectedItems() { return filesState.items.filter((i) => filesState.sel.has(i.rel)); }

function updateFileBar() {
  const n = filesState.sel.size;
  const one = n === 1 ? selectedItems()[0] : null;
  document.getElementById('files-count').textContent = n ? `${n} selected` : 'Tick files to act on them';
  const on = (id, yes) => { document.getElementById(id).disabled = !yes; };
  on('fm-none', n); on('fm-copy', n); on('fm-move', n); on('fm-zip', n); on('fm-chmod', n); on('fm-delete', n);
  on('fm-rename', one); on('fm-size', one);
  on('fm-download', one && one.type === 'file');
  on('fm-unzip', one && /\.zip$/i.test(one.name));
  document.getElementById('files-clear-search').hidden = !filesState.searching;
}

async function refreshFiles() {
  filesState.searching = false;
  document.getElementById('files-info').textContent = '';
  document.getElementById('files-path').value = filesState.path;
  const { items } = await api(`/api/files/list?site=${filesState.site}&path=${encodeURIComponent(filesState.path)}`);
  filesState.items = items.map((i) => ({ ...i, rel: relJoin(filesState.path, i.name) }));
  const keep = new Set(filesState.items.map((i) => i.rel));
  filesState.sel = new Set([...filesState.sel].filter((x) => keep.has(x)));
  renderFileRows(filesState.items);
}

// Send an action; if something already exists ask before replacing it.
async function fmAct(url, body, method = 'POST') {
  try { return await api(url, { method, body: { site: filesState.site, ...body } }); } catch (e) {
    if (e.data && e.data.exists) {
      if (!(await ask(`${e.data.exists.join(', ')} already exists there. Replace it?`, 'Replace', true))) return null;
      return api(url, { method, body: { site: filesState.site, ...body, overwrite: true } });
    }
    throw e;
  }
}

function relIn(name) { return (filesState.path.replace(/\/$/, '') + '/' + name).replace(/^\/\//, '/'); }
function wireFiles() {
  const $f = (id) => document.getElementById(id);
  $f('fb-close').addEventListener('click', () => { $f('file-binary').style.display = 'none'; $f('file-preview').textContent = ''; });
  $f('fb-download').addEventListener('click', () => { const it = filesState.binary; if (!it) return; const a = document.createElement('a'); a.href = `/api/files/download?site=${encodeURIComponent(filesState.site)}&path=${encodeURIComponent(it.rel)}`; a.download = it.item.name; document.body.appendChild(a); a.click(); a.remove(); toast(`Download started: ${it.item.name}`); });
  $f('fb-unzip').addEventListener('click', () => { const it = filesState.binary; if (!it) return; filesState.sel = new Set([it.rel]); if (!filesState.items.some((i) => i.rel === it.rel)) filesState.items.push({ ...it.item, rel: it.rel }); updateFileBar(); $f('fm-unzip').click(); });
  const picked = () => [...filesState.sel];
  const after = async (msg) => { if (msg) toast(msg); if (filesState.searching) { filesState.searching = false; } await refreshFiles(); };
  $f('fm-all').addEventListener('click', () => { filesState.items.forEach((i) => filesState.sel.add(i.rel)); renderFileRows(filesState.items); });
  $f('fm-none').addEventListener('click', () => { filesState.sel.clear(); renderFileRows(filesState.items); });
  $f('fm-delete').addEventListener('click', fmQuiet(async () => {
    const list = picked();
    if (!(await ask(`Delete ${list.length === 1 ? list[0] : list.length + ' items'}? Folders are deleted with everything inside. This cannot be undone.`, 'Delete', true))) return;
    await api('/api/files/delete', { method: 'POST', body: { site: filesState.site, paths: list } });
    filesState.sel.clear(); await after(`${list.length} deleted`);
  }));
  $f('fm-rename').addEventListener('click', fmQuiet(async () => {
    const it = selectedItems()[0];
    const name = await askText('Rename', `New name for ${it.name}`, it.name, 'Rename');
    if (!name || name === it.name) return;
    if (!(await fmAct('/api/files/rename', { path: it.rel, newName: name.trim() }))) return;
    filesState.sel.clear(); await after(`Renamed to ${name.trim()}`);
  }));
  const moveCopy = (kind) => fmQuiet(async () => {
    const list = picked();
    const dest = await askText(kind === 'move' ? 'Move to' : 'Copy to', `Folder to ${kind} ${list.length === 1 ? list[0] : list.length + ' items'} into, for example /www/images (it must already exist)`, filesState.path, kind === 'move' ? 'Move' : 'Copy');
    if (!dest) return;
    const r = await fmAct(`/api/files/${kind}`, { paths: list, destDir: dest.startsWith('/') ? dest : '/' + dest });
    if (!r) return;
    filesState.sel.clear(); await after(`${r.count} ${kind === 'move' ? 'moved' : 'copied'} to ${dest}`);
  });
  $f('fm-move').addEventListener('click', moveCopy('move'));
  $f('fm-copy').addEventListener('click', moveCopy('copy'));
  $f('fm-zip').addEventListener('click', fmQuiet(async () => {
    const list = picked();
    const base = list.length === 1 ? list[0].split('/').pop().replace(/\.zip$/i, '') : 'archive';
    const name = await askText('Zip', 'Name for the zip file (made in the current folder)', base + '.zip', 'Zip');
    if (!name) return;
    const zname = /\.zip$/i.test(name.trim()) ? name.trim() : name.trim() + '.zip';
    if (/[\\/]/.test(zname)) { say('Use just a name, no slashes.'); return; }
    const r = await fmAct('/api/files/zip', { paths: list, dest: relJoin(filesState.path, zname) });
    if (!r) return;
    filesState.sel.clear(); await after(`${zname} created (${fmtBytes(r.size)})`);
  }));
  $f('fm-unzip').addEventListener('click', fmQuiet(async () => {
    const it = selectedItems()[0];
    const dest = await askText('Unzip', `Folder to unpack ${it.name} into (created if missing)`, filesState.path, 'Unzip');
    if (!dest) return;
    const r = await fmAct('/api/files/unzip', { path: it.rel, dest: dest.startsWith('/') ? dest : '/' + dest });
    if (!r) return;
    await after(`Unpacked ${r.files} items into ${dest}`);
  }));
  $f('fm-chmod').addEventListener('click', fmQuiet(async () => {
    const list = picked();
    const first = selectedItems()[0];
    const mode = await askText('Permissions', 'Octal mode, 3 digits. 644 = files normal, 755 = folders and scripts, 600 = only you.', first && first.mode ? first.mode : '644', 'Apply');
    if (!mode) return;
    let recursive = false;
    if (selectedItems().some((i) => i.type === 'dir')) recursive = await ask('Also apply to everything inside the selected folders?', 'Yes, inside too');
    await api('/api/files/chmod', { method: 'POST', body: { site: filesState.site, paths: list, mode: mode.trim(), recursive } });
    await after(`Permissions set to ${mode.trim()}`);
  }));
  $f('fm-size').addEventListener('click', fmQuiet(async () => {
    const it = selectedItems()[0];
    const r = await api(`/api/files/size?site=${filesState.site}&path=${encodeURIComponent(it.rel)}`);
    $f('files-info').textContent = `${it.name}: ${fmtBytes(r.bytes)} in ${r.items} item${r.items === 1 ? '' : 's'}`;
    toast(`${it.name}: ${fmtBytes(r.bytes)}`);
  }));
  $f('fm-download').addEventListener('click', () => {
    const it = selectedItems()[0];
    const a = document.createElement('a');
    a.href = `/api/files/download?site=${encodeURIComponent(filesState.site)}&path=${encodeURIComponent(it.rel)}`;
    a.download = it.name; document.body.appendChild(a); a.click(); a.remove();
    toast(`Download started: ${it.name}`);
  });
  const doSearch = fmQuiet(async () => {
    const q = $f('files-q').value.trim();
    if (!q) { say('Type part of a file name to search for.'); return; }
    const r = await api(`/api/files/search?site=${filesState.site}&path=${encodeURIComponent(filesState.path)}&q=${encodeURIComponent(q)}`);
    filesState.searching = true;
    filesState.items = r.hits.map((h) => ({ name: h.name, type: h.type, size: h.size, rel: h.path }));
    filesState.sel.clear();
    $f('files-info').textContent = `${r.hits.length} found${r.truncated ? ' (more exist, narrow the search)' : ''}`;
    renderFileRows(filesState.items);
  });
  $f('files-search').addEventListener('click', doSearch);
  $f('files-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $f('files-clear-search').addEventListener('click', fmQuiet(async () => { filesState.searching = false; $f('files-info').textContent = ''; await refreshFiles(); }));
  document.getElementById('file-new').addEventListener('click', async () => {
    const name = await askText('New file', `Name of the new file in ${filesState.path}, for example 404.html`, '', 'Create');
    if (!name) return;
    if (/[\\/]/.test(name.trim()) || name.includes('..')) { say('Use just a file name, no slashes. Change the folder in the box above first.'); return; }
    if (filesState.items.some((i) => !filesState.searching && i.name === name.trim())) { say(`${name.trim()} already exists here. Tap its name to edit it.`); return; }
    filesState.editing = relIn(name.trim());
    document.getElementById('file-editor-label').textContent = `New file: ${filesState.editing} (not saved yet, type the content and press Save)`;
    document.getElementById('file-editor').value = '';
    document.getElementById('file-editor-wrap').style.display = '';
    document.getElementById('file-editor').focus();
  });
  document.getElementById('folder-new').addEventListener('click', async () => {
    const name = await askText('New folder', `Name of the new folder in ${filesState.path}`, '', 'Create');
    if (!name) return;
    if (/[\\/]/.test(name.trim()) || name.includes('..')) { say('Use just a folder name, no slashes.'); return; }
    try { await api('/api/files/mkdir', { method: 'POST', body: { site: filesState.site, path: relIn(name.trim()) } }); refreshFiles(); } catch (e) { if (!e.sessionEnded) say(e.message); }
  });
  document.getElementById('file-upload').addEventListener('click', () => document.getElementById('file-pick').click());
  document.getElementById('file-pick').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (f.size > 15 * 1024 * 1024) { say('That file is over 15 MB. Use a smaller one.'); return; }
    if (!filesState.searching && filesState.items.some((i) => i.name === f.name) && !(await ask(`${f.name} already exists here. Replace it?`, 'Replace', true))) return;
    try {
      const b64 = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = () => no(new Error('could not read the file')); r.readAsDataURL(f); });
      lastClick = { at: Date.now(), label: 'Upload ' + f.name.slice(0, 30) };
      await api('/api/files/upload', { method: 'POST', body: { site: filesState.site, path: relIn(f.name), contentBase64: b64 } });
      refreshFiles();
    } catch (err) { if (!err.sessionEnded) say(err.message); }
  });
  document.getElementById('files-refresh').addEventListener('click', refreshFiles);
  document.getElementById('files-up').addEventListener('click', () => {
    filesState.path = filesState.path.replace(/\/[^/]+\/?$/, '') || '/';
    refreshFiles();
  });
  document.getElementById('files-path').addEventListener('change', (e) => {
    filesState.path = e.target.value.startsWith('/') ? e.target.value : '/' + e.target.value;
    refreshFiles();
  });
  document.getElementById('file-save').addEventListener('click', async () => {
    await api('/api/files/write', {
      method: 'PUT',
      body: { site: filesState.site, path: filesState.editing, content: document.getElementById('file-editor').value },
    });
    document.getElementById('file-editor-wrap').style.display = 'none';
    refreshFiles();
  });
  document.getElementById('file-close').addEventListener('click', () => {
    document.getElementById('file-editor-wrap').style.display = 'none';
  });
}

async function refreshActivity() {
  const { events } = await api('/api/activity');
  const body = document.getElementById('activity-body');
  body.innerHTML = events.length ? '' : '<tr><td colspan="2" class="muted">Nothing yet.</td></tr>';
  for (const ev of events.slice(0, 20)) {
    const tr = document.createElement('tr');
    const desc = ev.username || ev.name ? `${ev.type} (${esc(ev.username || ev.name)})` : ev.type;
    tr.innerHTML = `<td class="muted">${new Date(ev.ts).toLocaleString()}</td><td>${desc}</td>`;
    body.appendChild(tr);
  }
}

// ------------------------------------------------------------------ boot

(async () => {
  try {
    const data = await api('/api/auth/me');
    state.user = data.user;
    state.csrfToken = data.csrfToken;
    renderApp();
  } catch {
    renderLogin();
  }
})();
