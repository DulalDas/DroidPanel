// Stage 5 UI: passkeys, 2FA, sessions, password, users. Uses api(), esc(), state from app.js.
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
};

async function passkeyLogin() {
  if (!window.PublicKeyCredential) throw new Error('This browser does not support passkeys');
  const o = await api('/api/auth/passkey/options', { method: 'POST', body: {} });
  const cred = await navigator.credentials.get({ publicKey: { ...o.publicKey, challenge: b64u.dec(o.publicKey.challenge) } });
  return api('/api/auth/passkey/verify', {
    method: 'POST',
    body: {
      challengeId: o.challengeId,
      credentialId: cred.id,
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      authenticatorData: b64u.enc(cred.response.authenticatorData),
      signature: b64u.enc(cred.response.signature),
    },
  });
}

async function passkeyRegister(name) {
  const o = await api('/api/account/passkeys/options', { method: 'POST', body: {} });
  const pk = o.publicKey;
  pk.challenge = b64u.dec(pk.challenge);
  pk.user.id = b64u.dec(pk.user.id);
  pk.excludeCredentials = pk.excludeCredentials.map((c) => ({ ...c, id: b64u.dec(c.id) }));
  const cred = await navigator.credentials.create({ publicKey: pk });
  return api('/api/account/passkeys/register', {
    method: 'POST',
    body: { challengeId: o.challengeId, name, clientDataJSON: b64u.enc(cred.response.clientDataJSON), attestationObject: b64u.enc(cred.response.attestationObject) },
  });
}

