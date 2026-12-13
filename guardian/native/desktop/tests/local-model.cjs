'use strict';

const http = require('node:http');
const {once} = require('node:events');
const {setTimeout:wait} = require('node:timers/promises');
const {mkdirSync,writeFileSync} = require('node:fs');
const {join} = require('node:path');

async function until(check,description,ms=45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await wait(60);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function localModel() {
  const calls = [];
  let hold;
  const server = http.createServer(async (req,res)=>{
    const json = value => {
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify(value));
    };
    if (req.url === '/catalog') return json({fixture:{id:'fixture',name:'Fixture',models:{}}});
    if (req.url === '/v1/models') return json({data:[{id:'fixture-small'},{id:'fixture-large'}]});
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    const text = 'Agrippa 验收 ' + calls.length + ' ✅';
    if (hold) await hold.promise;
    const base = {id:'test',created:1,model:body.model};
    if (!body.stream) return json({...base,object:'chat.completion',choices:[
      {index:0,message:{role:'assistant',content:text},finish_reason:'stop'}],
      usage:{prompt_tokens:20,completion_tokens:6,total_tokens:26}});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    function chunk(delta,finish_reason = null) {
      res.write('data: ' + JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]}) + '\n\n');
    }
    chunk({role:'assistant'});
    chunk({content:text});
    chunk({},'stop');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  return {url,calls,endpoint:url+'/v1',
    pause(){ hold = Promise.withResolvers(); },
    release(){ hold?.resolve(); hold = null; },
    seed(home,python,launch){
      const config = 'models_dev: ' + JSON.stringify({url:url + '/catalog'}) + '\n';
      if (process.platform === 'win32') {
        // Node ignores mode on Windows. Use the bundled Python to create the
        // same private profile as a real first launch before seeding the catalog.
        const seed = [
          "import sys, runpy",
          "from pathlib import Path",
          "runpy.run_path(sys.argv[1])['prepare']()",
          "from guardian_harness.blocks import private_dir, atomic_private",
          "atomic_private(private_dir(Path(sys.argv[2])) / 'config.yaml', sys.stdin.buffer.read())",
        ].join('\n');
        require('node:child_process').execFileSync(python,['-I','-S','-B','-X','utf8','-c',seed,launch,home],
          {windowsHide:true,timeout:60000,input:config});
      } else {
        mkdirSync(home,{recursive:true,mode:0o700});
        writeFileSync(join(home,'config.yaml'),config,{mode:0o600});
      }
    },
    close(){ hold?.resolve(); server.close(); server.closeAllConnections(); },
  };
}
module.exports = {localModel,until};
