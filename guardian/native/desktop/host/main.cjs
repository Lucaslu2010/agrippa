'use strict';

const {app,dialog} = require('electron');
const {dirname,join} = require('node:path');
const {createDesktopWindow,packagedPaths} = require('./window.cjs');

app.setName('Agrippa');
if (process.platform === 'win32') app.setAppUserModelId('com.wh1spered.agrippa');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  let window;
  app.on('second-instance',()=>{
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.on('window-all-closed',()=>app.quit());
  app.whenReady().then(async ()=>{
    const paths = packagedPaths(process.resourcesPath,dirname(process.execPath));
    const {win} = await createDesktopWindow({root:join(app.getPath('userData'),'desktop'),
      paths,icon:join(process.resourcesPath,'mark.png')});
    window = win;
  }).catch(()=>{
    dialog.showErrorBox('Agrippa',/^zh/i.test(app.getLocale()) ?
      '无法打开 Agrippa。请检查解压后的文件、磁盘空间和用户目录权限。已有记录不会被重置。' :
      'Could not open Agrippa. Check the extracted files, disk space and profile permissions. Your history has not been reset.');
    app.exit(1);
  });
}
