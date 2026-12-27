'use strict';

let heartbeatDraft = null;
const heartbeatOnce=new Set();
function heartbeatAlert() {
  if (!connection.runtimeOwner || transitionPending()) return '';
  const pending = Object.values(connection.heartbeat?.issues || {})
    .filter(issue => !issue.conversationID && ['open','blocked'].includes(issue.status))
    .sort((a,b) => b.created-a.created);
  const issue = pending[0];
  if (!issue) return '';
  return `<div class="noticebar heartbeat-alert" role="status"><span>${localText('Heartbeat','主动巡检')} ·
    ${esc(issue.name)}${pending.length > 1 ? ' · '+pending.length+localText(' new',' 条待查看') : ''}</span>
    ${uiButton(localText('Open conversation','打开会话'),'openHeartbeat',[issue.issueID])}</div>`;
}
function heartbeatEligible(w) {
  return w?.enabled==='true' && !w.model && w.contains && !w.deadline && !w.field && w.workspace &&
    w.source.startsWith(w.workspace.replace(/[\\/]+$/,'')+(w.workspace.includes('\\')?'\\':'/'));
}
function heartbeatFollowup(session) {
  const h=connection.heartbeat;
  if (!h || !session.messages.some(m=>m.role==='user')) return '';
  const issue=Object.values(h.issues||{}).find(x=>x.conversationID===session.id);
  if (!issue?.watchID || h.repairs?.[issue.watchID] || heartbeatOnce.has(issue.issueID)) return '';
  const w=list(h.watches).find(x=>x.id===issue.watchID);
  if (!w) return '';
  const l=localText;
  return `<div class="notice"><p>${l('This request covers only this incident. Future repairs require Auto and a separate grant for one exact replacement.',
    '本次请求只处理当前问题。今后自动修复须开启 Auto，并单独授权一项精确替换。')}</p>
    ${uiButton(l('Just this time','仅本次'),'onceHeartbeat',[issue.issueID])}
    ${heartbeatEligible(w)?uiButton(l('Review future repair','查看未来修复方案'),'reviewHeartbeat',[w.id]):
    uiButton(l('Monitor settings','巡检设置'),'openView',['settings','heartbeat'])}</div>`;
}
function heartbeatGrants() {
  const l = localText;
  return [
    ['remoteManagement','Management',l('Remote settings','远程设置'),
      l('Allow your signed-in devices to read and edit model, notification and monitor settings, including prompts and source paths.',
        '允许同一账号的设备查看和修改模型、通知及巡检设置，包括提示词和来源路径。')],
    ['remoteApproval','Approval',l('Remote approval settings','远程审批设置'),
      l('Also allow changes to Auto and its reviewer while remote settings are enabled.',
        '开启远程设置后，允许远程修改 Auto 开关和审批模型。')],
    ['watchSharing','WatchSharing',l('Heartbeat notifications','巡检通知'),
      l('Share issue status with your account. Push previews identify the device and omit evidence.',
        '向账号共享问题状态。锁屏通知标明设备，隐藏巡检内容。')],
  ].map(([key,action,name,detail]) => `<div class="companion-chat"><div><h3>${name}</h3>
    <p class="caption">${detail}</p></div>${button(connection[key] ? l('Disable','关闭') : l('Enable','开启'),
      'companion.set'+action,{enabled:!connection[key]},{reason:transportReason(false),pressed:!!connection[key],label:name})}</div>`).join('');
}

