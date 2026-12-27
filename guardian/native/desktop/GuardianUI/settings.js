'use strict';

let providerForm = null;
let modelSearch = '';
function settings() {
  const settingsSections = [
    ['connection', tr("Connection")], ['providers', tr("Model providers")], ['models', tr("Model routing")],
    ['heartbeat', localText('Heartbeat','主动巡检')], ['agent', tr("Agent & extensions")], ['appearance', tr("Appearance")],
  ];
  const section = settingsSections.find(([id]) => id === settingTab) || settingsSections[0];
  const pages = { heartbeat: heartbeatSettings, connection: connectionSettings, providers, models, agent: agentSettings, appearance };
  return `<main class="workspace settings-workspace">
    <header class="workspace-header">${sidebarToggle()}<strong>${tr("Settings")}</strong>${uiButton(tr("Back to conversation"), 'openView', ['chat'], 'secondary')}</header>
    <div class="settings-layout">
      <nav class="settings-nav" data-scroll-key="settings-nav" aria-label="${tr("Settings sections")}">${settingsSections.map(([id, label]) => uiButton(esc(label), 'openView', ['settings', id], settingTab === id ? 'settings-link selected' : 'settings-link', `aria-current="${settingTab === id ? 'page' : 'false'}"`)).join('')}</nav>
      <section class="settings-page" data-scroll-key="settings-${esc(settingTab)}" aria-labelledby="settings-title">
        <h1 id="settings-title">${esc(section[1])}</h1>${credentialVaultNotice()}${pages[section[0]]()}
      </section>
    </div>
  </main>`;
}
function credentialMigrationCopy() {
  return !window.agrippaDesktop && credentialVaultStatus() ? `<p class="caption">${tr("After switching to encrypted credential storage, previously saved model-provider and Agrippa credentials need a one-time re-sign-in. Connect subscriptions or update API keys on the same providers to keep their discovered models, execution routes and approval reviewer routes. Sign in to Agrippa again in Connected mode.")}</p>` : '';
}
function credentialVaultNotice() {
  const status = credentialVaultStatus();
  if (connection.credentialVault?.transient) return `<p class="notice warning" role="status">${tr("No system keyring is available. Sign-in and API keys last only until you quit Agrippa.")}</p>`;
  if (!status || status === 'ready') return '';
  const pending = credentialVaultInFlight;
  const labels = { uninitialized: tr("Set up encrypted credential storage"), authorization_required: tr("Credential storage authorization required"), error: tr("Credential storage unavailable") };
  return `<section class="notice ${status === 'error' ? 'error' : 'warning'}" aria-label="${tr("Encrypted credential storage")}">
    <h2>${labels[status]}</h2><p>${window.agrippaDesktop ? tr("Unlock your system keyring to save credentials. You can still use a local model without a key.") : tr("Authorize encrypted credential storage before signing in or saving keys. macOS may ask once during setup; typical future credential reads are silent in the background. macOS may request authorization again if access changes.")}</p>
    <p class="caption">${tr("No password or unlock step is required on each normal launch. Local work and keyless endpoints remain available.")}</p>
    <div role="status" aria-live="polite">${connection.credentialVault.message ? `<p>${esc(tr(connection.credentialVault.message))}</p>` : ''}${pending ? `<p>${tr("Complete or cancel the system authorization request.")}</p>` : ''}</div>
    ${uiButton(pending ? tr("Authorizing…") : status === 'error' ? tr("Retry authorization") : tr("Authorize credential storage"), 'authorizeCredentialVault', [], 'primary', pending ? 'disabled' : '')}${credentialMigrationCopy()}
  </section>`;
}
function connectionRecovery() {
  const operations = list(state.conversationIntents).filter(operationUnresolved);
  if (!operations.length) return '';
  const rows = operations.map(item => {
    const session = state.sessions.find(row => row.id === item.conversationID) ||
      state.sessions.find(row => row.id === item.parentID);
    const uncertain = !['pending', 'running'].includes(item.status);
    const label = uncertain ? localText('Confirmation needed', '待确认') : localText('In progress', '进行中');
    const open = session ? button(localText('Open conversation', '打开对话'), 'session.select', {id:session.id}) : '';
    const branch = item.kind === 'hatch' && ['unknown','not_found'].includes(item.status) && !item.revisionRequest?.restore;
    const draft = branch && item.revisionRequest?.mode === 'edit' ? originalText(item.revisionRequest) : '';
    const preview = draft ? `<details><summary>${localText('View edited text', '查看编辑内容')}</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(draft)}</pre></details>` : '';
    const explain = branch ? `<p>${localText('Check for the branch. If it was never created, the pending request will be closed. No message will be sent.', '检查分支是否已创建。若未创建，将结束这次请求，不会发送消息。')}</p>` : '';
    const check = button(tr('Check status'), 'conversation.reconcile', {operationID:item.id});
    const cancel = item.kind === 'submit' ? button(tr('Cancel this turn'), 'conversation.cancel',
      {sessionID:item.conversationID, operationID:item.id}) : '';
    const restart = item.kind === 'submit' && uncertain ? uiButton(localText('Restart runtime…', '重启运行时…'),
      'confirmRuntimeRestart', [item.id], 'secondary') : '';
    return `<li><strong>${esc(session?.title || localText('Saved conversation', '已保存的对话'))}</strong> · ${label}${explain}${preview}<div class="row-actions">${open}${check}${cancel}${restart}</div></li>`;
  }).join('');
  return `<section class="notice warning connection-recovery" aria-label="${localText('Saved operations', '已保存的操作')}"><p>${localText(
    'You can switch modes. Running tasks continue in this profile. Confirmation needed does not mean work is still running. Check their status; cancel a turn or restart a stalled runtime if necessary. Restarting the app alone does not clear an uncertain operation.',
    '可以切换模式。运行中的任务会在原模式下继续。“待确认”不代表任务仍在运行。请检查状态，必要时取消本轮或重启卡住的运行时。仅重启应用不会清除状态不明的操作。')}</p><ul>${rows}</ul></section>`;
}
function connectionSettings() {
  const status = connectionStatus(), busy = modeBusyReason();
  const pending = modeRequest || (connection.transition?.pending && !connection.transition?.canReturnLocal ? 'change' : null);
  const choices = [
    ['localOnly', tr("Local only"), tr("Work on this device. Agrippa device networking and cross-device sync stay off.")],
    ['connected', tr("Connected"), tr("Use your account device network. Choose which workspaces to sync.")],
  ].map(([mode, title, detail]) => `<button type="button" class="mode-choice ${connection.mode === mode ? 'selected' : ''}" aria-pressed="${connection.mode === mode}" aria-describedby="mode-description" data-mode="${mode}" ${callAttrs('requestMode', [mode])} title="${esc(busy || detail)}" ${busy ? 'disabled' : ''}><span class="mode-title">${title}</span></button>`).join('');
  return `<p class="lede">${tr("Work here. Continue on your other devices when you choose.")}</p>
    <div class="mode-choices" role="group" aria-label="${tr("Connection mode")}">${choices}</div>
    <p id="mode-description" class="mode-description">${isConnectedMode() ? tr("Use your account device network. Choose which workspaces to sync.") : tr("Work on this device. Agrippa device networking and cross-device sync stay off.")}</p>
    ${pending ? `<div class="notice pending" role="status">${tr("Switch requested")}${pending === 'change' ? '' : `: ${pending === 'connected' ? tr("Connected") : tr("Local only")}`}${tr(". Waiting for native confirmation; the selected mode has not changed yet.")}</div>` : ''}
    ${busy && !pending ? `<p class="notice warning" role="status"><strong>${tr("Mode change unavailable:")}</strong><br>${esc(busy)}</p>` : ''}
    ${!pending ? connectionRecovery() : ''}
    <p class="scope-note"><strong>${tr("Local only is not a network ban.")}</strong> ${tr("Separately configured remote model APIs remain available in either mode. Agrippa sign-in is independent of model-provider authentication.")}</p>
    <p class="caption">${localText('Switching keeps your chats, running tasks and pending requests in their original profile. Switch back to see replies or answer a request.', '切换模式后，对话和待处理的请求会保留在原模式下，运行中的任务会继续。切换回来即可查看回复或处理请求。')}</p>
    ${credentialVaultStatus() === 'ready' ? credentialMigrationCopy() : ''}
    ${isConnectedMode() && connection.agrippa?.account?.id && !centralUpgradeReason() ? syncModePanel() : ''}
    <section class="settings-section connection-status"><div class="section-heading"><h2>${tr("Device network")}</h2><span class="badge ${status.tone}">${status.label}</span></div><p>${status.detail}</p>
    ${isConnectedMode() ? agrippaPanel() : `<div class="empty-row">${tr("Saved sign-in is not used in Local only. Devices, recovery and extension sync remain unavailable until you choose Connected.")}</div>`}</section>
    ${isConnectedMode() ? guardianSyncPanel() : ''}`;
}
function syncMode() {
  const mode = connection.guardian?.policy?.mode;
  return isConnectedMode() && (mode === 'all' || mode === 'selective') ? mode : 'off';
}
function syncPeers() {
  const account = connection.agrippa || {}, eligible = connection.guardian?.eligible_devices;
  return list(account.devices).filter(device => device.id && device.id !== account.device_id &&
    (!Array.isArray(eligible) || eligible.includes(device.id)));
}
function syncDeviceName(id) {
  const device = list(connection.agrippa?.devices).find(item => item.id === id);
  return device?.name || id;
}
function syncSelectionReason() {
  return transportReason() || centralUpgradeReason() ||
    (['guardian.policy','guardian.targets'].includes(pendingOperation?.action) ? tr("Waiting for native confirmation.") : '');
}
function syncDeviceChoices(session) {
  const selected = list(session ? session.syncDevices : connection.guardian?.policy?.devices);
  const reason = syncSelectionReason();
  return syncPeers().map(device => `<label class="sync-source sync-peer">
    <input type="checkbox" data-change="workspace-device" ${session ? `data-session-id="${esc(session.id)}"` : ''} value="${esc(device.id)}" ${selected.includes(device.id) ? 'checked' : ''} ${reason ? `disabled title="${esc(reason)}"` : ''}>
    <span>${esc(device.name || device.id)}${device.platform ? `<small>${esc(device.platform)}</small>` : ''}</span>
    <span>${device.online === true ? tr("Online") : device.online === false ? tr("Offline") : tr("Status unknown")}</span>
  </label>`).join('') || `<p class="caption">${localText('Sign in to Agrippa on another computer to add a sync device.', '在另一台电脑上登录 Agrippa 即可添加同步设备。')}</p>`;
}
function toggleSyncDevice(node) {
  const sessionID = node.dataset.sessionId;
  const session = sessionID ? active() : null;
  if (node.disabled || syncSelectionReason() || (sessionID ? session?.id !== sessionID || syncMode() !== 'selective' : syncMode() !== 'all')) return;
  const eligible = new Set(syncPeers().map(device => device.id));
  if (!eligible.has(node.value)) return;
  const selected = new Set(list(session ? session.syncDevices : connection.guardian?.policy?.devices).filter(id => eligible.has(id)));
  if (node.checked) selected.add(node.value);
  else selected.delete(node.value);
  if (session) send('guardian.targets', {sessionID,devices:[...selected],scope:'conversation'});
  else send('guardian.policy', {mode:'all',devices:[...selected]});
}
function syncTimingNote() {
  return `<p class="caption">${localText('Device changes apply to this turn. Before closing, check for “Synced” and an online device.', '设备选择对本轮生效。关机前请确认状态为「已同步」，且有一台所选设备在线。')}</p>`;
}
function syncModePanel() {
  const current = syncMode(), reason = syncSelectionReason();
  const choices = [
    ['off',localText('Off','关')],
    ['all',localText('Full sync','全同步')],
    ['selective',localText('Selective sync','选择性同步')],
  ].map(([mode,title]) => button(`<span class="mode-title">${title}</span>`,'guardian.policy',{mode,devices:[]},{
    className:'mode-choice' + (mode === current ? ' selected' : ''), pressed:mode === current,
    reason:reason || (mode === current ? tr("Selected") : '')
  })).join('');
  const hint = current === 'off' ? localText('This computer won’t send chats. It can still receive chats shared by another device on your account.', '本机不再发送对话，仍可接收同一账户下其他设备分享的对话。') :
    current === 'all' ? localText('Choose the devices that receive all your work chats.', '勾选要同步所有工作对话的设备。') :
    localText('Choose devices in each chat’s sync menu. You can save the selection for the entire folder.', '在对话顶部的同步菜单里勾选设备，也可以保存为整个文件夹的默认设置。');
  const title = localText('Sync mode','同步模式');
  return `<section class="settings-section"><h2>${title}</h2>
    <div class="mode-choices sync-modes" role="group" aria-label="${title}">${choices}</div>
    <p>${hint}</p>
    ${current === 'all' ? syncDeviceChoices() : ''}
    ${current === 'off' ? '' : `<p class="caption">${localText('Work starts here. Selected devices keep a copy of the workspace and chat. If this computer disconnects, one of them continues the work.', '任务从本机开始。勾选的设备会同步工作区和对话，本机断连时由其中一台接着做。')}</p>`}
    ${current !== 'off' && Object.values(state.runtimeStatuses || {}).some(item => item?.active) ? syncTimingNote() : ''}
    ${transportReason() ? `<p class="disabled-reason">${esc(transportReason())}</p>` : ''}</section>`;
}
function companionSettings() {
  if (!connection.agrippa?.account?.id) return '';
  const enabled = connection.companionEnabled !== false;
  const status = !enabled ? tr("Chat sharing is off for this desktop.") :
    centralUpgradeReason() ? tr("Sharing will resume when Central is updated.") :
    connection.companionActive ? tr("Your other devices can read conversations and send messages using this account.") :
    tr("Sharing is on. Chat will be available when this desktop is connected.");
  const agent = connection.agentSharing === true;
  const remote = enabled ? `<div class="companion-chat"><div><h3>${localText('Remote agent access','远程智能体权限')}</h3>
    <p class="caption">${localText('Web and mobile clients signed in to your account can run tasks with this computer’s tools, answer questions and approve commands, including for existing tasks. Only enable this if you trust every signed-in device.', '登录同一账户的网页和移动设备可以使用本机工具运行任务、回答问题和批准命令，包括已开始的任务。请仅在信任所有登录设备时开启。')}</p></div>
    ${button(agent ? localText('Disable remote agent','关闭远程智能体') : localText('Enable remote agent','开启远程智能体'),'companion.setAgent',{enabled:!agent},{reason:transportReason(false)})}</div>` : '';
  return `<div class="companion-chat"><div><h3>${tr("Encrypted chat on your other devices")}</h3><p class="caption">${status}</p></div>
    ${button(enabled ? tr("Turn off chat sharing") : tr("Turn on chat sharing"), 'companion.setEnabled', { enabled: !enabled }, { reason: transportReason(false) })}</div>${remote}${enabled ? heartbeatGrants() : ''}`;
}
// Confirmation holds IDs only. The password stays in the live input until
// submit and is cleared before crossing the native action boundary.
let modelSyncDialog = null;
const modelSyncBusy = () => ['checking','sending'].includes(connection.modelSync?.status);
function modelSyncCandidate(p) {
  return !p.authCode && (p.adapter !== 'openai_codex' || p.hasCredential === true);
}
function modelSyncReason(device) {
  return transportReason() || centralUpgradeReason() || credentialVaultReason() ||
    (!device?.online ? tr("This device is not online.") :
      modelSyncBusy() ? localText('Wait for the current transfer to finish.','请等待本次同步完成。') :
      !state.providers.some(modelSyncCandidate) ? localText('Add a provider or finish signing in first.','请先添加服务商或完成模型登录。') : '');
}
function modelSyncFailure(code) {
  const messages = {
    model_password: ['Incorrect Agrippa password. Try again.', 'Agrippa 密码不正确，请重新输入。'],
    model_rate: ['Too many attempts. Wait a minute and try again.', '尝试次数过多，请稍等一分钟再试。'],
    model_upgrade: ['Update Agrippa on both computers and the account service, then reconnect.', '请更新两台电脑的 Agrippa 和账号服务，再重新连接。'],
    model_offline: ['Check that both computers are online and signed in to the same account.', '请确保两台电脑都在线并登录了同一账号。'],
    model_identity: ['The device key changed. Verify the device before trying again.', '目标设备的密钥已变更，请先核实设备身份。'],
    model_vault: ['Unlock credential storage on this computer and try again.', '请先解锁本机的凭据库，再重试。'],
    model_target_vault: ['Unlock the keyring on the other computer, restart Agrippa there and retry.', '请在目标电脑解锁系统密钥库，重启 Agrippa 后重试。'],
    model_busy: ['Another transfer is in progress. Try again shortly.', '另一项同步正在进行中，请稍后重试。'],
    model_unauthorized: ['The authorization is no longer valid. Verify your password again.', '本次授权已失效，请重新验证密码。'],
    model_timeout: ['No receipt yet. Check the other computer before retrying.', '尚未收到保存确认。请先检查目标电脑，再决定是否重试。'],
    model_endpoint: ['Use HTTPS for remote providers. Remove URL credentials, query strings and fragments.', '远程接口需使用 HTTPS，地址中不能包含登录信息、查询参数或片段。'],
    model_changed: ['Your providers changed. Close this window and select them again.', '服务商信息已变化，请关闭窗口后重新选择。'],
    model_invalid: ['Check the selected endpoints and provider sign-ins.', '请检查所选服务商的接口地址和登录状态。'],
    model_large: ['The selection is too large. Sync fewer providers at a time.', '所选内容过大，请分批同步服务商。'],
    model_failed: ['Could not save on the other computer. Check its local storage.', '目标电脑未能保存，请检查它的本地存储。']
  };
  return localText(...(Object.hasOwn(messages,code) ? messages[code] :
    ['Could not confirm delivery. Check both connections before retrying.', '未能确认送达，请检查两台电脑的连接后重试。']));
}
function modelSyncButton(device) {
  const reason = modelSyncReason(device);
  const active = connection.modelSync?.deviceID === device.id && modelSyncBusy();
  const label = active ? localText('Syncing…','同步中…') : localText('Sync models','同步模型');
  const name = device.name || tr('Unnamed device');
  return uiButton(label,'openModelSync',[device.id],'secondary',`aria-label="${esc(label+' · '+name)}" ${reason ? 'disabled title="'+esc(reason)+'"' : ''}`);
}
function modelSyncResult(device) {
  const sent = connection.modelSync, received = connection.modelsReceived;
  const result = sent?.deviceID === device.id ? sent : received?.deviceID === device.id ? received : null;
  if (!result) return '';
  const {status, added, skipped} = result;
  let text;
  if (status === 'error') text = modelSyncFailure(result.code);
  else if (status === 'checking') text = localText('Verifying password…','正在验证密码…');
  else if (status === 'sending') text = localText('Waiting for this computer to save the models…','正在等待目标电脑保存模型…');
  else if (Number.isInteger(added) && Number.isInteger(skipped)) {
    const note = result === received ? localText('Received','已接收') : localText('Synced','已同步');
    text = added ? localText(`${note} · ${added} added, ${skipped} already present`,`${note} · 新增 ${added} 个服务商，已有 ${skipped} 个`)
      : localText('Already up to date. No changes made.','已是最新，没有重复添加。');
  }
  return text ? `<p role="${status==='error'?'alert':'status'}" class="sync-result ${status==='error'?'failed':Number.isInteger(added)?'saved':''}">${esc(text)}</p>` : '';
}
function openModelSync(id) {
  const network=connection.agrippa;
  const peer=list(network?.devices).find(d=>d.id===id && d.id!==network.device_id);
  if (!peer || !network.account?.id || modelSyncReason(peer)) return;
  rememberFocus();
  modelSyncDialog={to:id, account:network.account.id, from:network.device_id,
    selected:new Set(state.providers.filter(modelSyncCandidate).map(p=>p.id))};
  render();
  document.getElementById('model-sync-password')?.focus();
}
function clearModelSync() {
  clearVisibleSecrets('model-sync');
  modelSyncDialog=null;
}
function modelSyncPeer() {
  const d=modelSyncDialog, network=connection.agrippa;
  if (!d || !isConnectedMode() || network?.account?.id!==d.account || network?.device_id!==d.from) return null;
  return list(network.devices).find(p=>p.id===d.to && p.id!==d.from);
}
function reconcileModelSync() {
  const d=modelSyncDialog;
  if (!d) return;
  if (modelSyncPeer()?.online !== true || !isOnline()) { clearModelSync(); return; }
  const result=connection.modelSync;
  if (d.request && result?.operationID===d.request) {
    if (result.status==='error') {
      d.error=modelSyncFailure(result.code);
      d.request=null;
      queueMicrotask(()=>document.getElementById('model-sync-password')?.focus());
    } else if (['sending','saved'].includes(result.status)) {
      clearModelSync();
      queueMicrotask(restoreFocus);
    }
  }
}
function modelSyncMarkup() {
  const d=modelSyncDialog, peer=modelSyncPeer();
  if (!peer) return '';
  const reason=d.request ? '' : modelSyncReason(peer);
  const rows=state.providers.map((p,index)=>{
    const ready=modelSyncCandidate(p);
    const type=!ready ? localText('Finish signing in','待登录') :
      p.adapter==='openai_codex' ? 'OAuth' : p.hasCredential ? localText('API key','API 密钥') : localText('Endpoint','接口');
    let host='';
    try { host=new URL(p.endpoint).host; } catch {}
    return `<label class="sync-source"><input type="checkbox" id="sync-source-${index}" data-change="sync-provider" value="${esc(p.id)}" ${d.selected.has(p.id) && ready ? 'checked' : ''} ${!ready || d.request ? 'disabled' : ''}>
      <span>${esc(p.title)}<small>${esc(host)}</small></span><span>${esc(type)}</span></label>`;
  }).join('');
  const count=state.providers.filter(p=>modelSyncCandidate(p) && d.selected.has(p.id)).length;
  const invalid=count!==d.selected.size || !count;
  const name=peer.name || tr('Unnamed device');
  const target=`<p class="sync-destination"><span class="caption">${esc(peer.platform || tr("Platform unknown"))} · ${tr("Device identifier")} ${esc(peer.id.slice(-8))}</span></p>`;
  const summary=localText('Copy endpoints, model lists and credentials. The other computer keeps its existing providers and default model.',
    '将接口、模型列表和登录凭据复制到目标电脑，保留原有配置和默认模型。');
  const error=reason || d.error;
  const field=d.request ? `<p role="status">${localText('Verifying password…','正在验证密码…')}</p>` :
    `<label>${localText('Agrippa account password','Agrippa 账号密码')}<input id="model-sync-password" data-secret="model-sync" type="password" autocomplete="current-password" maxlength="128" required ${error?'aria-describedby="sync-error"':''}></label>`;
  const form=`<form id="model-sync-form" data-submit="sync-models">
    <div>${target}<p class="caption">${summary}</p></div>
    <div class="sync-provider-list" data-scroll-key="sync-providers-${esc(peer.id)}">${rows}</div>
    ${field}${error?`<p class="sync-result failed" role="alert" id="sync-error">${esc(error)}</p>`:''}
    <p class="caption sync-disclosure">${localText('Only sync to a trusted computer. Removing it later won’t erase copied credentials.', '仅同步到你信任的电脑。之后移除设备也不会清除已复制的凭据。')}</p>
    </form>`;
  const actions=uiButton(d.request?tr('Close'):tr('Cancel'),'closeDialog')+
    `<button type="submit" form="model-sync-form" class="primary" ${reason || d.request || invalid ? 'disabled':''}>${localText('Sync models','同步模型')} (${count})</button>`;
  return dialogMarkup(localText('Sync models to '+name,'同步模型到 '+name),form,actions);
}
function submitModelSync() {
  const d=modelSyncDialog, peer=modelSyncPeer(), field=document.getElementById('model-sync-password');
  if (!peer || d.request || !field?.value || !d.selected.size || modelSyncReason(peer)) return;
  const ids=state.providers.filter(p=>modelSyncCandidate(p) && d.selected.has(p.id)).map(p=>p.id);
  if (ids.length!==d.selected.size) {d.error=modelSyncFailure('model_changed'); render();return;}
  const password=field.value;
  field.value='';
  d.request=operationID();
  d.error='';
  if (!send('agrippa.syncModels',{device_id:d.to,account_id:d.account,provider_ids:ids,password,operation_id:d.request})) {
    d.request=null;
    render();
  }
}

