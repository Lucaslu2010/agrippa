'use strict';
// Test worker. Receives a fixed local fixture port, a Central origin and no provider credentials.
const net=require('node:net');
const {database,localServer,authenticated,secret} = require('./model-sharing-fixture.cjs');
const destination='model.agrippa.invalid:443';

function attachLoopbackPeer(server,origin,port,observed) {
  server.on('connect',async (req,socket,head)=>{
    socket.on('error',()=>socket.destroy());
    try {
      if (req.url!==destination || !await authenticated(origin,req.headers.authorization)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      // Both endpoints are in this test. No caller supplies an IP, port or URL.
      const peer=net.connect(port,'127.0.0.1');
      peer.on('error',()=>socket.destroy());
      socket.on('close',()=>peer.destroy());
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) {observed.push(head);peer.write(head);}
      socket.on('data',bytes=>observed.push(bytes));
      peer.on('data',bytes=>observed.push(bytes));
      socket.pipe(peer).pipe(socket);
    } catch {socket.destroy();}
  });
}

async function run({origin,port}) {
  if (new URL(origin).hostname!=='127.0.0.1' || !Number.isInteger(port)) throw Error('Invalid local fixture');
  const root=process.cwd();
  const observed=[],db=database(root),versions=new Map(),leases=new Map();
  const storage='device-sealed';
  const relay=await localServer(async (req,body)=>{
    const owner=await authenticated(origin,req.headers.authorization);
    if (!owner) return [401,{}];
    if (req.url==='/grant') {
      const existing=db.get(owner,'device-grant');
      if (req.method==='GET') return existing ? [200,JSON.parse(Buffer.from(existing))] : [404,{}];
      if (req.method!=='POST' || existing || !body.grant) return [409,{}];
      db.put(owner,'device-grant',Buffer.from(JSON.stringify(body.grant)));
      return [200,{accepted:true}];
    }
    const version=versions.get(owner)??0;
    if (req.url==='/vault' && req.method==='GET') {
      const blob=db.get(owner,storage);
      return blob ? [200,{version,blob:Buffer.from(blob).toString('base64url')}] : [404,{}];
    }
    const lease=leases.get(owner);
    if (req.url==='/claim' && req.method==='POST') {
      if (version!==body.version || (lease && lease.until>Date.now())) return [200,{retry:true}];
      const ticket=secret();
      leases.set(owner,{ticket,until:Date.now()+10000});
      return [200,{ticket}];
    }
    if (req.url==='/vault' && req.method==='POST') {
      if (!lease || lease.until<=Date.now() || lease.ticket!==body.ticket || body.version!==version)
        return [409,{}];
      const blob=Buffer.from(body.blob,'base64url');
      db.put(owner,storage,blob);
      versions.set(owner,version+1);
      leases.delete(owner);
      return [200,{version:version+1}];
    }
    return [400,{}];
  });
  attachLoopbackPeer(relay.server,origin,port,observed);

  process.send({url:relay.url,pid:process.pid});
  process.once('message',()=>{
    db.close();
    relay.close();
    process.send({records:Buffer.concat(observed)},()=>process.disconnect());
  });
}

if (process.send && require.main===module) {
  process.once('message',config=>run(config).catch(()=>process.exit(1)));
}
