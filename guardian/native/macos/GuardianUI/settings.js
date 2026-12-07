'use strict';

let providerForm = null;
const settingsSections = [
  ['connection', 'Connection'], ['providers', 'Model providers'], ['models', 'Model routing'],
  ['agent', 'Agent & extensions'], ['appearance', 'Appearance'],
];
function settings() {
  const section = settingsSections.find(([id]) => id === settingTab) || settingsSections[0];
  const pages = { connection: connectionSettings, providers, models, agent: agentSettings, appearance };
  return `<main class="workspace settings-workspace">
    <header class="workspace-header">${sidebarToggle()}<strong>Settings</strong>${uiButton('Back to conversation', 'openView', ['chat'], 'secondary')}</header>
    <div class="settings-layout">
      <nav class="settings-nav" aria-label="Settings sections">${settingsSections.map(([id, label]) => uiButton(esc(label), 'openView', ['settings', id], settingTab === id ? 'settings-link selected' : 'settings-link', `aria-current="${settingTab === id ? 'page' : 'false'}"`)).join('')}</nav>
      <section class="settings-page" data-scroll-key="settings-${esc(settingTab)}" aria-labelledby="settings-title">
        <h1 id="settings-title">${esc(section[1])}</h1>${pages[section[0]]()}
      </section>
    </div>
  </main>`;
}
function connectionSettings() {
  const status = connectionStatus(), busy = workBusyReason();
  const pending = modeRequest || (connection.transition?.pending ? 'change' : null);
  const choices = [
    ['localOnly', 'Local only', 'Work on this device. Agrippa and cross-device sync stay off.'],
    ['connected', 'Connected', 'Use your account device network. Choose which workspaces to sync.'],
  ].map(([mode, title, detail]) => `<button type="button" class="mode-choice ${connection.mode === mode ? 'selected' : ''}" aria-pressed="${connection.mode === mode}" aria-describedby="mode-description" data-mode="${mode}" ${callAttrs('requestMode', [mode])} title="${esc(busy || detail)}" ${busy ? 'disabled' : ''}><span class="mode-title">${title}</span></button>`).join('');
  return `<p class="lede">Work here. Continue on your other devices when you choose.</p>
    <div class="mode-choices" role="group" aria-label="Connection mode">${choices}</div>
    <p id="mode-description" class="mode-description">${isConnectedMode() ? 'Use your account device network. Choose which workspaces to sync.' : 'Work on this device. Agrippa and cross-device sync stay off.'}</p>
    ${pending ? `<div class="notice pending" role="status">Switch requested${pending === 'change' ? '' : `: ${pending === 'connected' ? 'Connected' : 'Local only'}`}. Waiting for native confirmation; the selected mode has not changed yet.</div>` : ''}
    ${busy && !pending ? `<p class="notice warning">Mode change unavailable: ${esc(busy)}</p>` : ''}
    <p class="scope-note"><strong>Local only is not a network ban.</strong> Separately configured remote model APIs remain available in either mode. Agrippa sign-in is independent of model-provider authentication.</p>
    <p class="caption">History stays in its local or account profile. Switching does not delete history or move local conversations into an account. Switch back to the corresponding mode and account to see them again.</p>
    <section class="settings-section connection-status"><div class="section-heading"><h2>Device network</h2><span class="badge ${status.tone}">${status.label}</span></div><p>${status.detail}</p>
    ${isConnectedMode() ? agrippaPanel() : '<div class="empty-row">Saved sign-in is not used in Local only. Devices, recovery and extension sync remain unavailable until you choose Connected.</div>'}</section>
    ${isConnectedMode() ? guardianSyncPanel() : ''}`;
}
function agrippaPanel() {
  const account = connection.agrippa || {}, status = connectionStatus();
  const authBusy = workBusyReason() || (pendingOperation?.action.startsWith('agrippa.') ? 'Waiting for native confirmation.' : '') || (account.status === 'connecting' ? 'Wait for the connection attempt to finish.' : '');
  const login = account.account?.id ? `<div class="account-line"><div><strong>${esc(account.account.username || 'Signed-in account')}</strong><div class="caption">${esc(account.server || 'Agrippa')} · ${esc(status.label)}</div></div>${button('Sign out', 'agrippa.logout', {}, { className: 'secondary danger', reason: authBusy })}</div>` :
    `<form id="agrippa-form" data-submit="agrippa" class="form-panel">
      <h3>Sign in to Agrippa</h3><p class="caption">Only devices in your account are visible. Your model-provider account does not sign you in here.</p>
      <div class="formgrid">
        <label>Username<input id="agrippa-username" data-draft="agrippa-username" autocomplete="username" minlength="3" maxlength="32" required></label>
        <label>Password<input id="agrippa-password" data-secret="agrippa" type="password" autocomplete="current-password" minlength="12" maxlength="128" required></label>
      </div>
      <p class="caption">Password: 12–128 characters. It is cleared from this form on submit or when you leave this page.</p>
      <div class="row-actions"><button class="primary" type="submit" ${authBusy ? `disabled title="${esc(authBusy)}"` : ''}>Sign in</button>${uiButton('Create account', 'submitAgrippa', [true], 'secondary', authBusy ? `disabled title="${esc(authBusy)}"` : '')}</div>
    </form>`;
  const devices = list(account.devices).map(device => `<div class="device-row">
    <div><strong>${esc(device.name || 'Unnamed device')}</strong>${device.id === account.device_id ? ' <span class="badge">This device</span>' : ''}<div class="caption">${esc(device.platform || 'Platform unknown')} · ${device.online === true ? 'Online' : device.online === false ? 'Offline' : 'Status unknown'}</div><details><summary>Device identifier</summary><code>${esc(device.id)}</code></details></div>
    ${device.id === account.device_id ? '' : `<div class="row-actions">${button(device.id === account.selected_device_id ? 'Selected' : 'Select', 'agrippa.select', { device_id: device.id }, { reason: transportReason() })}${button('Test connection', 'agrippa.ping', { device_id: device.id }, { reason: transportReason() || (device.online === true ? '' : 'This device is not online.') })}</div>`}
  </div>`).join('');
  const result = account.last_result;
  // Connectivity results are summarized, never dumped as arbitrary transport JSON.
  const test = result ? `<div class="notice ${result.error ? 'error' : 'neutral'}" role="status"><strong>Connection test</strong><p>${result.pending ? 'Trying a direct path, with encrypted relay fallback.' : result.error ? esc(result.error) : 'A test response was received. This does not enroll any workspace in sync.'}</p></div>` : '';
  return `${login}${account.error ? `<p class="notice error" role="alert">${esc(account.error)}</p>` : ''}
    <div class="row-actions">${button('Retry connection', 'agrippa.restore', {}, { reason: authBusy })}${button('Refresh devices', 'agrippa.devices', {}, { reason: transportReason() })}</div>
    ${account.account?.id ? `<h3>Your devices</h3><p class="caption">Direct connections are preferred; encrypted central relay is the fallback.</p>${devices || `<p class="empty-row">${isOnline() ? 'No device entries in the latest response. Refresh devices to check again.' : 'Device status is unavailable while the account is offline.'}</p>`}` : ''}${test}`;
}
function submitAgrippa(register = false) {
  const form = document.getElementById('agrippa-form');
  if (form?.reportValidity && !form.reportValidity()) return;
  const username = document.getElementById('agrippa-username')?.value.trim();
  const field = document.getElementById('agrippa-password');
  if (!username || !field?.value) return;
  const password = field.value;
  field.value = '';
  send(register ? 'agrippa.register' : 'agrippa.login', { username, password });
}
function extensionPanel() {
  const metadata = isConnectedMode() ? connection.guardian?.extensions || {} : {};
  const status = isConnectedMode() ? metadata.status || 'unknown' : 'local_only';
  const labels = { local_only: 'Sync off · Local only', active: 'Active', passed: 'Scan passed · not yet active', pending: 'Pending activation', pending_apply: 'Pending application', incomplete: 'Incomplete', blocked: 'Blocked', conflict: 'Conflict', not_configured: 'Not configured', enrollment_required: 'Recovery key approval required', scanning: 'Scanning', unknown: 'Status unknown' };
  const isActive = status === 'active' && typeof metadata.revision === 'string' && /^[a-f0-9]{64}$/.test(metadata.revision) && !metadata.pending_revision;
  const label = status === 'active' && !isActive ? 'Activation not confirmed' : labels[status] || status;
  const reason = transportReason() || (!extensionRevision() ? 'Refresh sync to load a valid extension revision first.' : '');
  return `<section class="settings-section"><div class="section-heading"><h2>Extension sync</h2><span class="badge ${isActive ? 'success' : ['blocked', 'conflict', 'incomplete'].includes(status) ? 'warning' : 'neutral'}">${esc(label)}</span></div>
    <p>${!isConnectedMode() ? 'Extension sync is off in Local only. Installed local skills remain available.' : isActive ? 'Native reports this revision as applied and active.' : 'A passed scan or pending revision does not mean the extension is active. No new version is confirmed active until native reports activation.'}</p>
    ${metadata.detail ? `<p class="caption">${esc(metadata.detail)}</p>` : ''}
    ${metadata.pending_revision ? `<p class="notice warning">${status === 'pending_apply' ? 'Pending apply' : 'Pending activation'}: this candidate is not active. Complete screening and application before using this revision.</p>` : ''}
    <dl class="metadata"><dt>Confirmed revision</dt><dd>${isActive ? esc(metadata.revision) : 'No active revision confirmed by this status'}</dd><dt>Pending revision</dt><dd>${esc(metadata.pending_revision || 'None reported')}</dd></dl>
    <div class="row-actions">${button('Rescan extensions', 'guardian.extensions.rescan', {}, { reason })}${button('Refresh sync', 'guardian.refresh', {}, { reason: transportReason() })}</div>
    ${reason ? `<p class="caption">${esc(reason)}</p>` : ''}</section>`;
}
function guardianSyncPanel() {
  const guardian = connection.guardian || {}, account = connection.agrippa || {};
  const sessions = list(guardian.sessions).map(session => {
    const reason = takeoverReason(session);
    return `<article class="resource-row"><div><h3>${esc(session.title || 'Untitled session')}</h3><p class="caption">${esc(session.status || 'Status unknown')} · owner ${esc(session.owner_device || 'unknown')} · last committed revision ${esc(session.revision ?? 'none')}</p><p class="caption">Restore to a new folder from the last committed revision only. Pending edits and live processes do not transfer.</p>${reason ? `<p class="disabled-reason">${esc(reason)}</p>` : ''}</div>${button('Restore to new folder', 'guardian.takeover', { logical_session_id: session.logical_session_id }, { reason })}</article>`;
  }).join('');
  const tickets = list(guardian.issues).map(issue => {
    const reason = repairReason(issue);
    return `<article class="resource-row"><div><h3>${esc(issue.title || 'Sync issue')}</h3><p class="caption">${esc(issue.component || 'Extension')} · ${esc(issue.status || 'Status unknown')}</p><p>${esc(issue.summary || 'Inspect this issue in an isolated repair session before activating the candidate.')}</p>${reason ? `<p class="disabled-reason">${esc(reason)}</p>` : ''}</div>${button('Open isolated repair', 'guardian.repair', { ticket_id: issue.ticket_id }, { reason })}</article>`;
  }).join('');
  const grants = list(account.devices).filter(device => device.id !== account.device_id).map(device => `<div class="resource-row"><span>${esc(device.name || device.id)}</span>${button('Approve recovery keys', 'guardian.enroll', { device_id: device.id }, { reason: transportReason() })}</div>`).join('');
  return `<section class="settings-section"><div class="section-heading"><h2>Cross-device workspaces</h2><span class="badge">${esc(guardian.status || 'Sync status unknown')}</span></div>
    <p>Only conversations you explicitly enroll are synchronized. New devices need recovery key approval from a trusted device.</p>
    <div class="row-actions">${button('Refresh sync', 'guardian.refresh', {}, { reason: transportReason() })}${button('Enable sync notifications', 'guardian.notifications', {}, { reason: transportReason() })}</div>
    <h3>Account sessions</h3>${sessions || '<p class="empty-row">No account session metadata is available. Refresh sync when online; an empty response is not proof that all sessions are synchronized.</p>'}
    <h3>Issue center</h3>${tickets || '<p class="empty-row">No issue entries in the latest response. Extension health is shown separately; missing metadata does not mean a successful scan.</p>'}
    ${grants ? `<h3>Recovery key approval</h3>${grants}` : ''}</section>${extensionPanel()}`;
}

