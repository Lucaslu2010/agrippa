'use strict';
const $ = id => document.getElementById(id);
const message = text => { $('message').textContent = text; };
async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: body === undefined ? {} : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  // Authentication responses contain a native bearer token. The browser never
  // reads or stores that token; it uses only the Secure HttpOnly cookie.
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || `Request failed (${response.status})`);
  }
  if (path === '/v1/auth/login' || path === '/v1/auth/register' || response.status === 204) return;
  return response.json();
}
function signedOut() {
  $('auth').hidden = false; $('directory').hidden = true;
  $('account').textContent = ''; $('devices').replaceChildren();
}
async function refresh() {
  const account = await api('/v1/me');
  const list = await api('/v1/devices');
  $('account').textContent = account.username;
  $('devices').replaceChildren();
  for (const device of list.devices) {
    const item = document.createElement('li');
    const detail = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = device.name;
    const info = document.createElement('span');
    info.textContent = `${device.platform} — ${device.online ? 'Online' : 'Offline'}`;
    const id = document.createElement('small'); id.textContent = device.id;
    detail.append(title, info, id);
    const remove = document.createElement('button'); remove.textContent = 'Remove'; remove.className = 'secondary';
    remove.addEventListener('click', async () => {
      if (!window.confirm(`Remove ${device.name}?`)) return;
      remove.disabled = true;
      try { await api(`/v1/devices/${encodeURIComponent(device.id)}`, 'DELETE'); await refresh(); message('Device removed.'); }
      catch (error) { message(error.message); remove.disabled = false; }
    });
    item.append(detail, remove); $('devices').append(item);
  }
  if (!list.devices.length) {
    const empty = document.createElement('li'); empty.textContent = 'No devices yet. Register your first device with the Agrippa client.'; $('devices').append(empty);
  }
  $('auth').hidden = true; $('directory').hidden = false;
}
$('credentials').addEventListener('submit', async event => {
  event.preventDefault();
  const action = event.submitter?.value || 'login';
  const buttons = [...event.currentTarget.querySelectorAll('button')];
  buttons.forEach(button => { button.disabled = true; });
  try {
    await api(`/v1/auth/${action}`, 'POST', {username: $('username').value, password: $('password').value});
    $('password').value = '';
    await refresh(); message('');
  } catch (error) { message(error.message); }
  finally { $('password').value = ''; buttons.forEach(button => { button.disabled = false; }); }
});
$('logout').addEventListener('click', async () => {
  try { await api('/v1/auth/logout', 'POST'); signedOut(); message('Logged out.'); }
  catch (error) { message(error.message); }
});
$('refresh').addEventListener('click', () => refresh().then(() => message('Device list updated.')).catch(error => message(error.message)));
refresh().catch(() => signedOut());
