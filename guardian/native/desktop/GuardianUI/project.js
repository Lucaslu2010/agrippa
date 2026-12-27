'use strict';

function projectPath(raw, explicit=false) {
  if (!benchEligible(active()) || raw.length>1100) return null;
  const root = (active()?.workspacePath || connection.homeFolder)?.replace(/\\/g,'/').replace(/\/$/,'');
  let path = raw.trim().replace(/\\/g,'/');
  let artifact = path.startsWith('artifact:');
  if (artifact) path=path.slice('artifact:'.length);
  if (path.startsWith('file://')) {
    try {
      const url = new URL(path);
      if (url.hostname || url.search) return null;
      path = decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/i,'$1') + url.hash;
    } catch { return null; }
  } else {
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path) && !/:\d+(?::\d+)?$/.test(path)) return null;
    try { path = decodeURIComponent(path); } catch { /* Keep literal percent characters in local names. */ }
  }
  const hasPrefix = (value, prefix) => /^[a-z]:\//i.test(prefix)
    ? value.toLowerCase().startsWith(prefix.toLowerCase()) : value.startsWith(prefix);
  const home = connection.homeFolder?.replace(/\\/g,'/').replace(/\/$/,'');
  const privateBase = home && home+'/.agrippa/inline-artifacts/';
  if (privateBase && hasPrefix(path,privateBase)) {
    const relative = path.slice(privateBase.length).match(/^[a-f0-9]{64}\/[a-f0-9]{64}\/(.+)$/);
    if (!relative) return null;
    artifact = true;
    path = relative[1];
  }
  if (root && hasPrefix(path,root+'/')) path=path.slice(root.length+1);
  if (path.startsWith('~/') && !active()?.workspacePath) path=path.slice(2);
  path=path.replace(/^\.\//,'');
  const match = path.match(/^(.*?)(?:(?:#L|:)(\d{1,7})(?::\d+)?)?$/);
  if (!match) return null;
  path=match[1];
  if (!path || /[:?#\u0000-\u001f<>"|]/.test(path) || path.split('/').some(p=>!p || p==='..' || p==='.')) return null;
  if (!explicit && !/(\.[a-z0-9]{1,12}|(?:^|\/)(?:Dockerfile|Makefile|README|LICENSE))$/i.test(path)) return null;
  return {path:artifact?'artifact:'+path:path,line:Number(match[2])||0};
}
function projectLink(raw,label = raw,explicit = false) {
  const ref = projectPath(raw,explicit);
  if (!ref) return '';
  const download = /^(?:download\b|下载)/i.test(label);
  return uiButton(icon('file')+esc(label),download?'downloadProjectFile':'openProjectFile',
    download?[ref.path]:[ref.path,ref.line],'file-link',tip(ref.path));
}
function plainProjectLinks(raw,stash) {
  if (!benchEligible(active())) return raw;
  return raw.replace(/(^|[^\p{L}\d_@./\\-])((?:[\p{L}\d_-]+\/)*[\p{L}\d_-][\p{L}\d_.-]{0,160}\.(?:html?|css|ts|tsx|js|jsx|py|rs|c|cpp|swift|go|java|md|txt|json|svg|png|jpe?g|gif|webp|bmp|pdf|csv|docx?|xlsx?|pptx?|zip|mp3|mp4|wav)(?:(?::|#L)\d{1,7})?)(?![\w/])/giu,
    (match,prefix,name)=>prefix+stash(projectLink(name) || esc(name)));
}
function safeFileImage(value) {
  return typeof value==='string' && /^data:image\/(?:png|jpeg|gif|bmp|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(value);
}
function conversationImage(url,label) {
  const ref = projectPath(url,true);
  if (!ref) return '';
  const name = label || projectName(ref.path);
  return uiButton(`<img hidden data-chat-image="${esc(ref.path)}" alt="${esc(name)}"><span>${esc(name)}</span>`,
    'openProjectFile',[ref.path,ref.line],'chat-file-image',tip(name));
}
const imageObserver = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver(entries=>entries.forEach(({target,isIntersecting})=>{
    if (isIntersecting) {
      imageObserver.unobserve(target);
      const image = target.querySelector('[data-chat-image]');
      if (image) hydrateConversationImage(image);
    }
  }),{rootMargin:'300px'}) : null;
function mountConversationImages() {
  imageObserver?.disconnect();
  document.querySelectorAll('.thread [data-chat-image]').forEach(node=>{
    if (!node.hasAttribute('src')) {
      if (imageObserver) imageObserver.observe(node.closest('.chat-file-image'));
      else hydrateConversationImage(node);
    }
  });
}
function hydrateConversationImage(node) {
  const item=bench(), path=node.dataset.chatImage;
  if (!item || !path) return;
  const images = item.inlineImages ||= new Map();
  if (!images.has(path)) {
    if (images.size >= 32) images.delete(images.keys().next().value);
    images.set(path,workspaceCall(item,'read',{path}).then(file=>
      file.path===path && file.kind==='image' && safeFileImage(file.data_url) ? file.data_url : null
    ).catch(()=>null));
  }
  images.get(path).then(src=>{
    if (!src) { images.delete(path); return; }
    if (isHere(item) && node.isConnected) { node.src=src; node.hidden=false; }
  });
}
async function downloadProjectFile(path,version) {
  const item=bench();
  if (!item || !path || item.downloading) return;
  item.downloading=true;
  try { await workspaceCall(item,'download',{path,...(version?{version}:{})}); }
  catch(error) {
    if (isHere(item)) showActionError({action:localText('Save file','保存文件'),message:projectError(error.message)});
  } finally { item.downloading=false; }
}
async function previewDocument(item,file) {
  if (!window.webkit?.messageHandlers?.workspace || file.kind!=='binary' || !file.version ||
      !/\.(?:pdf|docx?|xlsx?|pptx?|pages|numbers|key|odt|ods|odp|rtf|heic|tiff?)$/i.test(file.path)) return;
  try {
    const reply=await workspaceCall(item,'thumbnail',{path:file.path,...(file.version?{version:file.version}:{})});
    if (item.file===file && safeFileImage(reply.data_url)) {
      file.thumbnail=reply.data_url;
      render();
    }
  } catch { /* The save control remains available for this file. */ }
}
function benchControl(symbol,label,handler,args=[],disabled=false) {
  return uiButton(icon(symbol),handler,args,'secondary bench-icon',tip(label)+(disabled?' disabled':''));
}
function panelHint(text) { return `<p class="bench-hint">${esc(text)}</p>`; }
function panelLimit() { return panelHint(localText('Showing part of the results. Narrow your search.','结果较多，请缩小搜索范围。')); }

function directoryLoad(item) {
  if (item.tab!=='files') return;
  const query=item.query.trim();
  const params=query?{query}:{path:item.folder};
  return loadPanel(item,query?'search':'list',params,result=>{item.directory=result;});
}
function showDirectory(path='') {
  const item = bench();
  clearTimeout(item.searchTimer);
  item.file=null;
  item.selection=null;
  item.query='';
  item.folder=path;
  item.directory=null;
  discardDrafts('project-search:');
  directoryLoad(item);
}
function findProjectFile() {
  const item=bench();
  if (!item) return;
  item.file=null;
  item.directory=null;
  switchBench('files',true);
  const search=document.getElementById('project-search');
  search?.focus();
  search?.select?.();
}
function projectInput(field) {
  const item=bench();
  if (!item || view!=='chat') return;
  if (field.id==='prompt' && item.root && !composing && /(?:^|\s)@$/.test(field.value) && field.selectionEnd===field.value.length) {
    item.mention=field.value;
    findProjectFile();
  } else if (field.id==='project-search') {
    item.query=field.value;
    item.seq++;
    clearTimeout(item.searchTimer);
    item.searchTimer=setTimeout(()=>{
      if (isHere(item) && item.tab==='files' && !item.file) directoryLoad(item);
    },140);
  }
}
function directoryMarkup(item) {
  const folder = item.folder;
  const back = folder || item.query ? benchControl('back',localText('Parent folder','上级目录'),'showDirectory',
    [item.query?folder:folder.split('/').slice(0,-1).join('/')]) : icon('folder');
  const actions = benchControl('refresh',localText('Refresh','刷新'),'switchBench',['files',true]);
  const folderLine = `<div class="pane-toolbar">${back}<strong title="${esc(item.root)}">${esc(folder || (item.root ? projectName(item.root) : localText('Home folder','个人文件夹')))}</strong>
    ${chooseProjectButton(item,localText('Open folder','另开项目'))}${actions}</div>`;
  const search = `<label class="project-search">${icon('search')}<input type="search" id="project-search"
    data-draft="project-search:${esc(item.id)}" aria-label="${localText('Find a file','搜索文件')}" placeholder="${localText('Find a file','搜索文件')}" maxlength="256" value="${esc(item.query)}">
    <kbd>${window.agrippaDesktop?'Ctrl':'⌘'} P</kbd></label>`;
  const files = item.directory;
  const entries = list(files?.entries).map(entry=>{
    const dir = entry.kind==='directory';
    const label = `${icon(dir?'folder':'file')}<span>${esc(item.query?entry.path:entry.name)}</span>${dir ? icon('next') : `<small>${fileSize(entry.size)}</small>`}`;
    return uiButton(label,dir?'showDirectory':'openProjectFile',[entry.path],'project-row',tip(entry.path));
  }).join('');
  const recent = !item.query && !folder && item.pref.recent.length ? `<div class="recent-list"><span>${localText('Recent','最近打开')}</span>
    ${item.pref.recent.map(file=>uiButton(esc(projectName(file)),'openProjectFile',[file],'secondary',tip(file))).join('')}</div>` : '';
  const hint = files && !entries && !item.loading ? panelHint(item.query ? localText('No matching files.','没有匹配的文件。') :
    localText('No files to show. Private and ignored files stay hidden.','没有可显示的文件。私密文件和已忽略的文件会隐藏。')) : '';
  return `${folderLine}${search}${recent}<div class="file-entries pane-scroll" data-scroll-key="files:${esc(item.id)}:${esc(folder)}:${esc(item.query)}">${entries}${hint}${files?.truncated?panelLimit():''}</div>
    <footer class="pane-footer">${item.root ? uiButton(icon('branch')+localText('New worktree','新建独立工作区'),'prepareWorktree',[],'secondary') : ''}<span>${localText('Read only','只读浏览')}</span></footer>`;
}
function fileLines(file) {
  const lines = String(file.text || '').split('\n');
  if (lines.at(-1)==='') lines.pop();
  return lines;
}
function lineRange(a,b=a) { return {anchor:a,start:Math.min(a,b),end:Math.max(a,b)}; }
function openProjectFile(path,line=0,start=0,version=null) {
  const item=bench();
  if (!item) return;
  if (task()) send('task.closePane');
  clearTimeout(item.searchTimer);
  item.tab=item.pref.tab='files';
  item.open=item.pref.visible=true;
  const start_line=start || Math.max(1,line-12);
  item.file=null;
  item.selection=null;
  item.directory=null;
  item.message='';
  const params={path,start_line,...(version?{version}:{})};
  return loadPanel(item,'read',params,file=>{
    if (file.path!==path) throw new Error('changed');
    item.file=file;
    void previewDocument(item,file);
    const count = fileLines(file).length;
    if (line && line>=file.start_line && line<file.start_line + count) {
      item.selection=lineRange(line);
      item.scrollLine=line;
    } else if (line && file.kind==='text') item.message=localText('That line is no longer here.','该行已不存在。');
    item.pref.recent=[path,...item.pref.recent.filter(old=>old!==path)].slice(0,4);
  });
}
function selectFileLine(n,extend=false) {
  const item=bench();
  if (!item?.file || item.file.kind!=='text') return;
  item.selection=extend && item.selection ? lineRange(item.selection.anchor,n) : item.selection?.end===n && item.selection.start===n ? null : lineRange(n);
  render();
}
function rangeLabel(range) { return range ? ':'+range.start+(range.end!==range.start?'-'+range.end:'') : ''; }
function insertFileReference(item,text) {
  const field=document.getElementById('prompt');
  if (!isHere(item) || !field) return;
  if (item.mention && item.mention===field.value && field.value.endsWith('@')) {
    field.value += text.replace(/^@/,'');
    field.focus(); fitPrompt(field); field.setSelectionRange(field.value.length,field.value.length);
  } else appendToComposer(text,item.id);
  item.mention=null;
  if (innerWidth<=980) closeBench();
}
async function quoteFile(pathOnly=false) {
  const item = bench(), file = item?.file;
  if (!file || item.loading) return;
  const range = pathOnly ? null : item.selection;
  const lines = range && fileLines(file).slice(range.start-file.start_line,range.end-file.start_line+1);
  const quote = lines?.join('\n');
  if (quote?.length>12000) {
    item.error = localText('Select fewer lines to include in the message.','引用过长，请减少选择的行数。');
    render();return;
  }
  await loadPanel(item,'read',{path:file.path,version:file.version,start_line:range?.start || 1,limit:1},result=>{
    if (result.version!==file.version || result.path!==file.path) throw new Error('changed');
    insertFileReference(item,`@${file.path}${rangeLabel(range)}${quote?'\n'+quote.split('\n').map(v=>'> '+v).join('\n'):''}`);
  });
}
function fileActions(item) {
  const file = item.file;
  const page = file.start_line || 1;
  const before = page > 1 ? benchControl('back',localText('Previous lines','上一段'),'openProjectFile',[file.path,0,Math.max(1,page-300),file.version]) : '';
  const next = file.next_line ? benchControl('next',localText('Next lines','下一段'),'openProjectFile',[file.path,0,file.next_line,file.version]) : '';
  const pageLabel = file.kind==='text' ? `<span>${page}–${page+Math.max(0,fileLines(file).length-1)}</span>` : '';
  const quote = uiButton(icon('quote')+localText('Quote','引用')+rangeLabel(item.selection),'quoteFile',[],'primary',item.loading?'disabled':'');
  return `<footer class="pane-footer">${before}${pageLabel}${next}
    ${item.root && file.version && !file.path.startsWith('artifact:') ? uiButton(localText('Add path','加入路径'),'addFilePath',[],'secondary') + (item.selection ? quote : '') : ''}
    ${uiButton(localText('Save as…','另存为…'),'downloadProjectFile',[file.path,file.version],'secondary')}</footer>`;
}
function showExternalFile(method) {
  const item=bench(), file=item?.file;
  if (file && ['edit','reveal'].includes(method)) loadPanel(item,method,{path:file.path,version:file.version,limit:1},()=>{});
}
function fileMarkup(item) {
  const file=item.file;
  const artifact = file.path.startsWith('artifact:');
  const displayPath = artifact ? file.path.slice('artifact:'.length) : file.path;
  const top = `<div class="pane-toolbar">${benchControl('back',localText('Back to files','返回文件'),'showDirectory',[item.folder])}
    <strong title="${esc(displayPath)}">${esc(displayPath)}</strong>
    ${benchControl('refresh',localText('Reload file','重新读取文件'),'openProjectFile',[file.path,0,file.start_line||1])}
    ${item.root && !artifact ? benchControl('folder',localText('Show in folder','在文件夹中显示'),'showExternalFile',['reveal']) : ''}
    ${item.root && !artifact && file.kind==='text'?benchControl('edit',localText('Open in editor','在编辑器中打开'),'showExternalFile',['edit']):''}</div>`;
  let body='';
  if (file.kind==='text') {
    body=fileLines(file).map((value,i)=>{
      const n=file.start_line+i;
      const on=item.selection && n>=item.selection.start && n<=item.selection.end;
      return uiButton(`<span class="line-number">${n}</span><code>${esc(value) || ' '}</code>`,'selectFileLine',[n],'file-line',
        `data-line="${n}" aria-pressed="${!!on}"`);
    }).join('') || panelHint(localText('Empty file','空文件'));
  } else if (file.kind==='document') {
    body=`<pre class="project-document">${esc(file.text)}</pre>${file.truncated?panelLimit():''}`;
  } else if (safeFileImage(file.thumbnail || file.data_url)) {
    body=`<img class="project-image" src="${esc(file.thumbnail || file.data_url)}" alt="${esc(file.path)}">`;
  } else body=panelHint(localText('Save this file to open it in another app.','保存文件后可在其他应用中打开。'));
  const hint = item.message || (file.kind==='text' ? localText('Select a line · Shift-click to select a range','点选行号 · 按住 Shift 连选') : fileSize(file.size));
  return `${top}${panelHint(hint)}<div class="file-view pane-scroll" data-scroll-key="code:${esc(item.id)}:${esc(file.path)}:${file.start_line||1}">${body}</div>${fileActions(item)}`;
}
benchTabs.set('files',{
  independent:true,
  name:()=>localText('Files','文件'),icon:'folder',
  ready:item=>!!item.file || !!item.directory,
  activate(item,force) {
    if (item.loading) return;
    if (item.file) {
      if (force) openProjectFile(item.file.path,0,item.file.start_line);
    } else if (force || !item.directory) directoryLoad(item);
  },
  afterTurn(item) { if (!item.file && !item.loading) directoryLoad(item); },
  markup:item=>item.file ? fileMarkup(item) : directoryMarkup(item),
  mount(item) {
    if (!item?.scrollLine) return;
    document.querySelector('.file-view [data-line="'+item.scrollLine+'"]')?.scrollIntoView?.({block:'center'});
    item.scrollLine=null;
  },
  dispose:item=>clearTimeout(item.searchTimer),
});

function changeStatus(change) {
  return {added:localText('Added','新增'),deleted:localText('Deleted','删除'),
    modified:localText('Modified','修改'),renamed:localText('Renamed','重命名')}[change.status] || '';
}
function changeReason(reason) {
  return {changed:localText('Edited since this turn','这之后有其他修改'),readonly:localText('Read only','只读'),
    gap:localText('Missing history','记录不完整'),expired:localText('Expired','记录已过期')}[reason] || localText('No safe backup','无可用备份');
}
function changeEntry(file,handler='openChange') {
  const label=`<span class="file-status ${esc(file.status)}">${changeStatus(file)}</span>
    <span>${file.old_path?esc(file.old_path)+' → ':''}${esc(file.path)}</span>${icon('next')}`;
  const tags=[file.overlap && localText('Both changed · review','两边有改动，需核对'),
    file.uncommitted && localText('Uncommitted','未提交')].filter(Boolean).join(' · ');
  const entry=uiButton(label,handler,[file.path],'project-row',tip(file.path));
  return tags ? `<div class="compare-row">${entry}<small>${esc(tags)}</small></div>` : entry;
}
function changesParams(item,path) {
  const params={scope:item.scope};
  if (item.scope==='turn' && item.operation) params.operation_id=item.operation;
  if (path) params.path=path;
  return params;
}
function changeScope(scope,operation) {
  const item=bench();
  if (!item) return;
  item.scope=scope;
  item.operation=operation;
  item.changePath=null;
  item.diffIndex=null;
  item.changes=null;
  loadChanges(item);
}
function loadChanges(item) {
  const path=item.changePath;
  return loadPanel(item,'changes',changesParams(item,path),reply=>{
    item.changes=reply;
    item.diffIndex=null;
  });
}
function openChange(path) {
  const item=bench();
  item.changePath=path;
  item.changes=null;
  loadChanges(item);
}
function turnChanges(operation) {
  const item=bench();
  if (!item?.root) return;
  item.scope='turn';
  item.operation=operation;
  item.changePath=null;
  item.changes=null;
  switchBench('changes',true);
}
function diffRows(diff) {
  let old=0,next=0;
  return String(diff || '').replace(/\n$/,'').split('\n').map(line=>{
    const hunk=line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    if (hunk) { old=Number(hunk[1]); next=Number(hunk[2]); }
    if (hunk || (!old && !next) || line.startsWith('\\')) return {value:line,type:'header'};
    const plus=line.startsWith('+'),minus=line.startsWith('-');
    return {type:plus?'plus':minus?'minus':'same',before:plus?'':old++,after:minus?'':next++,value:line};
  });
}
function diffMarkup(diff,interactive=false,selected=null) {
  if (!diff) return panelHint(localText('No text diff for this file.','该文件没有可展示的文字差异。'));
  return diffRows(diff).map((row,i)=>{
    if (row.type==='header') return `<div class="diff-header">${esc(row.value)}</div>`;
    const content=`<span class="line-number">${row.before}</span><span class="line-number">${row.after}</span><code>${esc(row.value)}</code>`;
    return interactive ? uiButton(content,'selectChangeLine',[i],'diff-line '+row.type,`aria-pressed="${selected===i}"`)
      : `<div class="diff-line ${row.type}">${content}</div>`;
  }).join('');
}
function selectChangeLine(index) {
  const item=bench();
  item.diffIndex=index;
  render();
  document.getElementById('diff-note')?.focus({preventScroll:true});
}
function addChangeNote() {
  const item=bench(), changes=item.changes;
  const path=item.changePath, row=diffRows(changes.diff)[item.diffIndex];
  const field=document.getElementById('diff-note'), value=field?.value;
  if (!row || !field || item.loading) return;
  const version=changes.files.find(file=>file.path===path)?.version;
  const params=changesParams(item,path);
  if (changes.operation_id) params.operation_id=changes.operation_id;
  loadPanel(item,'changes',params,result=>{
    if (result.diff!==changes.diff || result.files.find(file=>file.path===path)?.version!==version)
      throw new Error('changed');
    const line = row.after || row.before;
    const before = row.after ? '' : localText(' (previous)','（修改前）');
    const quote = `@${path}:${line}${before}\n> ${row.value.slice(1)}`;
    insertFileReference(item,quote+(value.trim()?'\n'+value.trim():''));
    if (field.value===value) field.value='';
  });
}
function partialChanges(info) {
  if (info?.truncated) return panelHint(localText('Only part of this change is shown.','只显示了部分改动。'));
  if (!info?.partial) return '';
  return panelHint(info.scope==='project' && !info.git ?
    localText('No Git history. Only recorded edits are listed.','这里没有 Git 记录，只列出了有依据的改动。') :
    localText('Some changes, including shell commands, may be missing.','记录可能不完整，例如终端命令造成的改动。'));
}
function comparisonHeader(changes) {
  if (!changes?.source_branch || changes.scope!=='compare') return '';
  const title=changes.branch+' → '+changes.source_branch;
  const base=localText('Common commit','共同提交')+' '+changes.base_commit.slice(0,9);
  const warning=changes.source_dirty ? localText('Uncommitted changes in original.','原目录有未提交的改动。') : '';
  return `<div class="compare-info">
    <strong>${esc(title)}</strong><span>${esc(base)}</span>
    <p>${esc(warning)}${localText('Includes local edits. Preview only.','包括本地改动，仅供对照。')}</p>
    <details data-detail-key="compare:${esc(changes.root)}"><summary>${localText('Folders','查看两个目录')}</summary>
      <code>${esc(changes.root)}</code><code>${esc(changes.source_path)}</code></details>
    </div>`;
}
function changesMarkup(item) {
  const changes=item.changes;
  const path=item.changePath;
  const scope=(key,name)=>uiButton(name,'changeScope',[key],'secondary',`aria-pressed="${item.scope===key}"`);
  const reload=benchControl('refresh',localText('Refresh','刷新'),'switchBench',['changes',true]);
  if (path) {
    const file=changes?.files?.find(row=>row.path===path);
    const jump=file && file.status!=='deleted' ? benchControl('file',localText('Open file','打开文件'),'openProjectFile',[path]) : '';
    const note=(item.diffIndex!=null && file) ? `<div class="diff-note"><textarea id="diff-note" data-draft="note:${esc(item.id)}:${esc(path)}" rows="2" aria-label="${localText('Comment','写意见')}"
      placeholder="${localText('What should change here?','这里想怎么改？')}"></textarea>
      ${uiButton(localText('Add to draft','加入草稿'),'addChangeNote',[],'primary',item.loading?'disabled':'')}</div>` : '';
    return `<div class="pane-toolbar">${benchControl('back',localText('Show all changes','所有改动'),'openChange',[null])}
      <strong title="${esc(path)}">${esc(path)}</strong>${jump}${reload}</div>
      ${partialChanges(changes)}${file?.reason ? panelHint(changeReason(file.reason)):''}
      <div class="diff-view pane-scroll" data-scroll-key="diff:${esc(item.id)}:${esc(path)}">${changes?diffMarkup(changes.diff,true,item.diffIndex):''}</div>
      ${note || panelHint(localText('Select a line to add a comment.','选中一行，就能写意见。'))}`;
  }
  const files=list(changes?.files);
  const compare=changes?.source_branch || item.scope==='compare' ? scope('compare',localText('Merge preview','合并预览')):'';
  const current=item.operation ? localText('Selected turn','所选轮次') : localText('This turn','本轮');
  return `<div class="pane-toolbar">
    <div class="bench-switch">${scope('turn',localText('This turn','本轮'))}${scope('project',localText('Whole project','整个项目'))}${compare}</div>
    <strong title="${esc(item.root)}">${esc(changes?.branch || projectName(item.root))}</strong>${reload}</div>
    <div class="pane-scroll" data-scroll-key="changes:${esc(item.id)}:${item.scope}">
      ${comparisonHeader(changes)}
      ${changes ? panelHint((item.scope==='turn'?current:localText('Files','文件合计'))+' · '+files.length+localText(' files',' 个文件')):''}
      ${files.map(file=>changeEntry(file)).join('')}
      ${changes && !files.length ? panelHint(localText('No recorded changes here.','这里还没有记录到改动。')):''}
      ${partialChanges(changes)}</div>
    <footer class="pane-footer">${uiButton(icon('history')+localText('Recovery history','恢复记录'),'showRecoveryHistory',[],'secondary')}
      ${state.capabilities?.memory ? uiButton(localText('Experience','处理经验'),'showExperience') : ''}
      ${uiButton(icon('branch')+localText('New worktree','独立工作区'),'prepareWorktree',[],'secondary')}</footer>`;
}
function outputSource(id,operation) {
  const row=state.sessions.find(session=>session.id===id && !session.archived);
  if (!row) return;
  const index=row.messages.findIndex(message=>message.role==='user' && message.operationID===operation);
  if (innerWidth<=980) closeBench();
  if (index>=0) locateMessage(id,false,row.messages[index].id,index);
  else send('session.select',{id});
}
function locateOutput(operation_id,path) {
  const item=bench();
  if (!benchShown(item) || item.tab!=='outputs') return;
  item.copies=null;
  return loadPanel(item,'locate',{operation_id,path},result=>{item.copies={operation_id,path,...result};});
}
function resultCopies(item,file) {
  const copies=item.copies;
  if (!copies || file.operation_id!==copies.operation_id || file.path!==copies.path) return '';
  const matches=list(copies.files);
  const hint=matches.length ? localText('Identical content · open a copy to check','内容相同，选择一份查看')
    : localText('No identical copy found.','没找到内容相同的副本。');
  const note= copies.truncated ? localText('Only part of this project was checked.','只检查了部分文件。') : '';
  const rows=matches.map(copy=>uiButton(icon('file')+`<span>${esc(copy.path)}</span>`,'openProjectFile',
    [copy.path,0,1,copy.version],'project-row',tip(copy.path))).join('');
  return `<div class="result-copies">${panelHint(hint+note)}${rows}${!rows || copies.truncated ?
    uiButton(localText('Search by name','按名称查找'),'findProjectFile',[],'secondary'):''}</div>`;
}
function outputMarkup(item) {
  const files=list(item.outputs?.files);
  const heading=`<div class="pane-toolbar">${icon('outputs')}<strong>${localText('Project results','项目成果')}</strong>
    ${benchControl('refresh',localText('Refresh','刷新'),'switchBench',['outputs',true])}</div>`;
  const entries=files.map(file=>{
    const source=state.sessions.find(s=>s.id===file.conversation_id);
    const time=new Date(file.updated_at).toLocaleString(useChinese()?'zh-CN':'en',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
    const note=file.available ? time : localText('File moved or changed','文件已移动或变更');
    const origin=source ? conversationTitle(source)+' · ' : '';
    const text=`${icon('file')}<span>${esc(file.path)}<small>${esc(origin+note)}</small></span>`;
    const locate=file.available ? '' : uiButton(localText('Find copy','重新定位'),'locateOutput',[file.operation_id,file.path],
      'secondary',item.loading?'disabled':tip(localText('Find identical files in this project','在项目里查找内容相同的文件')));
    const link=source && !source.archived ? uiButton(localText('Source','来源'),'outputSource',[source.id,file.operation_id],
      'secondary',tip(localText('Go to source','回到来源对话')+' · '+origin+note)) : '';
    return `<div class="output-row">${uiButton(text,'openProjectFile',[file.path,0,1,file.version],'project-row',file.available?tip(file.path):'disabled')}
      ${locate}${link}</div>${resultCopies(item,file)}`;
  }).join('');
  return heading + `<div class="pane-scroll" data-scroll-key="outputs:${esc(item.id)}">
    ${entries || (item.outputs?panelHint(localText('Recorded project files will appear here.','模型生成或修改的文件会出现在这里。')):'')}
    ${partialChanges(item.outputs)}</div>`;
}
function loadOutputs(item) {
  item.copies=null;
  return loadPanel(item,'outputs',{},result=>{item.outputs=result;});
}
benchTabs.set('changes',{
  name:()=>localText('Changes','改动'),icon:'changes',markup:changesMarkup,
  ready:item=>!item.root || !!item.changes,activate:loadChanges,
  afterTurn:item=>{ if (!item.changePath) loadChanges(item); },
});
benchTabs.set('outputs',{
  name:()=>localText('Results','成果'),icon:'outputs',markup:outputMarkup,
  ready:item=>!item.root || !!item.outputs,activate:loadOutputs,afterTurn:loadOutputs,
});
const projectHandlers = {downloadProjectFile,addFilePath:()=>quoteFile(true),showDirectory,openProjectFile,selectFileLine,quoteFile,showExternalFile,
  changeScope,openChange,selectChangeLine,addChangeNote,turnChanges,findProjectFile,outputSource,locateOutput};