function agrippaPanel() {
  const account = connection.agrippa || {}, status = connectionStatus();
  const authBusy = workBusyReason() || (pendingOperation?.action.startsWith('agrippa.') ? tr("Waiting for native confirmation.") : '') || (account.status === 'connecting' ? tr("Wait for the connection attempt to finish.") : '');
  const loginBusy = credentialVaultReason() || authBusy;
  const login = account.account?.id ? `<div class="account-line"><div><strong>${esc(account.account.username || tr("Signed-in account"))}</strong><div class="caption">${esc(account.server || 'Agrippa')} · ${esc(status.label)}</div></div><div class="row-actions"><a class="account-link" href="https://agrippa.wh1spered.com/#account">${tr("Manage account")} ↗</a>${button(tr("Sign out"), 'agrippa.logout', {}, { className: 'secondary danger', reason: authBusy })}</div></div>` :
    `<form id="agrippa-form" data-submit="agrippa" class="form-panel">
      <h3>${tr("Sign in to Agrippa")}</h3><p class="caption">${tr("By default, other devices signed in to this account can read unarchived chats and send messages. You can turn off chat sharing here.")}</p>
      <div class="formgrid">
        <label>${tr("Username")}<input id="agrippa-username" data-draft="agrippa-username" autocomplete="username" minlength="3" maxlength="32" required></label>
        <label>${tr("Password")}<input id="agrippa-password" data-secret="agrippa" type="password" autocomplete="current-password" maxlength="128" required></label>
      </div>
      <p class="caption">${tr("Use your Agrippa password. New accounts are created on the website.")}</p>
      <div class="row-actions"><button class="primary" type="submit" ${loginBusy ? `disabled title="${esc(loginBusy)}"` : ''}>${tr("Sign in")}</button><a class="account-link" href="https://agrippa.wh1spered.com/#register">${tr("Register on the website")} ↗</a></div>
    </form>`;
  const devices = list(account.devices).map(device => `<div class="device-row">
    <div><strong>${esc(device.name || tr("Unnamed device"))}</strong>${device.id === account.device_id ? ` <span class="badge">${tr("This device")}</span>` : ''}<div class="caption">${esc(device.platform || tr("Platform unknown"))} · ${device.online === true ? tr("Online") : device.online === false ? tr("Offline") : tr("Status unknown")}</div><details><summary>${tr("Device identifier")}</summary><code>${esc(device.id)}</code></details>${modelSyncResult(device)}</div>
    ${device.id === account.device_id ? '' : `<div class="row-actions">${button(tr("Test connection"), 'agrippa.ping', { device_id: device.id }, { reason: transportReason() || (device.online === true ? '' : tr("This device is not online.")) })}${modelSyncButton(device)}</div>`}
  </div>`).join('');
  const result = account.last_result;
  // Connectivity results are summarized, never dumped as arbitrary transport JSON.
  const test = result ? `<div class="notice ${result.error ? 'error' : 'neutral'}" role="status"><strong>${tr("Connection test")}</strong><p>${result.pending ? tr("Trying a direct path, with encrypted relay fallback.") : result.error ? esc(result.error) : tr("A test response was received. This does not enroll any workspace in sync.")}</p></div>` : '';
  return `${login}${account.error ? `<p class="notice error" role="alert">${esc(account.error)}</p>` : ''}
    ${companionSettings()}
    <div class="row-actions">${button(tr("Retry connection"), 'agrippa.restore', {}, { reason: authBusy })}${button(tr("Refresh devices"), 'agrippa.devices', {}, { reason: transportReason() })}</div>
    ${account.account?.id ? `<h3>${tr("Your devices")}</h3><p class="caption">${tr("Direct connections are preferred; encrypted central relay is the fallback.")}</p>${devices || `<p class="empty-row">${isOnline() ? tr("No device entries in the latest response. Refresh devices to check again.") : tr("Device status is unavailable while the account is offline.")}</p>`}` : ''}${test}`;
}
function submitAgrippa() {
  const form = document.getElementById('agrippa-form');
  if (form?.reportValidity && !form.reportValidity()) return;
  const username = document.getElementById('agrippa-username')?.value.trim();
  const field = document.getElementById('agrippa-password');
  if (!username || !field?.value) return;
  const password = field.value;
  field.value = '';
  send('agrippa.login', { username, password });
}
function extensionPanel() {
  const metadata = isConnectedMode() ? connection.guardian?.extensions || {} : {};
  const status = isConnectedMode() ? metadata.status || 'unknown' : 'local_only';
  const labels = { local_only: tr("Sync off · Local only"), active: tr("Active"), passed: tr("Scan passed · not yet active"), pending: tr("Pending activation"), pending_apply: tr("Pending application"), incomplete: tr("Incomplete"), blocked: tr("Blocked"), conflict: tr("Conflict"), not_configured: tr("Not configured"), enrollment_required: localText('Waiting for extension access','等待扩展访问权限'), scanning: tr("Scanning"), unknown: tr("Status unknown") };
  const isActive = status === 'active' && typeof metadata.revision === 'string' && /^[a-f0-9]{64}$/.test(metadata.revision) && !metadata.pending_revision;
  const label = status === 'active' && !isActive ? tr("Activation not confirmed") : labels[status] || status;
  const reason = transportReason() || (!extensionRevision() ? tr("Refresh sync to load a valid extension revision first.") : '');
  return `<section class="settings-section"><div class="section-heading"><h2>${tr("Extension sync")}</h2><span class="badge ${isActive ? 'success' : ['blocked', 'conflict', 'incomplete'].includes(status) ? 'warning' : 'neutral'}">${esc(label)}</span></div>
    <p>${!isConnectedMode() ? tr("Extension sync is off in Local only. Installed local skills remain available.") : isActive ? tr("Native reports this revision as applied and active.") : tr("A passed scan or pending revision does not mean the extension is active. No new version is confirmed active until native reports activation.")}</p>
    ${metadata.detail ? `<p class="caption">${esc(metadata.detail)}</p>` : ''}
    ${metadata.pending_revision ? `<p class="notice warning">${status === 'pending_apply' ? tr("Pending apply") : tr("Pending activation")}${tr(": this candidate is not active. Complete screening and application before using this revision.")}</p>` : ''}
    <dl class="metadata"><dt>${tr("Confirmed revision")}</dt><dd>${isActive ? esc(metadata.revision) : tr("No active revision confirmed by this status")}</dd><dt>${tr("Pending revision")}</dt><dd>${esc(metadata.pending_revision || tr("None reported"))}</dd></dl>
    <div class="row-actions">${button(tr("Rescan extensions"), 'guardian.extensions.rescan', {}, { reason })}${button(tr("Refresh sync"), 'guardian.refresh', {}, { reason: transportReason() })}</div>
    ${reason ? `<p class="caption">${esc(reason)}</p>` : ''}</section>`;
}
function automaticSyncLabel(status) {
  switch (status) {
    case 'standby': return localText('On standby','待命中');
    case 'recovering': return localText('Restoring workspace','正在恢复工作区');
    case 'continuing': return localText('Continuing here','本机正在接手');
    case 'replicated': return localText('Synced','已同步');
    case 'blocked': return localText('Needs attention','需要处理');
    case 'remote': return localText('Running remotely','正在其他设备运行');
    default: return tr("Status unknown");
  }
}
function automaticSyncDetail(session) {
  const device = session.owner_device && (session.owner_device === connection.agrippa?.device_id ? tr("This device") : syncDeviceName(session.owner_device));
  const waiting = session.active_turn && !session.lease_active && ['remote','standby'].includes(session.status);
  const label = waiting ? localText('Waiting for automatic handoff','等待自动接管') : automaticSyncLabel(session.status);
  const reason = session.status === 'blocked' ? ' · ' + syncRecoveryHint(session.reason) : '';
  return `<p class="caption">${label}${device ? ` · ${esc(device)}` : ''}${reason}</p>`;
}
function syncRecoveryHint(reason) {
  switch (reason) {
    case 'model_route': return localText('Check the model configuration.', '请检查模型配置。');
    case 'incompatible': case 'runtime_build': return localText('Check that both devices use the same runtime version.', '请确认两台设备的运行时版本一致。');
    case 'extensions': return localText('Check the required extensions.', '请检查所需的扩展。');
    case 'no_snapshot': return localText('Waiting for the first snapshot.', '正在等待首个快照。');
    case 'verification': return localText('Snapshot verification failed.', '快照校验失败。');
    case 'enrollment': return localText('Waiting for access to the shared chat.', '正在等待共享对话的访问权限。');
    case 'history': return localText('Could not restore the chat history.', '无法恢复对话历史。');
    case 'nonportable': return localText('Part of this workspace requires the original device.', '部分工作需要在原设备上完成。');
    case 'interrupted': return localText('The restore was interrupted.', '恢复过程已中断。');
    case 'destination': case 'files': return localText('Check disk space and folder permissions.', '请检查磁盘空间和文件夹权限。');
    case 'claim': case 'lease': return localText('Waiting for the other device to release this chat.', '正在等待其他设备释放对话。');
    default: return localText('Refresh sync to check the latest status.', '请刷新同步以查看最新状态。');
  }
}
function continueSyncButton(session) {
  return canContinueSync(session) ? button(tr("Continue here"),'guardian.takeover',{logical_session_id:session.logical_session_id},{reason:takeoverReason(session)}) : '';
}
function guardianSyncPanel() {
  const guardian = connection.guardian || {};
  if (centralUpgradeReason()) return '';
  const sessions = list(guardian.sessions).map(session => {
    if (session.automatic) return `<article class="resource-row automatic-sync"><div><h3>${esc(session.title || tr("Untitled session"))}</h3>${automaticSyncDetail(session)}</div>${continueSyncButton(session)}</article>`;
    const reason = takeoverReason(session);
    return `<article class="resource-row"><div><h3>${esc(session.title || tr("Untitled session"))}</h3><p class="caption">${esc(tr(session.status) || tr("Status unknown"))} · ${tr("owner")} ${esc(session.owner_device || 'unknown')} · ${tr("last committed revision")} ${esc(session.revision ?? 'none')}</p><p class="caption">${tr("Restore to a new folder from the last committed revision only. Pending edits and live processes do not transfer.")}</p>${reason ? `<p class="disabled-reason">${esc(reason)}</p>` : ''}</div>${button(tr("Preview and restore…"), 'guardian.takeover', { logical_session_id: session.logical_session_id }, { reason })}</article>`;
  }).join('');
  const tickets = list(guardian.issues).map(issue => {
    const reason = repairReason(issue);
    return `<article class="resource-row"><div><h3>${esc(issue.title || tr("Sync issue"))}</h3><p class="caption">${esc(issue.component || tr("Extension"))} · ${esc(tr(issue.status) || tr("Status unknown"))}</p><p>${esc(issue.summary || tr("Inspect this issue in an isolated repair session before activating the candidate."))}</p>${reason ? `<p class="disabled-reason">${esc(reason)}</p>` : ''}</div>${button(tr("Open isolated repair"), 'guardian.repair', { ticket_id: issue.ticket_id }, { reason })}</article>`;
  }).join('');
  return `<section class="settings-section"><div class="section-heading"><h2>${tr("Cross-device workspaces")}</h2></div>
    <div class="row-actions">${button(tr("Refresh sync"), 'guardian.refresh', {}, { reason: transportReason() })}${button(tr("Enable sync notifications"), 'guardian.notifications', {}, { reason: transportReason() })}</div>
    ${connection.recoveryPhase ? `<p role="status" class="notice">${connection.recoveryPhase === "checking" ? tr("Checking the snapshot and local requirements…") : tr("Restoring the verified snapshot…")}</p>` : ''}
    <h3>${tr("Account sessions")}</h3>${sessions || `<p class="empty-row">${tr("No account session metadata is available. Refresh sync when online; an empty response is not proof that all sessions are synchronized.")}</p>`}
    <h3>${tr("Issue center")}</h3>${tickets || `<p class="empty-row">${tr("No issue entries in the latest response. Extension health is shown separately; missing metadata does not mean a successful scan.")}</p>`}
    </section>${extensionPanel()}`;
}

