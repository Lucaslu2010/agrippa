'use strict';

class AgrippaChat {
  constructor(options) {
    Object.assign(this, options);
    this.threads = [];
    this.drafts = new Map();
    this.unsure = new Map();
    this.epoch = 0;
    this.onReconnect = () => this.refresh();
  }
  get deviceID() { return this.client?.device.id; }
  get key() { return this.current?.id || ''; }
  get connected() { return this.client && !this.abort.signal.aborted; }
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
    this.client = this.current = this.before = null;
    this.threads = [];
    this.lines = [];
    this.drafts.clear();
    this.unsure.clear();
  }
  mount(preferred) {
    if (preferred && this.deviceID !== preferred) this.destroy();
    this.abort = new AbortController();
    window.addEventListener('online', this.onReconnect);
    if (this.client) this.workspace();
    else this.pair(preferred);
  }
  failure(error) {
    const {t} = this;
    return ({
      pairing_code_format: t('请输入 64 位十六进制配对码。如果电脑显示旧的短码，请更新桌面端并重新开启共享。','Enter the 64-digit hexadecimal pairing code. If your computer shows a shorter code, update the desktop app and restart sharing.'),
      pairing_required: t('配对码无效或已过期。请在电脑上重新查看配对码。','Invalid or expired code. Check the code on your computer.'),
      clock: t('设备时间不同步，请检查日期和时间。','Check the date and time on both devices.'),
      offline: t('电脑没有响应，请确认它仍在线。','Your computer did not respond. Check that it is online.'),
      busy: t('对话正在处理其他请求，请稍后重试。','This conversation is busy. Try again shortly.'),
      unavailable: t('电脑已断开、停止共享，或对话已不可用。','Your computer disconnected, stopped sharing or the conversation is unavailable.'),
      changed: t('对话已更新。请查看最新内容后再发送。','The conversation changed. Check the latest messages before sending.'),
      read_only: t('这个工作会话只能查看。请另开纯文本对话。','This is a work thread. Continue in a new text chat.'),
      invalid_text: t('单条消息不能超过 16 KB。','Each message must be 16 KB or less.'),
      model: t('请先在电脑上配置可用的模型。','Set up a model on your computer first.'),
      storage: t('电脑无法保存这条消息，请检查本机存储。','Your computer could not save this message. Check its storage.'),
      browser: t('请使用新版浏览器和 HTTPS 进行配对。','Open this page over HTTPS in a current browser to pair.')
    })[error.message] || this.errorMessage(error);
  }
  async pair(preferred) {
    const {t,esc} = this;
    const epoch = ++this.epoch;
    this.page.innerHTML = `<section class="auth content pair">
      <h1>${t('连接你的电脑','Connect to your computer')}</h1>
      <p>${t('在电脑上打开 Agrippa，进入「设置 → 连接 → 配对设备」，开启共享并复制配对码。','On your computer, open Agrippa → Settings → Connection → Pair a device. Enable sharing and copy the code.')}</p>
      <div id="pair-form" aria-live="polite">${t('正在查找可配对的设备…','Looking for available devices…')}</div>
      <div class="row"><button id="find" class="link">${t('重新查找','Refresh devices')}</button><a href="#devices">${t('管理设备','Manage devices')}</a></div></section>`;
    this.node('find').onclick = () => this.pair(preferred);
    const box = this.node('pair-form');
    try {
      const {devices} = await this.api('/v1/devices','GET',undefined,this.abort.signal);
      if (epoch !== this.epoch) return;
      const available = devices.filter(d => d.chat_available && d.online);
      if (!available.length) {
        box.innerHTML = `<div class="onboard"><h2>${t('还没有可配对的电脑','No computer is sharing yet')}</h2>
          <p>${devices.length ? t('请保持电脑在线，开启共享后点击「重新查找」。','Keep your computer online. Enable sharing, then refresh devices.')
          : t('先在电脑上登录同一账户，再开启共享。','Sign in to the same account on your computer first.')}</p>
          ${!devices.length ? `<a href="#download">${t('下载桌面端','Download the desktop app')} →</a>` : ''}</div>`;
        return;
      }
      box.innerHTML = `<form id="pair-device">
        <label for="host">${t('在线设备','Online device')}</label>
        <select id="host">${available.map((d,i) => `<option value="${i}" ${preferred === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select>
        <label for="code">${t('配对码','Pairing code')}</label>
        <input id="code" type="password" autocomplete="off" spellcheck="false" placeholder="${t('从电脑粘贴配对码','Paste the code from your computer')}" required>
        <small>${t('仅当前页面使用。刷新后需要重新配对。','The key stays in this page. Refreshing it will require pairing again.')}</small>
        <p id="pair-error" role="alert" class="error"></p>
        <button type="submit" class="button full">${t('连接并查看对话','Connect and view chats')}</button></form>`;
      const form = this.node('pair-device'), code = this.node('code'), submit = form.querySelector('button');
      form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        const device = available[Number(this.node('host').value)];
        submit.disabled = true;
        submit.textContent = t('正在连接…','Connecting…');
        this.node('pair-error').textContent = '';
        try {
          const client = await AgrippaCompanion.pair(device,code.value,this.api);
          if (epoch !== this.epoch) return;
          const result = await client.call({action:'list'},this.abort.signal);
          if (epoch !== this.epoch) return;
          this.client = client;
          this.threads = result.threads;
          this.more = result.more;
          this.workspace();
        } catch (error) {
          if (epoch === this.epoch) this.node('pair-error').textContent = this.failure(error);
        } finally {
          code.value = '';
          submit.disabled = false;
          submit.textContent = t('连接并查看对话','Connect and view chats');
        }
      };
    } catch (error) {
      if (epoch === this.epoch) box.textContent = this.failure(error);
    }
  }
  workspace() {
    const {t,esc} = this;
    this.page.innerHTML = `<section class="chat-layout" id="chat-layout">
      <aside class="threads">
        <div class="host"><span class="dot"></span><b>${esc(this.client.device.name)}</b><button class="link" id="disconnect">${t('断开','Disconnect')}</button></div>
        <button class="button secondary full" id="new-chat">＋ ${t('新对话','New chat')}</button>
        <div class="row"><h2>${t('对话','Conversations')}</h2><button class="link" id="reload">${t('刷新','Refresh')}</button></div>
        <div id="thread-list"></div><p class="error" role="status" id="rail-status"></p>
      </aside>
      <div class="reader">
        <div class="chat-heading"><button id="back" class="link">‹ ${t('列表','Chats')}</button><h1 id="chat-title"></h1>
          <button id="reload-thread" class="link">${t('刷新','Refresh')}</button></div>
        <div id="transcript" class="transcript" tabindex="0" aria-label="${t('对话内容','Messages')}"></div>
        <div class="chat-bottom"><p class="error" id="chat-error" role="alert"></p><p id="chat-note" role="status"></p>
          <form id="composer"><textarea rows="1" id="draft" placeholder="${t('给 Agrippa 发消息','Message Agrippa')}" aria-label="${t('消息','Message')}" maxlength="16384"></textarea>
            <button type="submit" id="send" class="button">${t('发送','Send')}</button></form>
        </div>
      </div></section>`;
    this.node('disconnect').onclick = () => { this.destroy(); this.mount(); };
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
    this.list();
    this.select(this.current ?? null,false);
  }
  list() {
    const {t,esc} = this;
    const items = this.node('thread-list');
    items.innerHTML = this.threads.map((thread,i) =>
      `<button class="thread" data-index="${i}" ${this.key === thread.id ? 'aria-current="true"' : ''}>
        <b>${esc(thread.title || t('未命名','Untitled'))}</b>
        <small>${thread.busy ? t('处理中…','Working…') : thread.chat ? t('纯文本对话','Text chat') : t('工作会话','Work thread')}</small>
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
    this.refresh();
    if (show && !thread) this.node('draft').focus();
  }

  composerState() {
    const {t} = this;
    const draft = this.node('draft');
    const busy = this.current?.busy;
    const fork = this.current && !this.current.chat;
    const retry = this.unsure.has(this.key);
    const disabled = this.sending || busy || !draft.value.trim();
    draft.readOnly = this.sending;
    this.node('send').disabled = disabled;
    this.node('new-chat').disabled = this.sending;
    this.node('send').textContent = this.sending ? t('发送中…','Sending…')
      : retry ? t('重试','Retry') : fork ? t('另开对话','Continue in chat') : t('发送','Send');
    this.node('chat-note').textContent = busy ? t('正在等待电脑完成回复…','Waiting for your computer to finish…')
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
    for (const line of this.lines) {
      const item = document.createElement('article');
      const user = line.role === 'user';
      item.className = user ? 'bubble user-line' : 'bubble';
      const header = document.createElement('header');
      const author = document.createElement('strong');
      author.textContent = user ? this.t('你', 'You') : 'Agrippa';
      header.append(author);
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
      body.textContent = line.text || (line.state === 'streaming' ? '…' : '');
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
    const message = this.failure(error);
    this.node('chat-error').textContent = message;
    this.node('rail-status').textContent = message;
    if (error.message === 'pairing_required') {
      this.destroy();
      this.mount();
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
      if (thread && this.lines.length && thread.revision === this.current.revision && !thread.busy && !this.current.busy) {
        this.current = thread;
        this.node('chat-title').textContent = thread.title;
        return;
      }
      const response = await this.client.call({action:'read',session:this.key},this.abort.signal);
      if (epoch !== this.epoch) return;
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
    this.unsure.set(key,{messageID,text});
    try {
      const action = this.current && !this.current.chat ? 'continue' : 'send';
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
