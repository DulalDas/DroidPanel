// Stage 4 UI: uptime, health, alerts, per-site tools (deploy, env, backups, analytics), cron.
// Uses api() and esc() from app.js. All dynamic text goes through esc().
async function renderToolsUi(root) {
  root.innerHTML = `
    <div class="section"><h2>Uptime and phone health</h2>
      <div id="health-line" class="muted"></div>
      <table><thead><tr><th>Site</th><th>Last 24h</th><th>Uptime</th><th>Avg ms</th></tr></thead><tbody id="uptime-body"></tbody></table>
    </div>
    <div class="section"><h2>Site tools</h2>
      <div class="row-form"><select id="tool-site"></select></div>
      <div class="row-form"><input id="dep-repo" placeholder="https://github.com/you/repo"><input id="dep-branch" placeholder="branch (optional)"><button id="dep-go" class="primary">Deploy</button></div>
      <div class="muted" id="dep-msg"></div>
      <label>.env</label>
      <textarea id="env-text" rows="6" class="mono-area"></textarea>
      <div class="row-form"><button id="env-save">Save .env</button><span class="muted" id="env-msg"></span></div>
      <div class="row-form"><label for="bk-pick" class="muted">Back up site:</label><select id="bk-pick"></select></div>
      <div class="row-form"><button id="bk-new" class="primary">Back up now</button><span class="muted" id="bk-msg"></span></div>
      <table><tbody id="bk-body"></tbody></table>
      <div id="an-box" class="muted"></div>
    </div>
    <div class="section"><h2>Scheduled tasks</h2>
      <div class="row-form"><input id="cr-name" placeholder="name"><input id="cr-sched" placeholder="*/15 * * * *"><input id="cr-cmd" placeholder="command"><button id="cr-add" class="primary">Add</button></div>
      <div class="error" id="cr-err"></div>
      <div class="muted" id="cr-status"></div>
      <table><tbody id="cr-body"></tbody></table>
    </div>
    <div class="section"><h2>Alerts</h2>
      <div class="row-form"><select id="al-type"><option>discord</option><option>ntfy</option><option>telegram</option><option>smtp</option></select>
        <input id="al-name" placeholder="label"><input id="al-f1" placeholder="webhook URL / server"><input id="al-f2" placeholder="topic / chat id (if needed)"><input id="al-f3" placeholder="port (587 or 465)" style="display:none"><input id="al-f4" placeholder="from email" style="display:none"><input id="al-f5" placeholder="username" style="display:none"><input id="al-f6" type="password" placeholder="password" style="display:none"><button id="al-add" class="primary">Add channel</button></div>
      <div class="error" id="al-err"></div>
      <table><tbody id="al-body"></tbody></table>
    </div>`;
  const $ = (id) => document.getElementById(id);
  const siteId = () => $('tool-site').value;
  const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { if (!e.sessionEnded) say(e.message); } };

  async function loadUptime() {
    const [u, h] = await Promise.all([api('/api/monitor/uptime'), api('/api/monitor/health')]);
    $('health-line').textContent = h.available ? `Battery ${h.percentage}% (${h.status}), ${h.temperature} C` : `Phone health: ${h.reason}`;
    $('uptime-body').innerHTML = u.sites.map((s) => {
      const strip = s.buckets.map((b) => (b === null ? '·' : b.down ? '▁' : '█')).join('');
      return `<tr><td>${esc(s.name)}</td><td class="mono">${strip}</td><td>${s.uptimePct === null ? '–' : `${s.uptimePct}%`}</td><td>${s.avgMs ?? '–'}</td></tr>`;
    }).join('') || '<tr><td class="muted">No sites.</td></tr>';
    const sel = $('tool-site'); const cur = sel.value;
    sel.innerHTML = u.sites.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    if (cur) sel.value = cur;
    $('bk-pick').innerHTML = sel.innerHTML; $('bk-pick').value = sel.value;
  }
  async function loadSite() {
    if (!siteId()) return;
    if ($('bk-pick').value !== siteId()) $('bk-pick').value = siteId();
    try { $('env-text').value = (await api(`/api/sites/${siteId()}/env`)).content || ''; } catch { $('env-text').value = ''; }
    const b = await api(`/api/sites/${siteId()}/backups`);
    $('bk-body').innerHTML = b.backups.map((x) => `<tr><td>${esc(x.name)}</td><td>${fmtBytes(x.size || 0)}</td><td><button data-restore="${esc(x.name)}">Restore</button> <button data-del="${esc(x.name)}">Delete</button></td></tr>`).join('') || '<tr><td class="muted">No backups.</td></tr>';
    const a = await api(`/api/sites/${siteId()}/analytics?days=7`);
    $('an-box').textContent = `Visits (7d): ${a.total}. Top pages: ${a.pages.map((p) => `${p.name} (${p.count})`).join(', ') || 'none'}`;
  }
  async function loadCron() {
    const { jobs, scheduler } = await api('/api/cron');
    const ago = (iso) => { if (!iso) return 'never'; const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000); return m < 1 ? 'just now' : m < 120 ? `${m} min ago` : new Date(iso).toLocaleString(); };
    const alive = scheduler && scheduler.lastTickAt && Date.now() - new Date(scheduler.lastTickAt).getTime() < 90000;
    $('cr-status').innerHTML = scheduler ? `Scheduler: <b>${alive ? 'running' : 'NOT ticking'}</b> (last check ${esc(ago(scheduler.lastTickAt))}, ${scheduler.ticks} checks since the panel started). Panel clock: ${esc(new Date().toLocaleString('en-GB', { timeZone: scheduler.timezone === 'unknown' ? undefined : scheduler.timezone }))} (${esc(scheduler.timezone)}, UTC${scheduler.offsetMinutes >= 0 ? '+' : '-'}${Math.floor(Math.abs(scheduler.offsetMinutes) / 60)}:${String(Math.abs(scheduler.offsetMinutes) % 60).padStart(2, '0')}). Schedules use the panel clock. ${scheduler.lastStarted ? `Last started by schedule: ${esc(scheduler.lastStarted.name)}, ${esc(ago(scheduler.lastStarted.at))}.` : 'No scheduled start yet since the panel started.'}` : '';
    $('cr-body').innerHTML = jobs.map((j) => `<tr><td>${esc(j.name)}<div class="muted">last run: ${esc(ago(j.lastRunAt))}${j.lastSource ? ` (${esc(j.lastSource)})` : ''}${j.lastRunAt ? (j.lastOk ? ', ok' : ', FAILED') : ''}${j.runCount ? `, ${j.runCount} runs` : ''}<br>next: ${j.enabled && j.next ? esc(new Date(j.next).toLocaleString()) : 'off'}${j.lastOutput ? `<br>output: ${esc(j.lastOutput.slice(-120))}` : ''}</div></td><td class="mono">${esc(j.schedule)}</td><td>${j.enabled ? 'on' : 'off'}</td><td><button data-run="${esc(j.id)}">Run</button> <button data-tog="${esc(j.id)}" data-on="${j.enabled}">${j.enabled ? 'Turn off' : 'Turn on'}</button> <button data-crdel="${esc(j.id)}">Delete</button></td></tr>`).join('') || '<tr><td class="muted">None.</td></tr>';
  }
  setInterval(() => { if (document.getElementById('cr-body') && !document.hidden) loadCron().catch(() => {}); }, 30000);
  async function loadAlerts() {
    const { channels } = await api('/api/alerts/channels').catch(() => ({ channels: [] }));
    $('al-body').innerHTML = channels.map((c) => `<tr><td>${esc(c.type)}</td><td>${esc(c.name)}</td><td><button data-altest="${esc(c.id)}">Test</button> <button data-aldel="${esc(c.id)}">Delete</button></td></tr>`).join('') || '<tr><td class="muted">No channels.</td></tr>';
  }

  $('tool-site').addEventListener('change', safe(loadSite));
  $('dep-go').addEventListener('click', safe(async () => { const r = await api(`/api/sites/${siteId()}/deploy`, { method: 'POST', body: { repoUrl: $('dep-repo').value.trim(), branch: $('dep-branch').value.trim() || undefined } }); $('dep-msg').textContent = `Deploy started (job ${r.jobId}). Check Logs.`; }));
  $('env-save').addEventListener('click', safe(async () => { await api(`/api/sites/${siteId()}/env`, { method: 'PUT', body: { content: $('env-text').value } }); $('env-msg').textContent = 'Saved.'; }));
  $('bk-pick').addEventListener('change', safe(async () => { $('tool-site').value = $('bk-pick').value; $('bk-msg').textContent = ''; await loadSite(); }));
  $('bk-new').addEventListener('click', safe(async () => {
    const id = siteId(); const label = $('tool-site').selectedOptions[0]?.textContent || 'site';
    $('bk-msg').textContent = 'Working…';
    const made = await api(`/api/sites/${id}/backups`, { method: 'POST' });
    await loadSite();
    const listed = (await api(`/api/sites/${id}/backups`)).backups.some((x) => x.name === made.name);
    $('bk-msg').textContent = listed ? `Done. Saved ${made.name} (${fmtBytes(made.size || 0)}) for ${label}.` : `The backup was made (${made.name}) but is not in the list. Run in Termux: ls -la ~/backups/*/`;
  }));
  $('bk-body').addEventListener('click', safe(async (e) => {
    const t = e.target;
    if (t.dataset.restore && await ask('Restore replaces the current site files with this backup.', 'Restore')) { await api(`/api/sites/${siteId()}/backups/restore`, { method: 'POST', body: { name: t.dataset.restore } }); $('bk-msg').textContent = 'Restored.'; }
    if (t.dataset.del) { await api(`/api/sites/${siteId()}/backups/delete`, { method: 'POST', body: { name: t.dataset.del } }); await loadSite(); }
  }));
  $('cr-add').addEventListener('click', async () => { $('cr-err').textContent = ''; try { await api('/api/cron', { method: 'POST', body: { name: $('cr-name').value, schedule: $('cr-sched').value, command: $('cr-cmd').value } }); await loadCron(); } catch (e) { $('cr-err').textContent = e.message; } });
  $('cr-body').addEventListener('click', safe(async (e) => {
    const d = e.target.dataset;
    if (d.run) await api(`/api/cron/${d.run}/run`, { method: 'POST' });
    if (d.tog) { const r = await api(`/api/cron/${d.tog}/toggle`, { method: 'POST', body: { enabled: d.on !== 'true' } }); toast(r.enabled ? 'Job is ON: it will run on schedule' : 'Job is OFF'); }
    if (d.crdel) await api(`/api/cron/${d.crdel}`, { method: 'DELETE' });
    await loadCron();
  }));
  const hints = { discord: ['Discord webhook URL (https://discord.com/api/webhooks/...)', 'not used'], ntfy: ['ntfy server (blank = https://ntfy.sh)', 'topic (3-64 letters, digits, - _)'], telegram: ['bot token from @BotFather', 'chat id (a number)'], smtp: ['SMTP host (smtp.gmail.com)', 'send to (email)'] };
  const applyHints = () => { const t = $('al-type').value; $('al-f1').placeholder = hints[t][0]; $('al-f2').placeholder = hints[t][1]; for (const id of ['al-f3', 'al-f4', 'al-f5', 'al-f6']) $(id).style.display = t === 'smtp' ? '' : 'none'; };
  $('al-type').addEventListener('change', applyHints); applyHints();
  $('al-add').addEventListener('click', async () => {
    $('al-err').textContent = '';
    const type = $('al-type').value, f1 = $('al-f1').value.trim(), f2 = $('al-f2').value.trim();
    const fields = type === 'discord' ? { webhookUrl: f1 } : type === 'ntfy' ? { server: f1, topic: f2 } : type === 'telegram' ? { botToken: f1, chatId: f2 } : { host: f1, to: f2, port: $('al-f3').value.trim(), from: $('al-f4').value.trim(), username: $('al-f5').value.trim(), password: $('al-f6').value };
    try { await api('/api/alerts/channels', { method: 'POST', body: { type, name: $('al-name').value || type, fields } }); await loadAlerts(); } catch (e) { $('al-err').textContent = e.message; }
  });
  $('al-body').addEventListener('click', safe(async (e) => {
    const d = e.target.dataset;
    if (d.altest) { const r = await api(`/api/alerts/channels/${d.altest}/test`, { method: 'POST' }); say(r.ok ? 'Test message sent.' : `Failed: ${r.error}`); }
    if (d.aldel) { await api(`/api/alerts/channels/${d.aldel}`, { method: 'DELETE' }); await loadAlerts(); }
  }));

  await loadUptime(); await loadSite(); await loadCron(); await loadAlerts();
  clearInterval(window.__uptimeTimer);
  window.__uptimeTimer = setInterval(() => loadUptime().catch(() => {}), 30000);
}