function providers() {
  const accounts = state.providers.filter(provider => provider.kind === 'subscription');
  const endpoints = state.providers.filter(provider => provider.kind !== 'subscription');
  return `<div class="section-heading"><p>${tr("Connect a provider, then choose which model to use.")}</p>${modelCatalog().length ? uiButton(tr("Choose a model"), 'openView', ['settings', 'models'], 'primary') : ''}</div>
    <p class="scope-note">${tr("Local and remote model APIs can both be used in Local only. Endpoint requests are made by the native runtime, not by this page.")}</p>
    ${credentialVaultStatus() === 'ready' ? credentialMigrationCopy() : ''}
    ${providerFormView()}
    <section class="settings-section"><div class="section-heading"><h2>${tr("Provider subscriptions")}</h2></div><p class="caption">${tr("Provider-owned sign-in flows. Agrippa does not read existing CLI credentials.")}</p><div class="row-actions">${uiButton(tr("Add Codex subscription"), 'showProviderForm', ['codex'], 'primary')}${uiButton(tr("Claude setup-token"), 'showProviderForm', ['claude'])}</div>${accounts.map(providerCard).join('') || `<p class="empty-row">${tr("No provider subscriptions configured.")}</p>`}</section>
    <section class="settings-section"><div class="section-heading"><h2>${tr("API endpoints")}</h2>${uiButton(tr("Add endpoint"), 'showProviderForm', ['endpoint'], 'primary')}</div><p class="caption">${tr("A named URL, API adapter and optional key. Local servers can use a loopback URL.")}</p>${endpoints.map(providerCard).join('') || `<p class="empty-row">${tr("No endpoints configured. Add a local runtime or a remote API.")}</p>`}</section>`;
}
function modelRefreshStatus(provider) { return connection.modelRefresh?.[provider.id] || {}; }
function modelRefreshReason(provider) {
  if (provider.paused) return tr("Resume this provider to refresh its models.");
  return modelRefreshStatus(provider).status === 'pending' ? tr("Refreshing models for this provider.") : '';
}
function modelRefreshSummary(provider) {
  const result = modelRefreshStatus(provider);
  return result.message ? `<p class="caption${result.status === 'error' ? ' danger' : ''}" role="status">${esc(tr(result.message))}</p>` : '';
}
function providerCard(provider) {
  const authURL = guardianSafeHref(provider.authURL || 'https://auth.openai.com/codex/device');
  const login = provider.adapter === 'openai_codex' && provider.authCode ? `<div class="oauth-code-box"><strong>${tr("Enter this code in OpenAI")}</strong><div class="oauth-code">${esc(provider.authCode)}</div><div class="row-actions">${uiButton(tr("Copy code"), 'copyProviderCode', [provider.id])}${authURL ? `<a class="button secondary" href="${esc(authURL)}" target="_blank" rel="noreferrer noopener">${tr("Open sign-in page")}</a>` : `<span class="danger">${tr("Sign-in link unavailable")}</span>`}</div></div>` : '';
  return `<article class="provider-row"><div class="section-heading"><div><h3>${esc(provider.title)} ${provider.paused ? `<span class="badge">${tr("Paused")}</span>` : ''}</h3><p class="caption">${esc(provider.endpoint || provider.adapter || tr("Endpoint unavailable"))}</p><p class="caption">${list(provider.models).length} ${tr("discovered models")} · ${esc(tr(provider.lastRefresh) || tr("Not refreshed"))}</p></div><div class="row-actions">${uiButton(tr("Rename"), 'renameProvider', [provider.id])}${button(provider.paused ? tr("Resume") : tr("Pause"), 'provider.pause', { id: provider.id })}${provider.kind === 'subscription' ? button(tr("Connect"), 'provider.connect', { id: provider.id }, { reason: credentialVaultReason() }) : uiButton(tr("Update API key"), 'showProviderCredentials', [provider.id])}${button(modelRefreshStatus(provider).status === 'pending' ? tr("Refreshing…") : tr("Refresh models"), 'provider.refresh', { id: provider.id }, { reason: modelRefreshReason(provider) })}${uiButton(tr("Delete"), 'confirmDeleteProvider', [provider.id], 'secondary danger')}</div></div>${modelRefreshSummary(provider)}${login}</article>`;
}
function providerFormView() {
  if (!providerForm) return '';
  if (providerForm.credentials) {
    const provider = state.providers.find(item => item.id === providerForm.credentials && item.kind !== 'subscription');
    if (!provider) return '';
    const reason = credentialVaultReason();
    return `<form id="provider-credentials-form" data-submit="provider-credentials" class="form-panel"><h2>${tr("Update API key ·")} ${esc(provider.title)}</h2><p class="caption">${tr("Update this existing provider without replacing its models or either routing hierarchy.")}</p><label>${tr("New API key")}<input id="provider-credential-key" data-secret="provider" type="password" autocomplete="off" required></label><p class="caption">${connection.credentialVault?.transient ? tr("This key stays in memory until you quit Agrippa.") : tr("The key is sent only to native encrypted credential storage and immediately cleared from this form. Leaving the form clears it too.")}</p>${reason ? `<p class="disabled-reason">${esc(reason)}</p>` : ''}<div class="row-actions"><button type="submit" class="primary" ${reason ? `disabled title="${esc(reason)}"` : ''}>${tr("Save API key")}</button>${uiButton(tr("Cancel"), 'showProviderForm', [null])}</div></form>`;
  }
  if (providerForm === 'codex') return `<section class="form-panel"><h2>${tr("ChatGPT or Codex subscription")}</h2><p>${tr("Start a fresh device-code sign-in. Agrippa never reads your Codex CLI credentials.")}</p><div class="row-actions">${uiButton(tr("Continue with OpenAI"), 'createCodexProvider', [], 'primary', credentialVaultReason() ? `disabled title="${esc(credentialVaultReason())}"` : '')}${uiButton(tr("Cancel"), 'showProviderForm', [null])}</div></section>`;
  if (providerForm === 'claude') return `<section class="form-panel"><h2>${tr("Claude subscription setup")}</h2><p>${tr("Complete")} <code>claude setup-token</code> ${tr("in your own Terminal, then add the appropriate endpoint and token using the API form. Agrippa does not run this command or read existing credentials.")}</p><div class="row-actions">${uiButton(tr("Copy setup command"), 'copySetupCommand')}${uiButton(tr("Add endpoint"), 'showProviderForm', ['endpoint'], 'primary')}${uiButton(tr("Close"), 'showProviderForm', [null])}</div></section>`;
  return `<form id="provider-form" data-submit="endpoint" class="form-panel"><h2>${tr("Add API endpoint")}</h2><div class="formgrid">
    <label>${tr("Provider name")}<input id="provider-name" data-draft="provider-name" placeholder="${tr("Local runtime or API provider")}" required></label>
    <label>${tr("Endpoint URL")}<input id="provider-endpoint" data-draft="provider-endpoint" type="url" placeholder="http://127.0.0.1:1234/v1" required></label>
    <label>${tr("API key")}<input id="provider-key" data-secret="provider" type="password" autocomplete="off" placeholder="${connection.credentialVault?.transient ? tr("Optional · this launch only") : tr("Optional; encrypted storage by native")}"></label>
    <label>${tr("API adapter")}<select id="provider-adapter" data-draft="provider-adapter"><option value="openai_compatible">${tr("OpenAI-compatible")}</option><option value="anthropic">${tr("Anthropic Messages API")}</option></select></label>
    </div><p class="caption">${tr("The key stays only in this form until submitted, then is cleared. Leaving the form clears it too.")}</p><div class="row-actions"><button type="submit" class="primary">${tr("Add endpoint")}</button>${uiButton(tr("Cancel"), 'showProviderForm', [null])}</div></form>`;
}
function showProviderForm(kind) {
  if (kind !== providerForm) clearVisibleSecrets('provider');
  providerForm = kind;
  render();
  if (kind) {
    const pane = document.querySelector('.form-panel');
    pane?.scrollIntoView({ block: 'nearest' });
    pane?.querySelector('input, button')?.focus();
  }
}
function showProviderCredentials(id) {
  if (!state.providers.some(provider => provider.id === id && provider.kind !== 'subscription')) return;
  showProviderForm({ credentials: id });
  document.getElementById('provider-credential-key')?.focus();
}
function submitProviderCredentials() {
  const id = providerForm?.credentials, field = document.getElementById('provider-credential-key');
  if (!id || !field?.value || !state.providers.some(provider => provider.id === id && provider.kind !== 'subscription')) return;
  const apiKey = field.value;
  field.value = '';
  if (send('provider.credentials', { id, apiKey })) {
    providerForm = null;
    render();
  }
}
function createCodexProvider() {
  if (credentialVaultReason()) { showActionError({ action: 'provider.create', message: credentialVaultReason() }); return; }
  providerForm = null;
  send('provider.create', { kind: 'subscription', adapter: 'openai_codex', title: tr("ChatGPT or Codex Subscription"), endpoint: 'https://chatgpt.com/backend-api/codex' });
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
  try { url = new URL(endpoint); } catch (_) { showActionError({ action: 'provider.create', message: tr("Enter a valid HTTP or HTTPS endpoint URL.") }); return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { showActionError({ action: 'provider.create', message: tr("Use an HTTP or HTTPS URL without embedded credentials.") }); return; }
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
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      // Older file-backed WebViews expose only the native Copy command.
      const previous = document.activeElement, field = document.createElement('textarea');
      field.className = 'sr-only';
      field.value = text;
      document.body.appendChild(field);
      try {
        field.select();
        if (!document.execCommand('copy')) throw new Error('unavailable');
      } finally {
        field.value = '';
        field.remove();
        previous?.focus({ preventScroll: true });
      }
    }
    actionNotice = { tone: 'success', text: tr("Copied to clipboard") };
  } catch (_) { actionNotice = { tone: 'warning', text: tr("Clipboard unavailable. Select and copy the displayed text manually.") }; }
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
function executionKeys() {
  return state.preferences.singleModelMode ? [state.preferences.singleModel].filter(Boolean) : state.modelHierarchy;
}
function availableKeys() {
  return new Set(modelCatalog().filter(item => !item.provider.paused).map(item => item.key));
}
function currentModel() {
  const routes = executionKeys();
  if (!state.providers.length && !state.preferences.singleModelMode) return routes[0];
  const keys = availableKeys();
  return routes.find(key => keys.has(key));
}
function routeBusyReason() {
  return workBusyReason() || (list(state.conversationIntents).some(operationUnresolved) ? tr("Check unfinished turns before changing models.") : '');
}
function effortSetting(key, compact = false) {
  if (!key || (!compact && !state.preferences.singleModelMode)) return '';
  const slash = key.indexOf('/');
  const provider = state.providers.find(item => item.id === key.slice(0,slash));
  if (!provider) return '';
  const model = key.slice(slash+1), levels = effortLevels(provider,model);
  const label = tr("Reasoning effort");
  if (!levels.length) return compact ? '' : `<p class="caption">${tr("This model has no adjustable reasoning effort.")}</p>`;
  const saved = compact && active()?.composerModel ? active().composerEffort : state.preferences.modelEfforts?.[key];
  const current = levels.includes(saved) ? saved : 'default';
  const reason = compact ? executionBlockReason() : routeBusyReason();
  const id = compact ? 'composer-effort' : 'model-effort';
  const options = ['default',...levels].map(level =>
    `<option value="${level}" ${current === level ? 'selected' : ''}>${tr(effortLabels[level])}</option>`).join('');
  const title = `${label} · ${modelLabel(key)}`;
  const select = `<select id="${id}" data-change="model-effort" data-model="${esc(key)}" data-current="${current}" aria-label="${esc(title)}" title="${esc(reason || title)}" ${reason ? 'disabled' : ''}>${options}</select>`;
  if (compact) return `<label class="compact-effort" for="${id}"><span>${localText('Effort','推理')}</span>${select}</label>`;
  const note = !Array.isArray(provider.reasoningLevels?.[model]) && provider.adapter === 'openai_compatible'
    ? tr("If the endpoint rejects a level, choose Default.") : tr("Higher effort can take longer and use more tokens.");
  return `<div class="effort-setting"><label for="${id}">${label}<span class="caption">${esc(modelLabel(key))}</span></label>${select}</div>
    <p class="caption effort-note">${note}</p>`;
}
function modelModes() {
  const single = !!state.preferences.singleModelMode;
  const busy = routeBusyReason();
  const choices = [[true, tr("Single model")], [false, tr("Hierarchy")]].map(([value, label]) =>
    button(label, 'model.select', { single: value }, { pressed: single === value, className: `mode-choice ${single === value ? 'selected' : ''}`, reason: busy })).join('');
  return `<div class="mode-choices" role="group" aria-label="${tr("Model selection mode")}">${choices}</div>
    <p class="caption">${single ? tr("Use one model for all chats. Your priority list stays saved.") : tr("Try models in order. Drag to reorder or use the arrows.")}</p>${single ? effortSetting(currentModel()) : ''}${busy ? `<p class="disabled-reason">${esc(busy)}</p>` : ''}`;
}
function catalogRows() {
  const query = modelSearch.trim().toLocaleLowerCase();
  const single = state.preferences.singleModelMode;
  const chosen = new Set(executionKeys());
  const filtered = modelCatalog().filter(model => model.label.toLocaleLowerCase().includes(query));
  const busy = routeBusyReason();
  return filtered.map(({ key, provider }) => {
    const selected = chosen.has(key);
    const reason = busy || (provider.paused ? tr("Resume this provider first.") : '');
    const action = single ? button(tr("Select"), 'model.select', { single: true, model: key }, { reason })
      : button(tr("Add"), 'model.enable', { model: key }, { reason });
    return `<div class="model-row" ${single || reason || selected ? '' : `draggable="true" data-drag-kind="catalog" data-model="${esc(key)}"`}>
      <span class="model-name">${esc(key.slice(key.indexOf('/') + 1))}<span class="caption">${esc(provider.title || provider.id)}${provider.paused ? ' · ' + tr('Paused') : ''}</span></span>
      ${selected ? `<span class="badge">${single ? tr("Selected") : tr("In list")}</span>` : action}</div>`;
  }).join('') || `<p class="empty-row">${query ? tr("No matching models") : tr("No models discovered yet.")}</p>`;
}
function refreshCatalog() {
  const composer = document.querySelector('.composer-model-options');
  if (composer) {
    composer.innerHTML = composerModelOptions(active());
    return;
  }
  const target = document.querySelector('.catalog-results');
  if (!target) return;
  target.innerHTML = catalogRows();
  target.scrollTop = 0;
}
function catalogPicker() {
  if (!modelCatalog().length) return `<div class="empty-row">${state.providers.length ? tr("Refresh models after connecting a provider.") : tr("Add a provider to see available models.")}
    ${uiButton(tr("Model providers"), 'openView', ['settings', 'providers'])}</div>`;
  return `<input type="search" id="model-search" data-draft="model-search" placeholder="${tr("Search models or providers")}" aria-label="${tr("Search models or providers")}" value="${esc(modelSearch)}">
    <div class="catalog-results" data-scroll-key="catalog">${catalogRows()}</div>`;
}
function routeRows(routes, reviewer = false) {
  const busy = routeBusyReason(), available = availableKeys();
  const prefix = reviewer ? 'approvalReviewer' : 'model';
  return routes.map((key, index) => `<div class="model-row" ${reviewer || busy ? '' : `draggable="true" data-drag-kind="hierarchy" data-hierarchy-index="${index}"`}>
    <span class="rank">${index + 1}</span><span class="model-name">${esc(modelLabel(key))}${available.has(key) ? '' : `<span class="caption danger">${tr("Unavailable")}</span>`}</span><div class="row-actions">${button('↑', `${prefix}.reorder`, { from: index, to: index - 1 }, { label: tr("Move model up"), reason: busy || (index === 0 ? tr("Already first") : '') })}${button('↓', `${prefix}.reorder`, { from: index, to: index + 1 }, { label: tr("Move model down"), reason: busy || (index === routes.length - 1 ? tr("Already last") : '') })}${button(tr("Remove"), `${prefix}.disable`, { model: key }, { className: 'secondary', reason: busy })}</div></div>`).join('');
}
function officialCodexVersion() {
  const result = connection.codexVersion;
  return result?.status === 'success' && validModelComparisonVersion(result.version) ? result.version : '';
}
function reconcileModelComparisonVersion(node) {
  const version = officialCodexVersion();
  if (node.dataset.versionManaged === 'auto' && version && node.value !== version) node.value = version;
}
function codexVersionPanel() {
  if (!eligibleCodexProviders().length) return '';
  const result = connection.codexVersion || {}, pending = codexVersionPending();
  const status = pending ? tr("Updating…") : { success: tr("Success"), error: tr("Unavailable") }[result.status] || tr("Not checked");
  const version = officialCodexVersion();
  return `<section class="settings-section" aria-label="${tr("Official Codex version")}"><div class="section-heading"><h3>${tr("Latest official Codex version")}</h3><span class="badge ${pending ? 'pending' : result.status === 'error' ? 'warning' : version ? 'success' : 'neutral'}">${status}</span></div>
    <p class="caption">${tr("Normal Codex model refresh always resolves the latest official stable version before querying the catalog. Diagnostic overrides never affect normal refresh. If version lookup fails, the saved catalog and both routing hierarchies stay unchanged.")}</p>
    <div role="status" aria-live="polite">${version && !pending ? `<p>${tr("Latest stable:")} <code>${esc(version)}</code></p>` : ''}<p class="caption">${pending ? tr("Waiting for the official Codex version update.") : esc(tr(result.message) || tr("No official version has been received yet."))}</p></div>
    <div class="row-actions">${button(tr("Update version"), 'codex.version.refresh', {}, { reason: pending ? tr("Wait for the official Codex version update to finish.") : '' })}</div></section>`;
}
function compareProviderModels(id) {
  const version = document.getElementById(`model-comparison-version:${id}`)?.value || '';
  send('provider.compareModels', { id, version });
}
function comparisonModelIDs(models) {
  const ids = list(models).filter(model => typeof model === 'string');
  return ids.length ? `<ul>${ids.map(model => `<li><code>${esc(model)}</code></li>`).join('')}</ul>` : `<p class="caption">${tr("No model IDs in this successful response.")}</p>`;
}
function modelComparisonPanel(provider) {
  const result = connection.modelComparison?.[provider.id];
  const pending = result?.status === 'pending';
  const fieldID = `model-comparison-version:${provider.id}`;
  const response = (label, item) => {
    if (!item) return '';
    const status = { pending: tr("Pending"), success: tr("Success"), error: tr("Failed") }[item.status] || tr("Status unknown");
    return `<div class="resource-row stack"><strong>${esc(label)} · ${esc(item.version)} · ${esc(status)}</strong><p class="caption">${esc(tr(item.message))}</p>${item.status === 'success' ? comparisonModelIDs(item.models) : `<p class="caption">${item.status === 'error' ? tr("Model availability is unknown for this response, not absent.") : tr("No completed response yet.")}</p>`}</div>`;
  };
  let differences = '';
  if (result?.baseline?.status === 'success' && result?.candidate?.status === 'success') {
    const baseline = new Set(list(result.baseline.models).filter(model => typeof model === 'string'));
    const candidate = new Set(list(result.candidate.models).filter(model => typeof model === 'string'));
    const difference = (label, ids) => `<div><strong>${esc(label)}</strong>${ids.length ? comparisonModelIDs(ids) : `<p class="caption">${tr("None.")}</p>`}</div>`;
    differences = `<div class="scope-note"><h3>${tr("Response set differences")}</h3>${difference(tr("Only in baseline response"), [...baseline].filter(model => !candidate.has(model)))}${difference(tr("Only in candidate response"), [...candidate].filter(model => !baseline.has(model)))}</div>`;
  }
  return `<details class="settings-section" data-detail-key="model-comparison:${esc(provider.id)}"><summary>${tr("Diagnostic comparison ·")} ${esc(provider.title || provider.id)}</summary>
    <p class="caption">${tr("Two independent model-list requests use the same saved Agrippa provider account only: baseline client version 0.0.0 and the specific diagnostic client version below. The latest official stable version fills this field automatically until you edit or clear it. A retained diagnostic value is not a newly verified latest version while an update is pending or unavailable. You can enter an explicit version from the client's version info for this diagnostic only. Agrippa does not read CLI credentials or compare different accounts.")}</p>
    <p class="caption">${tr("Diagnostic only: model IDs and response differences are not execution proof. This does not change the provider catalog, execution hierarchy or approval reviewer hierarchy.")}</p>
    <div class="row-actions"><label for="${esc(fieldID)}">${tr("Specific client version")}<input id="${esc(fieldID)}" data-draft="${esc(fieldID)}" data-input="model-comparison-version" data-version-managed="auto" type="text" maxlength="11" placeholder="major.minor.patch" autocomplete="off" ${pending ? 'disabled' : ''}></label>${uiButton(esc(`${tr("Compare model responses")} · ${provider.title || provider.id}`), 'compareProviderModels', [provider.id], 'secondary', pending ? `disabled title="${tr('Wait for this diagnostic comparison to finish.')}"` : '')}</div>
    <p class="caption">${tr("Use numeric major.minor.patch, up to 3 digits per part; 0.0.0 is reserved for the baseline.")}</p>
    <div role="status" aria-live="polite">${pending ? `<p class="caption">${tr("Diagnostic comparison pending native completion.")}</p>` : ''}${result?.message ? `<p class="caption">${esc(tr(result.message))}</p>` : ''}${response(tr("Baseline response"), result?.baseline)}${response(tr("Candidate response"), result?.candidate)}${differences}</div></details>`;
}
function models() {
  const catalog = modelCatalog(), reviewers = list(state.preferences.approvalReviewerHierarchy);
  const available = catalog.filter(model => !model.provider.paused && !reviewers.includes(model.key));
  const eligible = state.providers.filter(provider => !provider.paused);
  const refreshing = eligible.some(provider => modelRefreshStatus(provider).status === 'pending');
  const refreshReason = refreshing ? tr("Wait for the current model refresh to finish.") : (!eligible.length ? tr("Add or resume a provider to refresh its models.") : '');
  const refreshResults = state.providers.map(provider => {
    const result = modelRefreshStatus(provider);
    return result.message ? `<p class="caption${result.status === 'error' ? ' danger' : ''}">${esc(provider.title || provider.id)}: ${esc(tr(result.message))}</p>` : '';
  }).join('');
  const single = state.preferences.singleModelMode;
  const diagnostics = eligible.filter(provider => provider.adapter === 'openai_codex');
  return `${modelModes()}
    <div class="split ${single ? 'single' : ''}">
    ${single ? '' : `<section class="pane"><div class="pane-head"><h2>${tr("Execution order")}</h2></div>${routeRows(state.modelHierarchy) || `<p class="empty-row">${tr("Add a model from the list to get started.")}</p>`}<div class="model-drop-tail" data-drop-tail="true">${tr("Drop a model here")}</div></section>`}
    <section class="pane"><div class="pane-head"><div class="section-heading"><h2>${tr("Available models")}</h2>${button(refreshing ? tr("Refreshing…") : tr("Refresh models"), 'models.refresh', {}, { reason: refreshReason })}</div>
    <div role="status" aria-live="polite">${refreshResults}</div></div>${catalogPicker()}</section></div>
    ${state.providers.length ? uiButton(tr("Manage providers"), 'openView', ['settings', 'providers']) : ''}
    <section class="settings-section"><div class="section-heading"><h2>${tr("Smart Approval")}</h2>${button(state.preferences.autoMode ? tr("Turn off") : tr("Turn on"), 'preference.update', { autoMode: !state.preferences.autoMode })}</div><p>${state.preferences.autoMode ? reviewers.length ? tr("Auto approves or denies each request. If all reviewers are unavailable, the action is denied.") : tr("No reviewer selected. Auto denies actions that require review.") : tr("Automatic review is off. Commands requiring approval show Approve and Reject controls.")}</p>
    ${!window.agrippaDesktop && state.preferences.autoMode && reviewers.length ? `<p>${tr("In a selected project, supported Python analysis can run in a read-only sandbox with networking disabled.")}</p>` : ''}
    <h3>${tr("Approval reviewer hierarchy")}</h3><p class="caption">${tr("Reviewer order is separate from model routing. A denial ends the request.")}</p>${routeRows(reviewers, true) || `<p class="empty-row">${tr("No reviewer route selected.")}</p>`}
    <label>${tr("Add a reviewer model")}<select id="reviewer-model" data-change="reviewer" ${routeBusyReason() || !available.length ? 'disabled' : ''}><option value="">${tr("Choose a discovered model…")}</option>${available.map(model => `<option value="${esc(model.key)}">${esc(model.label)}</option>`).join('')}</select></label></section>
    ${codexVersionPanel()}${diagnostics.map(modelComparisonPanel).join('')}`;
}
function agentSettings() {
  const capabilities = state.capabilities || {};
  const busy = routeBusyReason();
  const retained = item => !window.agrippaDesktop && !item.owner ?
    `<p class="caption">${tr("Saved in an earlier version. Edit and save to include this item in your work conversations.")}</p>` : '';
  const controls = [
    ['files', tr("Files"), tr("Allow file tools to read, search and edit project files.")],
    ['terminal', tr("Terminal"), tr("Allow terminal commands and code execution under the selected approval policy.")],
    ['memory', tr("Memory"), tr("Retain durable preferences and facts between conversations.")],
    ['skills', tr("Skills"), tr("Use reusable, human-readable workflows.")],
  ].map(([name, title, description]) => `<div class="pref"><div><strong>${title}</strong><p class="caption">${description}</p></div>${button(capabilities[name] !== false ? tr("Enabled") : tr("Disabled"), 'capability.toggle', { name }, { reason: busy })}</div>`).join('');
  const memories = list(state.memories).map(memory => `<div class="resource-row"><div><p>${esc(memory.text)}</p>${retained(memory)}</div><div class="row-actions">${uiButton(tr("Edit"), 'editMemory', [memory.id])}${button(tr("Forget"), 'memory.delete', { id: memory.id }, { className: 'secondary danger' })}</div></div>`).join('');
  const skills = list(state.skills).map(skill => `<article class="resource-row stack"><div class="section-heading"><div><h3>${esc(skill.name)} <span class="badge">${skill.enabled ? tr("Enabled") : tr("Disabled")}</span></h3>${retained(skill)}</div><div class="row-actions">${button(skill.enabled ? tr("Turn off") : tr("Turn on"), 'skill.toggle', { id: skill.id })}${uiButton(tr("Edit"), 'editSkill', [skill.id])}${button(tr("Delete"), 'skill.delete', { id: skill.id }, { className: 'secondary danger' })}</div></div><pre class="skill-content">${esc(skill.content)}</pre></article>`).join('');
  const activity = list(state.activities).slice(0, 12).map(item => `<div class="resource-row"><div><strong>${esc(item.tool)}</strong><p class="caption">${esc(item.summary)}</p></div><span class="badge">${esc(tr(item.state) || tr("Unknown"))}</span></div>`).join('');
  return `<p class="lede">${tr("Control the desktop agent, its saved context and synchronized extensions.")}</p>
    <section class="settings-section"><h2>${tr("Capabilities")}</h2><div class="prefs">${controls}</div><div class="pref"><div><strong>${tr("Smart Approval")}</strong><p class="caption">${tr("Auto never waits for manual approval. Uncertain decisions are denied.")}</p></div>${button(state.preferences.autoMode ? tr("Enabled") : tr("Disabled"), 'preference.update', { autoMode: !state.preferences.autoMode })}</div>${uiButton(tr("Configure reviewer routes"), 'openView', ['settings', 'models'])}</section>
    <p class="caption">${tr("Your selected model receives enabled notes and skills for regular work conversations in this profile. Keep secrets out. Branches, side tasks and text chats do not receive these settings.")}</p>
    <section class="settings-section"><div class="section-heading"><h2>${tr("Persistent memory")}</h2>${uiButton(tr("Add memory"), 'addMemory')}</div>${memories || `<p class="empty-row">${tr("No saved memories yet.")}</p>`}</section>
    <section class="settings-section"><div class="section-heading"><h2>${tr("Reusable skills")}</h2>${uiButton(tr("Create skill"), 'addSkill')}</div>${skills || `<p class="empty-row">${tr("No reusable skills yet.")}</p>`}</section>
    ${extensionPanel()}<section class="settings-section"><h2>${tr("Recent agent activity")}</h2><p class="caption">${tr("Showing the latest 12 activities. Native retains up to 120 locally.")}</p>${activity || `<p class="empty-row">${tr("No agent activity yet.")}</p>`}</section>`;
}
function appearance() {
  const preferences = state.preferences;
  const option = (value, label, current) => `<option value="${value}" ${value === current ? 'selected' : ''}>${label}</option>`;
  return `<div class="prefs">
    <label class="pref"><span><strong>${tr("Theme")}</strong><span class="caption">${tr("System follows the device’s light or dark appearance.")}</span></span><select id="appearance" data-preference="appearance">${[['system', tr('Follow system')], ['light', tr("Light")], ['dark', tr("Dark")]].map(([value, label]) => option(value, label, preferences.appearance || 'system')).join('')}</select></label>
    <label class="pref"><span><strong>${tr("Sidebar density")}</strong><span class="caption">${tr("Adjust conversation row spacing.")}</span></span><select id="density" data-preference="density">${[['comfortable', tr("Comfortable")], ['compact', tr("Compact")]].map(([value, label]) => option(value, label, preferences.density || 'comfortable')).join('')}</select></label>
    <label class="pref"><span><strong>${tr("Reduced motion")}</strong><span class="caption">${tr("System reduced-motion preferences are always respected.")}</span></span><input id="reduced-motion" type="checkbox" data-preference="reducedMotion" ${preferences.reducedMotion ? 'checked' : ''}></label>
    <label class="pref"><span><strong>${tr("Notifications")}</strong><span class="caption">${tr("Task completion, failure and fallback notifications.")}</span></span><input id="notifications" type="checkbox" data-preference="notifications" ${preferences.notifications !== false ? 'checked' : ''}></label>
    <label class="pref"><span><strong>${tr("Language preference")}</strong><span class="caption">${tr("Choose the interface language.")}</span></span><select id="language" data-preference="language">${['System', 'English', 'Chinese'].map(value => option(value, value === 'Chinese' ? '简体中文' : value === 'System' ? tr('Follow system') : value, preferences.language || 'System')).join('')}</select></label>
    </div><section class="settings-section"><h2>${tr("Application")}</h2>${button(tr("Quit Agrippa"), 'app.quit', {}, { className: 'secondary danger' })}</section>`;
}
function applyAppearance() {
  const preferences = state.preferences || {};
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  document.documentElement.lang = useChinese() ? 'zh-CN' : 'en';
  document.documentElement.dataset.theme = preferences.appearance === 'dark' || ((!preferences.appearance || preferences.appearance === 'system') && systemDark) ? 'dark' : 'light';
  document.documentElement.dataset.density = preferences.density || 'comfortable';
  document.documentElement.dataset.reducedMotion = String(!!preferences.reducedMotion || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}