async function renderAccountUi(root) {
  root.innerHTML = `
    <div class="section"><h2>Security</h2>
      <p class="muted" id="sec-2fa"></p>
      <div id="sec-2fa-box"></div>
      <h3>Passkeys</h3>
      <div class="row-form"><input id="pk-name" placeholder="name (e.g. my phone)"><button id="pk-add" class="primary">Add passkey</button></div>
      <table><tbody id="pk-body"></tbody></table>
      <h3>Change password</h3>
      <div class="row-form"><input id="pw-cur" type="password" placeholder="current"><input id="pw-new" type="password" placeholder="new (8+ chars)"><button id="pw-go">Change</button></div>
      <div class="muted" id="sec-msg"></div>
      <h3>Signed-in devices</h3>
      <table><tbody id="ss-body"></tbody></table>
      <button id="ss-all">Sign out all other devices</button>
    </div>
    <div class="section" id="users-section" style="display:none"><h2>Users</h2>
      <div class="row-form"><input id="u-name" placeholder="username"><input id="u-pw" type="password" placeholder="password"><select id="u-role"></select><button id="u-add" class="primary">Add user</button></div>
      <div class="error" id="u-err"></div>
      <table><tbody id="u-body"></tbody></table>
    </div>`;
  const $ = (id) => document.getElementById(id);
  const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { if (!e.sessionEnded) say(e.message); } };

  async function load2fa() {
    $('sec-2fa').textContent = state.user.totpEnabled ? 'Two-step login is ON.' : 'Two-step login is OFF.';
    $('sec-2fa-box').innerHTML = state.user.totpEnabled
      ? '<div class="row-form"><input id="td-pw" type="password" placeholder="password to confirm"><button id="td-go">Turn off</button></div>'
      : '<button id="ts-go">Set up authenticator app</button>';
    if (state.user.totpEnabled) $('td-go').onclick = safe(async () => { await api('/api/account/totp/disable', { method: 'POST', body: { password: $('td-pw').value } }); state.user.totpEnabled = false; load2fa(); });
    else $('ts-go').onclick = safe(async () => {
      const s = await api('/api/account/totp/setup', { method: 'POST', body: {} });
      $('sec-2fa-box').innerHTML = `<p>Add this key in your authenticator app (Google Authenticator, Aegis, 2FAS...):</p><pre class="log-view">${esc(s.secret)}</pre><p class="muted">${esc(s.uri)}</p><div class="row-form"><input id="te-code" placeholder="6-digit code"><button id="te-go" class="primary">Turn on</button></div>`;
      $('te-go').onclick = safe(async () => {
        const r = await api('/api/account/totp/enable', { method: 'POST', body: { code: $('te-code').value } });
        state.user.totpEnabled = true;
        $('sec-2fa-box').innerHTML = `<p><b>Save these recovery codes now.</b> Each works once and they will not be shown again.</p><pre class="log-view">${r.recoveryCodes.map(esc).join('\n')}</pre>`;
        $('sec-2fa').textContent = 'Two-step login is ON.';
      });
    });
  }
  async function loadPk() {
    const { passkeys } = await api('/api/account/passkeys');
    $('pk-body').innerHTML = passkeys.map((k) => `<tr><td>${esc(k.name)}</td><td class="muted">${new Date(k.createdAt).toLocaleDateString()}</td><td><button data-pkdel="${esc(k.id)}">Remove</button></td></tr>`).join('') || '<tr><td class="muted">No passkeys.</td></tr>';
  }
  async function loadSessions() {
    const { sessions } = await api('/api/account/sessions');
    $('ss-body').innerHTML = sessions.map((s) => `<tr><td>${s.current ? 'This device' : 'Other device'}</td><td class="muted">last seen ${new Date(s.lastSeenAt).toLocaleString()}</td><td>${s.current ? '' : `<button data-ssrev="${esc(s.id)}">Sign out</button>`}</td></tr>`).join('');
  }
  async function loadUsers() {
    if (state.user.role !== 'admin') return;
    $('users-section').style.display = '';
    const { users, roles } = await api('/api/users');
    $('u-role').innerHTML = roles.map((r) => `<option>${esc(r)}</option>`).join('');
    $('u-body').innerHTML = users.map((u) => `<tr><td>${esc(u.username)}</td><td>${esc(u.role)}</td><td class="muted">${u.totpEnabled ? '2FA' : ''} ${u.passkeys ? `${u.passkeys} passkey(s)` : ''}</td><td>${u.id === state.user.id ? '' : `<button data-urole="${esc(u.id)}" data-to="${u.role === 'viewer' ? 'developer' : 'viewer'}">Make ${u.role === 'viewer' ? 'developer' : 'viewer'}</button> <button data-udel="${esc(u.id)}">Delete</button>`}</td></tr>`).join('');
  }

  $('pk-add').onclick = safe(async () => { await passkeyRegister($('pk-name').value.trim() || 'Passkey'); await loadPk(); });
  $('pk-body').onclick = safe(async (e) => { if (e.target.dataset.pkdel) { await api('/api/account/passkeys/delete', { method: 'POST', body: { id: e.target.dataset.pkdel } }); loadPk(); } });
  $('pw-go').onclick = safe(async () => { await api('/api/account/password', { method: 'POST', body: { current: $('pw-cur').value, next: $('pw-new').value } }); $('sec-msg').textContent = 'Password changed. Other devices were signed out.'; });
  $('ss-body').onclick = safe(async (e) => { if (e.target.dataset.ssrev) { await api('/api/account/sessions/revoke', { method: 'POST', body: { id: e.target.dataset.ssrev } }); loadSessions(); } });
  $('ss-all').onclick = safe(async () => { await api('/api/account/sessions/revoke', { method: 'POST', body: { all: true } }); loadSessions(); });
  $('u-add').onclick = async () => { $('u-err').textContent = ''; try { await api('/api/users', { method: 'POST', body: { username: $('u-name').value, password: $('u-pw').value, role: $('u-role').value } }); loadUsers(); } catch (e) { $('u-err').textContent = e.message; } };
  $('u-body').onclick = safe(async (e) => {
    const d = e.target.dataset;
    if (d.urole) await api(`/api/users/${d.urole}/role`, { method: 'POST', body: { role: d.to } });
    if (d.udel && await ask('Delete this user? This cannot be undone.', 'Delete user', true)) await api(`/api/users/${d.udel}`, { method: 'DELETE' });
    loadUsers();
  });

  await Promise.all([load2fa(), loadPk(), loadSessions(), loadUsers()]);
}