function heartbeatEditor() {
  const l = localText, {values:v,kind,id} = heartbeatDraft;
  const repair = kind === 'repair';
  const name = list(connection.heartbeat?.watches).find(x=>x.id===id)?.name;
  const field = (key,label,placeholder='',multi=false,required=false,wide=false) => {
    const attrs = `id="heartbeat-${key}" data-watch-field="${key}" placeholder="${esc(placeholder)}" maxlength="${key==='name'?100:2048}" ${required?'required':''}`;
    return `<label class="${multi||wide?'full':''}">${label}${multi
      ? `<textarea ${attrs}>${esc(v[key]||'')}</textarea>` : `<input ${attrs} value="${esc(v[key]||'')}">`}</label>`;
  };
  const pick = (key,label,items) => `<label>${label}<select id="heartbeat-${key}" data-watch-field="${key}" ${repair?'required':''}>
    ${items.map(([value,title])=>`<option value="${esc(value)}" ${v[key]===value?'selected':''}>${esc(title)}</option>`).join('')}</select></label>`;
  const catalog = modelCatalog().filter(x=>!x.provider.paused);
  const provider = catalog.find(x=>x.key===v.model)?.provider;
  const efforts = provider ? effortLevels(provider,v.model.slice(v.model.indexOf('/')+1)) : [];
  const models = [['',repair?l('Select model','选择修复模型'):l('Rules only · no model cost','仅规则 · 无模型费用')],...catalog.map(x=>[x.key,x.label])];
  if (v.model && !provider) models.push([v.model,l('Unavailable · ','不可用 · ')+v.model]);
  return `<form id="heartbeat-form" class="heartbeat-panel">
    <h3>${repair ? l('Authorize future repairs','授权今后自动修复') : name?l('Edit monitor','编辑巡检'):l('New monitor','新建巡检')}</h3>
    <p class="caption">${repair ? l('Only this device may replace one exact match in the monitored file. A separate model must agree. Changes to this monitor revoke the grant.',
      '仅授权本设备替换被监测文件中唯一匹配的文本。修复模型须同意这次替换。修改巡检即撤销授权。')
      :l('Runs while this desktop profile is active. Changes trigger a check. A selected model receives the sample and criteria.',
        '此桌面配置处于活动状态时运行。内容变化时才判断。选用模型后会向其发送采样内容和判断条件。')}</p>
    ${repair && heartbeatDraft.proposed?`<p>${l('Agent draft · review the text and choose your model before authorizing.','代理草案 · 请核对替换内容并选择模型，保存才会授权。')}</p>`:''}
    ${repair && !state.preferences.autoMode?`<p>${l('Auto is off. This grant will remain inactive until Auto is enabled.','Auto 已关闭，授权会保留，开启 Auto 后才可执行。')}</p>`:''}
    <div class="heartbeat-grid">
      ${repair ? `<p class="full">${esc(name)} · ${esc(v.target)}</p>
        ${field('before',l('Find exactly','精确匹配'),'',true,true)}
        ${field('after',l('Replace with','替换为'),'',true,true)}
        ${field('expires',l('Expires in UTC','到期时间（UTC）'),'2027-01-01T00:00:00Z',false,true,true)}` :
        `${field('name',l('Name','名称'),'',false,true,true)}
        ${field('source',l('Public HTTPS URL or absolute file path','公开 HTTPS 地址或文件绝对路径'),'',false,true,true)}
        ${field('workspace',l('Project for follow-up','处理问题的项目目录'),l('Optional absolute path','可选，填写绝对路径'),false,false,true)}
        ${field('interval',l('Interval or daily time','间隔或每日时间'),'15m / 2h / 09:00',false,true)}
        ${field('timezone',l('Time zone','时区'),'Asia/Singapore')}
        ${field('field',l('JSON path','JSON 字段路径'),'service.status')}
        ${field('contains',l('Problem text without a model','无模型时匹配的问题文本'),l('Empty detects changes','留空则检测内容变化'))}
        ${field('deadline',l('Deadline with zone','截止时间（含时区）'),'2027-01-01T00:00:00Z')}
        ${field('budget',l('Daily model call limit','每日模型调用上限'),'24')}`}
      ${pick('model',repair?l('Repair model','修复模型'):l('Monitor model','巡检模型'),models)}
      ${pick('effort',l('Reasoning effort','推理强度'),['default',...efforts].map(k=>[k,tr(effortLabels[k])]))}
      ${field('prompt',repair?l('Repair criteria','修复条件'):l('Model instructions','模型提示词'),'',true,!!v.model)}
      ${repair ? field('notes',l('Previous findings and stop conditions','处理经验和停止条件'),'',true) : ''}
    </div>
    <div class="row-actions"><button type="submit" class="primary">${repair?l('Authorize exact replacement','授权此替换'):tr('Save')}</button>
      ${uiButton(tr('Cancel'),'editHeartbeat',['cancel'])}</div>
  </form>`;
}

