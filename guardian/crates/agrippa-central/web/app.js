'use strict';

(() => {
const el = id => document.getElementById(id);
const page = el('main');
const dialog = el('dialog');
let zh = navigator.language.toLowerCase().startsWith('zh');
try {
  const choice = localStorage.getItem('agrippa.language');
  if (choice) zh = choice === 'zh';
} catch { /* Private browsers may not allow a preference to persist. */ }
const t = (chinese, english) => zh ? chinese : english;
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const byteLength = text => new TextEncoder().encode(text).length;
const label = () => ({
  home: t('介绍', 'Overview'), download: t('下载', 'Download'), chat: t('对话', 'Chat'),
  login: t('登录', 'Sign in'), register: t('注册', 'Sign up'), account: t('账户', 'Account'),
  devices: t('设备', 'Devices'), inbox:t('提醒','Alerts')
});
let account = null;
let generation = 0;
let current = '';
let afterLogin = 'chat';
let toastTimer, chat, registration = false, started = false;
let requestScope = new AbortController();
const protectedPages = new Set(['account', 'devices', 'chat', 'inbox']);
const pendingSaves = new Map();
const path = () => Object.hasOwn(label(), location.hash.slice(1)) ? location.hash.slice(1) : 'home';

function notice(message) {
  clearTimeout(toastTimer);
  el('toast').textContent = message;
  el('toast').hidden = false;
  toastTimer = setTimeout(() => { el('toast').hidden = true; }, 4400);
}
function goto(name, replace = false) {
  if (replace) history.replaceState(null, '', '#' + name);
  else if (location.hash !== '#' + name) { location.hash = name; return; }
  render();
}
function resetAccount() {
  account = null;
  registration = false;
  preferredDevice = pendingNotice = undefined;
  pendingSaves.clear();
  chat?.destroy();
  chat = null;
  requestScope.abort();
  page.replaceChildren();
  el('top').replaceChildren();
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
}
async function api(url, method = 'GET', body, signal) {
  const options = {method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: signal || requestScope.signal};
  if (body !== undefined) {
    options.headers = {'Content-Type': 'application/json'};
    options.body = JSON.stringify(body);
  }
  const epoch = generation;
  let result;
  try { result = await fetch(url, options); }
  catch (error) { if (error.name === 'AbortError') throw error; throw new Error('network'); }
  if (epoch !== generation || options.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  if (!result.ok) {
    if (result.status === 401 && account && url !== '/v1/auth/login') {
      if (protectedPages.has(current)) afterLogin = current;
      resetAccount();
      goto('login', true);
      notice(t('登录已过期，请重新登录。', 'Your session expired. Please sign in again.'));
      throw new DOMException('Signed out', 'AbortError');
    }
    const data = await result.json().catch(() => ({}));
    throw new Error(result.status === 429 ? 'rate_limited' : data.error || 'network');
  }
  const data = result.status === 204 ? null : await result.json();
  if (epoch !== generation || options.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  return data;
}
function errorMessage(error) {
  const errors = {
    network: t('无法连接，请检查网络后重试。', 'Could not connect. Check your network and try again.'),
    username_taken: t('该用户名已被使用，请换一个。', 'That username is taken. Choose another one.'),
    unauthorized: t('用户名或密码不正确。', 'Incorrect username or password.'),
    invalid_request: t('请检查填写的内容。', 'Check the information you entered.'),
    password_mismatch: t('当前密码不正确。', 'The current password is incorrect.'),
    rate_limited: t('请求较多，请稍后再试。', 'Too many requests. Please try again shortly.'),
    unavailable: t('这台设备已不可用，请刷新列表。', 'This device is unavailable. Refresh the list.'),
    origin_forbidden: t('请从 Agrippa 官方网站继续。', 'Continue on the Agrippa website.'),
    origin_required: t('请在浏览器中打开 Agrippa 网站。', 'Open the Agrippa website in a browser.')
  };
  return errors[error.message] || t('操作未完成，请稍后再试。', 'Could not complete this action. Try again shortly.');
}
function navigation() {
  const item = key => `<a href="#${key}" ${key === current ? 'aria-current="page"' : ''}>${label()[key]}</a>`;
  const auth = account
    ? `<a href="#account" class="account-name" aria-label="${label().account}"><span>${esc(account.username.slice(0,1).toUpperCase())}</span><b>${esc(account.username)}</b></a>`
    : `<a href="#login" class="signin">${label().login}</a><a href="#register" class="button small">${label().register}</a>`;
  el('top').innerHTML = `<div class="nav-wrap">
    <a class="wordmark" href="#home"><img src="/mark.png" width="35" height="35" alt="">Agrippa</a>
    <nav aria-label="${t('主导航','Main navigation')}">${item('home')}${item('download')}${item('chat')}${account ? item('devices') + item('inbox') : ''}</nav>
    <div class="nav-actions"><button class="language" id="language" type="button" aria-label="${t('切换至英文','切换至中文')}">${t('EN','中')}</button>${auth}</div>
  </div>`;
  el('language').onclick = () => {
    zh = !zh;
    try { localStorage.setItem('agrippa.language', zh ? 'zh' : 'en'); } catch {}
    render();
  };
}
function homePage() {
  page.innerHTML = `<div class="home wrap">
    <section class="hero">
      <div class="hero-text">
        <p class="overline">${t('Agrippa 桌面助手','Agrippa desktop assistant')}</p>
        <h1>${t('在电脑上开工，<br>用手机接着聊。','Start at your desk.<br>Pick up anywhere.')}</h1>
        <p class="intro">${t('在 Windows、Linux 或 macOS 上选择模型、处理文件、确认操作。离开电脑后，用手机、平板或浏览器继续讨论。','Choose models, work with files and approve actions on Windows, Linux or macOS. Read and continue the conversation from your phone, tablet or browser.')}</p>
        <div class="row"><a class="button" href="#download">${t('下载 Agrippa','Download Agrippa')} <span aria-hidden="true">↓</span></a>
        <a class="text-link" href="#chat">${t('打开网页对话','Open web chat')} <span aria-hidden="true">↗</span></a></div>
        ${cliInstaller()}
      </div>
      <figure class="sample" aria-label="${t('对话示例','Example conversation')}">
        <div class="sample-frame">
          <div class="sample-head"><img src="/mark.png" alt="" width="30" height="30"><b>Agrippa</b><span>${t('对话示例','Example')}</span></div>
          <div class="sample-body">
            <div class="sample-question">${t('周五只有 15 分钟，演示怎么安排？','We have 15 minutes on Friday. How should we run the demo?')}</div>
            <div class="sample-answer"><b>${t('先让大家看到成品。','Show the finished product first.')}</b>
            ${t('把背景介绍放到演示里，最后留 5 分钟给提问。','Explain the background as you go. Save five minutes for questions.')}</div>
            <ol><li><time>00—02</time>${t('从用户的问题讲起','Start with the problem')}</li><li><time>02—10</time>${t('演示一次完整操作','Walk through the workflow')}</li><li><time>10—15</time>${t('提问和下一步','Questions and next steps')}</li></ol>
          </div>
        </div>
        <div class="sample-follow"><span>${t('在平板上接着聊','Continued on tablet')}</span>${t('帮我写两句开场白。','Draft the opening lines for me.')}</div>
      </figure>
    </section>
    <section class="explain"><h2>${t('一段对话，<br>两种用法。','One conversation.<br>Two ways to work.')}</h2>
      <div class="explain-rows">
        <article><h3>${t('电脑负责执行','Work on the desktop')}</h3><p>${t('用单个模型，或按顺序设置备用模型。选定工作区后，你可以检查工具操作、从某条回复分支，或为项目启用加密快照。','Pick one model or set a fallback order. Choose a workspace, review tool actions, branch from a reply or enable encrypted project snapshots.')}</p></article>
        <article><h3>${t('在手机和网页上继续任务','Continue tasks on mobile and web')}</h3><p>${t('登录同一账户，即可打开在线电脑上的对话。在电脑上开启远程智能体后，可以继续任务、回答问题和审批命令。','Sign in with the same account to open chats on your online computer. Enable remote agent access on the computer to continue tasks, answer questions and review commands.')}</p></article>
        <article><h3>${t('管理对话共享','Manage chat sharing')}</h3><p>${t('在联网模式下，你的账户默认可以加密访问电脑上未归档的对话。你可以在电脑的连接设置中关闭共享。模型请求会发送至你选择的服务。','In Connected mode, your account has encrypted access to unarchived chats by default. You can turn sharing off in your computer’s Connection settings. Model requests go to your chosen provider.')}</p></article>
      </div>
    </section>
    <footer><strong>Agrippa</strong><a href="#download">${label().download}</a><a href="#account">${t('管理账户','Manage account')}</a></footer>
  </div>`;
  wireCliInstaller();
}
const platformNames = {macos: 'macOS', windows: 'Windows', linux: 'Linux'};
function browserPlatform() {
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua))) return 'mobile';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux/i.test(ua)) return 'linux';
  return /Macintosh/i.test(ua) ? 'macos' : '';
}
const cliCommands = {
  unix: 'curl -fsSL https://agrippa.wh1spered.com/install.sh | bash',
  windows: "irm https://agrippa.wh1spered.com/install.ps1 | iex"
};
function cliInstaller() {
  return `<section class="cli-install" aria-labelledby="install-title">
    <h2 id="install-title">${t('安装 Agrippa CLI','Install Agrippa CLI')}</h2>
    <div class="cli-platforms" role="group" aria-label="${t('操作系统','Operating system')}">
      <button type="button" data-cli-platform="unix">${t('macOS（Apple 芯片） / Linux x64','macOS (Apple silicon) / Linux x64')}</button>
      <button type="button" data-cli-platform="windows">Windows x64 · PowerShell</button>
    </div>
    <div class="cli-command">
      <code id="install-command"></code>
      <button type="button" class="button small secondary" id="copy-install">${t('复制','Copy')}</button>
    </div>
    <p>${t('需 Node.js 22 以上及带 pip 的 Python 3.13。安装后，在项目文件夹打开新终端并运行','Install Node.js 22 or later and Python 3.13 with pip. In your project, open a new terminal and run')} <code>agrippa</code>. ${t('依次输入','Then use')} <code>/setup</code> → <code>/settings</code>.</p>
  </section>`;
}
function wireCliInstaller() {
  const buttons = [...page.querySelectorAll('[data-cli-platform]')];
  const command = el('install-command');
  const choose = platform => {
    command.textContent = cliCommands[platform];
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.cliPlatform === platform));
  };
  choose(browserPlatform() === 'windows' ? 'windows' : 'unix');
  for (const button of buttons) button.onclick = () => choose(button.dataset.cliPlatform);
  el('copy-install').onclick = async () => {
    try {
      await navigator.clipboard.writeText(command.textContent);
      notice(t('已复制安装命令。','Install command copied.'));
    } catch {
      const selection = window.getSelection();
      selection?.selectAllChildren(command);
    }
  };
}
async function downloadPage() {
  const native = browserPlatform();
  const mobile = `<article class="package" id="mobile-download"><div><h2>iPhone · iPad · Android</h2>
    <p>${t('在手机或平板浏览器登录同一账户，即可查看和回复在线电脑上的对话。iPhone 和 iPad 原生应用正在测试中。','Sign in with the same account on your phone or tablet to read and reply to chats on your online computer. The iPhone and iPad app is in testing.')}</p></div>
    <a href="#chat" class="button ${native === 'mobile' ? '' : 'secondary'}">${t('使用网页对话','Use web chat')} ↗</a></article>`;
  page.innerHTML = `<section class="wrap content downloads">
    <h1>${t('下载 Agrippa','Download Agrippa')}</h1>
    <div class="download-intro"><p class="intro">${t('桌面版自带运行环境。选好模型就可以开始，无需注册。','Choose a model and start locally. The desktop app includes its runtime and works without an account.')}</p></div>
    ${native === 'mobile' ? mobile : ''}
    ${cliInstaller()}
    <div id="packages" aria-live="polite"><p class="muted">${t('正在获取发布清单…','Loading releases…')}</p></div>
    ${native === 'mobile' ? '' : mobile}
    <details class="help"><summary>${t('第一次使用','First steps')}</summary><p>${t('打开桌面应用，添加模型服务，选择模型。如需跨设备对话，请在桌面端的「设置 → 连接」中选择联网模式，然后在两端登录同一账户。','Open the desktop app and choose a provider and model. For cross-device chat, choose Connected in Settings → Connection on your computer and sign in with the same account on both devices.')}</p><a href="#register">${t('创建账户','Create account')}</a></details>
  </section>`;
  wireCliInstaller();
  const box = el('packages');
  try {
    const manifest = await api('/downloads/releases.json');
    if (!box.isConnected) return;
    const {version,packages} = manifest;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || !Array.isArray(packages)) throw new Error();
    const groups = {desktop:[],cli:[]};
    const found = new Set();
    for (const entry of packages) {
      if (!entry || !Object.hasOwn(platformNames,entry.platform) ||
          !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 ||
          typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) continue;
      const {platform} = entry;
      const packageVersion = entry.version ?? version;
      if (typeof packageVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(packageVersion)) continue;
      // Old manifests predate desktop builds on Linux and Windows.
      const legacy = version === '0.2.0' && !entry.kind;
      const kind = legacy ? (platform === 'macos' ? 'desktop' : 'cli') : entry.kind;
      if (!['desktop','cli'].includes(kind)) continue;
      const arch = platform === 'macos' ? 'arm64' : 'x64';
      const suffix = kind === 'cli' && !legacy ? '-cli' : '';
      const installer = entry.format === 'installer';
      if (installer && (kind !== 'desktop' || platform === 'macos')) continue;
      if (entry.format && !['archive','installer'].includes(entry.format)) continue;
      const extension = installer ? (platform === 'linux' ? '-setup.sh' : '-setup.exe') :
        (platform === 'linux' ? '.tar.gz' : '.zip');
      const file = `Agrippa-${packageVersion}-${platform}-${arch}${suffix}${extension}`;
      if (file !== entry.file || found.has(file)) continue;
      found.add(file);
      groups[kind].push({...entry,version:packageVersion});
    }
    if (!found.size) throw new Error();
    const card = (p,desktop) => {
      const {platform} = p;
      const preferred = desktop && native === platform;
      const title = desktop ? t('桌面应用','Desktop app') : t('终端智能体','Terminal agent');
      const size = (p.bytes / 1048576).toFixed(1);
      const descriptions = {
        windows:t('x64 · 解压整个 ZIP，打开 Agrippa.exe。此预览版尚无发布者签名。','x64 · Extract the whole ZIP and open Agrippa.exe. This preview is unsigned.'),
        linux:t('x64 · 解压后打开 agrippa，或在目录中运行 ./agrippa。需要图形桌面。','x64 · Extract and open agrippa or run ./agrippa in the folder. Requires a graphical desktop.'),
        macos:t('Apple 芯片 · 解压后将 Agrippa 拖入「应用程序」。预览版未经 Apple 公证，macOS 可能会阻止打开。','Apple silicon · Move Agrippa to Applications. This preview is not notarized and macOS may block it.')
      };
      if (p.format === 'installer' && platform === 'windows') descriptions.windows =
        t('x64 · 下载并运行安装程序。此预览版尚无发布者签名。','x64 · Download and run Setup. This preview is unsigned.');
      if (p.format === 'installer' && platform === 'linux') descriptions.linux =
        t('x64 · 在终端用 sh 运行下载的安装程序，安装后从应用菜单打开。需要图形桌面。','x64 · Run the downloaded installer with sh in a terminal, then open Agrippa from the applications menu. Requires a graphical desktop.');
      const cli = platform === 'windows' ? '.\\Agrippa.exe' : './agrippa';
      const architecture = platform === 'macos' ? t('Apple 芯片','Apple silicon') : 'x64';
      const description = desktop ? descriptions[platform] : architecture + t(' · 解压后在终端运行',' · Extract and run') + ' <code>' +
        cli + ' agent' + '</code>';
      const label = t('下载','Download') + ' ' + platformNames[platform] + ' ' + title;
      return `<article data-kind="${desktop ? 'desktop':'cli'}" data-platform="${platform}" class="package">
        <div><h2>${platformNames[platform]} <span>${title} · ${p.version}</span></h2><p>${description}</p>
        <details><summary>SHA-256</summary><code>${p.sha256}</code></details></div>
        <a class="button ${preferred ? '' : 'secondary'}" aria-label="${label}" href="/downloads/${p.file}" download>${t('下载','Download')} · ${size} MiB ↓</a></article>`;
    };
    const order = [...new Set([native,'windows','linux','macos'])];
    for (const group of Object.values(groups)) group.sort((a,b)=>order.indexOf(a.platform) - order.indexOf(b.platform));
    const terminal = groups.cli.length ? `<section class="terminal-downloads" aria-labelledby="cli-title">
      <h2 id="cli-title" tabindex="-1">${t('独立命令行版（CLI）','Standalone command line (CLI)')}</h2>
      <p>${t('在项目目录中运行，智能体可以修改文件、执行命令并请求批准。仅远程文字对话请使用 agrippa chat。',
        'The local agent can edit project files, run commands and request approval. Use agrippa chat for remote text chat.')}</p>
      ${groups.cli.map(p=>card(p,false)).join('')}</section>` : '';
    box.innerHTML = groups.desktop.map(p=>card(p,true)).join('') + terminal;
    if (terminal && groups.desktop.length) {
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.id = 'jump-cli';
      jump.className = 'link';
      jump.textContent = t('只下载命令行版（CLI）↓','Get just the CLI ↓');
      jump.onclick = () => {
        const title = el('cli-title');
        title.focus({preventScroll:true});
        title.scrollIntoView({block:'start'});
      };
      box.closest('.downloads').querySelector('.download-intro').append(jump);
    }
  } catch {
    if (!box.isConnected) return;
    box.innerHTML = `<p role="status">${t('未能取得下载清单。','The release list is unavailable.')} <button id="retry" class="link">${t('重新加载','Reload')}</button></p>`;
    el('retry').onclick = downloadPage;
  }
}

