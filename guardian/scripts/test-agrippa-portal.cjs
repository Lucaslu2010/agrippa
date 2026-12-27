'use strict';
const assert = require('node:assert/strict');
const {mkdirSync,readFileSync,statSync} = require('node:fs');
const {join} = require('node:path');
const {version,cliVersion} = require('../native/desktop/package.json');
const {randomBytes} = require('node:crypto');
const {chromium} = require('../agrippa-runtime/node_modules/playwright-core');
const {fixture} = require('./portal-fixture.cjs');
const output = process.env.AGRIPPA_TEST_WEB_OUTPUT || 'build/agrippa-v3/qa/web';
mkdirSync(output,{recursive:true});

(async() => {
  const service = await fixture();
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    const errors=[];
    const page=await browser.newPage({locale:'zh-CN',viewport:{width:1370,height:912}});
    page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(error.message));
    const find = id => page.locator('#'+id);
    const show = async id => find(id).waitFor({state:'visible'});
    async function shot(name,w,h) {
      await page.setViewportSize({width:w,height:h});
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const overflow = await page.evaluate(() => document.body.scrollWidth > innerWidth+1);
      assert.equal(overflow,false,'horizontal overflow '+name);
      await page.screenshot({path:output+'/'+name+'.png',animations:'disabled'});
    }
    await page.goto(service.origin);
    await page.locator('.hero').waitFor();
    await shot('home-desktop',1370,912);
    await shot('home-phone',390,844);
    const files = ['macos-arm64.zip','windows-x64-setup.exe','linux-x64-setup.sh','macos-arm64-cli.zip','windows-x64-cli.zip','linux-x64-cli.tar.gz']
      .map((suffix,index)=>'Agrippa-'+(index < 3 ? version : cliVersion)+'-'+suffix);
    const downloads = process.env.AGRIPPA_TEST_DOWNLOADS;
    const release = downloads ? JSON.parse(readFileSync(join(downloads,'releases.json'),'utf8')) : {
      version, packages: ['macos','windows','linux','macos','windows','linux'].map((platform,index) => ({
        platform, kind:index < 3 ? 'desktop':'cli', version:index < 3 ? version : cliVersion,
        format:index === 1 || index === 2 ? 'installer' : 'archive',
        file:files[index], bytes:1024*1024*(index+1), sha256:'a'.repeat(64)
      })).concat([null, {platform:'linux',file:'other',bytes:1,sha256:'a'.repeat(64)}])
    };
    if (downloads) {
      assert.equal(release.version,version);
      assert.deepEqual(release.packages.map(p=>p.file).sort(),files.slice().sort());
      for (const item of release.packages) {
        const archive = join(downloads,item.file);
        assert.equal(statSync(archive).size,item.bytes);
        assert.equal(readFileSync(archive+'.sha256','utf8').trim(),item.sha256+'  '+item.file);
      }
    }
    let releasesOK = false;
    await page.route('**/downloads/releases.json', route => route.fulfill(releasesOK ? {json:release} : {status:503, json:{}}));
    await page.locator('#top a[href="#download"]').click();
    await show('retry');
    await show('install-command');
    assert.equal(await find('jump-cli').count(),0);
    releasesOK = true;
    await find('retry').click();
    const links=page.locator('#packages a[download]');
    await links.first().waitFor();
    assert.deepEqual((await links.evaluateAll(items=>items.map(a=>a.getAttribute('href')))).sort(),files.map(file=>'/downloads/'+file).sort());
    const ordered=await page.locator('#packages [data-kind]').evaluateAll(items=>items.map(i=>[i.dataset.kind,i.dataset.platform]));
    assert.deepEqual(ordered.map(i=>i[0]),['desktop','desktop','desktop','cli','cli','cli']);
    if (['linux','darwin','win32'].includes(process.platform)) assert.equal(ordered[0][1],{darwin:'macos',win32:'windows',linux:'linux'}[process.platform]);
    assert.match(await find('packages').textContent(),/Agrippa.exe/);
    assert.match(await find('packages').textContent(),/\.\/agrippa/);
    assert.match(await find('packages').textContent(),/终端智能体/);
    await page.locator('#packages summary').first().click();
    await page.locator('#packages details[open] code').waitFor({state:'visible'});
    for (const item of release.packages.filter(p=>files.includes(p?.file))) {
      const card = page.locator('#packages [data-platform="'+item.platform+'"][data-kind="'+item.kind+'"]');
      assert.equal(await card.locator('details code').textContent(),item.sha256);
      const link = card.locator('a[download]');
      assert.equal(await link.getAttribute('href'),'/downloads/'+item.file);
      assert((await link.textContent()).includes((item.bytes/1048576).toFixed(1)+' MiB'));
    }
    if (downloads) console.log('PASS local release manifest, filenames, displayed sizes and checksums');
    await shot('downloads-phone',360,812);
    await shot('downloads-desktop',1370,912);
    for (const [platform,agent] of [['windows','Windows NT 10.0; Win64; x64'],['linux','X11; Linux x86_64'],
        ['macos','Macintosh; Intel Mac OS X 10_15_7'],['mobile','iPhone; CPU iPhone OS 17_0 like Mac OS X']]) {
      const phone = platform === 'mobile';
      const visit = await browser.newPage({locale:'zh-CN',userAgent:'Mozilla/5.0 ('+agent+')',
        viewport:phone ? {width:375,height:812} : {width:1240,height:850}});
      try {
        await visit.route('**/downloads/releases.json',route=>route.fulfill({json:release}));
        await visit.goto(service.origin+'/#download');
        await visit.locator('#packages a[download]').first().waitFor();
        assert.equal(await visit.locator('#packages a[download]').count(),6);
        assert.match(await visit.locator('#install-command').textContent(),platform === 'windows' ? /install\.ps1/ : /install\.sh/);
        if (phone) {
          assert(await visit.locator('#mobile-download a').evaluate(link=>link.getBoundingClientRect().bottom < innerHeight));
          assert.equal(await visit.locator('#packages a[download]:not(.secondary)').count(),0);
        } else {
          const cards = visit.locator('#packages [data-kind=desktop]');
          assert.equal(await cards.first().getAttribute('data-platform'),platform);
          assert.equal(await cards.first().locator('a:not(.secondary)').count(),1);
          assert.equal(await visit.locator('#packages [data-kind=cli]').first().getAttribute('data-platform'),platform);
        }
        assert(await visit.evaluate(()=>document.body.scrollWidth <= innerWidth+1));
        await visit.screenshot({path:output+'/downloads-'+platform+'-client.png',animations:'disabled'});
      } finally { await visit.close(); }
    }
    const jump = find('jump-cli');
    await page.evaluate(()=>window.scrollTo(0,0));
    assert(await jump.evaluate(node=>node.getBoundingClientRect().bottom<=innerHeight));
    await jump.focus();
    await jump.press('Enter');
    await page.locator('#cli-title:focus').waitFor({state:'visible'});
    assert(await page.locator('.terminal-downloads a[download]').first().evaluate(a=>{
      const rect = a.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }));
    assert.equal(new URL(page.url()).hash,'#download');
    console.log('PASS installer priority for Windows, Linux, macOS, mobile chat and CLI keyboard shortcut');
    await page.locator('#top a[href="#home"]').first().click();
    await page.locator('.hero').waitFor();
    await page.setViewportSize({width:390,height:844});
    await page.locator('a[href="#register"]').first().click();
    await show('repeat');
    await shot('register',390,844);
    const password=randomBytes(18).toString('hex'), next=randomBytes(18).toString('hex');
    const username='portal_'+randomBytes(5).toString('hex');
    await find('username').fill(username);
    await find('password').fill(password);
    await find('repeat').fill('mismatch');
    await page.locator('#credentials [type=submit]').click();
    assert.match(await find('error').textContent(),/不一致/);
    await find('repeat').fill(password);
    await page.locator('#credentials [type=submit]').click();
    await show('logout');
    assert.equal(await page.evaluate(() => document.cookie),'');
    await shot('created',430,932);
    await page.locator('#top a[href="#devices"]').click();
    await page.locator('#devices .onboard').waitFor();
    await page.locator('#top a[href="#chat"]').click();
    await page.getByRole('heading',{name:'暂无可用电脑'}).waitFor();
    await page.locator('#top a[href="#devices"]').click();
    await service.startHost(username,password);
    await find('refresh').click();
    await page.locator('[data-rename]').first().click();
    await find('new-name').fill('书房电脑');
    await page.locator('#confirm [type=submit]').click();
    await page.getByRole('heading',{name:'书房电脑'}).waitFor();
    await shot('devices-tablet',1024,768);
    await page.locator('[data-remove]').first().click();
    await find('dismiss').click();
    await page.locator('[data-open-chat]').first().click();
    await page.locator('.thread').first().waitFor();
    assert.equal(await find('toast').isVisible(),false,'notices must not cross navigation');

    const signedIn = await browser.newPage({locale:'en-US',viewport:{width:390,height:844}});
    try {
      await signedIn.goto(service.origin+'/#chat');
      await signedIn.locator('#username').fill(username);
      await signedIn.locator('#password').fill(password);
      await signedIn.locator('#credentials [type=submit]').click();
      await signedIn.locator('.thread').first().waitFor();
      assert.match(await signedIn.locator('.host').innerText(),/书房电脑/);
      await signedIn.getByRole('button',{name:'Switch computer'}).click();
      await signedIn.getByRole('button',{name:/书房电脑/}).waitFor();
      assert.equal(await signedIn.locator('.thread').count(),0);
      await signedIn.locator('#language').click();
      await signedIn.getByRole('button',{name:/书房电脑/}).waitFor();
      await signedIn.locator('#top a[href="#account"]').click();
      await signedIn.locator('#logout').click();
      await signedIn.locator('#top a[href="#register"]').click();
      await signedIn.locator('#username').fill('other_'+randomBytes(5).toString('hex'));
      const otherPassword = randomBytes(18).toString('hex');
      await signedIn.locator('#password').fill(otherPassword);
      await signedIn.locator('#repeat').fill(otherPassword);
      await signedIn.locator('#credentials [type=submit]').click();
      await signedIn.locator('#logout').waitFor();
      await signedIn.locator('#top a[href="#chat"]').click();
      await signedIn.getByRole('heading',{name:'暂无可用电脑'}).waitFor();
      assert.equal(await signedIn.getByText('书房电脑').count(),0);
      assert.equal(await signedIn.locator('.thread').count(),0);
    } finally { await signedIn.close(); }
    await page.locator('.thread').first().click();
    await page.getByText('周五只有 15 分钟，演示怎么安排？',{exact:true}).waitFor();
    assert.doesNotMatch(await find('transcript').innerText(),/NOT_FOR_COMPANION/);
    assert.equal(await page.locator('#transcript time').count(),0,'undated history must not acquire a new time');
    await shot('read-phone',390,844);
    await shot('read-tablet',1024,768);
    await find('draft').fill('测试保留草稿');
    await page.locator('.thread').nth(1).click();
    await page.locator('.earlier').waitFor();
    for (let i=0;i<12 && await page.locator('.earlier').count();i++) {
      await page.locator('.earlier').click();
      await page.waitForTimeout(160);
    }
    await page.getByText('第一条消息',{exact:true}).waitFor();
    await page.locator('.thread').first().click();
    await page.locator('#transcript .bubble').first().waitFor();
    assert.equal(await find('draft').inputValue(),'测试保留草稿');
    await find('draft').fill('请补两句开场白。');
    await find('send').click();
    await page.getByText('Agrippa received · 请补两句开场白。',{exact:true}).waitFor();
    assert.equal(await page.locator('.thread').count(),3);
    const stamps = await page.locator('#transcript .bubble header time').evaluateAll(nodes => nodes.map(node => ({
      role:node.closest('article').classList.contains('user-line') ? 'user':'assistant',
      valid:!!node.title && node.textContent === new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'}).format(new Date(node.dateTime))
    })));
    assert.deepEqual(stamps,[{role:'user',valid:true},{role:'assistant',valid:true}]);
    await shot('chat-landscape',1180,820);
    await shot('chat-portrait',820,1180);
    await shot('chat-phone-landscape',852,393);
    await shot('chat-small',320,568);
    await find('back').click();
    await find('new-chat').click();
    await find('draft').fill('第二个会话');
    await find('send').click();
    await page.getByText('Agrippa received · 第二个会话',{exact:true}).waitFor();
    await find('back').click();
    await find('disconnect').click();
    await page.getByRole('button',{name:/书房电脑/}).waitFor();
    assert.equal(await page.locator('.thread').count(),0);
    await shot('computers-phone',375,812);
    const directory = '**/v1/devices';
    await page.route(directory,async route => {
      const response = await route.fetch();
      const {devices} = await response.json();
      const desktop = devices.find(d => d.chat_available);
      await route.fulfill({response,json:{devices:[desktop,
        {...desktop,id:'other',name:'另一台电脑'},
        {...desktop,id:'offline',name:'已离线的电脑',online:false},
        {...desktop,id:'private',name:'已关闭共享的电脑',chat_available:false,chat_public_key:null}]}});
    });
    await find('find').click();
    await page.getByRole('button',{name:/另一台电脑/}).waitFor();
    assert.equal(await page.locator('[data-computer]').count(),2);
    await page.getByRole('button',{name:/书房电脑/}).click();
    await page.locator('.thread').first().waitFor();
    await page.unroute(directory);

    const desktopState = () => page.evaluate(async () => (await (await fetch('/v1/devices')).json()).devices[0]);
    const original = await desktopState();
    await service.setSharing(false);
    const disabled = await desktopState();
    assert.equal(disabled.online,true);
    assert.equal(disabled.chat_available,false);
    assert.equal(disabled.chat_public_key,undefined);
    await find('reload').click();
    await page.getByRole('heading',{name:'暂无可用电脑'}).waitFor();
    assert.equal(await page.locator('.thread').count(),0);
    assert.equal(await find('transcript').count(),0);
    await service.setSharing(true);
    const resumed = await desktopState();
    assert.equal(resumed.id,original.id);
    assert.equal(resumed.chat_available,true);
    assert.notEqual(resumed.chat_public_key,original.chat_public_key);
    await find('find').click();
    await page.getByRole('button',{name:/书房电脑/}).click();
    await page.locator('.thread').first().waitFor();
    await page.locator('#top a[href="#account"]').click();
    await find('logout-others').click();
    await page.locator('#confirm [type=submit]').click();
    await page.locator('#dialog').waitFor({state:'hidden'});
    await page.locator('.setting summary').click();
    await find('existing').fill(password);
    await find('updated').fill(next);
    await find('repeat').fill(next);
    await page.locator('#change [type=submit]').click();
    await show('username');
    await find('username').fill(username);
    await find('password').fill(next);
    await page.locator('#credentials [type=submit]').click();
    await show('logout');
    await page.locator('#top a[href="#devices"]').click();
    await page.locator('[data-remove]').first().click();
    await page.locator('#confirm [type=submit]').click();
    await page.locator('#devices .onboard').waitFor();
    await find('logout').click();
    await page.locator('.hero').waitFor();
    await find('language').click();
    await page.getByText('Download Agrippa',{exact:false}).first().waitFor();
    await page.emulateMedia({colorScheme:'dark'});
    await shot('english-dark',1360,880);
    assert.deepEqual(errors,[]);
    console.log('PASS web signup, cookie, device rename/remove, same-account desktop chat, account isolation, device selection, unavailable desktop, reconnect, read, draft, pagination, chat, password rotation, sign out, download retry, release links, responsive views');
  } finally {
    await browser.close();
    service.close();
  }
})().catch(error=>{console.error(error.message.slice(0,900));process.exitCode=1;});
