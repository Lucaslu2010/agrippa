'use strict';

const terminalScript=document.currentScript?.src;
let terminalAssets;
let mountedShell;
let terminalObserver;

function loadTerminalAssets() {
  if (!terminalAssets) {
    terminalAssets=Promise.all(['xterm.js','addon-fit.js'].map(name=>new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src=new URL('vendor/'+name,terminalScript).href;
      script.onload=resolve;
      script.onerror=reject;
      document.head.appendChild(script);
    }))).catch(error=>{terminalAssets=null;throw error;});
  }
  return terminalAssets;
}
function shellTheme(dark) {
  return dark ? {background:'#272a2e',foreground:'#eceff3',cursor:'#89c9a8',selectionBackground:'#365947',
    green:'#8cd5aa',red:'#f59b92',blue:'#91bef0',yellow:'#e3c481'} :
    {background:'#ffffff',foreground:'#242d33',cursor:'#136240',selectionBackground:'#c8e8d9',
      green:'#1d704d',red:'#af3e38',blue:'#254e95',yellow:'#8f6320',cyan:'#086b7c',magenta:'#8e3b94'};
}
function toggleTerminal() {
  const item=bench();
  if (!item) return;
  if (benchShown(item) && item.tab==='terminal') closeBench();
  else switchBench('terminal');
}
function shellVisible(shell) {
  return shell && !shell.disposed && visiblePanel(shell.item,'terminal') && shell.item.shell===shell;
}
function shellError(item,code) {
  item.shellError=code==='busy' ? localText('Terminal input is busy. Try again.','终端正忙，请稍后重试。') :
    code==='limit'?localText('Close an unused terminal to open another one.','请先关闭一个不用的终端。') :
    localText('Terminal unavailable. Check the project folder and reopen it.','终端无法连接，请检查项目目录后重新打开。');
  if (visiblePanel(item,'terminal')) render();
}
function selectTerminal(id) {
  const item=bench(), shell=item.shells?.find(s=>s.id===id);
  if (!shell) return;
  item.shell=shell;
  item.shellError='';
  shell.focus=true;
  render();
}
async function newTerminal() {
  const item=bench();
  if (!visiblePanel(item,'terminal') || !item.root || item.opening) return;
  item.shells??=[];
  item.shellError='';
  item.opening=true;
  render();
  try {
    await loadTerminalAssets();
    if (!visiblePanel(item,'terminal')) return;
    const result=await panelRequest('terminal',item,'open');
    if (result.error || !result.id) return shellError(item,result.error);
    if (benchStates.get(item.key)!==item) return;
    const shell={...result,item,num:item.shellCount=(item.shellCount||0)+1,focus:true,delay:45};
    item.shells.push(shell);
    item.shell=shell;
  } catch {
    shellError(item,'unavailable');
  } finally {
    item.opening=false;
    if (visiblePanel(item,'terminal')) render();
  }
}
function activateTerminal(item,force) {
  if (!item.root) return;
  if (force || !item.shell) void newTerminal();
  else item.shell.focus=true;
}
function scheduleOutput(shell,interval) {
  clearTimeout(shell.timer);
  if (shellVisible(shell) && !shell.exited && !shell.reading) {
    shell.timer=setTimeout(()=>readOutput(shell),interval);
  }
}
async function readOutput(shell) {
  if (!shellVisible(shell) || shell.reading || shell.exited) return;
  shell.reading=true;
  const reply=await panelRequest('terminal',shell.item,'poll',{id:shell.id});
  if (shell.disposed) return;
  if (reply.error || reply.id!==shell.id) {
    shell.reading=false;
    if (shellVisible(shell)) shellError(shell.item,reply.error);
    return;
  }
  if (reply.dropped) {
    shell.term.write('\r\n… '+localText('Older output skipped','较早的输出已省略')+' …\r\n');
  }
  if (reply.data) {
    const bytes=Uint8Array.from(atob(reply.data),c=>c.charCodeAt(0));
    await new Promise(resolve=>shell.term.write(bytes,resolve));
  }
  shell.reading=false;
  if (reply.exited) {
    shell.exited=true;
    shell.code=reply.exitCode;
    shell.term.options.disableStdin=true;
    if (shellVisible(shell)) render();
    return;
  }
  shell.delay=reply.more ? 0 : reply.data ? 30 : Math.min(300,shell.delay+35);
  scheduleOutput(shell,shell.delay);
}
async function shellInput(shell,op,params={}) {
  if (!shellVisible(shell) || shell.exited) return;
  const reply=await panelRequest('terminal',shell.item,op,{id:shell.id,...params});
  if (!shellVisible(shell) || shell.exited) return;
  if (reply.error) { shellError(shell.item,reply.error);return; }
  scheduleOutput(shell,0);
}
function updateSelection(shell) {
  if (!shellVisible(shell)) return;
  const selected=shell.term?.hasSelection();
  for (const action of ['quoteTerminal','copyTerminal']) {
    const button=document.querySelector('[data-call="'+action+'"]');
    if (button) button.disabled=!selected;
  }
}
function createShellView(shell) {
  const term=shell.term=new window.Terminal({cursorBlink:false,scrollback:3000,
    fontFamily:'"SF Mono", Menlo, Consolas, monospace',fontSize:13,lineHeight:1.22,
    theme:shellTheme(shell.dark),allowProposedApi:false,allowTransparency:false,
    minimumContrastRatio:4.5,scrollOnUserInput:true,linkHandler:null});
  const fit=shell.fit=new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  const island=shell.island=document.createElement('section');
  island.className='terminal-island';
  island.setAttribute('aria-label',localText('Local terminal','本机终端'));
  document.body.appendChild(island);
  positionShell(shell);
  term.open(island);
  term.parser.registerOscHandler(52,()=>true);
  term.attachCustomKeyEventHandler(event=>{
    if (event.ctrlKey && event.code==='Backquote') {
      if (event.type==='keydown') {event.preventDefault();toggleTerminal();}
      return false;
    }
    return true;
  });
  term.onData(data=>{
    if (data.length>16000) {shellError(shell.item,'busy');return;}
    void shellInput(shell,'write',{data});
  });
  term.onResize(size=>void shellInput(shell,'resize',size));
  term.onSelectionChange(()=>updateSelection(shell));
}
function positionShell(shell) {
  const bounds=document.querySelector('.terminal-mount')?.getBoundingClientRect();
  if (!bounds || !shellVisible(shell)) return;
  const {left,top,width,height}=bounds;
  Object.assign(shell.island.style,{left:left+'px',top:top+'px',width:width+'px',height:height+'px'});
  if (shell.term.element && width>30 && height>40) shell.fit.fit();
}
function mountTerminal(item) {
  const shell=item?.shell;
  terminalObserver?.disconnect();
  if (mountedShell && (mountedShell!==shell || !shellVisible(shell))) {
    clearTimeout(mountedShell.timer);
    mountedShell.island.hidden=true;
    mountedShell=null;
  }
  if (!shellVisible(shell)) return;
  const dark=document.documentElement.dataset.theme==='dark';
  const changed=mountedShell!==shell;
  if (!shell.island) {
    shell.dark=dark;
    createShellView(shell);
  }
  mountedShell=shell;
  if (dark!==shell.dark) {
    shell.dark=dark;
    shell.term.options.theme=shellTheme(dark);
  }
  shell.island.hidden=false;
  positionShell(shell);
  terminalObserver=new ResizeObserver(()=>positionShell(shell));
  terminalObserver.observe(document.querySelector('.terminal-mount'));
  if (shell.focus) { shell.term.focus();shell.focus=false; }
  if (changed) scheduleOutput(shell,0);
  updateSelection(shell);
}
function destroyShell(shell) {
  shell.disposed=true;
  clearTimeout(shell.timer);
  shell.term?.dispose();
  shell.island?.remove();
  if (mountedShell===shell) { terminalObserver?.disconnect();mountedShell=null; }
}
function releaseTerminals(item) {
  for (const shell of item.shells||[]) destroyShell(shell);
  item.shells=[];
  item.shell=null;
}