function passwordField(id, title, purpose) {
  return `<label for="${id}">${title}</label><div class="field-with-button">
    <input id="${id}" name="${id}" type="password" autocomplete="${purpose}" maxlength="128" required>
    <button data-reveal="${id}" class="reveal" type="button" aria-pressed="false">${t('显示','Show')}</button>
  </div>`;
}
function wirePasswords(form) {
  for (const button of form.querySelectorAll('[data-reveal]')) {
    const field = el(button.dataset.reveal);
    button.onclick = () => {
      const reveal = field.type === 'password';
      field.type = reveal ? 'text' : 'password';
      button.textContent = reveal ? t('隐藏','Hide') : t('显示','Show');
      button.setAttribute('aria-pressed', String(reveal));
    };
  }
}
function validatePassword(input, repeat) {
  const n = byteLength(input.value);
  if (n < 12 || n > 128) {
    input.focus();
    return t('密码须为 12 至 128 个 UTF-8 字节。','Use between 12 and 128 UTF-8 bytes.');
  }
  if (repeat && repeat.value !== input.value) {
    repeat.focus();
    return t('两次输入的密码不一致。','The passwords do not match.');
  }
  return '';
}
function passwordHint(id) {
  const field = el(id);
  const detail = el('pw-help');
  field.setAttribute('aria-describedby', 'pw-help');
  field.oninput = () => {
    const size = byteLength(field.value);
    detail.textContent = size
      ? t(`已输入 ${size} 字节，需 12 至 128 字节。`, `${size} bytes entered. Use 12–128 bytes.`)
      : t('12 至 128 字节，建议使用密码管理器。','12–128 bytes. A password manager can help.');
    detail.classList.toggle('invalid', size > 128);
  };
  field.oninput();
}
function submitLock(form, busy) {
  for (const field of form.elements) if (field.type !== 'button' || field.dataset.reveal) field.disabled = busy;
  form.setAttribute('aria-busy', String(busy));
}
function authPage(signup) {
  page.innerHTML = `<section class="auth content">
    <img src="/mark.png" alt="" width="58" height="58">
    <h1>${signup ? t('创建 Agrippa 账户','Create your account') : t('登录 Agrippa','Sign in to Agrippa')}</h1>
    <p class="muted">${signup ? t('只需用户名和密码。创建后，用同一账户登录各台设备。','Choose a username and password. Use this account on all your devices.')
      : afterLogin === 'chat' ? t('登录后，连接正在运行 Agrippa 的电脑。','Sign in to connect to a computer running Agrippa.')
      : t('使用 Agrippa 账户，不要输入模型服务的密码。','Use your Agrippa account, not your model provider credentials.')}</p>
    <form id="credentials">
      <label for="username">${t('用户名','Username')}</label>
      <input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="32" required>
      ${signup ? `<small>${t('3 至 32 位，不区分大小写。可用英文字母、数字、点、短横线或下划线。','3–32 letters (A–Z), digits, dots, hyphens or underscores. Case-insensitive.')}</small>` : ''}
      ${passwordField('password', t('密码','Password'), signup ? 'new-password' : 'current-password')}
      ${signup ? `<small id="pw-help"></small>${passwordField('repeat',t('确认密码','Confirm password'),'new-password')}` : ''}
      <p id="error" role="alert" class="error"></p>
      <button class="button full" type="submit">${signup ? t('创建账户','Create account') : label().login}</button>
    </form>
    <p class="swap">${signup ? t('已有账户？','Already registered? ') : t('还没有账户？','New to Agrippa? ')}
      <a href="#${signup ? 'login' : 'register'}">${signup ? label().login : t('创建账户','Create account')}</a></p>
    </section>`;
  const form = el('credentials');
  wirePasswords(form);
  if (signup) passwordHint('password');
  const password = el('password'), repeat = el('repeat'), username = el('username'), errorBox = el('error');
  form.onsubmit = async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const name = username.value.trim();
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(name)) {
      errorBox.textContent = t('用户名需为 3 至 32 位英文字母、数字、点、短横线或下划线。','Use 3–32 letters (A–Z), digits, dots, hyphens or underscores.');
      username.focus();
      return;
    }
    const warning = validatePassword(password, repeat);
    errorBox.textContent = warning;
    if (warning) return;
    const button = form.querySelector('[type=submit]');
    const original = button.textContent;
    submitLock(form, true);
    button.textContent = signup ? t('正在创建…','Creating…') : t('正在登录…','Signing in…');
    try {
      const data = await api('/v1/auth/' + (signup ? 'register' : 'login'), 'POST', {username: name, password: password.value});
      if (!form.isConnected) return;
      account = data.account;
      registration = signup;
      const destination = signup ? 'account' : afterLogin;
      afterLogin = 'chat';
      goto(destination, true);
    } catch (error) {
      if (error.name !== 'AbortError') errorBox.textContent = errorMessage(error);
    } finally {
      password.value = '';
      if (repeat) { repeat.value = ''; password.oninput(); }
      submitLock(form, false);
      button.textContent = original;
      if (form.isConnected) (document.activeElement === username || errorBox.textContent === errorMessage(new Error('username_taken')) ? username : password).focus();
    }
  };
}

