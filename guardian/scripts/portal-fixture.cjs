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

async function fixture(deployed = false,
                       binary = process.env.AGRIPPA_TEST_MODEL_DEVICE || 'target/debug/agrippa-device',
                       server = process.env.AGRIPPA_TEST_MODEL_CENTRAL || 'target/debug/agrippa-central',
                       environment = require('../native/desktop/host/transport.cjs').environment) {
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
    const child = spawn(bin,args,{env:{...environment(),HOME:root,USERPROFILE:root, ...env},stdio:['pipe','pipe','pipe']});
    child.on('error', err => console.error(err.code,bin));
    children.push(child);
    return child;
  }
  if (!deployed) {
    const central = start(server,[],{
      AGRIPPA_PUBLIC_ORIGIN:origin,AGRIPPA_BIND:host,
      AGRIPPA_DATABASE:join(root,'state.sqlite3'),AGRIPPA_STUN_URLS:''
    });
    await once(central.stderr,'data');
    const health = await fetch(origin + '/health');
    if (!health.ok) throw new Error('Local service failed');
  }
  let publicKey, device, peer, desktop, advertised, n = 0;
  async function startHost(username,password) {
    if (!deployed && !process.argv.includes('--swift-host')) {
      const {startDesktop} = require('../native/desktop/tests/online-fixture.cjs');
      const host = await startDesktop({root:join(root,'desktop'),origin,binary,username,password});
      desktop = host.desktop;
      return;
    }
    if (deployed && !/^agrippa_qa_[a-f0-9]{16}$/.test(username)) throw new Error('Disposable account required');
    const bridge = start(binary,['bridge','--disable-p2p']);
    const send = (command, values = {}) => bridge.stdin.write(JSON.stringify({id:++n,command,...values})+'\n');
    createInterface({input:bridge.stdout}).on('line',raw => {
      const event = JSON.parse(raw);
      if (event.event === 'state' && event.status === 'online') {
        if (!device) {
          device = event.device_id;
          peer = start(join(process.env.AGRIPPA_TEST_TOOLS || 'build/agrippa-v3/tools','online-fixture'),[device]);
          createInterface({input:peer.stdout}).on('line',text => {
            const message = JSON.parse(text);
            if (Object.hasOwn(message,'public_key')) {
              publicKey = message.public_key || null;
              send('companion_mode',{public_key: publicKey});
            }
            else send('companion_reply',message);
          });
        }
        advertised = event.devices?.find(d => d.id === device);
      }
      if (event.event === 'companion_request') peer.stdin.write(JSON.stringify({request_id:event.request_id,payload:event.payload})+'\n');
    });
    send('login',{username,password,server:origin,device_name:'Studio'});
    await until(() => advertised?.chat_available && advertised.chat_public_key === publicKey, 'online desktop');
  }
  async function setSharing(enabled) {
    if (deployed) throw new Error('Sharing fixture is local only');
    const current = () => desktop ? desktop.ui.agrippa.devices.find(d => d.id === desktop.ui.agrippa.device_id) : advertised;
    if (desktop) await desktop.action('companion.setEnabled',{enabled});
    else peer.stdin.write(JSON.stringify({sharing:enabled ? 'on' : 'off'})+'\n');
    await until(() => current()?.online && current().chat_available === enabled &&
      !!current().chat_public_key === enabled, 'chat directory update');
  }
  const close = () => {
    if (desktop) void desktop.close();
    for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
    rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:250});
  };
  return {origin,startHost,setSharing,close};
}
module.exports = {fixture: (binary,server,environment) => fixture(false,binary,server,environment), deployedPeer: binary => fixture(true, binary)};
