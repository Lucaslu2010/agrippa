'use strict';

const fs=require('node:fs');
const {homedir}=require('node:os');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const {createHash,randomBytes,createCipheriv,createDecipheriv,scryptSync}=require('node:crypto');
const {privateDir,demand}=require('../host/storage.cjs');

const magic=Buffer.from('Agrippa CLI key v1\0');
const valid=text=>/^[0-9a-f]{64}$/.test(text);

// Only the random vault key crosses the platform boundary, always over pipes.
function invoke(program,args,input){
  const result=spawnSync(program,args,{input,encoding:'utf8',windowsHide:true,timeout:30000});
  demand(result.status===0,'vault');
  return result.stdout.trim();
}
function dpapi(operation,bytes){
  const powershell=join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script=`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$result=[Security.Cryptography.ProtectedData]::${operation}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Write([Convert]::ToBase64String($result))`;
  const result=invoke(powershell,['-NoProfile','-NonInteractive','-Command',script],bytes.toString('base64'));
  demand(result,'vault');
  return Buffer.from(result,'base64');
}

function macKey(account,create){
  const service='dev.agrippa.terminal.vault';
  const read=()=>invoke('/usr/bin/security',['find-generic-password','-s',service,'-a',account,'-w']);
  try {return read();}
  catch(error){
    if(!create)throw error;
    const key=randomBytes(32).toString('hex');
    // No -U: a locked or unavailable existing item must never be replaced.
    invoke('/usr/bin/security',['-i'],`add-generic-password -s ${service} -a ${account} -w ${key}\n`);
    demand(read()===key,'vault');
    return key;
  }
}
function fileKey(directory,account,create){
  privateDir(directory);
  const path=join(directory,account);
  if(create&&!fs.existsSync(path))fs.writeFileSync(path,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  const info=fs.lstatSync(path);
  demand(info.isFile()&&info.nlink===1&&info.uid===process.getuid()&&!(info.mode&0o077)&&info.size===64,'vault');
  return fs.readFileSync(path,'utf8');
}

function deviceKey(root){
  const account=createHash('sha256').update(fs.realpathSync.native(root)).digest('hex');
  if(process.platform==='darwin')return create=>macKey(account,create);
  const dir=join(homedir(),'.local/share/agrippa-terminal/keys');
  return create=>fileKey(dir,account,create);
}

class Keyring {
  constructor(root,loadKey){
    this.automatic=!!root;
    this.windows=this.automatic&&!loadKey&&process.platform==='win32';
    if(this.automatic&&!this.windows)this.loadKey=loadKey||deviceKey(root);
  }
  isAsyncEncryptionAvailable(){return this.automatic||!!this.password;}
  unlock(password){this.password=password;}
  key(salt,create){
    if(!this.automatic)return scryptSync(this.password,salt,32);
    if(!this.secret){
      const text=this.loadKey(create);
      demand(valid(text),'vault');
      this.secret=Buffer.from(text,'hex');
    }
    return this.secret;
  }
  encryptStringAsync(value){
    if(this.windows)return Buffer.concat([magic,dpapi('Protect',Buffer.from(value))]);
    const prefix=this.automatic?magic:randomBytes(16),iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',this.key(prefix,true),iv);
    const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
    return Buffer.concat([prefix,iv,cipher.getAuthTag(),data]);
  }
  decryptStringAsync(bytes){
    const auto=bytes.subarray(0,magic.length).equals(magic);
    this.needsPassphrase=!auto;
    if(auto&&this.windows)return {result:dpapi('Unprotect',bytes.subarray(magic.length)).toString()};
    const offset=auto?magic.length:16;
    const key=auto?this.key(magic,false):scryptSync(this.password,bytes.subarray(0,16),32);
    if(this.automatic)this.password=undefined;
    const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(offset,offset+12));
    cipher.setAuthTag(bytes.subarray(offset+12,offset+28));
    const result=Buffer.concat([cipher.update(bytes.subarray(offset+28)),cipher.final()]).toString();
    return {result,shouldReEncrypt:this.automatic&&!auto};
  }
}
module.exports={Keyring,fileKey};
