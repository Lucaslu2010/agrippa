'use strict';

const {BrowserWindow,Menu,app,ipcMain,safeStorage,nativeImage} = require('electron');
const {join,resolve} = require('node:path');
const {pathToFileURL} = require('node:url');
const {ProjectBrowsers} = require('./browser.cjs');
const {ProjectTerminals} = require('./terminal.cjs');
const {Desktop} = require('./desktop.cjs');
const {PastedFiles} = require('./pasted-files.cjs');
const {systemClock} = require('./system-clock.cjs');
const {dialogs,external} = require('./dialogs.cjs');

function packagedPaths(resources,bin) {
  const runtime = join(resources,'runtime');
  const win = process.platform === 'win32';
  return {python:join(runtime,'python',win ? 'python.exe':'bin/python3.13'),
    launch:join(runtime,'launch.py'),device:join(bin,win ? 'agrippa-cli.exe':'agrippa-cli')};
}

async function createDesktopWindow({root,paths,icon,storage=safeStorage}) {
  Menu.setApplicationMenu(null);
  const file = resolve(__dirname,'../GuardianUI.html');
  const trusted = pathToFileURL(file).href;
  const win = new BrowserWindow({title:'Agrippa',icon,width:1220,height:830,minWidth:460,minHeight:540,
    show:false,backgroundColor:'#FAFAFB',autoHideMenuBar:true,
    webPreferences:{preload:join(__dirname,'preload.cjs'),nodeIntegration:false,nodeIntegrationInSubFrames:false,
      contextIsolation:true,sandbox:true,webSecurity:true,webviewTag:false,devTools:false}});
  const contents = win.webContents;
  contents.session.setPermissionCheckHandler(()=>false);
  contents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  contents.setWindowOpenHandler(({url})=>{
    if (contents.getURL() === trusted) void external(url).catch(()=>{});
    return {action:'deny'};
  });
  contents.on('will-navigate',(event,url)=>{
    event.preventDefault();
    if (contents.getURL() === trusted) void external(url).catch(()=>{});
  });
  contents.on('will-attach-webview',event=>event.preventDefault());
  const trustedFrame = event=>!contents.isDestroyed() && event.sender === contents &&
    event.senderFrame === contents.mainFrame && event.senderFrame.url === trusted;
  const previews = new PastedFiles(nativeImage);
  contents.ipc.handle('desktop:paste',(event,input)=>trustedFrame(event) ? previews.read(input) : []);
  let ready = false;
  const send = (channel,...values) => {
    if (ready && !contents.isDestroyed() && contents.getURL() === trusted) contents.send(channel,...values);
  };
  let terminals,browsers;
  const host = {...dialogs(win,(en,zh)=>desktop.t(en,zh)),quit:()=>win.close(),
    publish:(s,ui)=>{terminals?.prune();browsers?.prune();send('desktop:view',s,ui);},error:error=>send('desktop:error',error)};
  const desktop = new Desktop({root,paths,storage,host,locale:app.getLocale()});
  let readingClock = false;
  const refreshClock = async () => {
    if (readingClock) return;
    readingClock = true;
    try {
      const clock = await systemClock(app.getSystemLocale());
      if (win.isDestroyed() || JSON.stringify(clock) === JSON.stringify(desktop.ui.systemClock)) return;
      desktop.ui.systemClock = clock;
      if (ready) desktop.publish();
    } finally { readingClock = false; }
  };
  void refreshClock();
  win.on('focus',refreshClock);
  terminals=new ProjectTerminals(desktop,paths);
  browsers=new ProjectBrowsers(win,desktop);
  contents.ipc.handle('desktop:browser',(event,input)=>trustedFrame(event) ? browsers.request(input) : {error:'unavailable'});
  contents.ipc.handle('desktop:terminal',(event,input)=>trustedFrame(event) ? terminals.request(input) : {error:'unavailable'});
  contents.ipc.handle('desktop:workspace',(event,input)=>trustedFrame(event) ? desktop.workspace(input) : {error:'unavailable'});
  const subscribed = event=>{
    if (!trustedFrame(event)) return;
    ready = true;
    desktop.publish();
  };
  const dispatch = (event,body)=>{
    if (!trustedFrame(event) || !body || typeof body.action !== 'string') return;
    const {action,payload} = body;
    void desktop.action(action,payload).then(()=>send('desktop:ack',action))
      .catch(error=>desktop.report(action,error));
  };
  ipcMain.on('desktop:ready',subscribed);
  ipcMain.on('desktop:action',dispatch);
  contents.on('did-start-loading',()=>{ ready = false;browsers.close();void terminals.close(); });
  win.once('ready-to-show',()=>win.show());
  let closing = false;
  win.on('close',event=>{
    event.preventDefault();
    if (closing) return;
    closing = true;
    void (async ()=>{
      const working = desktop.ui.transition.pending || Object.values(desktop.statuses).some(status=>status.active);
      if (working && !await host.confirmQuit()) { closing = false; return; }
      browsers.close();
      await terminals.close();
      await desktop.close();
      win.destroy();
    })().catch(()=>{ closing = false; });
  });
  win.once('closed',()=>{
    browsers.close();
    previews.clear();
    void terminals.close();
    ipcMain.removeListener('desktop:action',dispatch);
    ipcMain.removeListener('desktop:ready',subscribed);
    void desktop.close();
  });
  await win.loadFile(file);
  await desktop.open();
  return {win,desktop};
}
module.exports = {createDesktopWindow,packagedPaths};