function accountLayout(title, html) {
  page.innerHTML = `<div class="wrap content settings">
    <aside><strong class="user">${esc(account.username)}</strong><nav aria-label="${t('账户设置','Account settings')}">
      ${['account','devices','chat','inbox'].map(key => `<a href="#${key}" ${key === current ? 'aria-current="page"' : ''}>${label()[key]}</a>`).join('')}
      <button id="logout" type="button">${t('退出登录','Sign out')}</button></nav>
    </aside><section class="account-view"><h1>${title}</h1>${html}</section></div>`;
  el('logout').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api('/v1/auth/logout', 'POST');
      resetAccount();
      goto('home', true);
      notice(t('已退出登录。','Signed out.'));
    } catch (error) {
      if (error.name !== 'AbortError') notice(errorMessage(error));
      button.disabled = false;
    }
  };
}
function modal(title, detail, confirm, onConfirm, input = null) {
  dialog.classList.remove('remote-settings');
  dialog.innerHTML = `<form id="confirm">
    <h2 id="dialog-title">${esc(title)}</h2><p>${esc(detail)}</p>
    ${input !== null ? `<label for="new-name">${t('设备名称','Device name')}</label><input id="new-name" maxlength="128" required>` : ''}
    <p role="alert" class="error"></p>
    <div class="row"><button id="dismiss" class="button secondary" type="button">${t('取消','Cancel')}</button>
      <button type="submit" class="button ${input === null ? 'danger' : ''}">${esc(confirm)}</button></div></form>`;
  if (input !== null) el('new-name').value = input;
  const form = el('confirm');
  el('dismiss').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const value = input !== null ? el('new-name').value.trim() : null;
    if (value !== null && (!value || byteLength(value) > 128)) {
      form.querySelector('.error').textContent = t('请输入 1 至 128 字节的名称。','Use 1–128 bytes for the name.');
      return;
    }
    submitLock(form, true);
    try {
      await onConfirm(value);
      if (form.isConnected) dialog.close();
    } catch (error) {
      if (error.name !== 'AbortError') form.querySelector('.error').textContent = errorMessage(error);
      submitLock(form, false);
    }
  };
  dialog.showModal();
  if (input !== null) el('new-name').select();
  else el('dismiss').focus();
}
function accountPage() {
  const onboarding = registration ? `<div class="onboard">
    <h2>${t('账户已创建','Account created')}</h2>
    <p>${t('接下来，在电脑上打开 Agrippa，进入「设置 → 连接」，用刚创建的账户登录。','Open Agrippa on your computer, go to Settings → Connection and sign in with this account.')}</p>
    <div class="row"><a href="#download" class="button small">${t('下载客户端','Download the app')}</a>
    <a href="#devices">${t('查看设备','View devices')} →</a></div></div>` : '';
  registration = false;
  accountLayout(t('账户管理','Account settings'), `${onboarding}
    <div class="setting-row"><div><h2>${t('用户名','Username')}</h2><p>${esc(account.username)}</p></div>
      <a href="#devices">${t('管理设备','Manage devices')} →</a></div>
    <details class="setting"><summary>${t('修改密码','Change password')}</summary>
      <form id="change"><p>${t('修改后，所有设备都需要重新登录。','After changing your password, sign in again on every device.')}</p>
        ${passwordField('existing',t('当前密码','Current password'),'current-password')}
        ${passwordField('updated',t('新密码','New password'),'new-password')}<small id="pw-help"></small>
        ${passwordField('repeat',t('确认新密码','Confirm new password'),'new-password')}
        <p role="alert" id="error" class="error"></p>
        <button type="submit" class="button">${t('保存密码并退出','Save and sign out')}</button>
      </form>
    </details>
    <div class="setting-row"><div><h2>${t('其他登录','Other sessions')}</h2><p>${t('退出其他浏览器和客户端，保留当前网页的登录状态。','Sign out other browsers and apps. Stay signed in on this page.')}</p></div>
      <button id="logout-others" class="button secondary">${t('退出其他登录','Sign out others')}</button></div>`);
  el('logout-others').onclick = () => modal(t('退出其他登录？','Sign out other sessions?'),
    t('这会中断已连接设备的同步和网页对话。','Other devices will disconnect. Active sync and web chat may be interrupted.'),t('退出其他登录','Sign out others'),
    async () => { await api('/v1/auth/logout-others','POST'); notice(t('其他设备已退出。','Other sessions signed out.')); });
  const form = el('change');
  wirePasswords(form);
  passwordHint('updated');
  form.parentElement.ontoggle = () => {
    if (!form.parentElement.open) { form.reset(); form.querySelector('[name=updated]').oninput(); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const errorBox = el('error');
    const existing = el('existing'), updated = el('updated');
    const warning = validatePassword(existing) || validatePassword(updated, el('repeat')) ||
      (existing.value === updated.value ? t('新密码不能与当前密码相同。','Choose a different password.') : '');
    errorBox.textContent = warning;
    if (warning || form.getAttribute('aria-busy') === 'true') return;
    submitLock(form, true);
    try {
      await api('/v1/auth/password', 'POST', {current_password:existing.value,new_password:updated.value});
      resetAccount();
      afterLogin = 'account';
      goto('login', true);
      notice(t('密码已更改，请重新登录。','Password changed. Sign in again.'));
    } catch (error) {
      if (error.name !== 'AbortError') errorBox.textContent = errorMessage(error);
    } finally {
      form.reset(); submitLock(form, false);
      if (form.isConnected) updated.oninput();
    }
  };
}

function devicesPage() {
  accountLayout(t('设备管理','Your devices'), `<div class="device-intro">
    <p class="muted">${t('这里列出通过桌面应用或设备工具登录此账户的电脑。','Computers signed in to this account through the desktop app or device bridge appear here.')}</p>
    <button class="button small secondary" id="refresh">${t('刷新','Refresh')}</button></div>
    <div id="devices" aria-live="polite"></div>
    <details class="help"><summary>${t('如何查看电脑上的对话？','How do I open my desktop chats?')}</summary>
    <p>${t('在桌面端「设置 → 连接」中选择联网模式，登录同一账户并保持电脑在线。打开网页上的「对话」即可访问。要关闭共享，请前往该电脑的连接设置。','Choose Connected in Settings → Connection on your computer. Sign in with the same account, keep your computer online and open Chat here. To turn off sharing, use Connection settings on that computer.')}</p></details>`);
  const container = el('devices');
  const refreshButton = el('refresh');
  async function refresh() {
    refreshButton.disabled = true;
    container.setAttribute('aria-busy', 'true');
    try {
      const {devices} = await api('/v1/devices');
      if (!container.isConnected) return;
      if (!devices.length) {
        container.innerHTML = `<article class="onboard"><h2>${t('还没有连接设备','Connect your first device')}</h2>
          <p>${t('在电脑上安装 Agrippa，然后在「设置 → 连接」中选择联网模式并登录。','Install Agrippa on your computer, choose Connected in Settings → Connection and sign in.')}</p>
          <a href="#download">${t('下载 Agrippa','Download Agrippa')} →</a></article>`;
        return;
      }
      devices.sort((a,b) => Number(b.online) - Number(a.online) || b.last_seen_ms - a.last_seen_ms);
      container.innerHTML = devices.map((device,i) => {
        const when = new Date(device.last_seen_ms).toLocaleString(zh ? 'zh-CN' : 'en', {dateStyle:'medium',timeStyle:'short'});
        const available = AgrippaCompanion.available(device);
        const status = device.online ? available ? t('可对话','Chat available') : t('在线','Online')
          : t(`上次在线 ${when}`,`Last seen ${when}`);
        return `<article class="device">
          <div><h2><bdi>${esc(device.name)}</bdi> <small class="device-code">${esc(deviceCode(device,devices))}</small></h2><p>${esc(device.platform)} · <span class="${device.online ? 'online' : ''}">${esc(status)}</span></p>
          <details><summary>${t('设备编号','Device ID')}</summary><code>${esc(device.id)}</code></details></div>
          <div class="row">${available ? `<a href="#chat" data-open-chat="${i}">${t('打开对话','Open chat')}</a><button class="link" data-device-settings="${i}">${t('设备设置','Settings')}</button>` : ''}
          <button class="link" data-rename="${i}">${t('改名','Rename')}</button>
          <button class="link remove" data-remove="${i}">${t('移除','Remove')}</button></div></article>`;
      }).join('');
      for (const [i, device] of devices.entries()) {
        const url = '/v1/devices/' + encodeURIComponent(device.id);
        const openChat = container.querySelector(`[data-open-chat="${i}"]`);
        if (openChat) {
          openChat.onclick = () => { preferredDevice = device.id; };
          container.querySelector(`[data-device-settings="${i}"]`).onclick = () =>
            remoteSettings(device,deviceCode(device,devices));
        }
        container.querySelector(`[data-rename="${i}"]`).onclick = () => modal(t('重命名设备','Rename device'),
          device.name, t('保存','Save'), async name => {
            await api(url,'PATCH',{name});
            notice(t('名称已保存。','Name saved.'));
            await refresh();
          }, device.name);
        container.querySelector(`[data-remove="${i}"]`).onclick = () => modal(t(`移除「${device.name}」？`,`Remove “${device.name}”?`),
          t('设备将立即断开连接。设备上的本地文件不会被删除。','The device will disconnect now. Its local files will be preserved.'),
          t('移除设备','Remove device'), async () => {
            await api(url,'DELETE');
            chat?.forget(device.id);
            pendingSaves.delete(device.id);
            notice(t('设备已移除。','Device removed.'));
            await refresh();
          });
      }
    } catch (error) {
      if (container.isConnected && error.name !== 'AbortError') container.textContent = errorMessage(error);
    } finally {
      refreshButton.disabled = false;
      container.removeAttribute('aria-busy');
    }
  }
  refreshButton.onclick = refresh;
  refresh();
}

function inboxPage() {
  accountLayout(t('Heartbeat 提醒','Heartbeat alerts'),`
    <div class="device-intro">
      <p class="muted" id="inbox-count" aria-live="polite"></p>
      <button class="button small secondary" id="reload-inbox">${t('刷新','Refresh')}</button>
    </div>
    <p id="inbox-error" class="error" role="alert"></p><div id="inbox-list"></div>`);
  const count = el('inbox-count'), list = el('inbox-list'), refresh = el('reload-inbox');
  const labels = {
    open:t('发现问题','Issue found'), running:t('正在修复','Fixing'), verifying:t('正在验证','Verifying'),
    blocked:t('需要关注','Needs attention'), resolved:t('已解决','Resolved')
  };
  let timer;
  const signal = requestScope.signal;
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  async function load() {
    if (!list.isConnected || refresh.disabled) return;
    clearTimeout(timer);
    refresh.disabled = true;
    el('inbox-error').textContent = '';
    try {
      const {devices} = await api('/v1/devices');
      const rows = new Map();
      let cursor = 0;
      for (;;) {
        const batch = await api('/v1/notices?cursor='+cursor);
        if (!list.isConnected) return;
        for (const row of batch.notices) {
          if (devices.some(d=>d.id===row.origin_device_id)) rows.set(row.notice_id,row);
        }
        if (!batch.more) break;
        if (!Number.isSafeInteger(batch.cursor) || batch.cursor<=cursor) throw new Error('invalid_request');
        cursor = batch.cursor;
      }
      const alerts = [...rows.values()].sort((a,b)=>b.updated_at_ms-a.updated_at_ms);
      const unread = alerts.filter(n=>!n.read_at_ms).length;
      count.textContent = t(`${alerts.length} 条提醒，${unread} 条未读`,`${alerts.length} ${alerts.length===1?'alert':'alerts'} · ${unread} unread`);
      const activeKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
      list.innerHTML = alerts.map((n,i)=>{
        const owner = devices.find(d=>d.id===n.executor_device_id);
        const changed = owner && owner.id!==n.origin_device_id;
        const when = ts=>new Date(ts).toLocaleString(zh?'zh-CN':'en',{dateStyle:'medium',timeStyle:'short'});
        const canMute=n.status!=='resolved' && !n.ignored;
        const unavailable = !owner || !n.online || !AgrippaCompanion.available(owner);
        return `<article class="device heartbeat-notice ${n.read_at_ms ? '' : 'unread'}">
          <div><small>${n.read_at_ms ? '' : t('未读 · ','Unread · ')}${t('最近更新','Updated')} · ${esc(when(n.updated_at_ms))}</small>
          <h2>${n.severity==='critical'?t('紧急 · ','Critical · '):''}${esc(labels[n.status] || t('状态更新','Updated'))}</h2>
          ${n.created_at_ms!==n.updated_at_ms ? `<small>${t('首次发现','First seen')} · ${esc(when(n.created_at_ms))}</small>` : ''}
          <p>${t('来源','Source')} · <bdi>${esc(n.origin_name)}</bdi> · ${esc(n.device_code)}</p>
          ${n.ignored ? `<small>${t('已忽略本次','Ignored this occurrence')}</small>` :
            n.snoozed_until_ms ? `<small>${t('稍后提醒至','Snoozed until')} ${esc(when(n.snoozed_until_ms))}</small>` : ''}
          ${changed ? `<p>${t('执行设备','Executor')} · <bdi>${esc(owner.name)}</bdi> · ${esc(deviceCode(owner,devices))}</p>` : ''}
          ${unavailable ? `<small>${t('当前执行设备不可用，请稍后重试。','The current executor is unavailable. Try again later.')}</small>` : ''}</div>
          <div class="row">
          <button data-key="open-${esc(n.notice_id)}" data-open-notice="${i}" class="button small" ${unavailable?'disabled':''}>${t('打开对话','Open chat')}</button>
          ${n.read_at_ms ? '' : `<button data-key="read-${esc(n.notice_id)}" data-read-notice="${i}" class="link">${t('标为已读','Mark as read')}</button>`}
          ${canMute && !n.snoozed_until_ms ? `<button data-key="snooze-${esc(n.notice_id)}" data-read-notice="${i}" data-action="snooze" class="link">${t('一小时后提醒','Snooze 1h')}</button>` : ''}
          ${canMute ? `<button data-key="ignore-${esc(n.notice_id)}" data-read-notice="${i}" data-action="ignore" class="link">${t('忽略本次','Ignore this occurrence')}</button>` : ''}</div>
        </article>`;
      }).join('') || `<div class="onboard">${t('还没有提醒。可先在设备设置中配置巡检。','No alerts yet. Create a check in your computer settings.')} <a href="#devices">${label().devices}</a></div>`;
      if (activeKey) [...list.querySelectorAll('[data-key]')].find(b=>b.dataset.key===activeKey)?.focus({preventScroll:true});
      list.querySelectorAll('[data-open-notice]').forEach(b=>{ b.onclick=()=>{
        pendingNotice = alerts[Number(b.dataset.openNotice)].notice_id;
        goto('chat');
      }; });
      list.querySelectorAll('[data-read-notice]').forEach(b=>{ b.onclick=async()=>{
        b.closest('.row').querySelectorAll('[data-read-notice]').forEach(other=>other.disabled=true);
        const row=alerts[Number(b.dataset.readNotice)];
        try {
          await api('/v1/notices/'+encodeURIComponent(row.notice_id)+'/read','POST',{seq:row.seq,action:b.dataset.action});
          await load();
        } catch (error) {
          if (list.isConnected && error.name!=='AbortError') {
            b.closest('.row').querySelectorAll('[data-read-notice]').forEach(other=>other.disabled=false);
            el('inbox-error').textContent=errorMessage(error);
          }
        }
      }; });
    } catch (error) {
      if (list.isConnected && error.name!=='AbortError') {
        el('inbox-error').textContent=errorMessage(error);
        list.replaceChildren();
        count.textContent='';
      }
    } finally {
      refresh.disabled=false;
      if (!signal.aborted && !document.hidden) timer=setTimeout(load,30000);
    }
  }
  refresh.onclick=load;
  load();
}

function remoteSettings(device,code) {
  const targetID = device.id;
  dialog.classList.add('remote-settings');
  dialog.innerHTML=`<div class="remote-heading"><div><small>${t('设备设置','Computer settings')}</small>
    <h2 id="dialog-title"><bdi>${esc(device.name)}</bdi> · ${esc(code)}</h2></div>
    <button type="button" class="link" id="settings-close">${t('关闭','Close')}</button></div>
    <form id="remote-form"><div id="remote-fields"></div>
    <footer><p role="status" id="remote-status"></p><div class="row">
    <button type="button" id="remote-current" class="link" hidden>${t('读取当前设置','Read current settings')}</button>
    <button type="button" id="remote-read" class="link">${t('重新读取','Reload')}</button>
    <button id="remote-save" type="submit" class="button" disabled>${t('保存到此电脑','Save to computer')}</button></div></footer></form>`;
  const form=el('remote-form'), fields=el('remote-fields'), info=el('remote-status');
  const reload=el('remote-read'), save=el('remote-save'), current=el('remote-current');
  let settings, editable, capabilities, busy=false;
  const active=()=>dialog.open && form.isConnected;
  const block=loading=>{
    busy=loading;
    fields.inert=loading;
    save.disabled=loading || !editable?.length || pendingSaves.has(targetID);
    reload.disabled=loading;
    current.hidden=loading || !pendingSaves.has(targetID);
    reload.textContent=pendingSaves.has(targetID)?t('查询保存结果','Check save result'):t('重新读取','Reload');
  };
  const message=err=>({
    unsupported:t('此电脑尚未开放远程管理，请在电脑上检查权限和版本。','Check remote management permissions and the app version on this computer.'),
    conflict:t('设置已在其他端更改。请重新读取后再编辑。','Settings changed elsewhere. Reload before editing.'),
    changed:t('设置已更新。请重新读取。','Settings changed. Reload to continue.'),
    forbidden:t('此电脑未授权该操作。','This computer has not authorized this action.'),
    invalid:t('无法保存。请检查巡检地址、间隔和模型。','Could not save. Check the source, schedule and model.'),
    model:t('请选择可用的模型和推理强度。','Choose a supported model and effort level.'),
    busy:t('请等待当前任务完成。','Wait for the current task to finish.'),
    invalid_settings:t('请检查模型、巡检地址和时间设置。','Check the model, source and schedule.'),
    unknown:t('保存结果未知。请查询结果，勿重复提交。','The save result is unknown. Check before resubmitting.'),
    offline:t('电脑已离线，未安排自动重试。','The computer is offline. No retry is scheduled.')
  })[err.message] || errorMessage(err);
  function showError(err) {
    if (!active()) return;
    if (['forbidden','unsupported'].includes(err.message)) fields.replaceChildren();
    if (['conflict','changed','forbidden','unsupported'].includes(err.message)) editable=[];
    info.className='error';
    info.textContent=message(err);
  }
  async function connect(action) {
    const {devices}=await api('/v1/devices');
    const latest=devices.find(d=>d.id===targetID);
    if (!latest || !AgrippaCompanion.available(latest)) throw new Error('offline');
    if (!active()) throw new DOMException('Closed','AbortError');
    const client=await AgrippaCompanion.connect(latest,api);
    const list=await client.call({action:'list'},requestScope.signal);
    if (!active()) throw new DOMException('Closed','AbortError');
    capabilities=list.capabilities||[];
    if (!capabilities.includes(action)) throw new Error('unsupported');
    return client;
  }
  function display(result) {
    if (!active()) return;
    if (!result?.settings?.revision || !result.settings.values) throw new Error('unknown');
    settings=result.settings;
    pendingSaves.delete(targetID);
    editable=capabilities.includes('settings.patch') ? settings.editable||[] : [];
    renderRemoteValues(fields,settings,editable);
    info.className='muted';
    info.textContent=t('已读取版本 ','Loaded version ')+settings.revision.slice(0,12)+' · '+new Date().toLocaleTimeString();
  }
  async function read() {
    if (busy) return;
    block(true);
    const operationID=pendingSaves.get(targetID);
    info.className='muted';
    info.textContent=t('正在连接…','Connecting…');
    try {
      const client=await connect('settings.read');
      const request=operationID?{action:'settings.result',operationID}:{action:'settings.read'};
      display(await client.call(request,requestScope.signal));
    } catch(err) {
      if (err.name!=='AbortError') showError(err);
    } finally { block(false); }
  }
  reload.onclick=read;
  current.onclick=()=>{
    if (busy || !active() || !confirm(t('上次保存结果仍未知。放弃查询该回执并重新读取当前配置？不会重发更改。','The last save is unconfirmed. Stop checking that receipt and load the current settings? No changes will be resent.'))) return;
    pendingSaves.delete(targetID);
    read();
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    if (!active() || busy || !settings || pendingSaves.has(targetID)) return;
    block(true);
    try {
      const changes=changedRemoteValues(fields,settings,editable);
      if (!Object.keys(changes).length) {info.textContent=t('没有更改。','No changes.');return;}
      if (('autoMode' in changes || 'commandReviewerModel' in changes) &&
          !confirm(t(`确认修改「${device.name} · ${code}」的命令审批设置？`,`Change command approval settings on ${device.name} · ${code}?`))) return;
      const client=await connect('settings.patch');
      if (!active()) return;
      const operationID=crypto.randomUUID();
      pendingSaves.set(targetID,operationID);
      let result;
      try {
        result=await client.call({action:'settings.patch',operationID,expectedRevision:settings.revision,changes},requestScope.signal);
      } catch(err) {
        if (['forbidden','unsupported','invalid_text','invalid_settings','conflict','changed','invalid','model','busy','storage'].includes(err.message)) {
          if (pendingSaves.get(targetID)===operationID) pendingSaves.delete(targetID);
          throw err;
        }
        if (!active() || err.name==='AbortError') throw err;
        result=await client.call({action:'settings.result',operationID},requestScope.signal);
      }
      display(result);
    } catch(err) {
      if (err.name!=='AbortError') showError(pendingSaves.has(targetID) ? new Error('unknown') : err);
    } finally { block(false); }
  };
  el('settings-close').onclick=()=>dialog.close();
  dialog.showModal();
  read();
}


function renderRemoteValues(fields,settings,editable) {
  const {values,models={},efforts=['default','low','medium','high']}=settings;
  function select(name,title,value,options,allowed=true) {
    const rows=Object.entries(options);
    if (value && !Object.hasOwn(options,value)) rows.push([value,value]);
    return `<label>${title}<select name="${name}" ${allowed?'':'disabled'}>
      ${rows.map(([key,label])=>`<option value="${esc(key)}" ${key===value?'selected':''}>${esc(label)}</option>`).join('')}
    </select></label>`;
  }
  const strengths=Object.fromEntries(['default',...efforts].map(e=>[e,e]));
  const keys=[
    ['singleModel',t('默认模型','Default model'),values.singleModel ? models : {'':t('使用已有顺序','Use configured order'),...models}],
    ['effort',t('推理强度','Reasoning effort'),strengths],
    ['commandReviewerModel',t('审批模型','Approval model'),{'':t('无','None'),...models}],
    ['autoMode',t('审批模式','Approval mode'),{'true':t('自动同意或拒绝','Auto approve or deny'),'false':t('人工审核','Manual review')}],
    ['notifications',t('桌面通知','Desktop alerts'),{'true':t('开启','On'),'false':t('关闭','Off')}]
  ];
  fields.innerHTML=`<p class="muted">${editable.length ? t('只会更新这台电脑。灰色项目未开放远程修改。','Only this computer will change. Disabled fields are read-only.') :
    t('只读。请在电脑上配置远程管理权限。','Read only. Manage permissions on this computer.')}</p>
    <div class="remote-grid" id="remote-general">${keys.filter(([key])=>Object.hasOwn(values,key)).map(([key,title,options])=>
      select(key,title,values[key],options,editable.includes(key))).join('')}</div>`;
  if (!Object.hasOwn(values,'watches')) return;
  const allowed=editable.includes('watches');
  const area=document.createElement('section');
  area.id='remote-watches';
  area.innerHTML=`<div class="remote-heading"><h3>Heartbeat</h3>
    <button type="button" class="link" id="remote-add" ${allowed?'':'hidden'}>＋ ${t('添加巡检','Add check')}</button></div>`;
  fields.append(area);
  let watches;
  try {
    watches=JSON.parse(values.watches);
    if (!Array.isArray(watches) || watches.some(w=>!w?.id || typeof w!=='object')) throw new Error();
  } catch {
    area.textContent=t('此版本的巡检不支持编辑，已保留原值。','Checks from another version are preserved.');
    return;
  }
  const text=(name,title,value,extra='')=>`<label>${title}<input name="${name}" value="${esc(value)}" ${extra}></label>`;
  function addWatch(watch,fresh=false) {
    const row=document.createElement('details');
    row.open=fresh;
    row.original=watch;
    const locked=watch.source && !watch.source.startsWith('https://');
    row.innerHTML=`<summary>${esc(watch.name || t('新巡检','New check'))}</summary>
      <fieldset ${allowed?'':'disabled'}>
        <div class="remote-grid">
          ${text('name',t('名称','Name'),watch.name,'required maxlength="100"')}
          ${select('enabled',t('状态','Status'),watch.enabled??'true',{'true':t('已启用','Active'),'false':t('已暂停','Paused')})}
        </div>
        ${text('source',locked?t('本机路径','Local path'):'HTTPS URL',watch.source,locked?'disabled':'type="url" required placeholder="https://"')}
        <div class="remote-grid">
          ${text('interval',t('间隔或时刻，如 15m、09:00','Interval or time, e.g. 15m or 09:00'),watch.interval,'required')}
          ${text('timezone',t('时区','Time zone'),watch.timezone,'placeholder="Asia/Singapore"')}
          ${select('model',t('巡检模型','Monitor model'),watch.model,{'':t('仅检测变化','Detect changes only'),...models},!locked)}
          ${select('effort',t('推理强度','Reasoning effort'),watch.effort??'default',strengths)}
          ${text('field',t('关注字段','Field'),watch.field)}
          ${text('contains',t('检测关键词','Keyword'),watch.contains)}
          ${text('budget',t('每日调用预算','Daily call limit'),watch.budget,'type="number" min="1" max="288"')}
          ${text('deadline',t('截止时间','Deadline'),watch.deadline,'placeholder="2027-01-01T10:00:00+08:00"')}
        </div>
        <label>${t('检查指令','Instructions')}<textarea name="prompt" rows="3">${esc(watch.prompt)}</textarea></label>
        <button class="link remove" type="button">${t('删除巡检','Delete check')}</button>
      </fieldset>`;
    row.querySelector('button').onclick=()=>{
      if (fresh || confirm(t('保存设置后会删除此巡检。继续？','Delete this check when settings are saved?'))) {
        row.remove();
        area.dataset.edited='yes';
      }
    };
    area.append(row);
  }
  watches.forEach(w=>addWatch(w));
  area.oninput=area.onchange=()=>{area.dataset.edited='yes';};
  area.querySelector('#remote-add').onclick=()=>{
    area.dataset.edited='yes';
    addWatch({id:crypto.randomUUID(),interval:'15m',model:'',effort:'default',prompt:'',enabled:'true'},true);
    area.lastElementChild.querySelector('input').focus();
  };
}

function changedRemoteValues(fields,settings,editable) {
  const changes={};
  for (const el of fields.querySelectorAll('#remote-general select')) {
    if (editable.includes(el.name) && el.value!==settings.values[el.name]) changes[el.name]=el.value;
  }
  const area=fields.querySelector('#remote-watches');
  if (editable.includes('watches') && area?.dataset.edited==='yes') {
    const watches=[...area.querySelectorAll('details')].map(row=>{
      const watch={...row.original};
      for (const el of row.querySelectorAll('[name]')) {
        if (el.disabled) continue;
        const value=el.value.trim();
        if (el.name==='source') {
          let url;
          try { url=new URL(value); } catch { throw new Error('invalid_settings'); }
          if (!value.startsWith('https://') || url.username || url.password || url.port || url.hash) throw new Error('invalid_settings');
        }
        if (value || ['model','prompt'].includes(el.name)) watch[el.name]=value;
        else delete watch[el.name];
      }
      if (!watch.name || !watch.source || !watch.interval) throw new Error('invalid_settings');
      return watch;
    });
    changes.watches=JSON.stringify(watches);
  }
  return changes;
}

let preferredDevice, pendingNotice;
function openChat() {
  chat ??= new AgrippaChat({api, t, esc, errorMessage, notice, page});
  chat.mount(preferredDevice,pendingNotice ? true : undefined,pendingNotice);
  preferredDevice = pendingNotice = undefined;
}
function render() {
  if (!started) return;
  generation++;
  if (current) {
    clearTimeout(toastTimer);
    el('toast').hidden = true;
  }
  chat?.leave();
  requestScope.abort();
  requestScope = new AbortController();
  dialog.close();
  dialog.classList.remove('remote-settings');
  dialog.replaceChildren();
  current = path();
  if (!account && protectedPages.has(current)) {
    afterLogin = current;
    current = 'login';
    history.replaceState(null, '', '#login');
  } else if (account && ['login', 'register'].includes(current)) {
    current = 'account';
    history.replaceState(null, '', '#account');
  }
  document.documentElement.lang = zh ? 'zh-Hans' : 'en';
  document.title = current === 'home' ? 'Agrippa' : label()[current] + ' · Agrippa';
  document.body.dataset.page = current;
  page.setAttribute('aria-busy', 'false');
  page.replaceChildren();
  navigation();
  const renderer = {home: homePage, login: () => authPage(false), register: () => authPage(true),
    download: downloadPage, account: accountPage, devices: devicesPage, chat: openChat, inbox: inboxPage};
  renderer[current]();
  page.focus({preventScroll: true});
  window.scrollTo(0,0);
}
async function start() {
  try { account = await api('/v1/me'); }
  catch (error) {
    if (error.message !== 'unauthorized') notice(errorMessage(error));
  }
  started = true;
  render();
}
window.addEventListener('hashchange', render);
window.addEventListener('pagehide', () => {
  started = false;
  resetAccount();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) { requestScope = new AbortController(); start(); }
});
// Revalidate before showing private data again if another tab signed out.
document.addEventListener('visibilitychange', async () => {
  if (!account || !started || document.hidden) return;
  try {
    const active = await api('/v1/me');
    if (account && active.id !== account.id) { resetAccount(); account = active; render(); }
    else if (current === 'chat') chat?.refresh();
    else if (current === 'inbox') el('reload-inbox')?.click();
  } catch (error) { if (error.name !== 'AbortError') notice(errorMessage(error)); }
});
start();
})();
