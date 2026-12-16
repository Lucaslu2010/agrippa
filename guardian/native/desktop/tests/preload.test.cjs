'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {mkdtemp,rm,writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {basename,join} = require('node:path');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const {runInNewContext} = require('node:vm');
const {PastedFiles} = require('../host/pasted-files.cjs');

const source = readFileSync(require.resolve('../host/preload.cjs'),'utf8');
const bitmap = {type:'image/png',size:4,arrayBuffer:async()=>Uint8Array.of(1,2,3,4).buffer};
const fileItem = file => ({kind:'file',getAsFile:()=>file});

function preload(read = async () => []) {
  let desktop;
  const listeners = new Map(), timers = [], calls = [];
  const electron = {
    contextBridge:{exposeInMainWorld:(name,api)=>{ assert.equal(name,'agrippaDesktop'); desktop = api; }},
    ipcRenderer:{invoke:(channel,input)=>{ calls.push([channel,structuredClone(input)]); return read(input); }},
    webUtils:{getPathForFile:file=>file.path || ''},
  };
  runInNewContext(source,{
    require:name=>{ assert.equal(name,'electron'); return electron; },
    process:{isMainFrame:true},setTimeout:callback=>timers.push(callback),
    window:{addEventListener:(type,listener,capture)=>{ assert.equal(capture,true); listeners.set(type,listener); }},
  },{filename:'preload.cjs'});
  const paste = (data,options = {}) => listeners.get('paste')({
    isTrusted:true,target:{id:'prompt',tagName:'TEXTAREA'},clipboardData:data,...options,
  });
  const drop = (data,options = {}) => listeners.get('drop')?.({
    isTrusted:true,target:{closest:()=>({querySelector:()=>({id:'prompt',tagName:'TEXTAREA'})})},
    dataTransfer:data,...options,
  });
  return {desktop,calls,paste,drop,expire:()=>timers.splice(0).forEach(callback=>callback())};
}

function transfer({files = [],items = [],formats = {},types = Object.keys(formats)} = {}) {
  return {files,items,types,getData:format=>formats[format] || ''};
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'agrippa-gestures-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const files = ['测 试 #1.txt','notes.txt'].map(name=>join(root,name));
  await Promise.all(files.map((path,index)=>writeFile(path,'x'.repeat(index + 1))));
  const previews = new PastedFiles({createFromBuffer:()=>({isEmpty:()=>true})});
  return {root,files,previews,bridge:preload(input=>previews.read(input))};
}

function rows(value) {
  return Array.from(value,({path,name,size})=>({path,name,size}));
}

function expected(files) {
  return files.map((path,index)=>({path,name:basename(path),size:index + 1}));
}

