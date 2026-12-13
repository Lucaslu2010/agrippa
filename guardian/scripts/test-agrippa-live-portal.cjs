'use strict';
// Explicitly opt-in public-site QA. One synthetic account per run.
// Its exact id and name are recorded privately for a scoped server-side cleanup.
const assert = require('node:assert/strict');
const {mkdirSync,existsSync,readFileSync,writeFileSync} = require('node:fs');
const {randomBytes} = require('node:crypto');
const {join} = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {chromium} = require('../hermes-agent/node_modules/playwright-core');
const {deployedPeer} = require('./portal-fixture.cjs');

async function main() {
  const [mode,device,binary,run] = process.argv.slice(2);
  if (!['--public','--disposable-ipad'].includes(mode)) throw new Error('Choose a public smoke test or authorized disposable QA');
  const live = mode === '--disposable-ipad';
  if (live && (!device || !existsSync(binary) || !/^visit-[0-9]+$/.test(run))) throw new Error('Missing device, helper or run name');
  const base = 'build/agrippa-v3', output=join(base,'qa',live ? run : 'public');
  mkdirSync(output,{recursive:true,mode:0o700});
  const registry=join(output,'account.json');
  if (live && existsSync(registry)) throw new Error('Run name already used');
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const service=live ? await deployedPeer(binary) : null;
  const origin='https://agrippa.wh1spered.com';
  const errors=[];
  let step='home';
  try {
    const page=await browser.newPage({locale:'zh-CN',viewport:{width:1360,height:884}});
    page.setDefaultTimeout(26000);
    page.on('pageerror',()=>errors.push('pageerror'));
    const node=id=>page.locator('#'+id);
    async function shot(name,width,height) {
      await page.setViewportSize({width,height});
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(Array.from(document.images,image=>image.decode()));
        await new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        scrollTo(0,0);
      });
      assert.equal(await page.evaluate(()=>document.body.scrollWidth > innerWidth+1),false);
      await page.screenshot({path:join(output,name+'.png'),animations:'disabled',fullPage:true});
    }
    await page.goto(origin);
    await page.locator('.hero').waitFor();
    if (!live) await shot('overview',1360,884);
    step='downloads';
    await page.locator('#top a[href="#download"]').click();
    const links=page.locator('#packages a[download]');
    await links.first().waitFor();
    const expected = JSON.parse(readFileSync(join(base,'release/releases.json'),'utf8')).packages;
    const hrefs = await links.evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href')));
    assert.deepEqual(hrefs.sort(),expected.map(p=>'/downloads/'+p.file).sort());
    assert.equal(expected.filter(item=>item.kind === 'desktop').length,3);
    assert.equal(expected.filter(item=>item.kind === 'cli').length,2);
    if (!live) await shot('download',390,844);
    await page.goto(origin+'/#register');
    await node('repeat').waitFor();
    if (!live) {
      await shot('sign-up',390,844);
      assert.equal(errors.length,0);
      console.log('PASS public homepage, three desktop and two terminal downloads, responsive signup form');
      return;
    }
    step='signup';
    const username='agrippa_qa_'+randomBytes(8).toString('hex');
    const password=randomBytes(22).toString('hex');
    await node('username').fill(username);
    await node('password').fill(password);
    await node('repeat').fill(password);
    const registered=page.waitForResponse(r=>r.url()===origin+'/v1/auth/register');
    await page.locator('#credentials [type=submit]').click();
    const signup = await registered;
    if (signup.status() !== 200) throw new Error('HTTP '+signup.status());
    const data = await signup.json();
    assert.equal(data.account.username,username);
    writeFileSync(registry, JSON.stringify({username,id:data.account.id}),{flag:'wx',mode:0o600});
    assert.equal(Object.hasOwn(data,'token'),false);
    await node('logout').waitFor();
    assert.equal(await page.evaluate(()=>document.cookie.includes('agrippa_session')),false);
    console.log('PASS web signup, cookie-only response and account center');
    step='desktop pairing';
    const code=await service.pairHost(username,password);
    await page.locator('#top a[href="#devices"]').click();
    await page.locator('[data-pair]').first().click();
    await node('code').fill(code);
    await page.locator('#pair-device [type=submit]').click();
    await page.locator('.thread').first().click();
    await page.getByText('周五只有 15 分钟，演示怎么安排？',{exact:true}).waitFor();
    assert.doesNotMatch(await node('transcript').innerText(),/NOT_FOR_COMPANION/);
    console.log('PASS website reads paired desktop over HTTPS');
    step='iPad';
    const test=spawn('python3', ['-I','scripts/test-agrippa-live-ipad.py',device,
      join(base,'ios/Build/Products'),join(output,'ipad.xcresult')],{stdio:['pipe','inherit','inherit']});
    test.stdin.end(JSON.stringify({username,password,code}));
    if ((await once(test,'exit'))[0] !== 0) throw new Error('XCTest failure');
    step='website sees tablet reply';
    await node('reload').click();
    await page.locator('.thread').filter({hasText:'iPad 演示'}).first().click();
    await page.getByText('Agrippa received · One more question',{exact:true}).waitFor();
    await node('draft').fill('网页继续');
    await node('send').click();
    await page.getByText('Agrippa received · 网页继续',{exact:true}).waitFor();
    await node('disconnect').click();
    await node('code').waitFor();
    console.log('PASS website continues the iPad thread');
    step='account controls';
    await page.locator('#top a[href="#devices"]').click();
    await page.locator('[data-rename]').first().click();
    await node('new-name').fill('QA Study');
    await page.locator('#confirm [type=submit]').click();
    await page.getByRole('heading',{name:'QA Study'}).waitFor();
    await page.locator('[data-remove]').first().click();
    await page.locator('#confirm [type=submit]').click();
    await page.locator('#devices .onboard').waitFor();
    await node('logout').click();
    await page.locator('.hero').waitFor();
    console.log('PASS web device rename, remove, logout');
    assert.equal(errors.length,0);
  } catch (error) {
    // Keep field inputs, cookies and protocol frames out of logs.
    console.error('Failed at', step, error.name, String(error.message).match(/^HTTP [0-9]{3}$/)?.[0] || '');
    process.exitCode=1;
  } finally {
    service?.close();
    await browser.close();
  }
}
main().catch(error=>{console.error(error.name);process.exitCode=1;});
