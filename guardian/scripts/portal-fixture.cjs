'use strict';
// Local by default. Only the explicit live QA script supplies a temporary website account.
const {spawn} = require('node:child_process');
const {mkdtempSync, mkdirSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createInterface} = require('node:readline');
const {createServer} = require('node:net');
const {once} = require('node:events');

async function until(test, name) {
  for (let i = 0; i < 300; ++i) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Timeout: ' + name);
}

async function fixture(deployed = false, binary = 'target/debug/agrippa-device') {
  const portProbe = createServer();
  portProbe.listen(0,'127.0.0.1');
  await once(portProbe,'listening');
  const host = '127.0.0.1:' + portProbe.address().port;
  const origin = deployed ? 'https://agrippa.wh1spered.com' : 'http://' + host;
  portProbe.close();
  await once(portProbe,'close');
  const root = mkdtempSync(join(tmpdir(),'agrippa-portal-'));
  const children = [];
  function start(bin,args=[],env={}) {
    const child = spawn(bin,args,{env:{HOME:root,PATH:'/usr/bin:/bin', ...env},stdio:['pipe','pipe','pipe']});
    child.on('error', err => console.error(err.code,bin));
    children.push(child);
    return child;
  }
  if (!deployed) {
    const central = start('target/debug/agrippa-central',[],{
      AGRIPPA_PUBLIC_ORIGIN:origin,AGRIPPA_BIND:host,
      AGRIPPA_DATABASE:join(root,'state.sqlite3'),AGRIPPA_STUN_URLS:''
    });
    await once(central.stderr,'data');
    const health = await fetch(origin + '/health');
    if (!health.ok) throw new Error('Local service failed');
  }
  let code, device, peer, ready = false, n = 0;
  async function pairHost(username,password) {
    if (deployed && !/^agrippa_qa_[a-f0-9]{16}$/.test(username)) throw new Error('Disposable account required');
    const bridge = start(binary,['bridge','--disable-p2p']);
    const send = (command, values = {}) => bridge.stdin.write(JSON.stringify({id:++n,command,...values})+'\n');
    createInterface({input:bridge.stdout}).on('line',raw => {
      const event = JSON.parse(raw);
      if (event.event === 'state' && event.status === 'online') {
        if (!device) {
          device = event.device_id;
          peer = start('build/agrippa-v2/tools/paired-fixture',[device]);
          createInterface({input:peer.stdout}).on('line',text => {
            const message = JSON.parse(text);
            if (message.code) { code=message.code; send('companion_mode',{enabled:true}); }
            else send('companion_reply',message);
          });
        }
        ready = event.devices?.some(d => d.id === device && d.chat_available);
      }
      if (event.event === 'companion_request') peer.stdin.write(JSON.stringify({request_id:event.request_id,payload:event.payload})+'\n');
    });
    send('login',{username,password,server:origin,device_name:'Studio Mac'});
    await until(() => code && ready, 'paired device');
    return code;
  }
  const close = () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
    rmSync(root,{recursive:true,force:true});
  };
  return {origin,pairHost,close};
}
module.exports = {fixture: () => fixture(false), deployedPeer: binary => fixture(true, binary)};
