'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {ProjectTerminals}=require('../../host/terminal.cjs');
const {journey,idle,parent,connection}=require('./desktop-journeys.cjs');

async function terminal({page,publish,capture,click,resize,events}) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agrippa-terminal-')));
  const workspacePath=path.join(home,'摄影社');
  fs.mkdirSync(workspacePath);
  const row={...parent,workspacePath},state={...idle,sessions:[row]};
  const app={ui:connection,history:state,turns:{row:()=>row},canWork(){}};
  const pool=new ProjectTerminals(app,{python:process.env.AGRIPPA_PYTHON || 'python3',launch:path.resolve(__dirname,'../../launch.py')},
    {...process.env,SHELL:'/bin/sh',PS1:'$ ',HOME:home,USERPROFILE:home});
  const actions=[];
  await page.exposeFunction('termRequest',async req=>{actions.push(req.op);const reply=await pool.request(req);if(reply.host)reply.host='Studio';return reply;});
  await page.evaluate(()=>{window.webkit.messageHandlers.terminal={postMessage:window.termRequest};});
  const visible=()=>page.locator('.terminal-island:not([hidden]) .xterm-helper-textarea');
  const ready=()=>visible().waitFor({state:'attached'});
  const screenIncludes=text=>page.waitForFunction(text=>document.querySelector('.terminal-island:not([hidden]) .xterm-rows')?.textContent.includes(text),text);
  const command=async text=>{await visible().focus();await page.keyboard.insertText(text);await page.keyboard.press('Enter');};
  try {
    await publish(state);
    assert.equal(actions.length,0);
    await page.keyboard.press('Control+Backquote');
    await ready();
    await screenIncludes('$');
    await command("printf 'check-%s\\n' ready; basename \"$PWD\"");
    await screenIncludes('check-ready');
    await publish(state);
    assert.equal(await visible().evaluate(n=>n===document.activeElement),true);
    await capture('D5-terminal');
    await command("sleep 0.3; printf 'hidden-%s\\n' done");
    await page.keyboard.press('Control+Backquote');
    assert.ok(!await visible().count());
    await page.waitForTimeout(410);
    await page.keyboard.press('Control+Backquote');
    await screenIncludes('hidden-done');
    assert.equal(actions.filter(op=>op==='open').length,1);
    await click('newTerminal');
    await page.waitForFunction(()=>document.querySelectorAll('.terminal-island').length===2);
    await click('closeTerminal');
    await capture('D5-close');
    await click('cancelTerminalReview');
    await click('closeTerminal');
    await click('confirmTerminalClose');
    await screenIncludes('hidden-done');
    await command("printf 'style.css line 7\\nMissing color\\n'");
    await page.waitForFunction(()=> {
      const buffer=bench().shell.term.buffer.active;
      return Array.from({length:buffer.length},(_,i)=>buffer.getLine(i)?.translateToString(true)).includes('Missing color');
    });
    await page.evaluate(()=>{
      const buffer=bench().shell.term.buffer.active;
      const rows=Array.from({length:buffer.length},(_,i)=>buffer.getLine(i)?.translateToString(true));
      const row=rows.indexOf('style.css line 7');
      if(row<0) throw Error('Test terminal text missing');
      bench().shell.term.selectLines(row,row+1);
    });
    await click('quoteTerminal');
    await capture('D5-review');
    await click('addTerminalQuote');
    assert.equal((await page.locator('#prompt').inputValue()).trim(),'style.css line 7\nMissing color');
    assert.deepEqual(await events(),[]);
    await capture('D5-quote');
    await resize(505,780);
    await publish({...state,preferences:{appearance:'dark',language:'English'}});
    await capture('D5-dark');
    await command('exit 7');
    await page.locator('.terminal-state').filter({hasText:'7'}).waitFor();
    await click('closeTerminal');
    await publish(state);
    assert.equal(actions.filter(op=>op==='open').length,2);
    assert.equal(await visible().count(),0);
  } finally {await pool.close();fs.rmSync(home,{recursive:true,force:true});}
}
journey(terminal).catch(error=>{console.error(error);process.exitCode=1;});
