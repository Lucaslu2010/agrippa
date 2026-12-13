'use strict';
const {fixture} = require('./portal-fixture.cjs');
const {randomBytes} = require('node:crypto');
const {spawn} = require('node:child_process');
const {once} = require('node:events');

(async() => {
  const terminal = process.argv[2] === '--terminal';
  const binary = terminal ? process.argv[3] : undefined;
  // A terminal client and its paired desktop may be different platforms.
  const desktop = terminal && process.argv[5] === '--desktop' ? process.argv[6] : binary;
  const service = await fixture(desktop, terminal ? process.argv[4] : undefined);
  const {origin} = service;
  try {
    const username = 'swift_' + randomBytes(5).toString('hex');
    const password = randomBytes(18).toString('hex');
    const signup = await fetch(origin+'/v1/auth/register',{method:'POST',
      headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({username,password})});
    if (!signup.ok) throw new Error('Web signup failed');
    const code = await service.pairHost(username,password);
    const executable = terminal
      ? ['python3', ['scripts/test-agrippa-terminal.py', binary || 'target/debug/agrippa-device',
         process.argv.includes('--zh') ? '--zh' : '--en']]
      : ['build/agrippa-v3/tools/mobile-integration', []];
    const app = spawn(...executable,{stdio:['pipe','inherit','inherit']});
    app.stdin.end(JSON.stringify({origin,username,password,code}));
    if ((await once(app,'exit'))[0] !== 0) throw new Error('Paired client integration failed');
  } finally { service.close(); }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
