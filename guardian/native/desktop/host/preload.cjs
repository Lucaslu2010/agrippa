'use strict';

const {contextBridge,ipcRenderer,webUtils} = require('electron');

const fileLimit = 8;
const imageLimit = 32 * 1024 * 1024;
const composers = ['prompt','taskprompt','revision-prompt'];
const dropPanels = '.chat, .side, .revision-dialog';
const dropFields = composers.map(id=>`textarea#${id}:not(:disabled)`).join(', ');

function fileInput(data, isPaste) {
  const candidateLimit = fileLimit + Number(isPaste);
  const files = data.files || [];
  const itemFiles = [];
  if (files.length > candidateLimit) return {error:'tooMany'};
  for (const item of data.items || []) {
    if (item.kind !== 'file') continue;
    if (itemFiles.length === candidateLimit) return {error:'tooMany'};
    itemFiles.push(item.getAsFile());
  }

  const inspect = list => {
    const paths = [], pathless = [];
    for (const file of list) {
      const path = file && webUtils.getPathForFile(file);
      if (path) paths.push(path);
      else pathless.push(file);
    }
    return {paths,pathless};
  };
  const listed = inspect(files), items = inspect(itemFiles);
  const paths = listed.paths.slice(), mirrored = listed.paths.slice();
  for (const path of items.paths) {
    const index = mirrored.indexOf(path);
    if (index === -1) paths.push(path);
    else mirrored.splice(index,1);
  }
  const pathless = [...listed.pathless,...items.pathless];
  if (paths.length > fileLimit) return {error:'tooMany'};
  if (paths.length && !pathless.length) return {paths};

  if (isPaste) {
    const copied = data.getData('x-special/gnome-copied-files');
    const uris = data.getData('text/uri-list');
    if (copied || /(?:^|\n)[ \t]*file:/i.test(uris)) return {uris:copied || uris,paths};
    if (!paths.length && pathless.length && listed.pathless.length <= 1 && items.pathless.length <= 1 &&
        pathless.every(file=>file?.type === 'image/png')) return {image:pathless[0]};
  }
  if (pathless.length || Array.from(data.types || []).some(type=>type === 'Files' ||
      (isPaste && (type === 'x-special/gnome-copied-files' || type.startsWith('image/'))))) {
    return {error:'unavailable'};
  }
  return null;
}

if (process.isMainFrame) {
  let listening = false;
  let pending;
  function remember(gesture) {
    pending = gesture;
    setTimeout(()=>{ if (pending === gesture) pending = null; },0);
  }
  function consume(kind) {
    const gesture = pending;
    pending = null;
    return gesture?.kind === kind ? gesture : null;
  }
  async function preview(input) {
    if (!input) return [];
    if (input.error) return input;
    const {image} = input;
    if (!image) return ipcRenderer.invoke('desktop:paste',input);
    if (!(image.size <= imageLimit)) return {error:'unavailable'};
    return ipcRenderer.invoke('desktop:paste',{png:new Uint8Array(await image.arrayBuffer())});
  }
  window.addEventListener('paste', event => {
    if (!event.isTrusted || !composers.includes(event.target?.id) || event.target.disabled || !event.clipboardData) return;
    const data = event.clipboardData;
    const text = data.getData('text/plain');
    remember({kind:'paste',text,input:fileInput(data,true) || (text ? {text} : null)});
  },true);
  window.addEventListener('drop', event => {
    if (!event.isTrusted || !event.dataTransfer || !event.target?.closest?.(dropPanels)?.querySelector(dropFields)) return;
    remember({kind:'drop',input:fileInput(event.dataTransfer,false)});
  },true);
  contextBridge.exposeInMainWorld('agrippaDesktop',{
    browser:input=>ipcRenderer.invoke('desktop:browser',input),
    terminal:input=>ipcRenderer.invoke('desktop:terminal',input),
    workspace:input=>ipcRenderer.invoke('desktop:workspace',input),
    async pastedFiles(text) {
      const gesture = consume('paste');
      return gesture && text === gesture.text ? preview(gesture.input) : [];
    },
    async droppedFiles() {
      return preview(consume('drop')?.input);
    },
    postMessage({action,payload}) {
      ipcRenderer.send('desktop:action',{action,payload});
    },
    subscribe(receive,report,acknowledge) {
      if (listening) return;
      listening = true;
      ipcRenderer.on('desktop:view',(_event,state,connection)=>receive(state,connection));
      ipcRenderer.on('desktop:error',(_event,error)=>report(error));
      ipcRenderer.on('desktop:ack',(_event,action)=>acknowledge(action));
      ipcRenderer.send('desktop:ready');
    },
  });
}
