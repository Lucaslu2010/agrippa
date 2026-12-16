'use strict';

const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {randomUUID}=require('node:crypto');
const {demand}=require('./storage.cjs');

const inspector=readFileSync(join(__dirname,'../GuardianUI/inspect-page.js'),'utf8');
const worldID=655;
function pageAddress(value) {
  if (typeof value!=='string' || value.length>4096 || !/^https?:\/\//i.test(value) || /[\x00-\x20\x7f\\]/.test(value)) return null;
  try {
    const url=new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {return null;}
}

function visibleRect(input,size) {
  if (!input) return null;
  const rect=Object.fromEntries(['x','y','width','height'].map(name=>[name,Math.round(input[name])]));
  const {x,y,width,height}=rect;
  if (!Object.values(rect).every(Number.isFinite) || x<0 || y<44 || width<100 || height<50 ||
      x+width>size.width+1 || y+height>size.height+1) return null;
  return rect;
}

class Preview {
  constructor(win,owner,sessionID,url) {
    const {WebContentsView,session}=require('electron');
    this.id=randomUUID();
    this.owner=owner;
    this.sessionID=sessionID;
    this.win=win;
    this.url=url;
    this.version=0;
    const partition=session.fromPartition('preview-'+this.id,{cache:false});
    partition.setPermissionCheckHandler(()=>false);
    partition.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    partition.on('will-download',event=>event.preventDefault());
    this.view=new WebContentsView({webPreferences:{session:partition,sandbox:true,webSecurity:true,
      contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,webviewTag:false,
      devTools:false,disableDialogs:true,autoplayPolicy:'user-gesture-required',navigateOnDragDrop:false}});
    const wc=this.contents=this.view.webContents;
    wc.setWindowOpenHandler(()=>{this.blocked='popup';return {action:'deny'};});
    wc.on('will-attach-webview',event=>event.preventDefault());
    const navigate=(e,url)=>{
      if (!pageAddress(url)) {e.preventDefault();this.blocked='link';}
    };
    wc.on('will-navigate',navigate);
    wc.on('will-redirect',(e,url,_inPlace,isMain)=>{if (isMain) navigate(e,url);});
    wc.on('did-start-navigation',(_event,url,_same,isMain)=>{
      if (!isMain) return;
      this.version++;
      this.url=pageAddress(url)||this.url;
      this.problem='';
      this.blocked='';
      this.marking=false;
    });
    wc.on('did-navigate',(_event,url)=>{this.url=pageAddress(url)||this.url;});
    wc.on('did-navigate-in-page',(_event,url,isMain)=>{if (isMain) this.url=pageAddress(url)||this.url;});
    wc.on('did-fail-load',(_event,code,_message,_url,isMain)=>{
      if (!isMain || code===-3) return;
      this.problem=code===-102?'connect':'load';
      this.marking=false;
    });
    wc.on('render-process-gone',()=>{this.problem='load';this.marking=false;});
    this.view.setVisible(false);
    win.contentView.addChildView(this.view);
    this.navigate(url);
  }

  navigate(url) {
    this.url=url;
    this.problem='';
    this.blocked='';
    void this.contents.loadURL(url).catch(error=>{
      if (this.url===url && error.code!=='ERR_ABORTED' && !this.problem) this.problem='load';
    });
  }
  show(bounds) {
    const rect=visibleRect(bounds,this.win.getContentBounds());
    if (rect) this.view.setBounds(rect);
    this.view.setVisible(!!rect);
  }
  hide() {
    if (this.contents.isFocused()) this.win.webContents.focus();
    this.view.setVisible(false);
    if (this.marking) {
      this.marking=false;
      void this.inspect('cancel').catch(()=>{});
    }
  }
  close() {
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(this.view);
    if (!this.contents.isDestroyed()) {
      const partition=this.contents.session;
      this.contents.close({waitForBeforeUnload:false});
      void partition.clearStorageData().catch(()=>{});
    }
  }
  snapshot() {
    const history=this.contents.navigationHistory;
    return {id:this.id,url:this.url,version:this.version,loading:this.contents.isLoadingMainFrame(),
      back:history.canGoBack(),forward:history.canGoForward(),problem:this.problem||'',blocked:this.blocked||''};
  }
  async inspect(operation) {
    const version=this.version;
    const arg=operation==='check'?this.record:null;
    const code=inspector+'('+JSON.stringify(operation)+','+JSON.stringify(arg)+')';
    const result=await this.contents.executeJavaScriptInIsolatedWorld(worldID,[{code}]);
    if(version!==this.version || this.contents.isDestroyed()) return {cancelled:true};
    return result;
  }
  async act(input) {
    const wc=this.contents;
    switch(input.op) {
      case 'show': this.show(input.bounds);break;
      case 'hide': this.hide();break;
      case 'navigate': {
        const url=pageAddress(input.url);
        demand(url,'invalid');
        this.navigate(url);break;
      }
      case 'back': if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();break;
      case 'forward': if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();break;
      case 'reload': if (this.problem) this.navigate(this.url);else wc.reload();break;
      case 'external': await require('./dialogs.cjs').external(this.url);break;
      case 'dismiss':this.blocked='';break;
      case 'start': {
        demand(!this.problem && !wc.isLoadingMainFrame(),'busy');
        const reply=await this.inspect('start');
        this.marking=!!reply?.active;
        return {...this.snapshot(),marking:this.marking};
      }
      case 'cancel':
        this.marking=false;
        await this.inspect('cancel');
        break;
      case 'check': {
        if (!this.record || this.source!==this.url || this.problem || wc.isLoadingMainFrame()) return {id:this.id,valid:false};
        const checked=await this.inspect('check');
        return {id:this.id,valid:!!checked?.valid,record:checked?.record};
      }
      case 'state':
        if (this.marking) {
          const reply=await this.inspect('poll');
          if (reply?.record) {
            this.record=reply.record;
            this.source=this.url;
          }
          this.marking=!!reply?.active;
          return {...this.snapshot(),marking:this.marking,selection:reply?.record,markError:reply?.error};
        }
        return {...this.snapshot(),marking:false};
      default: return {error:'invalid'};
    }
    return this.snapshot();
  }
}

class ProjectBrowsers {
  constructor(win,app) {
    this.win=win;
    this.app=app;
    this.pages=new Map();
  }
  async request(input) {
    try {
      this.app.canWork();
      const {sessionID,id,op}=input||{};
      const owner=this.app.ui.runtimeOwner;
      const row=this.app.turns.row(sessionID);
      demand(!row.textOnly && !row.repairTicketID && sessionID===this.app.history.selectedSessionID,'changed');
      if (op==='open') {
        const url=pageAddress(input.url);
        demand(url,'invalid');
        demand(this.pages.size<8,'limit');
        const page=new Preview(this.win,owner,sessionID,url);
        this.pages.set(page.id,page);
        return page.snapshot();
      }
      const page=this.pages.get(id);
      demand(page && page.owner===owner && page.sessionID===sessionID,'changed');
      if (op==='close') {
        this.pages.delete(id);
        page.close();
        return {id};
      }
      if (op==='show') for(const other of this.pages.values()) if (other!==page) other.hide();
      return await page.act(input);
    } catch(error) {
      return {error:['changed','busy','limit','invalid'].includes(error.code) ? error.code : 'unavailable'};
    }
  }
  prune() {
    const {ui,history}=this.app;
    for (const [id,page] of this.pages) {
      if (page.owner!==ui.runtimeOwner || !history.sessions.some(row=>row.id===page.sessionID &&
        !row.archived && !row.textOnly && !row.repairTicketID)) {
        this.pages.delete(id);
        page.close();
      } else if (history.selectedSessionID!==page.sessionID || history.selectedSideTaskID) page.hide();
    }
  }
  close() {
    for (const page of this.pages.values()) page.close();
    this.pages.clear();
  }
}
module.exports={ProjectBrowsers,pageAddress,visibleRect};