function providers() {
  const accounts = state.providers.filter(provider => provider.kind === 'subscription');
  const endpoints = state.providers.filter(provider => provider.kind !== 'subscription');
  return `<p class="lede">Models are independent of your Agrippa account and connection mode.</p>
    <p class="scope-note">Local and remote model APIs can both be used in Local only. Endpoint requests are made by the native runtime, not by this page.</p>
    <section class="settings-section"><div class="section-heading"><h2>Provider subscriptions</h2></div><p class="caption">Provider-owned sign-in flows. Guardian does not read existing CLI credentials.</p><div class="row-actions">${uiButton('Add Codex subscription', 'showProviderForm', ['codex'], 'primary')}${uiButton('Claude setup-token', 'showProviderForm', ['claude'])}</div>${accounts.map(providerCard).join('') || '<p class="empty-row">No provider subscriptions configured.</p>'}</section>
    <section class="settings-section"><div class="section-heading"><h2>API endpoints</h2>${uiButton('Add endpoint', 'showProviderForm', ['endpoint'], 'primary')}</div><p class="caption">A named URL, API adapter and optional key. Local servers can use a loopback URL.</p>${endpoints.map(providerCard).join('') || '<p class="empty-row">No endpoints configured. Add a local runtime or a remote API.</p>'}</section>
    ${providerFormView()}`;
}
function modelRefreshStatus(provider) { return connection.modelRefresh?.[provider.id] || {}; }
function modelRefreshReason(provider) {
  if (provider.paused) return 'Resume this provider to refresh its models.';
  return modelRefreshStatus(provider).status === 'pending' ? 'Refreshing models for this provider.' : '';
}
function modelRefreshSummary(provider) {
  const result = modelRefreshStatus(provider);
  return result.message ? `<p class="caption${result.status === 'error' ? ' danger' : ''}" role="status">${esc(result.message)}</p>` : '';
}
function providerCard(provider) {
  const authURL = guardianSafeHref(provider.authURL || 'https://auth.openai.com/codex/device');
  const login = provider.adapter === 'openai_codex' && provider.authCode ? `<div class="oauth-code-box"><strong>Enter this code in OpenAI</strong><div class="oauth-code">${esc(provider.authCode)}</div><div class="row-actions">${uiButton('Copy code', 'copyProviderCode', [provider.id])}${authURL ? `<a class="button secondary" href="${esc(authURL)}" target="_blank" rel="noreferrer noopener">Open sign-in page</a>` : '<span class="danger">Sign-in link unavailable</span>'}</div></div>` : '';
  return `<article class="provider-row"><div class="section-heading"><div><h3>${esc(provider.title)} ${provider.paused ? '<span class="badge">Paused</span>' : ''}</h3><p class="caption">${esc(provider.endpoint || provider.adapter || 'Endpoint unavailable')}</p><p class="caption">${list(provider.models).length} discovered models · ${esc(provider.lastRefresh || 'Not refreshed')}</p></div><div class="row-actions">${uiButton('Rename', 'renameProvider', [provider.id])}${button(provider.paused ? 'Resume' : 'Pause', 'provider.pause', { id: provider.id })}${provider.kind === 'subscription' ? button('Connect', 'provider.connect', { id: provider.id }) : ''}${button(modelRefreshStatus(provider).status === 'pending' ? 'Refreshing…' : 'Refresh models', 'provider.refresh', { id: provider.id }, { reason: modelRefreshReason(provider) })}${uiButton('Delete', 'confirmDeleteProvider', [provider.id], 'secondary danger')}</div></div>${modelRefreshSummary(provider)}${login}</article>`;
}
function providerFormView() {
  if (!providerForm) return '';
  if (providerForm === 'codex') return `<section class="form-panel"><h2>ChatGPT or Codex subscription</h2><p>Start a fresh device-code sign-in. Guardian never reads your Codex CLI credentials.</p><div class="row-actions">${uiButton('Continue with OpenAI', 'createCodexProvider', [], 'primary')}${uiButton('Cancel', 'showProviderForm', [null])}</div></section>`;
  if (providerForm === 'claude') return `<section class="form-panel"><h2>Claude subscription setup</h2><p>Complete <code>claude setup-token</code> in your own Terminal, then add the appropriate endpoint and token using the API form. Guardian does not run this command or read existing credentials.</p><div class="row-actions">${uiButton('Copy setup command', 'copySetupCommand')}${uiButton('Add endpoint', 'showProviderForm', ['endpoint'], 'primary')}${uiButton('Close', 'showProviderForm', [null])}</div></section>`;
  return `<form id="provider-form" data-submit="endpoint" class="form-panel"><h2>Add API endpoint</h2><div class="formgrid">
    <label>Provider name<input id="provider-name" data-draft="provider-name" placeholder="Local runtime or API provider" required></label>
    <label>Endpoint URL<input id="provider-endpoint" data-draft="provider-endpoint" type="url" placeholder="http://127.0.0.1:1234/v1" required></label>
    <label>API key<input id="provider-key" data-secret="provider" type="password" autocomplete="off" placeholder="Optional; stored by native Keychain"></label>
    <label>API adapter<select id="provider-adapter" data-draft="provider-adapter"><option value="openai_compatible">OpenAI-compatible</option><option value="anthropic">Anthropic Messages API</option></select></label>
    </div><p class="caption">The key stays only in this form until submitted, then is cleared. Leaving the form clears it too.</p><div class="row-actions"><button type="submit" class="primary">Add endpoint</button>${uiButton('Cancel', 'showProviderForm', [null])}</div></form>`;
}
function showProviderForm(kind) {
  if (kind !== providerForm) clearVisibleSecrets('provider');
  providerForm = kind;
  render();
  document.getElementById('provider-name')?.focus();
}
function createCodexProvider() {
  providerForm = null;
  send('provider.create', { kind: 'subscription', adapter: 'openai_codex', title: 'ChatGPT or Codex Subscription', endpoint: 'https://chatgpt.com/backend-api/codex' });
}
function submitEndpoint() {
  const form = document.getElementById('provider-form');
  if (form?.reportValidity && !form.reportValidity()) return;
  const title = document.getElementById('provider-name')?.value.trim();
  const endpoint = document.getElementById('provider-endpoint')?.value.trim();
  const field = document.getElementById('provider-key');
  const adapter = document.getElementById('provider-adapter')?.value || 'openai_compatible';
  if (!title || !endpoint) return;
  let url;
  try { url = new URL(endpoint); } catch (_) { showActionError({ action: 'provider.create', message: 'Enter a valid HTTP or HTTPS endpoint URL.' }); return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { showActionError({ action: 'provider.create', message: 'Use an HTTP or HTTPS URL without embedded credentials.' }); return; }
  const apiKey = field?.value || '';
  if (field) field.value = '';
  if (send('provider.create', { kind: 'api', adapter, title, endpoint, apiKey })) {
    providerForm = null;
    discardDrafts('provider-');
    render();
  }
}
async function copyText(text) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('unavailable');
    await navigator.clipboard.writeText(text);
    actionNotice = { tone: 'success', text: 'Copied to clipboard' };
  } catch (_) { actionNotice = { tone: 'warning', text: 'Clipboard unavailable. Select and copy the displayed text manually.' }; }
  render();
}
function copyProviderCode(id) { const provider = state.providers.find(item => item.id === id); if (provider?.authCode) copyText(provider.authCode); }
function copySetupCommand() { copyText('claude setup-token'); }