function heartbeatSettings() {
  const l=localText, {watches=[],states={},issues={},repairs={}}=connection.heartbeat||{};
  if (heartbeatDraft && heartbeatDraft.owner!==connection.runtimeOwner) heartbeatDraft=null;
  if (heartbeatDraft) return heartbeatEditor();
  const date = ms=>ms ? new Date(ms).toLocaleString() : '—';
  const cards = watches.map(w=>{
    const s=states[w.id]||{}, active=w.enabled==='true', rule=repairs[w.id];
    const eligible=heartbeatEligible(w);
    return `<article class="heartbeat-panel"><strong>${esc(w.name)}</strong>
      <p class="caption">${esc(w.interval)} · ${esc(w.model||l('Rules only','仅规则'))} · ${esc(w.source)}</p>
      <p>${active ? l('Next check','下次检查')+' '+date(s.next) : l('Paused','已暂停')} · ${l('Last checked','上次检查')} ${date(s.checked)}</p>
      ${s.error?`<p role="alert">${s.error==='budget_exhausted'?l('Daily limit reached','已用完今日额度'):l('Check failed. Review source and model.','检查失败，请核对来源和模型。')}</p>`:''}
      ${rule?`<p>${l('Automatic repair','自动修复')} · ${esc(rule.target)} · ${esc(rule.expires)}</p>`:''}
      <div class="row-actions">
        ${button(l('Check now','立即检查'),'heartbeat.run',{id:w.id})}
        ${uiButton(tr('Edit'),'editHeartbeat',['watch',w.id])}
        ${uiButton(l('Duplicate','复制'),'editHeartbeat',['copy',w.id])}
        ${uiButton(active?l('Pause','暂停'):l('Resume','恢复'),'changeHeartbeat',['toggle',w.id])}
        ${uiButton(tr('Delete'),'changeHeartbeat',['delete',w.id])}
        ${eligible?uiButton(rule?l('Edit grant','修改授权'):l('Authorize repairs','授权修复'),'editHeartbeat',['repair',w.id]):''}
        ${rule?button(l('Revoke','撤销授权'),'heartbeat.revoke',{id:w.id}):''}
      </div></article>`;
  }).join('');
  const labels={open:l('Open','待处理'),running:l('Repairing','修复中'),verifying:l('Checking','验证中'),
    resolved:l('Resolved','已恢复'),blocked:l('Review needed','需核实')};
  const inbox=Object.values(issues).sort((a,b)=>b.created-a.created).map(s=>
    `<article class="heartbeat-panel"><strong>${esc(s.name)}</strong> · ${esc(labels[s.status]||s.status)} · ${date(s.created)}
      ${s.source?`<p class="caption">${esc(s.source)}</p>`:''}
      <p>${esc(s.summary)}</p>${uiButton(l('Open conversation','打开会话'),'openHeartbeat',[s.issueID])}</article>`).join('');
  return `<p class="scope-note">${l('Monitor a file or public page. For automatic repair, choose a local project file and exact problem text in rules-only mode.',
    '定时检查文件或公开网页。如需授权自动修复，请选择项目内的本地文件，使用仅规则模式并填写要匹配的问题文本。')}</p>
    ${uiButton(l('New monitor','新建巡检'),'editHeartbeat',['watch'],'primary')}${cards}
    ${inbox?`<h2>${l('Notifications','问题通知')}</h2>${inbox}`:''}`;
}

