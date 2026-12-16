'use strict';
const {createServer}=require('node:http');
const {spawn}=require('node:child_process');
const fs=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const binary=resolve(process.argv[2]);
const app=process.argv[3];
const ui=app ? resolve(app,'Contents/Resources') : resolve(__dirname,'../..');
const runtime=app ? join(ui,'AgrippaRuntime') : ui;
const python=app ? join(runtime,'python-runtime/bin/python3') : resolve('.venvs/agrippa-harness/bin/python');
const media=resolve(process.env.AGRIPPA_REVIEW||'build/desktop-next/media');
fs.mkdirSync(media,{recursive:true});
const sample=fs.readFileSync(join(__dirname,'preview-project.html'));
const server=createServer((_req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(sample);
});
const root=fs.mkdtempSync(join(tmpdir(),'agrippa-webkit-'));
const project=join(root,'摄影社');
fs.mkdirSync(project);
server.listen(0,'127.0.0.1',()=>{
  const child=spawn(binary,[ui,media,project,python,
    'http://127.0.0.1:'+server.address().port,join(runtime,'project-terminal.py')],{stdio:'inherit',timeout:50000,env:{...process.env,HOME:root,CFFIXED_USER_HOME:root}});
  child.on('close',code=>{
    process.exitCode=code??1;
    server.close();
    server.closeAllConnections();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  });
});
