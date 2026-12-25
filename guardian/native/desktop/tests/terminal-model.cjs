'use strict';

const {localModel}=require('./local-model.cjs');
async function start(){
  const model=await localModel((body,n)=>{
    const tools=body.tools.map(t=>t.function.name);
    if(!tools.includes('write_file')||!tools.includes('terminal'))throw Error('Missing agent tools');
    if(n===1)return {tool:'clarify',params:{questions:[{question:'Choose file contents',choices:['First','Second']}]}};
    if(n===2){
      if(!JSON.stringify(body.messages.at(-1)).includes('Second'))throw Error('Wrong answer');
      return {tool:'write_file',params:{path:'proof.txt',content:'Second\n'}};
    }
    if(n===3)return {tool:'read_file',params:{path:'proof.txt'}};
    if(n===4&&!JSON.stringify(body.messages.at(-1)).includes('Second'))throw Error('File not read');
    if(n===4)return {tool:'terminal',params:{command:'echo shell-check-728'}};
    if(n===5&&!JSON.stringify(body.messages.at(-1)).includes('shell-check-728'))throw Error('Shell did not run');
    return 'Verified file '+n;
  });
  model.seed(process.argv[2],process.argv[3],process.argv[4]);
  console.log(model.endpoint);
  process.stdin.resume();
  process.stdin.on('end',()=>model.close());
}
start();