function interruptTerminal() {
  const shell=bench()?.shell;
  if (!shellVisible(shell)) return;
  void shellInput(shell,'interrupt');
  shell.term.focus();
}
function clearTerminal() {
  const shell=bench()?.shell;
  if (!shellVisible(shell)) return;
  shell.term.clear();
  shell.term.focus();
}
function copyTerminal() {
  const shell=bench()?.shell;
  if (shellVisible(shell) && shell.term.hasSelection()) void copyText(shell.term.getSelection());
}
function closeTerminal() {
  const shell=bench()?.shell;
  if (!shellVisible(shell)) return;
  if (shell.exited) { void confirmTerminalClose();return; }
  shell.confirm=true;
  render();
  document.querySelector('[data-call="cancelTerminalReview"]')?.focus();
}
async function confirmTerminalClose() {
  const item=bench(), shell=item?.shell;
  if (!shellVisible(shell) || !(shell.confirm || shell.exited) || shell.closing) return;
  shell.closing=true;
  const reply=await panelRequest('terminal',item,'close',{id:shell.id});
  if (shell.disposed) return;
  if (reply.error && reply.error!=='changed') {shell.closing=false;shellError(item,reply.error);return;}
  destroyShell(shell);
  item.shells=item.shells.filter(s=>s!==shell);
  if (item.shell===shell) item.shell=item.shells.at(-1);
  item.shellError='';
  if (isHere(item)) render();
}
function cancelTerminalReview() {
  const shell=bench()?.shell;
  if (!shell) return;
  shell.clip=null;shell.confirm=false;shell.focus=true;
  render();
}
function maskShellText(text) {
  return text.replace(/((?:password|passwd|token|secret|api[_-]?key|authorization|cookie|密码|密钥)\s*[:=]\s*).+/gi,'$1••••')
    .replace(/\b(?:sk[-_]|gh[pousr]_|AKIA|Bearer\s+)[A-Za-z\d./_+=-]{8,}/gi,'••••');
}
function quoteTerminal() {
  const shell=bench()?.shell;
  if (!shellVisible(shell) || !shell.term.hasSelection()) return;
  const raw=shell.term.getSelection().replace(/\r\n/g,'\n').slice(0,8000);
  const text=maskShellText(raw);
  shell.clip={text,masked:raw!==text,source:false,long:shell.term.getSelection().length>8000};
  shell.confirm=false;
  render();
  document.getElementById('terminal-selection')?.focus();
}
function addTerminalQuote() {
  const item=bench(), shell=item?.shell;
  if (!shellVisible(shell) || !shell.clip?.text.trim()) return;
  const prefix=shell.clip.source ? localText('Terminal','终端')+' · '+projectName(item.root)+'\n' : '';
  if (!appendToComposer(prefix+maskShellText(shell.clip.text),item.id)) return;
  shell.term.clearSelection();
  shell.clip=null;
  if (innerWidth<=980) closeBench(); else render();
}
document.addEventListener('input',event=>{
  const field=event.target;
  if (field.id!=='terminal-selection' && field.id!=='terminal-source') return;
  const clip=bench()?.shell?.clip;
  if (!clip) return;
  if (field.id==='terminal-source') clip.source=field.checked;
  else {
    clip.text=field.value;
    document.querySelector('[data-call="addTerminalQuote"]').disabled=!field.value.trim();
  }
});
function terminalReview(shell) {
  const cancel=uiButton(localText('Cancel','取消'),'cancelTerminalReview');
  if (shell.confirm) return `<section class="terminal-review" role="alert">
    <strong>${localText('Close terminal','关闭终端')} ${shell.num}${localText('?','？')}</strong>
    <span>${localText('Running commands in this tab will stop.','此页签中正在运行的命令会停止。')}</span>
    <footer>${cancel}${uiButton(localText('Close terminal','关闭终端'),'confirmTerminalClose',[],'primary confirm-delete')}</footer></section>`;
  const clip=shell.clip;
  if (!clip) return '';
  const hint=clip.masked ? localText('Possible secrets masked. Check your selection.','已遮盖可能的敏感信息，请核对。') :
    localText('Review and remove any sensitive text.','请检查并删去敏感内容。');
  return `<section class="terminal-review">
    <label for="terminal-selection">${hint} ${clip.long?localText('First 8,000 characters.','仅取前 8000 字。'):''}</label>
    <textarea id="terminal-selection" rows="4" spellcheck="false" maxlength="8000">${esc(clip.text)}</textarea>
    <footer><label><input type="checkbox" id="terminal-source" ${clip.source?'checked':''}> ${localText('Project name','附项目名')}</label>
    ${cancel}${uiButton(localText('Add to draft','加入草稿'),'addTerminalQuote',[],'primary',clip.text.trim()?'':'disabled')}</footer></section>`;
}
function terminalPanel(item) {
  const shell=item.shell;
  const error=item.shellError?`<div class="bench-error" role="alert">${esc(item.shellError)}</div>`:'';
  const start=localText('New terminal','新建终端');
  if (!shell) return error+`<div class="bench-empty">${icon('terminal')}
    <strong>${esc(projectName(item.root))}</strong>
    <p>${localText('Only you can type here. Share selected output with the chat when you choose.','只有你能在这里输入命令。选中的输出可以加入对话草稿。')}</p>
    ${uiButton(item.opening?localText('Opening…','启动中…'):start,'newTerminal',[],'secondary',item.opening?'disabled':'')}</div>`;
  const tabs=item.shells.map(s=>uiButton(String(s.num),'selectTerminal',[s.id],'secondary',
    tip(localText('Terminal ','终端 ')+s.num)+` aria-pressed="${s===shell}"`)).join('');
  const status=shell.exited?localText('Exited','已退出')+' · '+shell.code:localText('Running','运行中');
  const selected=shell.term?.hasSelection();
  return error+`<div class="pane-toolbar terminal-bar"><div class="bench-switch">${tabs}</div>
    ${panelButton('plus','newTerminal',start,item.opening)}
    <span class="terminal-state" role="status">${status}</span>
    ${panelButton('interrupt','interruptTerminal',localText('Interrupt (Ctrl+C)','中断 (Ctrl+C)'),shell.exited)}
    ${panelButton('clear','clearTerminal',localText('Clear screen','清屏'))}
    ${panelButton('close','closeTerminal',localText('Close terminal','关闭终端'))}</div>
    <div class="terminal-origin" title="${esc(shell.directory)}">${icon('device')} <span>${esc(shell.host)}</span> / <strong>${esc(projectName(shell.directory))}</strong></div>
    <div class="terminal-mount"></div>
    ${terminalReview(shell) || `<footer class="pane-footer terminal-footer">
      <span>${localText('Only you control this terminal','此终端仅由你控制')}</span>
      ${panelButton('copy','copyTerminal',localText('Copy selection','复制选区'),!selected)}
      ${uiButton(icon('quote')+localText('Quote selection','引用选区'),'quoteTerminal',[],'secondary',selected?'':'disabled')}</footer>`}`;
}
const terminalHandlers={newTerminal,selectTerminal,interruptTerminal,clearTerminal,copyTerminal,closeTerminal,
  confirmTerminalClose,cancelTerminalReview,quoteTerminal,addTerminalQuote};
benchTabs.set('terminal',{name:()=>localText('Terminal','终端'),icon:'terminal',markup:terminalPanel,activate:activateTerminal,
  ready:()=>true,mount:mountTerminal,dispose:releaseTerminals,reset(){for (const item of benchStates.values()) releaseTerminals(item);}});
