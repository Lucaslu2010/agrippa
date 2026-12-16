'use strict';
// Local experiment only. This is not a service entry point. It is never imported by Central.
const {createServer} = require('node:http');
const {once} = require('node:events');
const {randomBytes,createCipheriv,createDecipheriv} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout:wait} = require('node:timers/promises');
const {join} = require('node:path');
const {readdirSync,readFileSync} = require('node:fs');
const assert = require('node:assert/strict');

const secret = ()=>randomBytes(32).toString('base64url');
const marker = ()=>'fixture-'+randomBytes(20).toString('hex');

function seal(key,scope,value) {
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(scope));
  return Buffer.concat([nonce,cipher.update(JSON.stringify(value)),cipher.final(),cipher.getAuthTag()]);
}

function unseal(key,scope,blob) {
  const cipher=createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));
  cipher.setAAD(Buffer.from(scope));
  cipher.setAuthTag(blob.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(blob.subarray(12,-16)),cipher.final()]));
}

function database(root) {
  const db=new DatabaseSync(join(root,'fixture.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS connections(owner TEXT, kind TEXT, ciphertext BLOB NOT NULL, PRIMARY KEY(owner,kind))');
  const put=db.prepare('INSERT OR REPLACE INTO connections VALUES (?,?,?)');
  const get=db.prepare('SELECT ciphertext FROM connections WHERE owner=? AND kind=?');
  const drop=db.prepare('DELETE FROM connections WHERE owner=? AND kind=?');
  return {
    put:(id,kind,value)=>put.run(id,kind,value),
    get:(id,kind)=>get.get(id,kind)?.ciphertext,
    drop:(id,kind)=>drop.run(id,kind),
    close:()=>db.close(),
    check(values) {
      for (const file of readdirSync(root).filter(f=>f.startsWith('fixture.sqlite'))) {
        const bytes=readFileSync(join(root,file));
        for (const value of values) assert(!bytes.includes(value),'Found plaintext marker on disk');
      }
    }
  };
}

// Simulates only a one-use authorization code and rotating grants. No real OAuth login.
function issuer() {
  const code=secret();
  let grants=0, refreshes=0,invalid=0,current;
  function issue() {
    current={access_token:secret(),refresh_token:secret()};
    return {...current};
  }
  return {
    code,
    get count(){return {grants,refreshes,invalid};},
    get access(){return current?.access_token;},
    exchange(supplied){
      if (supplied!==code || grants) throw Error('invalid_code');
      grants++;
      return issue();
    },
    async refresh(token) {
      await wait(35);
      if (!current || token!==current.refresh_token) {
        invalid++;
        throw Error('invalid_grant');
      }
      refreshes++;
      return issue();
    },
  };
}

async function localServer(handler) {
  const server=createServer(async (req,res)=>{
    const send=(status,value)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify(value));
    };
    try {
      let body='';
      for await (const chunk of req) {
        body+=chunk;
        if (body.length>8192) return send(413,{error:'too_large'});
      }
      const result=await handler(req,body ? JSON.parse(body) : {});
      send(...result);
    } catch { send(500,{error:'fixture_error'}); }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {server,url:'http://127.0.0.1:'+server.address().port,
    close(){server.close();server.closeAllConnections();}};
}

// The test gateway trusts the real local Central session, never a caller-provided owner ID.
async function authenticated(origin,authorization) {
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  if (!authorization) return;
  const result=await fetch(origin+'/v1/me',{headers:{authorization},redirect:'error',signal:AbortSignal.timeout(5000)});
  if (result.ok) return (await result.json()).id;
}

module.exports = {database,seal,unseal,issuer,localServer,authenticated,marker,secret};