test('trusted paste previews files exposed only as items and recovers mixed data from native URIs',async t => {
  const {files,bridge} = await fixture(t);
  const [first,second] = files.map(path=>({path}));
  bridge.paste(transfer({items:[fileItem(first),fileItem(second)]}));
  assert.deepEqual(rows(await bridge.desktop.pastedFiles('')),expected(files));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),[]);

  bridge.paste(transfer({files:[first,bitmap],items:[fileItem(first),fileItem(second),fileItem(bitmap)],
    formats:{'text/plain':'file manager label'}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('file manager label')),{error:'unavailable'});

  bridge.paste(transfer({files:[first,bitmap],items:[fileItem(first),fileItem(second),fileItem(bitmap)],
    formats:{'text/uri-list':files.map(path=>pathToFileURL(path).href).join('\n')}}));
  assert.deepEqual(rows(await bridge.desktop.pastedFiles('')),expected(files));
  bridge.paste(transfer({files:[first,bitmap],formats:{'text/uri-list':pathToFileURL(files[1]).href}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),{error:'unavailable'});
  bridge.paste(transfer({files:[first,second,bitmap],formats:{'text/uri-list':pathToFileURL(files[0]).href}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),{error:'unavailable'});
});

test('typed clipboard URI lists preview files with no DOM files or plain text',async t => {
  const {files,bridge} = await fixture(t);
  const uris = files.map(path=>pathToFileURL(path).href).join('\r\n');
  for (const [type,nativeText] of [['text/uri-list','# file manager\r\n' + uris + '\r\n'],
    ['x-special/gnome-copied-files','copy\n' + uris]]) {
    bridge.paste(transfer({formats:{[type]:nativeText}}));
    assert.deepEqual(rows(await bridge.desktop.pastedFiles('')),expected(files));
  }
  bridge.paste(transfer({formats:{'text/plain':'copy\n' + uris}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('copy\n' + uris)),[]);
  bridge.paste(transfer({formats:{'text/plain':'example','text/uri-list':'https://example.test'}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('example')),[]);
});

test('trusted drop previews a whole batch once without reading transfer strings',async t => {
  const {files,bridge} = await fixture(t);
  const data = transfer({items:files.map(path=>fileItem({path}))});
  data.getData = () => { throw Error('Drop must not read transfer strings'); };
  bridge.drop(data);
  assert.deepEqual(rows(await bridge.desktop.droppedFiles()),expected(files));
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),[]);

  bridge.paste(transfer({files:[{path:files[0]}]}));
  bridge.drop(transfer({formats:{'text/plain':files[0],'text/uri-list':pathToFileURL(files[0]).href}}));
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),[]);
  assert.equal(bridge.calls.length,1);
});

test('file gestures require a trusted event, a composer, and a fresh one-use capture',async t => {
  const {files,bridge} = await fixture(t);
  const data = transfer({files:[{path:files[0]}]});
  bridge.paste(data,{isTrusted:false});
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),[]);
  bridge.paste(data);
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles(files[1])),[]);
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),[]);
  bridge.paste(data);
  bridge.expire();
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),[]);
  bridge.drop(data,{isTrusted:false});
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),[]);
  bridge.drop(data,{target:{closest:()=>null}});
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),[]);
  bridge.drop(data,{target:{closest:()=>({querySelector:()=>null})}});
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),[]);
  bridge.drop(data);
  bridge.expire();
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),[]);
  assert.equal(bridge.calls.length,0);
});

test('file gestures report folders, unavailable files, and oversized batches without partial success',async t => {
  const {root,files,bridge} = await fixture(t);
  bridge.paste(transfer({files:[{path:files[0]},{path:root}],formats:{'text/plain':'file manager label'}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('file manager label')),{error:'folder'});
  bridge.drop(transfer({files:[{path:files[0]},{path:join(root,'missing')}]}));
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),{error:'unavailable'});
  bridge.drop(transfer({files:[{path:files[0]},bitmap]}));
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),{error:'unavailable'});
  const many = Array.from({length:9},(_,index)=>({path:join(root,`file${index}`)}));
  bridge.drop(transfer({files:many}));
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),{error:'tooMany'});
  bridge.paste(transfer({files:[{path:files[0]}],items:Array(9).fill(fileItem({path:files[0]}))}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),{error:'tooMany'});
  bridge.drop(transfer({files:Array(8).fill({path:files[0]})}));
  assert.equal((await bridge.desktop.droppedFiles()).length,8);
  bridge.paste(transfer({formats:{'text/uri-list':many.map(({path})=>pathToFileURL(path).href).join('\n')}}));
  assert.deepEqual(structuredClone(await bridge.desktop.pastedFiles('')),{error:'tooMany'});
});

test('a clipboard PNG can still supply pixels but a dropped bitmap cannot',async () => {
  const bridge = preload();
  bridge.paste(transfer({files:[bitmap]}));
  await bridge.desktop.pastedFiles('');
  assert.deepEqual(bridge.calls,[['desktop:paste',{png:Uint8Array.of(1,2,3,4)}]]);
  bridge.drop(transfer({files:[bitmap]}));
  assert.deepEqual(structuredClone(await bridge.desktop.droppedFiles()),{error:'unavailable'});
  assert.equal(bridge.calls.length,1);
});
