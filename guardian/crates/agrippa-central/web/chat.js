'use strict';

class AgrippaChat {
  constructor(options) {
    Object.assign(this, options);
    this.agentEnabled = false;
    this.threads = [];
    this.drafts = new Map();
    this.unsure = new Map();
    this.epoch = 0;
    this.onReconnect = () => this.connected ? this.refresh() : this.node('find')?.click();
  }
  get deviceID() { return this.client?.device.id; }
  get key() { return this.current?.id || ''; }
  get connected() { return this.client && !this.abort.signal.aborted && this.node('chat-layout'); }
  node(id) { return this.page.querySelector('#' + id); }
  leave() {
    this.epoch++;
    this.abort?.abort();
    this.sending = this.loading = false;
    clearTimeout(this.timer);
    window.removeEventListener('online', this.onReconnect);
  }
  destroy() {
    this.leave();
    this.clearDesktop();
  }
  clearDesktop() {
    this.client = this.current = this.before = null;
    this.agentEnabled = false;
    this.threads = [];
    this.lines = [];
    this.drafts.clear();
    this.unsure.clear();
  }
  mount(preferred, autoOpen = preferred ? true : this.autoOpen ?? true) {
    window.addEventListener('online', this.onReconnect);
    this.chooseDesktop(preferred ?? this.deviceID, autoOpen);
  }
  failure(error) {
    const {t} = this;
    return ({
      agent_disabled: t('请在电脑的连接设置中开启远程智能体。','Enable remote agent access in Connection settings on your computer.'),
      desktop_required: t('请在电脑上查看完整请求。','Review the full request on the computer.'),
      clock: t('设备时间不同步，请检查日期和时间。','Check the date and time on both devices.'),
      offline: t('电脑没有响应，请确认它仍在线。','Your computer did not respond. Check that it is online.'),
      busy: t('对话正在处理其他请求，请稍后重试。','This conversation is busy. Try again shortly.'),
      unavailable: t('电脑已断开、停止共享，或对话已不可用。','Your computer disconnected, stopped sharing or the conversation is unavailable.'),
      changed: t('对话已更新。请查看最新内容后再发送。','The conversation changed. Check the latest messages before sending.'),
      read_only: t('这个工作会话只能查看。请另开纯文本对话。','This is a work thread. Continue in a new text chat.'),
      invalid_text: t('单条消息不能超过 16 KB。','Each message must be 16 KB or less.'),
      model: t('请先在电脑上配置可用的模型。','Set up a model on your computer first.'),
      storage: t('电脑无法保存这条消息，请检查本机存储。','Your computer could not save this message. Check its storage.'),
      browser: t('请使用新版浏览器通过 HTTPS 打开对话。','Open chat over HTTPS in a current browser.')
    })[error.message] || this.errorMessage(error);
  }
  async chooseDesktop(preferred, autoOpen = true) {
    const {t,esc} = this;
    const epoch = ++this.epoch;
    this.abort?.abort();
    this.abort = new AbortController();
    this.autoOpen = autoOpen;
    this.page.innerHTML = `<section class="auth content computers">
      <h1>${t('选择电脑','Choose a computer')}</h1>
      <p>${t('打开在线电脑上的对话。此浏览器与电脑之间的对话内容会加密传输。','Open chats on an online computer. Messages are encrypted between this browser and your computer.')}</p>
      <div id="computers" aria-live="polite">${t('正在查找电脑…','Looking for computers…')}</div>
      <div class="connection-progress"><p id="connection-status" role="status"></p>
        <button hidden id="cancel-connect" class="link">${t('取消','Cancel')}</button></div>
      <div class="row"><button id="find" class="link">${t('刷新列表','Refresh devices')}</button><a href="#devices">${t('管理设备','Manage devices')}</a></div></section>`;
    this.node('find').onclick = () => this.chooseDesktop(preferred, autoOpen);
    const box = this.node('computers');
    const status = this.node('connection-status');
    try {
      const {devices} = await this.api('/v1/devices','GET',undefined,this.abort.signal);
      if (epoch !== this.epoch) return;
      const available = devices.filter(AgrippaCompanion.available);
      if (this.client && !available.some(d => d.id === this.deviceID && d.chat_public_key === this.client.device.chat_public_key)) this.clearDesktop();
      if (!available.length) {
        box.innerHTML = `<div class="onboard"><h2>${t('暂无可用电脑','No computers available')}</h2>
          <p>${devices.length ? t('请保持电脑在线。如果你已关闭对话共享，可在桌面端「设置 → 连接」中重新打开。','Keep your computer online. If you turned off chat sharing, turn it on in Settings → Connection on that computer.')
          : t('在电脑上打开 Agrippa，在「设置 → 连接」中选择联网模式，用此账户登录。','Open Agrippa on your computer, choose Connected in Settings → Connection and sign in with this account.')}</p>
          ${!devices.length ? `<a href="#download">${t('下载桌面应用','Download the desktop app')} →</a>` : ''}</div>`;
        return;
      }
      box.innerHTML = available.map((device,i) => `<button type="button" class="computer" data-computer="${i}">
        <span><strong>${esc(device.name)}</strong><small>${esc(device.platform)}</small></span>
        <span aria-hidden="true">→</span></button>`).join('');
      const buttons = Array.from(box.querySelectorAll('[data-computer]'));
      buttons.forEach((button,i) => { button.onclick = () => this.chooseDesktop(available[i].id); });
      const device = preferred ? available.find(d => d.id === preferred) : available.length === 1 ? available[0] : null;
      if (preferred && !device) status.textContent = t('刚才选择的电脑已不可用。','The computer you selected is no longer available.');
      if (!device || !autoOpen) return;
      const button = buttons[available.indexOf(device)], cancel = this.node('cancel-connect');
      button.disabled = true;
      cancel.hidden = false;
      cancel.onclick = () => this.chooseDesktop(undefined,false);
      status.textContent = t(`正在连接「${device.name}」…`,`Connecting to ${device.name}…`);
      try {
        const client = await AgrippaCompanion.connect(device,this.api);
        if (epoch !== this.epoch) return;
        const result = await client.call({action:'list'},this.abort.signal);
        if (epoch !== this.epoch) return;
        if (this.deviceID !== device.id) this.clearDesktop();
        this.client = client;
        this.agentEnabled = result.agentEnabled === true;
        this.threads = result.threads;
        this.more = result.more;
        this.current = this.threads.find(thread => thread.id === this.key) ?? null;
        this.workspace();
      } finally {
        button.disabled = false;
        cancel.hidden = true;
      }
    } catch (error) {
      if (epoch !== this.epoch || error.name === 'AbortError') return;
      if (!box.querySelector('button')) box.replaceChildren();
      status.className = 'error';
      status.textContent = this.failure(error);
    }
  }
  workspace() {
    const {t,esc} = this;
    this.page.innerHTML = `<section class="chat-layout" id="chat-layout">
      <aside class="threads">
        <div class="host"><span class="dot"></span><b>${esc(this.client.device.name)}</b><button class="link" id="disconnect">${t('切换电脑','Switch computer')}</button></div>
        <button class="button secondary full" id="new-chat">＋ ${t('新对话','New chat')}</button>
        <div class="row"><h2>${t('对话','Conversations')}</h2><button class="link" id="reload">${t('刷新','Refresh')}</button></div>
        <div id="thread-list"></div><p class="error" role="status" id="rail-status"></p>
      </aside>
      <div class="reader">
        <div class="chat-heading"><button id="back" class="link">‹ ${t('列表','Chats')}</button><h1 id="chat-title"></h1>
          <button id="reload-thread" class="link">${t('刷新','Refresh')}</button></div>
        <div id="transcript" class="transcript" tabindex="0" aria-label="${t('对话内容','Messages')}"></div>
        <div class="chat-bottom">
          <section id="agent-request" aria-live="polite" hidden></section>
          <div class="row"><label id="agent-mode" hidden><input type="checkbox" id="agent-toggle"> ${t('使用电脑上的智能体和工具','Use desktop agent and tools')}</label>
          <button class="link" id="stop-turn" hidden>${t('停止本轮','Stop turn')}</button></div><p class="error" id="chat-error" role="alert"></p><p id="chat-note" role="status"></p>
          <form id="composer"><textarea rows="1" id="draft" placeholder="${t('给 Agrippa 发消息','Message Agrippa')}" aria-label="${t('消息','Message')}" maxlength="16384"></textarea>
            <button type="submit" id="send" class="button">${t('发送','Send')}</button></form>
        </div>
      </div></section>`;
    this.node('agent-toggle').onchange = () => this.composerState();
    this.node('stop-turn').onclick = () => this.respond('stop',this.current?.turnID);
    this.node('disconnect').onclick = () => { this.destroy(); this.mount(undefined,false); };
    this.node('back').onclick = () => { this.node('chat-layout').classList.remove('reading'); this.refresh(); };
    this.node('new-chat').onclick = () => this.select(null);
    this.node('reload').onclick = () => this.refresh();
    this.node('reload-thread').onclick = () => this.refresh();
    const draft = this.node('draft');
    draft.oninput = () => {
      this.drafts.set(this.key, draft.value);
      if (this.unsure.get(this.key)?.text !== draft.value.trim()) this.unsure.delete(this.key);
      this.composerState();
    };
    draft.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && !event.shiftKey &&
          (event.ctrlKey || event.metaKey || matchMedia('(pointer:fine)').matches)) {
        event.preventDefault();
        this.send();
      }
    };
    this.node('composer').onsubmit = event => { event.preventDefault(); this.send(); };
    this.select(this.current ?? null,false);
  }
  list() {
    const {t,esc} = this;
    const items = this.node('thread-list');
    items.innerHTML = this.threads.map((thread,i) =>
      `<button class="thread" data-index="${i}" ${this.key === thread.id ? 'aria-current="true"' : ''}>
        <b>${esc(thread.title || t('未命名','Untitled'))}</b>
        <small>${thread.waiting ? t('等待你处理','Needs attention') : thread.busy ? t('处理中…','Working…') : thread.chat ? t('纯文本对话','Text chat') : t('工作会话','Work thread')}</small>
      </button>`).join('') || `<p class="muted">${t('还没有对话，试试发送第一条消息。','No conversations yet. Send the first message.')}</p>`;
    items.querySelectorAll('[data-index]').forEach(button => {
      button.onclick = () => this.select(this.threads[Number(button.dataset.index)]);
    });
    if (this.more) {
      const more = document.createElement('button');
      more.className = 'link';
      more.textContent = t('更多对话','More conversations');
      more.onclick = () => this.refresh(true);
      items.append(more);
    }
  }
  select(thread,show = true) {
    if (this.sending) return;
    this.epoch++;
    this.loading = false;
    this.current = thread;
    this.renderRequest(null);
    this.node('agent-toggle').checked = this.unsure.get(this.key)?.action === 'agent.send' || !!(thread && !thread.chat && this.agentEnabled);
    this.before = null;
    this.lines = [];
    this.node('chat-title').textContent = thread?.title || this.t('新对话','New chat');
    if (show || thread) this.node('chat-layout').classList.add('reading');
    this.node('draft').value = this.drafts.get(this.key) || '';
    this.node('chat-error').textContent = '';
    this.node('rail-status').textContent = '';
    this.list();
    this.display();
    this.composerState();
    if (show || thread) this.refresh();
    else this.schedule();
    if (show && !thread) this.node('draft').focus();
  }

  renderRequest(item) {
    const panel = this.node('agent-request');
    // Retain answer inputs and focus while the transcript is polling.
    // Swift's encoder can emit identical dictionaries in different key orders.
    const signature = JSON.stringify(item || null, (_,value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
    if (panel.dataset.signature === signature) return;
    panel.dataset.signature = signature;
    panel.replaceChildren();
    panel.hidden = !item;
    if (!item) return;
    const {t,esc} = this;
    const approval = item.kind === 'approval';
    const button = (label,action,primary=false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = primary ? 'button' : 'button secondary';
      b.textContent = label;
      b.onclick = () => this.respond(action,item.id);
      return b;
    };
    const name = approval ? t('命令审批','Command approval') : t('需要你的回答','Your answer is needed');
    panel.innerHTML = `<strong>${name}</strong>${item.task ? ' · '+esc(item.task) : ''}`;
    const actions = document.createElement('div');
    actions.className = 'row';
    if (approval) {
      const command = document.createElement('pre');
      command.textContent = item.command;
      const reason = document.createElement('p');
      reason.textContent = item.reason || '';
      panel.append(reason,command);
      actions.append(button(t('拒绝','Deny'),'deny'),button(t('允许一次','Allow once'),'approve'));
    } else {
      for (const [i,q] of item.questions.entries()) {
        const group = document.createElement('fieldset');
        group.innerHTML = `<legend>${esc(q.question)}</legend>`;
        if (Object.hasOwn(item.answers || {},q.qid)) {
          const saved = document.createElement('small');
          saved.textContent = t('已回答','Answered')+' · '+(item.answers[q.qid] || t('已跳过','Skipped'));
          group.append(saved);
        } else {
          for (const value of q.choices) {
            const label = document.createElement('label');
            const option = document.createElement('input');
            option.type = q.multi_select ? 'checkbox' : 'radio';
            option.name = 'choice-'+i;
            option.value = value;
            label.append(option,document.createTextNode(value));
            group.append(label);
          }
          const answer = document.createElement('textarea');
          answer.rows = 1;
          answer.placeholder = t('输入回答，留空则跳过','Type an answer or leave blank to skip');
          answer.setAttribute('aria-label',q.question);
          group.append(answer);
          if (!q.multi_select) {
            group.onchange = event => { if (event.target.matches('input')) answer.value = ''; };
            answer.oninput = () => group.querySelectorAll('input').forEach(el=>{el.checked=false;});
          }
        }
        panel.append(group);
      }
      const submit = button(t('提交回答','Submit answers'),'answer',true);
      submit.onclick = () => {
        const groups = panel.querySelectorAll('fieldset');
        const answers = Object.fromEntries(item.questions.map((q,i)=>{
          const group = groups[i];
          const values = Array.from(group.querySelectorAll('input:checked'),el=>el.value);
          const text = group.querySelector('textarea')?.value.trim();
          if (text) values.push(text);
          const value = q.multi_select && values.length ? JSON.stringify(values) : values[0] || '';
          return [q.qid,Object.hasOwn(item.answers || {},q.qid) ? item.answers[q.qid] : value];
        }));
        this.respond('answer',item.id,answers);
      };
      actions.append(submit);
    }
    panel.append(actions);
  }

  async respond(action,requestID,answers) {
    if (!this.connected || !this.agentEnabled || this.sending || !this.current) return;
    const epoch = ++this.epoch;
    this.loading = false;
    this.sending = true;
    clearTimeout(this.timer);
    this.composerState();
    try {
      await this.client.call({action:'agent.'+action,session:this.key,requestID,answers},this.abort.signal);
      if (this.epoch === epoch) this.renderRequest(null);
    } catch (error) {
      this.showFailure(error,epoch);
      if (epoch === this.epoch && !['changed','agent_disabled'].includes(error.message)) {
        this.sending = false;
        this.composerState();
        this.schedule();
        return;
      }
    } finally {
      if (epoch === this.epoch && this.sending) {
        this.sending = false;
        this.composerState();
        await this.refresh();
      }
    }
  }

  get agentMode() {
    return this.agentEnabled && !this.current?.chat && this.node('agent-toggle').checked;
  }
  composerState() {
    const {t} = this;
    const draft = this.node('draft');
    const busy = this.current?.busy;
    const fork = this.current && !this.current.chat && !this.agentMode;
    this.node('agent-mode').hidden = !this.agentEnabled || !!this.current?.chat || !!busy;
    this.node('agent-toggle').disabled = this.sending || this.unsure.has(this.key);
    this.node('stop-turn').hidden = !this.agentEnabled || !this.current?.turnID;
    this.node('stop-turn').disabled = this.sending;
    this.node('agent-request').inert = this.sending;
    const retry = this.unsure.has(this.key);
    const disabled = this.sending || busy || !draft.value.trim();
    draft.readOnly = this.sending;
    this.node('send').disabled = disabled;
    this.node('new-chat').disabled = this.sending;
    this.node('send').textContent = this.sending ? t('发送中…','Sending…')
      : retry ? t('重试','Retry') : fork ? t('另开对话','Continue in chat') : t('发送','Send');
    this.node('chat-note').textContent = busy ? t('正在等待电脑完成回复…','Waiting for your computer to finish…')
      : this.agentMode ? t('使用电脑的工具和权限，在原对话中执行任务。','Uses the computer’s tools and permissions in this conversation.')
      : fork ? t('发送将新建纯文本对话，使用最近 20 轮以内的对话，过长内容会节选。不会执行工具或修改原会话。',
        'Continue in a new text chat with up to 20 recent turns. Long replies may be excerpted. No tools or changes to the original thread.')
      : t('纯文本对话 · 使用所连接电脑的模型','Text only · Uses your computer’s model');
  }
  display(older = false) {
    const view = this.node('transcript');
    const oldHeight = view.scrollHeight;
    const atBottom = oldHeight - view.clientHeight - view.scrollTop < 85;
    const oldTop = view.scrollTop;
    view.replaceChildren();
    if (!this.current) {
      const welcome = document.createElement('p');
      welcome.className = 'welcome';
      welcome.textContent = this.t('选择一段对话，或从新问题开始。','Choose a conversation or start with a new question.');
      view.append(welcome);
      return;
    }
    if (this.before) {
      const earlier = document.createElement('button');
      earlier.className = 'link earlier';
      earlier.textContent = this.t('加载更早的消息','Load earlier messages');
      earlier.onclick = () => this.earlier();
      view.append(earlier);
    }
    const clock = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});
    const full = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'medium'});
    for (const line of this.lines) {
      const item = document.createElement('article');
      const user = line.role === 'user';
      item.className = user ? 'bubble user-line' : 'bubble';
      const header = document.createElement('header');
      const author = document.createElement('strong');
      author.textContent = user ? this.t('你', 'You') : 'Agrippa';
      header.append(author);
      if (Number.isSafeInteger(line.timestampMs) && line.timestampMs > 0 && line.timestampMs <= 8640000000000000) {
        const instant = new Date(line.timestampMs);
        const time = document.createElement('time');
        time.dateTime = instant.toISOString();
        time.textContent = clock.format(instant);
        time.title = full.format(instant);
        time.setAttribute('aria-label',time.title);
        header.append(time);
      }
      if (line.text && navigator.clipboard) {
        const copy = document.createElement('button');
        copy.className = 'link copy';
        copy.textContent = this.t('复制','Copy');
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(line.text); copy.textContent = this.t('已复制','Copied'); }
          catch { this.notice(this.t('无法复制，请手动选择文字。','Select the text to copy it manually.')); }
        };
        header.append(copy);
      }
      const body = document.createElement('div');
      const text = line.text || (line.state === 'streaming' ? '…' : '');
      if (user) body.textContent = text;
      else body.innerHTML = AgrippaMath.text(text);
      item.append(header,body);
      if (line.state === 'interrupted') {
        const hint = document.createElement('small');
        hint.textContent = this.t('回复中断','Interrupted');
        item.append(hint);
      }
      view.append(item);
    }
    view.scrollTop = older ? view.scrollHeight - oldHeight + oldTop : atBottom ? view.scrollHeight : oldTop;
  }
  async earlier() {
    if (!this.before || this.loading || this.sending) return;
    const epoch = this.epoch;
    this.loading = true;
    try {
      const batch = await this.client.call({action:'read',session:this.key,revision:this.current.revision,before:this.before}, this.abort.signal);
      if (epoch !== this.epoch) return;
      const lines = batch.messages || [];
      if (lines.length && lines.at(-1).id === this.lines[0]?.id) this.lines[0].text = lines.pop().text + this.lines[0].text;
      this.lines = [...lines,...this.lines];
      this.before = batch.before;
      this.display(true);
    } catch (error) { this.showFailure(error,epoch); }
    finally { if (epoch === this.epoch) { this.loading = false; this.schedule(); } }
  }
  schedule() {
    clearTimeout(this.timer);
    if (this.connected) this.timer = setTimeout(() => this.refresh(), this.current?.busy ? 1750 : 8500);
  }
  showFailure(error,epoch) {
    if (epoch !== this.epoch || error.name === 'AbortError') return;
    if (['changed','agent_disabled','desktop_required','unavailable'].includes(error.message)) this.renderRequest(null);
    const message = this.failure(error);
    this.node('chat-error').textContent = message;
    this.node('rail-status').textContent = message;
    if (['offline','unavailable','network'].includes(error.message)) {
      const previous = this.deviceID;
      this.leave();
      this.mount(previous,false);
      this.notice(message);
    }
  }
  async refresh(more = false) {
    if (!this.connected || this.loading || this.sending || document.hidden) return;
    const epoch = this.epoch;
    this.loading = true;
    clearTimeout(this.timer);
    try {
      const result = await this.client.call({action:'list',offset:more ? this.threads.length : 0},this.abort.signal);
      if (epoch !== this.epoch) return;
      this.agentEnabled = result.agentEnabled === true;
      if (!this.agentEnabled) {
        this.node('agent-toggle').checked = false;
        this.renderRequest(null);
      }
      this.composerState();
      if (more) {
        this.threads.push(...result.threads.filter(item => !this.threads.some(t => t.id === item.id)));
        this.more = result.more;
      } else {
        const previous = this.threads;
        this.threads = result.threads;
        this.more = result.more;
        if (result.more && previous.length > result.threads.length) {
          this.threads.push(...previous.slice(20).filter(item => !result.threads.some(t => t.id === item.id)));
        }
      }
      this.node('rail-status').textContent = '';
      if (!this.unsure.has(this.key)) this.node('chat-error').textContent = '';
      this.list();
      if (!this.current || more) return;
      const thread = this.threads.find(t => t.id === this.key);
      if (thread && this.lines.length && thread.revision === this.current.revision && !thread.busy && !this.current.busy && !thread.waiting && !this.current.waiting) {
        this.current = thread;
        this.node('chat-title').textContent = thread.title;
        return;
      }
      const response = await this.client.call({action:'read',session:this.key},this.abort.signal);
      if (epoch !== this.epoch) return;
      let item;
      if (this.agentEnabled && response.thread.waiting) {
        const details = await this.client.call({action:'agent.inspect',session:this.key},this.abort.signal);
        if (epoch !== this.epoch) return;
        item = details.interaction;
      }
      this.renderRequest(item);
      this.current = response.thread;
      this.node('chat-title').textContent = this.current.title;
      this.before = response.before;
      this.lines = response.messages || [];
      this.display();
      this.composerState();
    } catch (error) {
      if (epoch === this.epoch && error.message === 'unavailable') {
        this.lines = [];
        this.before = null;
        this.display();
      }
      this.showFailure(error,epoch);
    } finally { if (epoch === this.epoch) { this.loading = false; this.schedule(); } }
  }
  async send() {
    const draft = this.node('draft');
    const text = draft.value.trim();
    if (!this.connected || this.sending || this.current?.busy || !text) return;
    const epoch = ++this.epoch;
    const key = this.key;
    clearTimeout(this.timer);
    this.loading = false;
    this.sending = true;
    this.composerState();
    this.node('chat-error').textContent = '';
    const messageID = this.unsure.get(key)?.messageID ?? crypto.randomUUID();
    const action = this.unsure.get(key)?.action || (this.agentMode ? 'agent.send' : this.current && !this.current.chat ? 'continue' : 'send');
    this.unsure.set(key,{messageID,text,action});
    try {
      const reply = await this.client.call({action, session:this.current?.id, revision:this.current?.revision, text, messageID}, this.abort.signal);
      if (epoch !== this.epoch) return;
      this.drafts.delete(key);
      this.unsure.delete(key);
      this.sending = false;
      this.select(reply.thread);
      if (matchMedia('(pointer:fine)').matches) draft.focus();
    } catch (error) {
      this.showFailure(error,epoch);
    } finally {
      if (epoch === this.epoch) { this.sending = false; this.composerState(); this.schedule(); }
    }
  }
}
