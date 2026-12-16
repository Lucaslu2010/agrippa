'use strict';

const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {localModel}=require('../local-model.cjs');

function runModel() {
  const list=(first,second)=>({tool:'todo_list',params:{todos:[
    {id:'where',content:'确定报名位置',status:first},
    {id:'page',content:'更新招新页',status:second}
  ]}});
  const turns=[
    list('pending','pending'),
    {tool:'clarify',params:{question:'报名按钮放在哪里？',choices:['首屏','底部']}},
    list('completed','in_progress'),
    {tool:'write_file',params:{path:'index.html',content:'<footer><button>立即报名</button></footer>\n'}},
    list('completed','completed'),
    '招新页已经写好。报名按钮放在底部。',
    '页脚有一枚报名按钮。',
    '网页最下面有个报名入口。',
    '再次确认，按钮在最下方。'
  ];
  return turns;
}

function build(target,contents,preview) {
  const binary=join(contents,'MacOS','MacTurn');
  fs.mkdirSync(join(contents,'MacOS'),{recursive:true});
  const resources=join(contents,'Resources');
  fs.mkdirSync(resources);
  const packaged=join(preview,'Contents','Resources');
  for (const name of ['GuardianUI.html','GuardianUI']) fs.cpSync(join(packaged,name),join(resources,name),{recursive:true});
  fs.symlinkSync(join(packaged,'AgrippaRuntime'),join(resources,'AgrippaRuntime'),'dir');
  fs.writeFileSync(join(contents,'Info.plist'),[
    '<plist version="1.0"><dict>',
    '<key>CFBundleExecutable</key><string>MacTurn</string>',
    '<key>CFBundleIdentifier</key><string>dev.guardian.desktop.test.turn</string>',
    '<key>CFBundlePackageType</key><string>APPL</string>',
    '<key>NSHighResolutionCapable</key><true/>',
    '</dict></plist>'
  ].join('\n'));
  if(target) fs.copyFileSync(target,binary);
  else {
    const args=JSON.parse(execFileSync('python3',['-IB','-c',
      "import json,runpy; spec=runpy.run_path('scripts/build-native-acceptance.py'); print(json.dumps([*spec['FLAGS'],*map(str,spec['SOURCES'])]))"],
      {encoding:'utf8'}));
    execFileSync('swiftc',['-parse-as-library','-D','GUARDIAN_UI_ACCEPTANCE',...args,
      'native/macos/tests/TurnWindowTests.swift','-o',binary],{stdio:'inherit',timeout:120000});
  }
  return binary;
}

async function run() {
  assert.equal(process.platform,'darwin');
  const preview=resolve(process.argv[2]);
  const output=resolve(process.env.AGRIPPA_REVIEW||'build/desktop-next/media');
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'agrippa-mac-turn-')));
  const project=join(root,'摄影社');
  let model;
  try {
    fs.mkdirSync(output,{recursive:true});
    fs.mkdirSync(project);
    const binary=build(process.argv[3],join(root,'MacTurn.app','Contents'),preview);
    const turns=runModel();
    let active=false;
    model=await localModel((_,i)=>{
      if(i===4 && !active) model.pause();
      return turns[i-1]||'unexpected';
    });
    model.seed(join(root,'.guardian','harness-local'));
    const child=spawn(binary,[model.endpoint,root,output],{
      cwd:root,stdio:['ignore','pipe','inherit'],timeout:85000,
      env:{HOME:root,CFFIXED_USER_HOME:root,TMPDIR:root,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}
    });
    let text='';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',part=>{
      process.stdout.write(part);
      text+=part;
      if (!active && text.includes('EXECUTING\n')) {
        active=true;
        model.release();
      }
    });
    const [code]=await once(child,'close');
    assert.equal(code,0,'Native window exit, model calls '+model.calls.length);
    assert.equal(model.calls.length,turns.length);
    assert.ok(active);
    assert.ok(model.calls[0].messages.some(m=>m.content?.includes?.('Choose planning mode yourself')));
    const answer=model.calls[2].messages.at(-1);
    assert.equal(answer.role,'tool');
    assert.match(answer.content,/底部/);
    assert.equal(model.calls[2].messages.filter(m=>m.role==='user').length,1);
    for(const i of [6,7,8]) {
      const messages=model.calls[i].messages;
      assert.equal(messages.filter(m=>m.role==='user').length,i===8?2:1);
      assert.match(messages.at(-1).content,/换个说法，描述底部的按钮/);
      assert.doesNotMatch(JSON.stringify(messages),/招新页已经写好|页脚有一枚报名按钮/);
    }
    assert.match(JSON.stringify(model.calls[8].messages),/网页最下面有个报名入口/);
    assert.ok(model.calls.every(body=>!JSON.stringify(body.messages).includes('请保留这条草稿')));
    assert.equal(fs.readFileSync(join(project,'index.html'),'utf8'),turns[3].params.content);
    console.log('PASS packaged local runtime, one original answer delivered to the model, 9 calls across versions, file bytes verified, no unsent draft in any request');
  } finally {
    model?.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:140});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
