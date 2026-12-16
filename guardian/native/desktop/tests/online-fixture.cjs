'use strict';

const {EventEmitter} = require('node:events');
const {Desktop} = require('../host/desktop.cjs');
const {complete} = require('../host/conversations.cjs');
const {session} = require('../host/storage.cjs');
const {until} = require('./local-model.cjs');

class TextFixture extends EventEmitter {
  async start() {}
  async call(method,{messages}) {
    if (method !== 'agrippa.conversation.chat') throw Error('Expected a text-only conversation');
    return {text:'Agrippa received · ' + messages.at(-1).content};
  }
  stop() {}
}

async function startDesktop({root,origin,binary,username,password}) {
  if (!['localhost','127.0.0.1','[::1]'].includes(new URL(origin).hostname))
    throw new Error('Local fixture requires a loopback server');
  const host = {publish(){},error(e){console.error('Test desktop: '+e.action);}};
  const desktop = new Desktop({root,paths:{device:binary},host,storage:{isAsyncEncryptionAvailable:async()=>false},
    locale:'en',server:origin,makeRuntime:()=>new TextFixture(),request:async()=>({data:[{id:'fixture'}]})});
  try {
    await desktop.open();
    await desktop.action('provider.create',{title:'Local',adapter:'openai_compatible',endpoint:origin+'/v1'});
    await desktop.action('model.select',{single:true,model:desktop.data.providers[0].id+'/fixture'});
    await desktop.action('connection.setMode',{mode:'connected'});
    await desktop.action('agrippa.login',{username,password});
    await until(()=>desktop.ui.agrippa.status==='online','desktop online');
    const work = session('周五的产品演示');
    work.messages = [complete('user','周五只有 15 分钟，演示怎么安排？'),
      complete('assistant','先让大家看到成品。\n\n00–02   从用户的问题讲起\n02–10   演示一次完整操作\n10–15   提问和下一步'),
      complete('tool','NOT_FOR_COMPANION')];
    const long = {...session('历史记录'),textOnly:true};
    long.messages = [complete('user','第一条消息'),complete('assistant','long 🔬 example '.repeat(3200))];
    Object.assign(desktop.history,{sessions:[work,long],selectedSessionID:work.id,openSessionIDs:[work.id]});
    desktop.commit();
    await until(()=>desktop.ui.companionActive,'chat available in the device directory');
    return {desktop};
  } catch(e) { await desktop.close(); throw e; }
}
module.exports = {startDesktop};