const heartbeatHandlers = {
  onceHeartbeat(issueID) {
    heartbeatOnce.add(issueID);
    render();
  },
  async reviewHeartbeat(id) {
    const item=bench();
    if (!item || heartbeatDraft) return;
    let draft;
    if (state.capabilities?.memory && item.root) {
      try { draft=(await workspaceCall(item,'experience',{action:'list'})).proposal; }
      catch { /* An unavailable suggestion never creates an authorization. */ }
    }
    if (view!=='chat' || !isHere(item) || heartbeatDraft) return;
    const w=list(connection.heartbeat?.watches).find(x=>x.id===id);
    if (!heartbeatEligible(w) || connection.heartbeat?.repairs?.[id]) return;
    openView('settings','heartbeat');
    heartbeatHandlers.editHeartbeat('repair',id);
    if (draft?.before===w.contains && draft.after && !draft.after.includes(w.contains)) {
      heartbeatDraft.proposed=true;
      Object.assign(heartbeatDraft.values,{after:draft.after,notes:draft.notes});
      render();
    }
  },
  openHeartbeat(issueID) {
    if (send('heartbeat.open',{issueID})) openView('chat');
  },
  editHeartbeat(kind,id) {
    if (kind==='cancel') { heartbeatDraft=null; render(); return; }
    const h=connection.heartbeat||{};
    let w=list(h.watches).find(x=>x.id===id);
    if (id && !w) return;
    const values=kind==='repair' ? {target:w.source.slice(w.workspace.replace(/[\\/]+$/,'').length+1),
      before:w.contains,after:'',prompt:'',notes:'',model:'',effort:'default',
      expires:new Date(Date.now()+7*86400000).toISOString(),...h.repairs?.[id]} :
      {id:crypto.randomUUID(),name:'',source:'',model:'',effort:'default',prompt:'',enabled:'true',
        interval:'15m',budget:'24',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,...w};
    if (kind==='copy') {
      id=undefined; w=undefined;
      Object.assign(values,{id:crypto.randomUUID(),name:values.name.slice(0,90)+localText(' copy',' 副本'),enabled:'false'});
    }
    heartbeatDraft={owner:connection.runtimeOwner,kind,id,values,original:JSON.stringify([w,h.repairs?.[id]])};
    render();
    document.querySelector('#heartbeat-form input, #heartbeat-form textarea')?.focus();
  },
  changeHeartbeat(kind,id) {
    const rows=list(connection.heartbeat?.watches);
    if (kind==='delete' && !window.confirm(localText('Remove monitor and revoke its repair grant?','删除巡检并撤销其修复授权？'))) return;
    const watches=kind==='delete'?rows.filter(w=>w.id!==id):rows.map(w=>w.id===id?{...w,enabled:String(w.enabled!=='true')}:w);
    send('heartbeat.replace',{watches});
  },
};
document.addEventListener('input',event=>{
  const key=event.target.dataset?.watchField;
  if (!key || !heartbeatDraft) return;
  heartbeatDraft.values[key]=event.target.value;
  if (key==='model') { heartbeatDraft.values.effort='default'; render(); }
});
document.addEventListener('submit',event=>{
  if (event.target.id!=='heartbeat-form') return;
  event.preventDefault();
  const draft=heartbeatDraft;
  if (!draft || draft.owner!==connection.runtimeOwner) return;
  const {id,kind,values:v}=draft, h=connection.heartbeat||{}, rows=list(h.watches), w=rows.find(x=>x.id===id);
  const fail=text=>showActionError({message:text});
  if (draft.original!==JSON.stringify([w,h.repairs?.[id]]))
    return fail(localText('Settings changed. Reopen the editor.','设置已变更，请重新打开编辑器。'));
  if (kind==='repair') {
    if (v.before!==w.contains || !v.after || v.after.includes(v.before) || !(Date.parse(v.expires)>Date.now()))
      return fail(localText('Check the monitored text, replacement and expiry.','请核对匹配文本、替换内容及到期时间。'));
    if (!send('heartbeat.authorize',{id,rule:{...v,id:crypto.randomUUID(),expires:new Date(v.expires).toISOString()}})) return;
  } else {
    if (!v.budget) v.budget='24';
    if (!send('heartbeat.replace',{watches:id ? rows.map(x=>x.id===id?v:x):[...rows,v]})) return;
  }
  heartbeatDraft=null;
  render();
});
