'use strict';

let mountedPage;
let pageObserver;
function localServer(host) {
  return ['localhost','127.0.0.1','[::1]','0.0.0.0'].includes(host) || host.endsWith('.localhost');
}
function webAddress(text) {
  let value=String(text||'').trim();
  if (!value || value.length>4096 || /[\x00-\x1f\\]/.test(value)) return '';
  if (!/^https?:\/\//i.test(value)) {
    if (!/^(?:\[[a-f\d:]+\]|[\p{L}\d.-]+)(?::\d+)?(?:[/?#]|$)/iu.test(value)) return '';
    const dev=/^(?:localhost|[\w.-]+\.localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(value);
    value=(dev?'http://':'https://')+value;
  }
  try {
    const url=new URL(value);
    if (!['http:','https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return '';
    return url.href;
  } catch { return ''; }
}
function localPreviewLink(text) {
  if (!/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])[:/]/i.test(text)) return '';
  return previewLink(webAddress(text),text,'');
}
function previewLink(href,label,external) {
  if (!benchEligible(active()) || !/^https?:\/\//i.test(href) || !webAddress(href)) return external;
  const title=localText('Preview in workspace','在工作区预览')+' · '+new URL(href).origin;
  if (localServer(new URL(href).hostname)) return uiButton(icon('browser')+esc(label),'openWebPreview',[href],'file-link',tip(title));
  return external+uiButton(icon('panel'),'openWebPreview',[href],'preview-link',tip(title));
}
function focusWebAddress() {
  const field=document.getElementById('web-address');
  field?.focus();
  field?.select?.();
}
function showWebProblem(code) {
  return ({
    connect:localText('The service refused the connection. Check the project address and whether your server is running.','连接未成功。请检查项目地址，确认本地服务已经启动。'),
    load:localText('Could not load this page. Check the address and network.','网页未能加载，请检查地址和网络。'),
    invalid:localText('Enter an HTTP or HTTPS address.','请输入 HTTP 或 HTTPS 网页地址。'),
    busy:localText('Wait for this page to load.','请等待网页加载完成。'),
    private:localText('Choose an element outside forms and embedded frames.','请在表单和嵌入内容以外选择一个元素。'),
    link:localText('This type of link cannot open here.','这里无法打开这种类型的链接。'),
    popup:localText('A new window was blocked. Open the page in your browser if needed.','已阻止弹窗。需要时可以用系统浏览器打开此页。'),
    limit:localText('Close an unused preview first.','请先关闭一个不用的网页预览。'),
  })[code] || localText('Preview unavailable. Reopen the page to try again.','预览暂时不可用，请重新打开网页。');
}
function pageCall(page,op,fields={}) {
  return panelRequest('browser',page.item,op,{id:page.id,...fields});
}
function pageVisible(page) {
  return page && visiblePanel(page.item,'browser') && page===page.item.page;
}
function pageUpdate(page,reply) {
  if (!reply || reply.id!==page.id || page.item.page!==page) return false;
  let change=false;
  for (const key of ['url','version','back','forward','loading','problem','blocked','marking']) {
    if (Object.hasOwn(reply,key) && page[key]!==reply[key]) {page[key]=reply[key];change=true;}
  }
  if (reply.selection) {
    page.selection=reply.selection;
    page.selectedURL=new URL(page.url);
    page.stale=false;
    page.warning='';
    change=true;
  }
  if (reply.markError) {page.warning=showWebProblem(reply.markError);change=true;}
  if (change && pageVisible(page)) {
    render();
    if (reply.selection) document.getElementById('browser-comment')?.focus({preventScroll:true});
  }
  return change;
}
async function openWebPreview(address) {
  const item=bench();
  if (!isHere(item) || task() || item.openingPage) return;
  const url=webAddress(address);
  if (item.tab!=='browser' || !benchShown(item)) switchBench('browser');
  if (!url) {item.pageWarning=showWebProblem('invalid');render();focusWebAddress();return;}
  item.openingPage=true;
  item.pageWarning='';
  item.addressDraft=null;
  const page=item.page;
  if (page) page.warning='';
  render();
  const result=page ? await pageCall(page,'navigate',{url}) : await panelRequest('browser',item,'open',{url});
  item.openingPage=false;
  if (benchStates.get(item.key)!==item || item.page!==page) return;
  if (result.error || !result.id) item.pageWarning=showWebProblem(result.error);
  else if (!page) item.page={...result,item};
  else pageUpdate(page,result);
  if (visiblePanel(item,'browser')) render();
}
function navigateWeb() {
  void openWebPreview(document.getElementById('web-address')?.value);
}
async function controlPage(op) {
  const page=bench()?.page;
  if (!pageVisible(page)) return;
  page.warning='';
  page.item.addressDraft=null;
  page.item.pageWarning='';
  page.sequence=(page.sequence||0)+1;
  const reply=await pageCall(page,op);
  if (!pageVisible(page)) return;
  if (reply.error) {page.warning=showWebProblem(reply.error);render();}
  else if (!pageUpdate(page,reply)) render();
}
function browserNarrow() {
  const item=bench();
  if (!visiblePanel(item,'browser')) return;
  item.narrow=!item.narrow;
  render();
}
async function closePage() {
  const item=bench(), page=item?.page;
  if (!pageVisible(page)) return;
  page.stopped=true;
  clearTimeout(page.timer);
  item.page=null;
  item.addressDraft=null;
  item.pageWarning='';
  render();
  await pageCall(page,'close');
}
function dismissWebWarning() {
  const item=bench();
  if (!item) return;
  item.pageWarning='';
  if (item.page?.blocked) void controlPage('dismiss');
  else {if (item.page) item.page.warning='';render();}
}
function positionPage(page) {
  if (mountedPage!==page || !pageVisible(page)) return;
  const site=document.querySelector('.browser-mount');
  if (!site || page.problem) return;
  const {left,top,width,height}=site.getBoundingClientRect();
  const bounds={x:left,y:top,width,height};
  const key=JSON.stringify(bounds);
  if (page.bounds===key) return;
  page.bounds=key;
  void pageCall(page,'show',{bounds});
}
function hidePage(page) {
  clearTimeout(page.timer);
  page.bounds=null;
  page.marking=false;
  if (!page.stopped) void pageCall(page,'hide');
}
function schedulePage(page,delay) {
  clearTimeout(page.timer);
  if (!pageVisible(page) || page.stopped || page.reading) return;
  page.timer=setTimeout(async()=>{
    if (!pageVisible(page)) return;
    page.reading=true;
    const sequence=page.sequence;
    const result=await pageCall(page,'state');
    page.reading=false;
    if (!pageVisible(page) || page.stopped) return;
    if (sequence===page.sequence && !result.error) pageUpdate(page,result);
    schedulePage(page,page.marking?60:page.loading?100:380);
  },delay);
}
function mountPage(item) {
  const page=item?.page;
  const show=pageVisible(page);
  const display=show && !page.problem && !openMenu;
  pageObserver?.disconnect();
  if (mountedPage && (mountedPage!==page || !display)) {
    hidePage(mountedPage);
    mountedPage=null;
  }
  if (!show) return;
  const changed=mountedPage!==page;
  if (display) {
    mountedPage=page;
    positionPage(page);
    const site=document.querySelector('.browser-mount');
    if (site) {
      pageObserver=new ResizeObserver(()=>positionPage(page));
      pageObserver.observe(site);
    }
  }
  if (changed || page.marking || page.loading) schedulePage(page,50);
}
function discardBrowserNote() {
  const page=bench()?.page;
  if (!pageVisible(page)) return;
  page.selection=null;
  page.comment='';
  page.stale=false;
  if (page.marking) void controlPage('cancel');else render();
}
function annotationLabel(mark) {
  const {x,y,width,height}=mark.rect;
  const caption=mark.kind==='area' ? localText('Area','选区')+` (${x}, ${y}) · ${width} × ${height}` :
    [mark.text,mark.selector.split(' > ').at(-1)].filter(Boolean).join(' · ');
  return caption;
}
async function addBrowserNote() {
  const item=bench(), page=item?.page;
  if (!pageVisible(page) || !page.selection || page.checking || !page.comment?.trim()) return;
  const selection=page.selection;
  page.checking=true;
  const result=await pageCall(page,'check');
  page.checking=false;
  if (!pageVisible(page) || page.selection!==selection) return;
  if (!result.valid) {page.stale=true;render();return;}
  const note=result.record, {origin,pathname}=page.selectedURL;
  const viewport=note.viewport.width+' × '+note.viewport.height;
  const location=origin+pathname;
  const text=`${location} · ${viewport}\n${annotationLabel(note)}\n${page.comment.trim()}`;
  if (!appendToComposer(text,item.id)) return;
  page.selection=null;
  page.comment='';
  if (innerWidth<=980) closeBench();else render();
}
document.addEventListener('input',event=>{
  const field=event.target;
  if (field.id==='web-address') bench().addressDraft=field.value;
  if (field.id==='browser-comment' && bench()?.page) {
    bench().page.comment=field.value;
    const button=document.querySelector('[data-call="addBrowserNote"]');
    if (button) button.disabled=!field.value.trim();
  }
});
document.addEventListener('keydown',event=>{
  if (event.isComposing || composing || event.keyCode===229) return;
  if (event.target.id==='web-address') {
    if (event.key==='Enter') {event.preventDefault();navigateWeb();}
    if (event.key==='Escape' && bench()?.addressDraft!=null) {
      event.preventDefault();
      event.stopImmediatePropagation();
      bench().addressDraft=null;
      render();
      focusWebAddress();
    }
  }
});

function browserFeedback(page) {
  if (page.marking) return `<div class="pane-footer browser-picking" role="status"><span>${localText('Click an element or drag a rectangle','点击元素或拖动框选区域')}</span>
    ${uiButton(localText('Cancel','取消'),'cancelAnnotation')}</div>`;
  if (!page.selection) return '';
  const mark=page.selection;
  const stale=page.stale?`<div class="browser-stale" role="alert">${localText('This location changed. Choose it again.','网页位置已变化，请重新选择。')}</div>`:'';
  const action=stale?uiButton(localText('Choose again','重新选择'),'annotatePage',[],'primary'):
    uiButton(localText('Add to draft','加入草稿'),'addBrowserNote',[],'primary',page.comment?.trim()?'':'disabled');
  return `<div class="browser-note">${stale}
    <label for="browser-comment" title="${esc(mark.selector)}">${icon('aim')}<span>${esc(annotationLabel(mark))}</span><small>${mark.viewport.width} × ${mark.viewport.height}</small></label>
    <textarea id="browser-comment" maxlength="2000" rows="2" placeholder="${localText('What would you change?','想怎么改？')}">${esc(page.comment||'')}</textarea>
    <footer><span>${esc(page.selectedURL.origin+page.selectedURL.pathname)}</span>${uiButton(localText('Remove','移除'),'discardBrowserNote')}${action}</footer></div>`;
}
function browserPanel(item) {
  const page=item.page;
  const link=localText('Web address','网页地址');
  const value=item.addressDraft??page?.url??'';
  const warning=item.pageWarning||page?.warning||(page?.blocked?showWebProblem(page.blocked):'');
  const bar=`<div class="pane-toolbar web-bar">
    ${panelButton('back','browserBack',localText('Back','后退'),!page?.back)}
    ${panelButton('next','browserForward',localText('Forward','前进'),!page?.forward)}
    ${panelButton('refresh','browserReload',localText('Refresh','刷新'),!page)}
    <div class="address"><input id="web-address" type="url" spellcheck="false" autocomplete="off" maxlength="4096" value="${esc(value)}" aria-label="${link}" placeholder="localhost:3000">
      ${panelButton('next','navigateWeb',localText('Go','前往'),item.openingPage)}</div>
    ${page?panelButton('external','openPageOutside',localText('Open in system browser','在系统浏览器打开'))+panelButton('close','closePage',localText('Close page','关闭网页')):''}
    </div>${warning?`<div class="bench-error"><span>${esc(warning)}</span>${panelButton('close','dismissWebWarning',localText('Dismiss','关闭提示'))}</div>`:''}`;
  if (!page) return bar+`<section class="bench-empty">${icon('browser')}
    <strong>${localText('Preview a page','预览网页')}</strong>
    <p>${localText('Enter a development address or a website. Select an element to add feedback to your draft.','输入开发服务地址或网址，选中网页元素就能把意见加入草稿。')}</p>
    <p>${localText('Each preview uses temporary site data. Closing the page clears it.','此页的登录状态独立保存，关闭网页后清除。')}</p></section>`;
  const url=new URL(page.url);
  const resize=localText('Narrow preview','窄屏预览');
  const mode=item.narrow;
  const origin=`<div class="origin-bar">
    <span title="${esc(page.url)}">${esc(url.origin)}</span>
    ${page.loading ? `<small>${localText('Loading…','加载中…')}</small>`:''}
    ${uiButton(icon(mode?'device':'narrow'),'browserNarrow',[],'secondary bench-icon',tip(mode?localText('Full width','全宽预览'):resize)+` aria-pressed="${!!mode}"`)}
    ${uiButton(icon('aim')+localText('Annotate','标注'),'annotatePage',[],'secondary annotate-button',`aria-pressed="${!!page.marking}" ${page.problem||page.loading||page.marking?'disabled':''}`)}</div>`;
  const body=page.problem?`<div class="bench-empty browser-problem" role="alert">${icon('browser')}
    <strong>${localText('Page unavailable','网页暂不可用')}</strong>
    <p>${showWebProblem(page.problem)}</p>
    ${uiButton(localText('Retry','重试'),'browserReload')}</div>`:
    `<div class="browser-space"> <div class="browser-mount ${mode?'narrow':''}"></div></div>`;
  return bar+origin+body+browserFeedback(page);
}
const browserHandlers={openWebPreview,navigateWeb,closePage,browserNarrow,dismissWebWarning,discardBrowserNote,addBrowserNote,
  browserBack:()=>controlPage('back'),browserForward:()=>controlPage('forward'),browserReload:()=>controlPage('reload'),
  openPageOutside:()=>controlPage('external'),annotatePage:()=>controlPage('start'),cancelAnnotation:()=>controlPage('cancel')};
function disposePreview(item) {
  if (!item.page) return;
  clearTimeout(item.page.timer);
  item.page.stopped=true;
  item.page=null;
}
benchTabs.set('browser',{name:()=>localText('Browser','网页'),icon:'browser',independent:true,markup:browserPanel,
  mount:mountPage,ready:()=>true,activate(item){if (!item.page) requestAnimationFrame(focusWebAddress);},
  dispose:disposePreview,reset(){for (const item of benchStates.values()) disposePreview(item);}});
