'use strict';

const {dialog,Notification,shell} = require('electron');
const {writeFile,copyFile} = require('node:fs/promises');
const {join} = require('node:path');
const {demand} = require('./storage.cjs');

function filename(name) {
  const text = [...String(name).replace(/[\x00-\x1f<>:"/\\|?*]/g,' ').trim()].slice(0,50).join('').replace(/[. ]+$/,'');
  return text && !/^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(text) ? text : 'Agrippa';
}
async function external(address) {
  const url = new URL(address);
  demand(['https:','http:'].includes(url.protocol) && !url.username && !url.password);
  await shell.openExternal(url.href);
}
async function showFile(file,method) {
  if (method==='reveal') { shell.showItemInFolder(file); return; }
  const {spawn}=require('node:child_process');
  const {once}=require('node:events');
  const choices=process.platform==='win32' ? ['notepad.exe'] :
    process.platform==='darwin' ? ['/usr/bin/open'] : ['code','gedit','gnome-text-editor','kate','mousepad','xed'];
  for (const editor of choices) {
    try {
      const child=spawn(editor,process.platform==='darwin'?['-t',file]:[file],{stdio:'ignore',detached:true});
      await once(child,'spawn');
      child.unref();
      return;
    } catch {}
  }
  demand(false,'unavailable');
}
function dialogs(win,t) {
  const cancel = () => t('Cancel','取消');
  const confirm = async (message,detail,ok) => {
    const result = await dialog.showMessageBox(win,{title:'Agrippa',message,detail,
      type:'question',buttons:[cancel(),ok],defaultId:0,cancelId:0,noLink:true});
    return result.response === 1;
  };
  async function folder(title) {
    const result = await dialog.showOpenDialog(win,{title,properties:['openDirectory','createDirectory']});
    if (!result.canceled) return result.filePaths[0];
  }
  return {
    showFile,
    external,
    workspace:()=>folder(t('Choose a project folder','选择项目文件夹')),
    confirmWorkspace:path=>confirm(t('Sync this project?','同步这个项目？'),
      path + '\n\n' + t('Enrolled devices can recover this conversation and the included project files.',
        '已授权设备可以恢复此对话和快照中包含的项目文件。'),t('Enable sync','启用同步')),
    confirmDevice:device=>confirm(t('Allow this device to recover snapshots?','允许此设备恢复快照？'),
      device.name + '\n' + device.id,t('Allow recovery','授权恢复')),
    confirmQuit:()=>confirm(t('Work is still running. Quit Agrippa?','仍有任务正在运行，要退出 Agrippa 吗？'),
      t('Current replies may be interrupted. Queued messages will wait for you to resume them.',
        '当前回复可能中断。排队中的消息会暂停，等你确认后再发送。'),t('Quit','退出')),
    async saveFile(source,name) {
      const result = await dialog.showSaveDialog(win,{title:t('Save file','保存文件'),
        defaultPath:name,properties:['showOverwriteConfirmation','createDirectory']});
      if (!result.canceled && result.filePath) await copyFile(source,result.filePath);
    },
    async export(title,body) {
      const result = await dialog.showSaveDialog(win,{title:t('Export conversation','导出对话'),
        defaultPath:filename(title) + '.md',filters:[{name:'Markdown',extensions:['md']}],
        properties:['showOverwriteConfirmation']});
      if (!result.canceled && result.filePath) await writeFile(result.filePath,body,{mode:0o600});
    },
    notify(text,onClick) {
      if (Notification.isSupported() && !win.isFocused()) {
        const notice = new Notification({title:'Agrippa',body:text});
        notice.on('click',()=>{
          if (win.isDestroyed()) return;
          win.show();
          win.focus();
          if (onClick?.()?.thread) win.webContents.executeJavaScript("openView('chat')").catch(()=>{});
        });
        notice.show();
      }
    },
    async recovery(preview,blockers) {
      const names = preview.file_names;
      const {message_count:m,file_count:n,excluded_count:e,total_bytes:b} = preview;
      const heading = t(m + ' messages · ' + n + ' files · ' + b.toLocaleString() + ' bytes · ' + e + ' excluded',
        m + ' 条消息 · ' + n + ' 个文件 · ' + b.toLocaleString() + ' 字节 · 排除 ' + e + ' 项');
      const ready = t('Restores to a new folder. This computer will take over the session.',
        '将恢复到新文件夹，并由本机接管会话。');
      const description = [preview.is_branch ? t('Branch','分支会话') : t('Conversation','对话'),
        heading,blockers.length ? blockers.join('\n') : ready].join('\n');
      const pages = Math.max(1,Math.ceil(names.length / 10));
      let page = 0;
      while (true) {
        const buttons = [cancel()];
        const next = page < pages - 1 ? buttons.push(t('Next','下一页')) - 1 : -1;
        const previous = page > 0 ? buttons.push(t('Previous','上一页')) - 1 : -1;
        const choose = blockers.length ? -1 : buttons.push(t('Choose destination…','选择恢复位置…')) - 1;
        const list = names.slice(page*10,page*10+10).map(v=>v.replace(/[\r\n]/g,' '));
        if (n > names.length) list.push(t('Showing the first ','仅列出前 ') + names.length + t(' files.',' 个文件。'));
        const result = await dialog.showMessageBox(win,{title:'Agrippa',type:blockers.length ? 'warning':'info',
          message:t('Snapshot preview','快照预览') + '  ' + (page+1) + '/' + pages,
          detail:description + '\n\n' + list.join('\n'),buttons,defaultId:0,cancelId:0,noLink:true});
        if (result.response === 0) return;
        if (result.response === next) page++;
        else if (result.response === previous) page--;
        else if (result.response === choose && !blockers.length) break;
      }
      const parent = await folder(t('Choose a parent folder for the recovered project','选择恢复项目的上级文件夹'));
      if (parent) {
        const path = join(parent,'Agrippa-' + preview.revision.slice(0,12) + '-' + Date.now());
        if (await confirm(t('Restore and take over?','恢复并接管会话？'),path,t('Restore','恢复'))) return path;
      }
    },
  };
}
module.exports = {dialogs,external};
