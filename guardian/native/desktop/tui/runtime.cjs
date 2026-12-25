'use strict';

const fs = require('node:fs');
const {join,dirname,resolve} = require('node:path');
const {spawn,spawnSync} = require('node:child_process');
const {Keyring}=require('./keyring.cjs');
const {privateDir} = require('../host/storage.cjs');

const assets = resolve(__dirname,'..');
const win = process.platform === 'win32';
const mac = process.platform === 'darwin';

function runtime(root,device) {
  const bundled = join(dirname(device),'resources/runtime');
  const apple = resolve(dirname(device),'../Resources/AgrippaRuntime');
  const installed = process.env.AGRIPPA_TUI_RUNTIME || (mac ?
    (fs.existsSync(join(apple,'python-runtime')) ? apple : '/Applications/Agrippa.app/Contents/Resources/AgrippaRuntime') : bundled);
  const paths = {device,launch:join(assets,'launch.py')};
  const source = join(assets,'source');
  paths.source = fs.existsSync(source) ? source : join(installed,'source');
  const python = join(installed,mac?'python-runtime/bin/python3':win?'python/python.exe':'python/bin/python3.13');
  if (fs.existsSync(python)) {
    paths.python = python;
    paths.packages = join(installed,mac?'python-site-packages':'packages');
    return paths;
  }
  const lock = join(assets,mac?'requirements-0.3.1.lock':'requirements.lock');
  if (!fs.existsSync(lock)) return paths;
  const packages = join(root,'packages-'+require('node:crypto').createHash('sha256').update(fs.readFileSync(lock)).digest('hex').slice(0,16));
  const commands=win?[['py','-3.13'],['python']]:[['python3.13'],['python3']];
  const result=commands.map(([command,...args])=>spawnSync(command,[...args,'-I','-X','utf8','-c',
    'import sys; print(sys.executable); sys.exit(sys.version_info[:2] != (3,13))'],{encoding:'utf8',windowsHide:true}))
    .find(p=>p.status===0);
  if (result) {
    paths.python=result.stdout.trim();
    if (fs.existsSync(packages)) paths.packages=packages;
    else paths.install=async()=>{
      const tmp=fs.mkdtempSync(join(root,'.install-'));
      try {
        const ok=await new Promise(resolve=>{
          const child=spawn(paths.python,['-I','-m','pip','--isolated','install','--disable-pip-version-check',
            '--only-binary=:all:','--no-deps','--require-hashes','--no-compile','--target',tmp,'-r',lock],
            {stdio:'ignore',windowsHide:true});
          child.on('error',()=>resolve(false));
          child.on('close',code=>resolve(code===0));
        });
        if (!ok) throw Error('Package setup failed. Check Python 3.13, pip and network access.');
        fs.renameSync(tmp,packages);
        paths.packages=packages;
      } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
    };
  }
  return paths;
}

function claim(root) {
  privateDir(root);
  const lock=join(root,'terminal.pid');
  if (fs.existsSync(lock)) {
    const pid=Number(fs.readFileSync(lock,'utf8'));
    try { process.kill(pid,0); throw Error('Profile in use'); }
    catch (error) {
      if (error.code!=='ESRCH') throw Error('This CLI profile is in use. Set AGRIPPA_TUI_HOME for another profile.');
    }
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  process.once('exit',()=>fs.rmSync(lock,{force:true}));
}
module.exports={runtime,Keyring,claim};