function modelLabel(key) {
  const [id, ...parts] = String(key).split('/');
  const provider = state.providers.find(item => item.id === id);
  return `${provider?.title || id} / ${parts.join('/')}`;
}
function modelCatalog() { return state.providers.flatMap(provider => list(provider.models).map(model => ({ key: `${provider.id}/${model}`, label: `${provider.title || provider.id} / ${model}`, provider }))); }
function routeRows(routes, reviewer = false) {
  const prefix = reviewer ? 'approvalReviewer' : 'model';
  return routes.map((key, index) => `<div class="model-row" ${reviewer ? '' : `draggable="true" data-drag-kind="hierarchy" data-hierarchy-index="${index}"`}>
    <span class="rank">${index + 1}</span><span class="model-name">${esc(modelLabel(key))}</span><div class="row-actions">${button('↑', `${prefix}.reorder`, { from: index, to: index - 1 }, { label: 'Move model up', reason: index === 0 ? 'Already first' : '' })}${button('↓', `${prefix}.reorder`, { from: index, to: index + 1 }, { label: 'Move model down', reason: index === routes.length - 1 ? 'Already last' : '' })}${button('Remove', `${prefix}.disable`, { model: key }, { className: 'secondary' })}</div></div>`).join('');
}
function models() {
  const catalog = modelCatalog(), reviewers = list(state.preferences.approvalReviewerHierarchy);
  const available = catalog.filter(model => !reviewers.includes(model.key));
  const eligible = state.providers.filter(provider => !provider.paused);
  const refreshing = eligible.some(provider => modelRefreshStatus(provider).status === 'pending');
  const refreshReason = refreshing ? 'Wait for the current model refresh to finish.' : (!eligible.length ? 'Add or resume a provider to refresh its models.' : '');
  const refreshResults = state.providers.map(provider => {
    const result = modelRefreshStatus(provider);
    return result.message ? `<p class="caption${result.status === 'error' ? ' danger' : ''}">${esc(provider.title || provider.id)}: ${esc(result.message)}</p>` : '';
  }).join('');
  return `<p class="lede">Execution and command review use separate priority lists.</p>
    <div class="split"><section class="pane"><div class="pane-head"><h2>Execution models</h2><p class="caption">First available model wins. Drag to reorder, or use the arrow controls.</p></div>${routeRows(state.modelHierarchy) || '<p class="empty-row">No execution route selected. Add a discovered model.</p>'}<div class="model-drop-tail" data-drop-tail="true">Drop a model here</div></section>
    <section class="pane"><div class="pane-head"><div class="section-heading"><h2>Discovered models</h2>${button(refreshing ? 'Refreshing…' : 'Refresh models', 'models.refresh', {}, { reason: refreshReason })}</div><p class="caption">Refresh configured providers to query their catalogs.</p><div role="status" aria-live="polite">${refreshResults}</div></div>${catalog.map(model => `<div class="model-row" draggable="true" data-drag-kind="catalog" data-model="${esc(model.key)}"><span class="model-name">${esc(model.label)}${model.provider.paused ? ' <span class="badge">Provider paused</span>' : ''}</span>${state.modelHierarchy.includes(model.key) ? '<span class="badge">In route</span>' : button('Add', 'model.enable', { model: model.key })}</div>`).join('') || '<p class="empty-row">No models discovered yet.</p>'}</section></div>
    <section class="settings-section"><div class="section-heading"><h2>Smart Approval</h2>${button(state.preferences.autoMode ? 'Turn off' : 'Turn on', 'preference.update', { autoMode: !state.preferences.autoMode })}</div><p>${state.preferences.autoMode ? reviewers.length ? 'Automatic review is enabled. Unavailable reviewers fall through in this order; if review cannot complete, Guardian asks you.' : 'Automatic review is waiting for a reviewer route. Commands still require your decision.' : 'Automatic review is off. Commands requiring approval show Approve and Reject controls.'}</p>
    <h3>Approval reviewer hierarchy</h3><p class="caption">Separate from execution-model priority. A BLOCK stops the command; a missing or unavailable reviewer never means approval.</p>${routeRows(reviewers, true) || '<p class="empty-row">No reviewer route selected.</p>'}
    <label>Add a reviewer model<select id="reviewer-model" data-change="reviewer"><option value="">Choose a discovered model…</option>${available.map(model => `<option value="${esc(model.key)}">${esc(model.label)}</option>`).join('')}</select></label></section>`;
}
function agentSettings() {
  const capabilities = state.capabilities || {};
  const controls = [
    ['files', 'Files', 'Inspect ordinary local files. Private key and credential stores remain blocked.'],
    ['terminal', 'Terminal', 'Commands requiring approval are reviewed or shown for your decision.'],
    ['memory', 'Memory', 'Retain durable preferences and facts between conversations.'],
    ['skills', 'Skills', 'Use reusable, human-readable workflows.'],
  ].map(([name, title, description]) => `<div class="pref"><div><strong>${title}</strong><p class="caption">${description}</p></div>${button(capabilities[name] !== false ? 'Enabled' : 'Disabled', 'capability.toggle', { name })}</div>`).join('');
  const memories = list(state.memories).map(memory => `<div class="resource-row"><p>${esc(memory.text)}</p><div class="row-actions">${uiButton('Edit', 'editMemory', [memory.id])}${button('Forget', 'memory.delete', { id: memory.id }, { className: 'secondary danger' })}</div></div>`).join('');
  const skills = list(state.skills).map(skill => `<article class="resource-row stack"><div class="section-heading"><div><h3>${esc(skill.name)} <span class="badge">${skill.enabled ? 'Enabled' : 'Disabled'}</span></h3><p class="caption">Used ${esc(skill.usageCount || 0)} times</p></div><div class="row-actions">${button(skill.enabled ? 'Turn off' : 'Turn on', 'skill.toggle', { id: skill.id })}${uiButton('Edit', 'editSkill', [skill.id])}${button('Delete', 'skill.delete', { id: skill.id }, { className: 'secondary danger' })}</div></div><pre class="skill-content">${esc(skill.content)}</pre></article>`).join('');
  const activity = list(state.activities).slice(0, 12).map(item => `<div class="resource-row"><div><strong>${esc(item.tool)}</strong><p class="caption">${esc(item.summary)}</p></div><span class="badge">${esc(item.state || 'Unknown')}</span></div>`).join('');
  return `<p class="lede">Control the desktop agent, its saved context and synchronized extensions.</p>
    <section class="settings-section"><h2>Capabilities</h2><div class="prefs">${controls}</div><div class="pref"><div><strong>Smart Approval</strong><p class="caption">Configured reviewers may approve commands. If review is unavailable, you decide.</p></div>${button(state.preferences.autoMode ? 'Enabled' : 'Disabled', 'preference.update', { autoMode: !state.preferences.autoMode })}</div>${uiButton('Configure reviewer routes', 'openView', ['settings', 'models'])}</section>
    <section class="settings-section"><div class="section-heading"><h2>Persistent memory</h2>${uiButton('Add memory', 'addMemory')}</div>${memories || '<p class="empty-row">No saved memories yet.</p>'}</section>
    <section class="settings-section"><div class="section-heading"><h2>Reusable skills</h2>${uiButton('Create skill', 'addSkill')}</div>${skills || '<p class="empty-row">No reusable skills yet.</p>'}</section>
    ${extensionPanel()}<section class="settings-section"><h2>Recent agent activity</h2><p class="caption">Showing the latest 12 activities. Native retains up to 120 locally.</p>${activity || '<p class="empty-row">No agent activity yet.</p>'}</section>`;
}
function appearance() {
  const preferences = state.preferences;
  const option = (value, label, current) => `<option value="${value}" ${value === current ? 'selected' : ''}>${label}</option>`;
  return `<p class="lede">Solid surfaces, clear controls and your preferred reading density.</p><div class="prefs">
    <label class="pref"><span><strong>Theme</strong><span class="caption">System follows your Mac’s light or dark appearance.</span></span><select id="appearance" data-preference="appearance">${[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([value, label]) => option(value, label, preferences.appearance || 'system')).join('')}</select></label>
    <label class="pref"><span><strong>Sidebar density</strong><span class="caption">Adjust conversation row spacing.</span></span><select id="density" data-preference="density">${[['comfortable', 'Comfortable'], ['compact', 'Compact']].map(([value, label]) => option(value, label, preferences.density || 'comfortable')).join('')}</select></label>
    <label class="pref"><span><strong>Reduced motion</strong><span class="caption">System reduced-motion preferences are always respected.</span></span><input id="reduced-motion" type="checkbox" data-preference="reducedMotion" ${preferences.reducedMotion ? 'checked' : ''}></label>
    <label class="pref"><span><strong>Notifications</strong><span class="caption">Task completion, failure and fallback notifications.</span></span><input id="notifications" type="checkbox" data-preference="notifications" ${preferences.notifications !== false ? 'checked' : ''}></label>
    <label class="pref"><span><strong>Language preference</strong><span class="caption">Saved preference. This desktop interface currently uses English.</span></span><select id="language" data-preference="language">${['System', 'English', 'Chinese'].map(value => option(value, value, preferences.language || 'System')).join('')}</select></label>
    </div><section class="settings-section"><h2>Application</h2>${button('Quit Guardian', 'app.quit', {}, { className: 'secondary danger' })}</section>`;
}
function applyAppearance() {
  const preferences = state.preferences || {};
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = preferences.appearance === 'dark' || ((!preferences.appearance || preferences.appearance === 'system') && systemDark) ? 'dark' : 'light';
  document.documentElement.dataset.density = preferences.density || 'comfortable';
  document.documentElement.dataset.reducedMotion = String(!!preferences.reducedMotion || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}
