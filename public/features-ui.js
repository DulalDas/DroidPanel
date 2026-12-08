// Stage 6 UI: app store, databases, domains, terminal, site delivery/protection,
// updates, theme + accent, language, Ctrl K command menu. Uses api(), esc(), state.
const I18N = {
  hi: {
    'Apps': 'ऐप्स', 'Databases': 'डेटाबेस', 'Domains': 'डोमेन', 'Terminal': 'टर्मिनल',
    'Updates and settings': 'अपडेट और सेटिंग', 'Site delivery': 'साइट डिलीवरी',
    'Install': 'इंस्टॉल', 'Start': 'शुरू', 'Stop': 'रोकें', 'Delete': 'हटाएँ', 'Create': 'बनाएँ',
  },
};
function t(s) { const l = localStorage.getItem('dp-lang') || 'en'; return (I18N[l] && I18N[l][s]) || s; }

function applyLook() {
  const theme = localStorage.getItem('dp-theme') || 'system';
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.accent = localStorage.getItem('dp-accent') || 'blue';
}
applyLook();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyLook);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

async function renderFeaturesUi(root) {
  root.innerHTML = `
    <div class="section" id="sec-apps"><h2>${t('Apps')}</h2><table><tbody id="apps-body"></tbody></table><div class="muted" id="apps-msg"></div></div>
    <div class="section" id="sec-db"><h2>${t('Databases')}</h2>
      <div class="muted" id="db-state"></div>
      <div class="row-form"><input id="db-name" placeholder="database_name"><button id="db-add" class="primary">${t('Create')}</button></div>
      <pre class="log-view" id="db-creds" style="display:none"></pre>
      <table><tbody id="db-body"></tbody></table>
      <div class="row-form"><input id="db-q" placeholder="SELECT * FROM table"><button id="db-run">Run query</button></div>
      <pre class="log-view" id="db-out" style="display:none"></pre>
    </div>
    <div class="section" id="sec-dom"><h2>${t('Domains')}</h2>
      <p class="muted">Create a free public https link for a site (pick the site under Site tools), or connect your own domain with a Cloudflare Tunnel token.</p>
      <div class="row-form"><label for="dom-site" class="muted">Site:</label><select id="dom-site"></select></div>
      <div class="row-form"><button id="dom-link" class="primary">Create public link</button><span id="dom-msg" class="muted"></span></div>
      <p class="muted" id="dom-warn"></p>
      <table><tbody id="dom-links"></tbody></table>
      <div class="row-form"><input id="dom-token" type="password" placeholder="Cloudflare tunnel token"><button id="dom-connect">Connect</button><button id="dom-off">Disconnect</button></div>
    </div>
    <div class="section" id="sec-del"><h2>${t('Site delivery')}</h2>
      <p class="muted">For the site chosen under Site tools.</p>
      <div class="row-form"><button id="rel-load">Releases</button><button id="rel-back">Roll back one release</button></div>
      <pre class="log-view" id="rel-out" style="display:none"></pre>
      <div class="row-form"><input id="wh-branch" placeholder="branch (main)"><button id="wh-on">Enable GitHub auto-deploy</button></div>
      <pre class="log-view" id="wh-out" style="display:none"></pre>
      <div class="row-form"><input id="ex-user" placeholder="protect: username (case-sensitive)"><input id="ex-pass" type="password" placeholder="password"><button id="ex-prot">Password-protect</button><button id="ex-unprot">Remove</button></div>
      <div class="row-form"><input id="ex-from" placeholder="/old-path"><input id="ex-to" placeholder="/new-path or https://..."><button id="ex-redir">Add redirect</button><input id="ex-404" placeholder="404 page, e.g. 404.html"><button id="ex-404go">Set</button></div>
      <div class="muted" id="ex-msg"></div>
      <div id="ex-status" class="card-note"></div>
      <h3>Off-device backups (encrypted)</h3>
      <div class="row-form"><input id="off-remote" placeholder="gdrive:droidpanel"><input id="off-pass" type="password" placeholder="passphrase (10+ chars, write it down)"><button id="off-save">Save</button></div>
      <div class="row-form"><button id="off-up">Upload newest backup</button><button id="off-test">Run restore test</button><button id="off-list">List cloud copies</button></div>
      <pre class="log-view" id="off-out" style="display:none"></pre>
    </div>
    <div class="section" id="sec-term"><h2>${t('Terminal')}</h2>
      <pre class="log-view" id="term-out" style="height:240px;overflow:auto"></pre>
      <div class="row-form"><input id="term-in" placeholder="type a command, press Enter"><button id="term-open">Connect</button><button id="term-int">Ctrl+C</button></div>
    </div>
    <div class="section" id="sec-set"><h2>${t('Updates and settings')}</h2>
      <div class="row-form">
        <select id="set-theme"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select>
        <select id="set-accent"><option>blue</option><option>green</option><option>orange</option><option>pink</option><option>purple</option><option>red</option></select>
        <select id="set-lang"><option value="en">English</option><option value="hi">हिन्दी (partial)</option></select>
      </div>
      <div class="muted" id="upd-info"></div>
      <div class="row-form"><button id="upd-check">Check for updates</button><button id="upd-go" class="primary">Update now</button><button id="upd-rb">Roll back</button></div>
    </div>`;
  const $ = (id) => document.getElementById(id);
  const site = () => document.getElementById('tool-site')?.value;
  const show = (el, text) => { el.style.display = ''; el.textContent = typeof text === 'string' ? text : JSON.stringify(text, null, 2); };
  const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { if (!e.sessionEnded) say(e.message); } };

  // ---- apps
  let appsTimer = null;
  async function loadApps() {
    const { apps } = await api('/api/apps');
    window.refreshSites?.().catch(() => {});
    $('apps-body').innerHTML = apps.map((a) => {
      const st = a.job && a.job.status === 'running' ? `installing: ${esc(a.job.step)}${a.job.log ? `<div class="mono">${esc(a.job.log)}</div>` : ''}` : a.job && a.job.status === 'cancelled' ? 'install cancelled' : a.job && a.job.status === 'failed' ? `failed: ${esc(a.job.error)}` : a.installed ? (a.kind === 'service' ? (a.state === 'starting' ? '<span class="spin"></span> Starting... the first start can take 1 to 2 minutes' : a.state === 'running' ? `Running on port ${a.port}` : a.state === 'crashed' ? `Stopped on its own. Last lines:<div class="mono">${esc(a.logTail)}</div>` : 'Installed, not running') : a.siteMissing ? 'its site was deleted' : `site: ${esc(a.siteName)}, port ${a.port}`) : '';
      const running = a.job && a.job.status === 'running';
      const secs = running && a.job.startedAt ? Math.max(0, Math.round((Date.now() - a.job.startedAt) / 1000)) : 0;
      const el = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
      const btns = running
        ? `<button disabled class="busy"><span class="spin"></span> Installing... ${el}</button> <button data-app-cancel="${a.id}">Cancel install</button>`
        : a.installed
        ? (a.kind === 'service' ? `${a.state === 'running' ? `<a class="btn-link" target="_blank" rel="noopener" href="http://${location.hostname}:${a.port}/">Open</a> ` : ''}<button data-app-start="${a.id}" ${a.state === 'starting' || a.state === 'running' ? 'disabled' : ''}>${a.state === 'starting' ? 'Starting...' : t('Start')}</button> ${a.state === 'running' || a.state === 'starting' ? `<button data-app-stop="${a.id}">${t('Stop')}</button>` : ''} ${a.id === 'code-server' ? `<button data-app-cred="${a.id}">Password</button>` : ''} <button data-app-del="${a.id}">Remove</button>` : `${a.siteMissing ? '' : `<a class="btn-link" target="_blank" rel="noopener" href="http://${location.hostname}:${a.port}/">Open</a> `}<button data-app-del="${a.id}">${a.siteMissing ? 'Reset, then install again' : 'Remove from list'}</button>`)
        : `<button data-app-install="${a.id}" data-kind="${a.kind}">${t('Install')}</button>`;
      return `<tr><td><b>${esc(a.name)}</b><div class="muted">${esc(a.blurb)}</div></td><td class="muted">${st}</td><td>${btns}</td></tr>`;
    }).join('');
    clearTimeout(appsTimer);
    if (apps.some((x) => (x.job && x.job.status === 'running') || x.state === 'starting')) appsTimer = setTimeout(() => loadApps().catch(() => {}), 2000);
  }
  $('apps-body').onclick = safe(async (e) => {
    const d = e.target.dataset;
    if (d.appInstall) {
      let name; if (d.kind === 'site') {
        const appName = (((await api('/api/apps')).apps || []).find((x) => x.id === d.appInstall) || {}).name || d.appInstall;
        const taken = new Set(((await api('/api/sites')).sites || []).map((x) => x.name));
        let def = d.appInstall; for (let i = 2; taken.has(def); i++) def = `${d.appInstall}-${i}`;
        name = await askText(`Install ${appName}`, `${appName} will be added to your Websites list as a new site. Choose its name (small letters, numbers and dashes only). You can keep the suggestion.`, def, 'Install');
        if (!name) return;
      } else if (!(await ask('This installs the app on your phone and can take several minutes. Keep Termux open while it runs.', 'Install'))) return;
      await api(`/api/apps/${d.appInstall}/install`, { method: 'POST', body: { name } });
      await loadApps();
    }
    if (d.appCancel) { await api(`/api/apps/${d.appCancel}/cancel`, { method: 'POST' }); await loadApps(); }
    if (d.appStart) await api(`/api/apps/${d.appStart}/start`, { method: 'POST' });
    if (d.appStop) await api(`/api/apps/${d.appStop}/stop`, { method: 'POST' });
    if (d.appCred) { const c = await api(`/api/apps/${d.appCred}/credentials`); $('apps-msg').textContent = `Port ${c.port}. Password: ${c.password}`; }
    if (d.appDel && await ask('Remove this app from the app store list? Its website, if any, stays in your Websites list.', 'Remove', true)) await api(`/api/apps/${d.appDel}`, { method: 'DELETE' });
    await loadApps();
  });

  // ---- databases
  let dbSel = null; let dbTimer = null;
  $('db-state').onclick = safe(async (e) => { if (e.target.id === 'db-setup') { await api('/api/databases/setup', { method: 'POST' }); loadDb(); } });
  async function loadDb() {
    const r = await api('/api/databases').catch((e) => ({ available: false, reason: e.message, databases: [] }));
    const su = r.setup;
    $('db-state').innerHTML = r.available ? '' : su && su.status === 'running' ? `<span class="spin"></span> Setting up MariaDB: ${esc(su.step)}${su.log ? ` (${esc(su.log)})` : ''}` : `${esc(su && su.status === 'failed' ? 'Setup failed: ' + su.error : r.reason || 'MariaDB is not installed')} <button id="db-setup" class="primary">Set up MariaDB</button>`;
    clearTimeout(dbTimer);
    if (!r.available && su && su.status === 'running') dbTimer = setTimeout(() => loadDb().catch(() => {}), 2000);
    const ad = ((await api('/api/apps').catch(() => ({ apps: [] }))).apps || []).find((x) => x.id === 'adminer' && x.port && !x.siteMissing);
    const adLink = (n) => (ad ? `<a class="btn-link" target="_blank" rel="noopener" href="http://${location.hostname}:${Number(ad.port)}/?server=127.0.0.1&username=${encodeURIComponent(n.slice(0, 32))}&db=${encodeURIComponent(n)}">Open in Adminer</a> ` : '');
    $('db-body').innerHTML = r.databases.map((d) => `<tr><td>${esc(d.name)}</td><td>${adLink(d.name)}<button data-db-sel="${esc(d.name)}">Use for queries</button> <button data-db-exp="${esc(d.name)}">Export</button> <button data-db-pw="${esc(d.name)}">New password</button> <button data-db-del="${esc(d.name)}">${t('Delete')}</button></td></tr>`).join('');
  }
  $('db-add').onclick = safe(async () => { const c = await api('/api/databases', { method: 'POST', body: { name: $('db-name').value.trim() } }); show($('db-creds'), `Save these now, the password is not shown again.\nDatabase: ${c.name}\nUser: ${c.user}\nPassword: ${c.password}\nHost: ${c.host}`); loadDb(); });
  $('db-body').onclick = safe(async (e) => {
    const d = e.target.dataset;
    if (d.dbSel) { dbSel = d.dbSel; $('db-q').placeholder = `query on ${dbSel}`; }
    if (d.dbExp) { const r = await api(`/api/databases/${d.dbExp}/export`, { method: 'POST', body: {} }); say(`Saved ${r.file}`); }
    if (d.dbPw) { const r = await api(`/api/databases/${d.dbPw}/password`, { method: 'POST', body: {} }); show($('db-creds'), `New password: ${r.password}`); }
    if (d.dbDel && (await askText('Delete database', `This deletes ${d.dbDel} for good. Type its name to confirm.`, '', 'Delete')) === d.dbDel) { await api(`/api/databases/${d.dbDel}`, { method: 'DELETE' }); loadDb(); }
  });
  $('db-run').onclick = safe(async () => { if (!dbSel) return say('Pick a database first: tap "Use for queries" next to one.'); const r = await api(`/api/databases/${dbSel}/query`, { method: 'POST', body: { query: $('db-q').value } }); show($('db-out'), [r.columns.join(' | '), ...r.rows.map((x) => x.join(' | '))].join('\n')); });

  // ---- domains
  let linkTimer = null;
  const PHASE = { installing: 'Installing cloudflared...', starting: 'Creating link...', waiting: 'Waiting for the link to answer (up to 1-2 min)...', ready: 'Ready', notready: 'Created, not answering yet. Wait a bit, then open it.' };
  async function loadLinks() {
    const sites = (await api('/api/sites')).sites || [];
    const cur = $('dom-site').value;
    $('dom-site').innerHTML = sites.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
    if (cur) $('dom-site').value = cur;
    const upd = () => { const n = $('dom-site').selectedOptions[0]?.textContent; $('dom-warn').textContent = n ? `This makes site "${n}" reachable by anyone on the internet who has the link, while your phone is on. The link changes every time.` : 'No sites yet.'; };
    $('dom-site').onchange = upd; upd();
    const st = await api('/api/domains').catch(() => ({ quick: {}, progress: {} }));
    const prog = st.progress || {};
    const ids = [...new Set([...Object.keys(st.quick || {}), ...Object.keys(prog)])];
    const busy = ids.some((id) => ['installing', 'starting', 'waiting'].includes((prog[id] || {}).phase));
    const name = (id) => (sites.find((x) => x.id === id) || {}).name || id;
    $('dom-links').innerHTML = ids.map((id) => {
      const p = prog[id] || {}; const url = (st.quick[id] || {}).url || p.url;
      const state = p.phase === 'failed' ? `<span style="color:var(--danger)">Failed: ${esc(p.error || 'unknown error')}</span>` : esc(PHASE[p.phase] || ((st.quick[id] || {}).running ? 'Ready' : 'Not running'));
      return `<tr><td>${esc(name(id))}</td><td>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>` : ''}<div class="muted">${state}</div></td><td><button data-link-off="${esc(id)}">${p.phase === 'failed' ? 'Clear' : 'Turn off'}</button></td></tr>`;
    }).join('') || '<tr><td class="muted">No public links.</td></tr>';
    clearTimeout(linkTimer);
    if (busy) linkTimer = setTimeout(() => loadLinks().catch(() => {}), 2000);
  }
  $('dom-links').onclick = safe(async (e) => { const id = e.target.dataset.linkOff; if (id) { await api(`/api/sites/${id}/public-link`, { method: 'DELETE' }); await loadLinks(); } });
  $('dom-link').onclick = safe(async () => {
    const id = $('dom-site').value; if (!id) return say('Pick a site first.');
    const n = $('dom-site').selectedOptions[0].textContent;
    const risky = ((await api('/api/domains')).risky || []).includes(id);
    if (risky) { if (!(await ask(`"${n}" is a database tool. With a public link anyone on the internet can try to log in to your databases. Only continue if you really need it, and turn the link off afterwards.`, 'I understand, create link', true))) return; }
    else if (!(await ask(`This makes "${n}" public on the internet with a link anyone can open. Continue?`, 'Create link'))) return;
    $('dom-msg').textContent = `Started for ${n}. Progress is in the list below. You can start another site now.`;
    await api(`/api/sites/${id}/public-link`, { method: 'POST', body: { confirmDbTool: risky, background: true } });
    await loadLinks();
  });
  loadLinks().catch(() => {});
  $('dom-connect').onclick = safe(async () => { await api('/api/domains/tunnel', { method: 'POST', body: { token: $('dom-token').value } }); $('dom-token').value = ''; $('dom-msg').textContent = 'Tunnel connected. Add the public hostname in Cloudflare.'; });
  $('dom-off').onclick = safe(async () => { await api('/api/domains/tunnel', { method: 'DELETE' }); $('dom-msg').textContent = 'Disconnected.'; });

  // ---- delivery
  $('rel-load').onclick = safe(async () => show($('rel-out'), (await api(`/api/sites/${site()}/releases`)).releases.map((r) => `${r.current ? '* ' : '  '}${r.id}`).join('\n') || 'No releases yet. Deploy once first.'));
  $('rel-back').onclick = safe(async () => { if (await ask('Go back to the previous release of this site?', 'Go back')) show($('rel-out'), await api(`/api/sites/${site()}/rollback`, { method: 'POST', body: {} })); });
  $('wh-on').onclick = safe(async () => { const r = await api(`/api/sites/${site()}/webhook`, { method: 'POST', body: { branch: $('wh-branch').value.trim() || undefined } }); show($('wh-out'), `In GitHub: Settings > Webhooks > Add webhook\nPayload URL: https://YOUR-PUBLIC-HOST${r.path}\nContent type: application/json\nSecret: ${r.secret}\nEvents: just the push event\n\nThe secret is shown once.`); });
  const ex = (body) => safe(async () => { const r = await api(`/api/sites/${site()}/extras`, { method: 'PUT', body }); const m = `Password protection: ${r.protected ? 'ON' : 'off'}. Redirects: ${r.redirects.length}. 404 page: ${r.notFound || 'default'}`; $('ex-msg').textContent = m; toast(m); await loadExtras(); });
  $('ex-prot').onclick = ex2(() => ({ protect: { username: $('ex-user').value, password: $('ex-pass').value } }));
  $('ex-unprot').onclick = ex2(() => ({ protect: {} }));
  $('ex-404go').onclick = ex2(() => ({ notFound: $('ex-404').value.trim() || null }));
  $('ex-redir').onclick = safe(async () => { const cur = await api(`/api/sites/${site()}/extras`); await ex({ redirects: [...cur.redirects, { from: $('ex-from').value.trim(), to: $('ex-to').value.trim(), code: 301 }] })(); });
  async function loadExtras() {
    const el = $('ex-status'); const id = site();
    if (!id) { el.textContent = ''; return; }
    const r = await api(`/api/sites/${id}/extras`);
    const name = $('tool-site').selectedOptions[0]?.textContent || '';
    // The password is stored hashed and cannot be shown. Show the user, and make changing it clear.
    if (r.protected) { $('ex-user').value = r.username || ''; $('ex-pass').placeholder = 'new password (6+ characters) to change it'; $('ex-user').title = 'Username is case-sensitive: Root and root are different'; $('ex-prot').textContent = 'Change password'; }
    else { $('ex-pass').placeholder = 'password (6+ characters)'; $('ex-prot').textContent = 'Password-protect'; }
    $('ex-pass').value = '';
    el.innerHTML = `<p><b>Saved for ${esc(name)}:</b></p><p>Password protection: <b>${r.protected ? `ON (user ${esc(r.username)}, password hidden: type a new one above and tap Change password to replace it)` : 'off'}</b></p><p>Redirects: ${r.redirects.length ? r.redirects.map((x, i) => `${esc(x.from)} to ${esc(x.to)} <button data-redir-del="${i}">Remove</button>`).join('<br>') : 'none'}</p><p>404 page: ${esc(r.notFound || 'default')}</p><p><button id="ex-check">Check now without a password</button> <span id="ex-check-out" class="muted"></span></p>`;
    $('ex-check').onclick = safe(async () => { const c = await api(`/api/sites/${id}/protection-check`); $('ex-check-out').textContent = c.status === null ? 'The site is not answering (is it running?).' : c.status === 401 ? 'Protected: the site asked for a password (401).' : `Open: the site answered ${c.status} without a password.${c.configured ? ' Protection is saved but not active, restart the site.' : ''}`; });
  }
  $('ex-status').onclick = safe(async (e) => { const i = e.target.dataset.redirDel; if (i === undefined) return; const cur = await api(`/api/sites/${site()}/extras`); await api(`/api/sites/${site()}/extras`, { method: 'PUT', body: { redirects: cur.redirects.filter((_, k) => k !== Number(i)) } }); await loadExtras(); });
  document.getElementById('tool-site')?.addEventListener('change', () => loadExtras().catch(() => {}));
  setTimeout(() => loadExtras().catch(() => {}), 800);
  function ex2(build) { return () => ex(build())(); }
  $('off-save').onclick = safe(async () => { await api('/api/offsite', { method: 'PUT', body: { remote: $('off-remote').value.trim(), passphrase: $('off-pass').value } }); $('off-pass').value = ''; show($('off-out'), 'Saved. New backups upload automatically. Keep your passphrase safe: without it the cloud copies cannot be opened.'); });
  $('off-up').onclick = safe(async () => { const b = await api(`/api/sites/${site()}/backups`); if (!b.backups.length) return say('Make a backup first (Sites tab, Back up now).'); await api(`/api/sites/${site()}/offsite/upload`, { method: 'POST', body: { name: b.backups[0].name } }); show($('off-out'), 'Uploaded.'); });
  $('off-test').onclick = safe(async () => { const r = await api(`/api/sites/${site()}/offsite/test`, { method: 'POST', body: {} }); show($('off-out'), r.ok ? `Restore test passed: ${r.files} files (${r.entries} items with folders) in the ${r.site} backup ${r.backup}. It was downloaded, decrypted and read.` : `Restore test FAILED for ${r.site}: ${r.error}`); });
  $('off-list').onclick = safe(async () => show($('off-out'), (await api(`/api/sites/${site()}/offsite/list`, { method: 'POST', body: {} })).backups));

  // ---- terminal
  let ws = null;
  const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
  $('term-open').onclick = () => {
    if (ws) ws.close();
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminal`);
    ws.onmessage = (e) => { const o = $('term-out'); o.textContent += strip(JSON.parse(e.data).d); o.scrollTop = o.scrollHeight; };
    ws.onclose = () => { $('term-out').textContent += '\n[disconnected]\n'; ws = null; };
  };
  $('term-in').onkeydown = (e) => { if (e.key === 'Enter' && ws) { ws.send(JSON.stringify({ t: 'i', d: `${e.target.value}\n` })); e.target.value = ''; } };
  $('term-int').onclick = () => ws && ws.send(JSON.stringify({ t: 'i', d: '\x03' }));

  // ---- settings
  $('set-theme').value = localStorage.getItem('dp-theme') || 'system';
  $('set-accent').value = localStorage.getItem('dp-accent') || 'blue';
  $('set-lang').value = localStorage.getItem('dp-lang') || 'en';
  $('set-theme').onchange = (e) => { localStorage.setItem('dp-theme', e.target.value); applyLook(); };
  $('set-accent').onchange = (e) => { localStorage.setItem('dp-accent', e.target.value); applyLook(); };
  $('set-lang').onchange = (e) => { localStorage.setItem('dp-lang', e.target.value); location.reload(); };
  const info = async () => { const u = await api('/api/update'); $('upd-info').textContent = u.managed ? `Version ${u.version} (${u.commit}). ${u.behind ? `${u.behind} update(s) available.` : 'Up to date.'}` : `Version ${u.version}. This copy is not a git checkout.`; };
  $('upd-check').onclick = safe(info);
  $('upd-go').onclick = safe(async () => { const r = await api('/api/update', { method: 'POST', body: {} }); $('upd-info').textContent = r.updated ? `Updated ${r.from} to ${r.to}. Restarting, reload in a few seconds.` : r.message; });
  $('upd-rb').onclick = safe(async () => { if (await ask('Go back to the version before the last update?', 'Go back')) { await api('/api/update/rollback', { method: 'POST', body: {} }); $('upd-info').textContent = 'Rolled back. Restarting.'; } });

  // ---- Ctrl K command menu
  const jump = [['Apps', 'sec-apps'], ['Databases', 'sec-db'], ['Domains', 'sec-dom'], ['Site delivery', 'sec-del'], ['Terminal', 'sec-term'], ['Settings and updates', 'sec-set'], ['Security', 'users-section']];
  document.onkeydown = async (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      const q = ((await askText('Go to', jump.map((j) => j[0]).join(', '), '', 'Go')) || '').toLowerCase();
      const hit = jump.find((j) => j[0].toLowerCase().includes(q));
      if (q && hit) { const el = document.getElementById(hit[1]); if (el) { window.dpShowTab?.(el.dataset.tab); el.scrollIntoView({ behavior: 'smooth' }); } }
    }
  };

  await Promise.allSettled([loadApps(), loadDb(), info()]);
}

// Group the long page into tabs. Mapping is by section id or English title.
function setupTabs() {
  const main = document.querySelector('.main');
  if (!main || document.getElementById('tabbar')) return;
  const TABS = [
    ['overview', 'Overview', ['websites', 'uptime and phone health', 'recent activity']],
    ['sites', 'Sites', ['site tools', 'site delivery', 'logs', 'files', 'scheduled tasks']],
    ['apps', 'Apps and data', ['apps', 'databases']],
    ['network', 'Network', ['domains', 'alerts']],
    ['terminal', 'Terminal', ['terminal']],
    ['security', 'Security', ['security', 'users']],
    ['settings', 'Settings', ['updates and settings']],
  ];
  const byId = { 'sec-apps': 'apps', 'sec-db': 'apps', 'sec-dom': 'network', 'sec-del': 'sites', 'sec-term': 'terminal', 'sec-set': 'settings', 'users-section': 'security' };
  const label = (el) => (el.querySelector('h2')?.dataset.en || el.querySelector('h2')?.textContent || '').trim().toLowerCase().split('\u00b7')[0].trim();
  const parts = [...main.querySelectorAll('.cards, .section')];
  for (const el of parts) {
    let tab = byId[el.id];
    if (el.classList.contains('cards')) tab = 'overview';
    if (!tab && el.closest('#account-root')) tab = 'security';
    if (!tab) { const l = label(el); tab = (TABS.find((x) => x[2].includes(l)) || [])[0]; }
    el.dataset.tab = tab || 'overview';
  }
  // Websites (add box, big Start/Stop) is shown on both Overview and Sites.
  const web = parts.find((el) => label(el) === 'websites');
  if (web) web.dataset.tab = 'overview sites';
  const filesEl = document.getElementById('files-section');
  // Sites tab: pick one site, then fold each tool group into a plain-labelled accordion.
  const NAMES = { logs: 'Logs: see what went wrong', 'site tools': 'Put code online, settings and backups', 'scheduled tasks': 'Scheduled tasks', 'site delivery': 'Advanced: releases, auto-deploy, password, redirects, cloud backup' };
  const sitesParts = parts.filter((el) => el.dataset.tab === 'sites' && el !== filesEl);
  for (const el of sitesParts) {
    const h = el.querySelector('h2'); if (!h) continue;
    const name = NAMES[label(el)] || h.textContent;
    const det = document.createElement('details'); det.className = 'fold';
    const sum = document.createElement('summary'); sum.textContent = name;
    det.appendChild(sum);
    h.remove();
    while (el.firstChild) det.appendChild(el.firstChild);
    el.appendChild(det);
  }
  const pick = document.getElementById('tool-site')?.closest('.row-form');
  if (pick && web) {
    const box = document.createElement('div'); box.className = 'section sitepick'; box.dataset.tab = 'sites';
    box.innerHTML = '<h2>Choose the site to work on</h2>';
    box.appendChild(pick); web.after(box); parts.push(box);
  }
  if (filesEl) {
    // Files open as a full-screen sheet with a Close button, so nothing jumps around the page.
    filesEl.dataset.tab = 'files';
    filesEl.classList.add('sheet');
    const h = filesEl.querySelector('h2'); if (h) h.firstChild.textContent = 'Files of ';
    const x = document.createElement('button'); x.className = 'sheet-x'; x.textContent = 'Close';
    const closeSheet = () => { filesEl.dataset.opened = ''; filesEl.style.display = 'none'; document.body.classList.remove('sheet-open'); };
    x.onclick = closeSheet; filesEl.prepend(x);
    document.getElementById('sites-body')?.addEventListener('click', (e) => {
      if (e.target.tagName === 'BUTTON' && e.target.textContent.trim() === 'Files') { filesEl.dataset.opened = '1'; filesEl.style.display = ''; document.body.classList.add('sheet-open'); filesEl.scrollTop = 0; }
    });
  }
  const bar = document.createElement('nav');
  bar.id = 'tabbar';
  bar.innerHTML = TABS.map((x) => `<button data-go="${x[0]}">${x[1]}</button>`).join('');
  main.parentElement.insertBefore(bar, main);
  const show = (name) => {
    sessionStorage.setItem('dp-tab', name);
    for (const el of parts) if (el !== filesEl) el.style.display = el.dataset.tab.split(' ').includes(name) ? '' : 'none';
    for (const b of bar.querySelectorAll('button')) b.classList.toggle('active', b.dataset.go === name);
  };
  bar.onclick = (e) => { if (e.target.dataset.go) { show(e.target.dataset.go); scrollTo(0, 0); } };
  window.dpShowTab = show;
  show(sessionStorage.getItem('dp-tab') || 'overview');
  setTimeout(() => window.dpReveal && window.dpReveal(), 350);
}
