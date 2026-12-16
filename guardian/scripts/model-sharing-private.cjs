'use strict';
// Disposable lab. The only peer the relay can connect to is this process's loopback fixture.
const assert=require('node:assert/strict');
const http=require('node:http');
const https=require('node:https');
const tls=require('node:tls');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const {execFileSync,fork}=require('node:child_process');
const {readFileSync,mkdirSync,unlinkSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {database,seal,unseal,marker,secret,issuer}=require('./model-sharing-fixture.cjs');

const hostname='model.agrippa.invalid';
const destination=hostname+':443';

async function provider(root,apiKey,oauth,question,answer) {
  const key=join(root,'test-key.pem'), pem=join(root,'test-cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN='+hostname,'-addext','subjectAltName=DNS:'+hostname,'-keyout',key,'-out',pem],
    {stdio:'ignore',timeout:15000,windowsHide:true});
  const cert=readFileSync(pem);
  const accepted={api:0,oauth:0};
  const firstEvent=Promise.withResolvers();
  const server=https.createServer({key:readFileSync(key),cert,minVersion:'TLSv1.3'},async (req,res)=>{
    const send=(status,value)=>{
      const data=JSON.stringify(value);
      res.writeHead(status,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)});
      res.end(data);
    };
    try {
      let data='';
      for await (const chunk of req) data+=chunk;
      const body=JSON.parse(data);
      if (req.url==='/token') {
        const tokens=body.code ? oauth.exchange(body.code) : await oauth.refresh(body.refresh_token);
        return send(200,tokens);
      }
      if (req.url!=='/v1/chat/completions' || body.messages?.[0]?.content!==question) return send(400,{});
      if (req.headers.authorization==='Bearer '+apiKey) accepted.api++;
      else if (oauth.access && req.headers.authorization==='Bearer '+oauth.access) accepted.oauth++;
      else return send(401,{});
      if (!body.stream) return send(200,{choices:[{message:{role:'assistant',content:answer}}]});
      const event=content=>'data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\n';
      const start=event('第一段 · '),end=event(answer)+'data: [DONE]\n\n';
      res.writeHead(200,{'Content-Type':'text/event-stream','Content-Length':Buffer.byteLength(start+end)});
      res.write(start);
      // Final chunk is withheld until the test client actually receives the first one.
      await firstEvent.promise;
      res.end(end);
    } catch { send(400,{error:'invalid_grant'}); }
  });
  unlinkSync(key);
  unlinkSync(pem);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {cert,accepted,firstEvent,port:server.address().port,
    close(){firstEvent.resolve();server.close();server.closeAllConnections();}};
}

// The client verifies the provider before putting any model credential in the stream.
async function through(relay,session,cert,path,body,credential,name=hostname,onStart) {
  const options={method:'CONNECT',path:destination,headers:{Authorization:'Bearer '+session.token}};
  const req=http.request(relay,options);
  req.setTimeout(10000,()=>req.destroy(Error('connect timeout')));
  const connected=once(req,'connect');
  req.end();
  const [response,socket]=await connected;
  if (response.statusCode!==200) {
    socket.destroy();
    throw Error('relay status '+response.statusCode);
  }
  const stream=tls.connect({socket,servername:name,ca:cert,minVersion:'TLSv1.3',rejectUnauthorized:true});
  stream.setTimeout(10000,()=>stream.destroy(Error('TLS timeout')));
  try {
    await once(stream,'secureConnect');
    assert(stream.authorized && stream.getProtocol()==='TLSv1.3');
    const data=JSON.stringify(body);
    stream.write(['POST '+path+' HTTP/1.1','Host: '+hostname,'Connection: close','Content-Type: application/json',
      'Content-Length: '+Buffer.byteLength(data),...(credential?['Authorization: Bearer '+credential]:[]),'',data].join('\r\n'));
    let reply='';
    stream.setEncoding('utf8');
    for await (const chunk of stream) {
      reply+=chunk;
      if (onStart && reply.includes('\n\n')) {
        const first=reply.split('\r\n\r\n')[1].split('\n\n')[0];
        onStart(JSON.parse(first.slice(6)).choices[0].delta.content);
        onStart=null;
      }
    }
    const [headers,text]=reply.split('\r\n\r\n');
    assert(headers.startsWith('HTTP/1.1 200 '),'Mock provider rejected request');
    if (body.stream) {
      const frames=text.trim().split('\n\n');
      assert.equal(frames.pop(),'data: [DONE]');
      return frames.map(frame=>JSON.parse(frame.slice(6)).choices[0].delta.content).join('');
    }
    return JSON.parse(text);
  } finally {stream.destroy();}
}

function isolatedRelay(root,origin,port) {
  const folder=join(root,'relay');
  mkdirSync(folder,{mode:0o700});
  const worker=fork(join(__dirname,'model-sharing-relay.cjs'),[],{
    cwd:folder,env:{HOME:folder,USERPROFILE:folder,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},
    serialization:'advanced',execArgv:[],stdio:['ignore','ignore','inherit','ipc'],
  });
  const exited=once(worker,'exit');
  async function exchange(message) {
    const pending=once(worker,'message',{signal:AbortSignal.timeout(15000)});
    worker.send(message);
    const [reply]=await pending;
    return reply;
  }
  return {
    folder,
    start:()=>exchange({origin,port}),
    async finish() {
      const {records}=await exchange('finish');
      const [code]=await exited;
      assert.equal(code,0);
      return records;
    },
    async close(){
      if (worker.exitCode==null && worker.signalCode==null) worker.kill();
      await exited;
    },
  };
}

