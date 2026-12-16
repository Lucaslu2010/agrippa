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

async function localModel(respond, {authorize} = {}) {
  const calls = [];
  let hold, nextTool;
  const server = http.createServer(async (req,res)=>{
    const json = value => {
      res.writeHead(res.statusCode,{'Content-Type':'application/json'});
      res.end(JSON.stringify(value));
    };
    if (req.url === '/catalog') return json({fixture:{id:'fixture',name:'Fixture',models:{}}});
    if (authorize && !authorize(req.headers.authorization,req.url,req.headers['x-api-key'])) {
      res.statusCode = 401;
      return json({error:{message:'Fixture authorization required'}});
    }
    if (req.url === '/v1/models') return json({data:[{id:'fixture-small'},{id:'fixture-large'}]});
    const messages = req.url.split('?')[0] === '/v1/messages';
    if (!messages && req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    const next = nextTool || respond?.(body,calls.length);
    nextTool = null;
    const text = typeof next === 'string' ? next : 'Agrippa 验收 ' + calls.length + ' ✅';
    const call = next?.tool && {id:next.id || 'tool_' + calls.length,type:'function',
      function:{name:next.tool,arguments:JSON.stringify(next.params)}};
    const finish = call ? 'tool_calls' : 'stop';
    if (hold) await hold.promise;
    if (messages) {
      const message={id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[],
        stop_reason:null,stop_sequence:null,usage:{input_tokens:20,output_tokens:0}};
      if (!body.stream) return json({...message,stop_reason:'end_turn',usage:{input_tokens:20,output_tokens:6},
        content:[{type:'text',text}]});
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
      function event(type,value={}) {
        res.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
      }
      event('message_start',{message});
      event('content_block_start',{index:0,content_block:{type:'text',text:''}});
      event('content_block_delta',{index:0,delta:{type:'text_delta',text}});
      event('content_block_stop',{index:0});
      event('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:6}});
      event('message_stop');
      res.end();
      return;
    }
    const base = {id:'test',created:1,model:body.model};
    if (!body.stream) return json({...base,object:'chat.completion',choices:[
      {index:0,message:{role:'assistant',...(call ? {content:null,tool_calls:[call]} : {content:text})},finish_reason:finish}],
      usage:{prompt_tokens:20,completion_tokens:6,total_tokens:26}});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    function chunk(delta,finish_reason = null) {
      res.write('data: ' + JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]}) + '\n\n');
    }
    chunk({role:'assistant'});
    chunk(call ? {tool_calls:[{index:0,...call}]} : {content:text});
    chunk({},finish);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  return {url,calls,endpoint:url+'/v1',
    tool(name,params){
      nextTool = {id:'fixture_call_' + calls.length,tool:name,params};
      return nextTool.id;
    },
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
