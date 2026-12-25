'use strict';

(() => {
  const element = id => document.getElementById(id);
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const setTheme = () => { document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light'; };
  setTheme();
  dark.addEventListener('change', setTheme);

  const zh = /^zh\b/i.test(navigator.language);
  const copy = (en, chinese) => zh ? chinese : en;
  document.documentElement.lang = zh ? 'zh' : 'en';
  document.querySelector('h1').textContent = copy('Agrippa Setup', '安装 Agrippa');
  element('progress').setAttribute('aria-label', copy('Setup progress', '安装进度'));
  element('cancel').textContent = copy('Cancel', '取消');
  element('open').textContent = copy('Open Agrippa', '打开 Agrippa');
  element('logs').textContent = copy('Open logs', '打开日志');
  element('output').querySelector('summary').textContent = copy('Setup details', '安装详情');

  const stages = new Map();
  const lines = [];
  const labels = {
    running: copy('In progress', '进行中'),
    succeeded: copy('Done', '已完成'),
    skipped: copy('Skipped', '已跳过'),
    failed: copy('Failed', '失败'),
  };
  let mode = 'install';
  let installRoot = '';
  let host;

  function receive(event) {
    switch (event.type) {
      case 'manifest': {
        for (const stage of event.stages || []) {
          const row = document.createElement('li');
          const title = document.createElement('span');
          const status = document.createElement('span');
          title.textContent = stage.title;
          status.className = 'muted';
          row.append(title, status);
          element('stages').append(row);
          stages.set(stage.name, {status, state: ''});
        }
        element('stages').hidden = stages.size === 0;
        break;
      }
      case 'stage': {
        const stage = stages.get(event.name);
        if (stage) {
          stage.state = event.state;
          stage.status.textContent = labels[event.state] || '';
          const completed = [...stages.values()].filter(item => item.state && item.state !== 'running').length;
          element('progress').max = stages.size;
          element('progress').value = completed;
        }
        break;
      }
      case 'log':
        lines.push(String(event.line || '').slice(0, 2000));
        if (lines.length > 150) lines.shift();
        element('log').textContent = lines.join('\n');
        element('output').hidden = false;
        break;
      case 'complete':
        installRoot = event.installRoot;
        element('status').textContent = mode === 'update' ? copy('Update complete.', '更新完成。') : copy('Agrippa is ready.', 'Agrippa 已安装。');
        element('cancel').hidden = true;
        element('open').hidden = mode === 'update';
        break;
      case 'failed':
        fail(event.error);
        break;
    }
  }

  function fail(error) {
    element('status').textContent = String(error || copy('Setup failed.', '安装失败。'));
    element('cancel').hidden = true;
    element('start').textContent = copy('Retry', '重试');
    element('start').hidden = false;
  }

  async function start() {
    stages.clear();
    lines.length = 0;
    element('stages').replaceChildren();
    element('stages').hidden = true;
    element('output').hidden = true;
    element('start').hidden = true;
    element('progress').hidden = false;
    element('progress').removeAttribute('value');
    element('status').textContent = mode === 'update' ? copy('Updating Agrippa…', '正在更新 Agrippa…') : copy('Installing Agrippa…', '正在安装 Agrippa…');
    element('cancel').hidden = mode === 'update';
    element('cancel').disabled = false;
    try {
      if (mode === 'update') await host.StartUpdate();
      else await host.StartInstall({include_desktop: true});
    } catch (error) { fail(error); }
  }

  async function initialize() {
    host = window.go?.main?.Installer;
    if (!host || !window.runtime?.EventsOn) {
      element('status').textContent = copy('The setup service could not start.', '安装服务无法启动。');
      return;
    }
    window.runtime.EventsOn('bootstrap', receive);
    element('logs').hidden = false;
    mode = await host.GetMode();
    if (mode === 'update') await start();
    else {
      element('status').textContent = copy('Prepare the local runtime and desktop app.', '安装本地运行时和桌面应用。');
      element('start').textContent = copy('Install Agrippa', '安装 Agrippa');
      element('start').hidden = false;
    }
  }

  element('start').addEventListener('click', start);
  element('cancel').addEventListener('click', () => {
    element('cancel').disabled = true;
    host.CancelInstall().catch(fail);
  });
  element('open').addEventListener('click', () => host.LaunchDesktop(installRoot).catch(error => {
    element('status').textContent = String(error);
  }));
  element('logs').addEventListener('click', () => host.OpenLogDir().catch(error => {
    element('status').textContent = String(error);
  }));
  initialize().catch(fail);
})();