async function privateTest(origin,root,{first,second,outsider},request) {
  const apiKey=secret(),oauth=issuer(),question=marker(),answer=marker();
  const model=await provider(root,apiKey,oauth,question,answer);
  const worker=isolatedRelay(root,origin,model.port);
  const storage='device-sealed';
  let relay;

  function enrollment(step,extra={}) {
    const python=resolve('.venvs/agrippa-harness',process.platform==='win32'?'Scripts/python.exe':'bin/python');
    const input=JSON.stringify({step,owner:first.account.id,...extra});
    const output=execFileSync(python,['-I','-B',join(__dirname,'model-sharing-enrollment.py')],
      {cwd:root,input,encoding:'utf8',timeout:20000,windowsHide:true});
    return JSON.parse(output);
  }
  let keyA,keyB;
  function client(user,key) {
    const scope=JSON.stringify([user.account.id,storage,hostname]);
    const api=(path,body,expected=200)=>request(relay.url+path,{token:user.token,body,method:body?'POST':'GET',expected});
    const providerRequest=(path,data,token)=>through(relay.url,user,model.cert,path,data,token);
    const read=async ()=>{
      const {version,blob}=await api('/vault');
      return {version,credential:unseal(key,scope,Buffer.from(blob,'base64url'))};
    };
    const claim=version=>api('/claim',{version});
    const save=(version,ticket,credential)=>api('/vault',{version,ticket,
      blob:seal(key,scope,credential).toString('base64url')});
    return {
      api,read,claim,save,
      async bind() {
        const pair=await providerRequest('/token',{code:oauth.code});
        const {ticket}=await claim(0);
        await save(0,ticket,{apiKey,...pair});
        return pair;
      },
      async chat(kind,initial,stream=false) {
        let {version,credential}=initial??await read();
        // Force expiry at version one, so both clients see the same stale grant.
        if (kind==='oauth' && version===1) {
          const {ticket}=await claim(version);
          if (ticket) {
            const pair=await providerRequest('/token',{refresh_token:credential.refresh_token});
            credential={...credential,...pair};
            await save(version,ticket,credential);
          } else {
            for (let i=0;version===1 && i<100;i++) {
              await wait(15);
              ({version,credential}=await read());
            }
            assert.equal(version,2);
          }
        }
        const body={model:'fixture-small',messages:[{role:'user',content:question}],stream};
        const bearer=kind==='api'?credential.apiKey:credential.access_token;
        if (stream) {
          const result=await through(relay.url,user,model.cert,'/v1/chat/completions',body,bearer,hostname,part=>{
            assert.equal(part,'第一段 · ');
            model.firstEvent.resolve();
          });
          assert(result==='第一段 · '+answer);
        } else {
          const result=await providerRequest('/v1/chat/completions',body,bearer);
          assert(result.choices[0].message.content===answer);
        }
      },
    };
  }
  try {
    relay=await worker.start();
    assert.notEqual(relay.pid,process.pid);
    assert.equal(new URL(relay.url).hostname,'127.0.0.1');
    const approved=enrollment('approve');
    keyA=Buffer.from(approved.key,'base64');
    const a=client(first,keyA);
    const original=await a.bind();
    await client(outsider,randomBytes(32)).api('/vault',undefined,404);
    await assert.rejects(client(second,randomBytes(32)).read());
    await a.api('/grant',{grant:approved.grant});
    await client(outsider).api('/grant',undefined,404);
    const grant=await client(second).api('/grant');
    const accepted=enrollment('accept',{grant,pinnedSigner:approved.pinnedSigner});
    keyB=Buffer.from(accepted.key,'base64');
    assert(keyA.equals(keyB));
    const b=client(second,keyB);
    console.log('PASS isolated relay, real Agrippa device key grant: unapproved device and wrong signing identity rejected');
    await assert.rejects(through(relay.url,first,model.cert,'/v1/chat/completions',{text:question},apiKey,
      'incorrect.agrippa.invalid'),{code:'ERR_TLS_CERT_ALTNAME_INVALID'});
    assert.deepEqual(model.accepted,{api:0,oauth:0});
    console.log('PASS encrypted vault: unrelated account denied, same login without the device key cannot decrypt, incorrect TLS identity rejected');
    await Promise.all([a.chat('api'),b.chat('api',undefined,true)]);
    console.log('PASS streamed Chinese SSE fragment visible before the provider finishes');
    const [initialA,initialB]=await Promise.all([a.read(),b.read()]);
    assert(initialA.version===1 && initialB.version===1);
    await Promise.all([a.chat('oauth',initialA),b.chat('oauth',initialB)]);
    assert.deepEqual(model.accepted,{api:2,oauth:2});
    assert.deepEqual(oauth.count,{grants:1,refreshes:1,invalid:0});
    const rotated=(await b.read()).credential;
    assert(rotated.refresh_token!==original.refresh_token);
    const sensitive=[apiKey,oauth.code,original.access_token,original.refresh_token,rotated.access_token,
      rotated.refresh_token,question,answer,'第一段 · ',keyA,approved.key,keyA.toString('base64url')];
    const bytes=await worker.finish();
    assert(bytes.length>0);
    for (const value of sensitive) assert(!bytes.includes(value),'plaintext marker reached TLS relay');
    const db=database(worker.folder);
    try {
      assert(db.get(first.account.id,storage).length>0);
      db.check(sensitive);
    } finally { db.close(); }
    console.log('PASS TLS 1.3 forwarding: 2 API + 2 OAuth replies, one coordinated refresh, no plaintext markers in relay bytes or stored ciphertext');
  } finally {
    model.close();await worker.close();
    keyA?.fill(0);keyB?.fill(0);
  }
}

module.exports={privateTest};
