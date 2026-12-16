'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtemp,writeFile,rm,readFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {pathToFileURL} = require('node:url');
const digest = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
const {PastedFiles,localPath} = require('../host/pasted-files.cjs');

test('local pasted paths cover Windows copy-as-path, POSIX, escaped spaces and local file URLs', () => {
  assert.equal(localPath('"C:\\Photos\\my photo.jpg"','win32'),'C:\\Photos\\my photo.jpg');
  assert.equal(localPath('file:///C:/Photos/my%20photo.jpg','win32'),'C:\\Photos\\my photo.jpg');
  assert.equal(localPath('file://localhost/Users/%E6%B5%8B%20%E8%AF%95.png','linux'),'/Users/测 试.png');
  assert.equal(localPath("'/tmp/hello world.txt'",'linux'),'/tmp/hello world.txt');
  assert.equal(localPath('/tmp/hello\\ world.txt','linux'),'/tmp/hello world.txt');
  for (const value of ['notes.txt','https://example.test/cat.jpg','file://remote/test.txt','file:////remote/test',
       '/file\0.pdf','file:///foo%0Abar','file:///x?y','//host/private','\\\\server\\share\\doc.pdf','\\\\?\\C:\\a',
       'file://someone@localhost/tmp/readme','file:///tmp/%ZZ','Please read /tmp/notes']) {
    for (const platform of ['win32','linux']) assert.equal(localPath(value,platform),null,value);
  }
});

test('pasted documents expose only metadata, invalid batches preserve original text', async t => {
  const root = await mkdtemp(join(tmpdir(),'agrippa-file-preview-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file = join(root,'文件 #1.txt'), photo = join(root,'test.png');
  await writeFile(file,'private contents');
  await writeFile(photo,'invalid');
  const pasted = new PastedFiles({createFromBuffer:()=>({isEmpty:()=>true})});
  t.after(()=>pasted.clear());
  const doc = {path:file,name:'文件 #1.txt',size:16,sha256:digest('private contents')};
  assert.deepEqual(await pasted.read({paths:[file]}),[doc]);
  if (process.platform !== 'win32') {
    const literal = join(root,'my\\ report.txt ');
    await writeFile(literal,'exact');
    const row = {path:literal,name:'my\\ report.txt ',size:5,sha256:digest('exact')};
    assert.deepEqual(await pasted.read({paths:[literal]}),[row]);
    assert.deepEqual(await pasted.read({text:pathToFileURL(literal).href}),[row]);
  }
  assert.deepEqual(await pasted.read({text:'"' + file + '"\r\n' + pathToFileURL(photo).href + '\r\n'}),
    [doc,{path:photo,name:'test.png',size:7,sha256:digest('invalid')}]);
  for (const text of [root,file+'.missing',file+'\nmore',Array(9).fill(file).join('\n')])
    assert.deepEqual(await pasted.read({text}),[]);
  pasted.clear();
  assert.equal(await readFile(file,'utf8'),'private contents');
});

test('clipboard bitmaps have a temporary private path and a bounded preview',async t => {
  const pixels = Buffer.from('fixture');
  const image = {
    isEmpty:()=>false, toPNG:()=>pixels, getSize:()=>({width:1200,height:600}),
    resize:size=>{ assert.deepEqual(size,{width:224,height:112}); return {toPNG:()=>Buffer.from('preview')}; },
  };
  const pasted = new PastedFiles({createFromBuffer:()=>image});
  t.after(()=>pasted.clear());
  const [row] = await pasted.read({png:pixels});
  assert.match(row.name,/^Paste-[a-f0-9]{8}\.png$/);
  assert.equal(row.thumbnail,'data:image/png;base64,'+Buffer.from('preview').toString('base64'));
  assert.deepEqual(await readFile(row.path),pixels);
  pasted.clear();
  await assert.rejects(readFile(row.path),{code:'ENOENT'});
});
