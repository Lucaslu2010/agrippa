'use strict';

const {lstat,open,writeFile} = require('node:fs/promises');
const {mkdtempSync,rmSync,constants} = require('node:fs');
const {randomUUID,createHash} = require('node:crypto');
const {homedir,tmpdir} = require('node:os');
const {basename,join} = require('node:path');
const {fileURLToPath} = require('node:url');

const {demand,fault} = require('./storage.cjs');

const fileLimit = 8;
const textLimit = 32768;
const imageLimit = 32 * 1024 * 1024;

function absoluteFile(path, platform) {
  if (typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) return null;
  if (platform === 'win32') return /^[a-z]:[\\/][^:]*$/i.test(path) ? path : null;
  return /^\/(?!\/)/.test(path) ? path : null;
}

function localPath(value, platform = process.platform) {
  if (typeof value !== 'string') return null;
  let path = value.trim().replace(/^(['"])(.*)\1$/,'$2');
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.host || url.search || url.hash) return null;
      path = fileURLToPath(url,{windows:platform === 'win32'});
    } catch { return null; }
  } else {
    if (/^~[\\/]/.test(path)) path = join(homedir(),path.slice(2));
    if (platform !== 'win32') path = path.replace(/\\ /g,' ');
  }
  return absoluteFile(path,platform);
}

function nativePaths(uris) {
  if (typeof uris !== 'string' || uris.length > textLimit) return [];
  const lines = uris.split(/\r?\n/).map(line=>line.trim()).filter(line=>line && !line.startsWith('#'));
  if (lines[0] === 'copy' || lines[0] === 'cut') lines.shift();
  return lines.map(line=>/^file:\/\//i.test(line) ? localPath(line) : null);
}

async function fingerprint(path,size,includeBytes = false) {
  const file = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await file.stat();
    demand(stat.isFile() && stat.size === size && size <= imageLimit,'attachment');
    const buffer = Buffer.allocUnsafe(includeBytes ? size : Math.min(size,128 * 1024));
    const hash = createHash('sha256');
    let offset = 0;
    while (offset < size) {
      const start = includeBytes ? offset : 0;
      const {bytesRead} = await file.read(buffer,start,Math.min(size-offset,buffer.length),offset);
      demand(bytesRead > 0,'attachment');
      hash.update(buffer.subarray(start,start + bytesRead));
      offset += bytesRead;
    }
    const after = await file.stat();
    demand(after.size === size && stat.mtimeMs === after.mtimeMs,'attachment');
    return {sha256:hash.digest('hex'),bytes:includeBytes ? buffer : undefined};
  } finally { await file.close(); }
}

function references(text,files = []) {
  demand(Array.isArray(files) && files.length <= fileLimit,'attachment');
  return files.map(({path,size,sha256})=>{
    demand(absoluteFile(path,process.platform) && text.includes(path) && Number.isSafeInteger(size) &&
      size >= 0 && (sha256 === undefined || /^[a-f0-9]{64}$/.test(sha256)),'attachment');
    return {path,size,...(sha256 && {sha256})};
  });
}

async function verifyFiles(files,requireDigest) {
  for (const {path,size,sha256} of files) {
    try {
      const stat = await lstat(path);
      demand(stat.isFile() && stat.size === size && (sha256 || !requireDigest),'attachment');
      if (sha256) demand((await fingerprint(path,size)).sha256 === sha256,'attachment');
    } catch { throw fault('attachment'); }
  }
}

class PastedFiles {
  constructor(nativeImage) { this.nativeImage = nativeImage; }

  async read({text = '', paths = [], uris, png} = {}) {
    if (uris !== undefined) {
      const values = nativePaths(uris);
      if (values.length > fileLimit) return {error:'tooMany'};
      const comparable = path => path && (process.platform === 'win32' ? path.replace(/\//g,'\\').toLowerCase() : path);
      const selected = new Set(values.map(comparable));
      if (!Array.isArray(paths) || values.length < paths.length ||
          paths.some(path=>!absoluteFile(path,process.platform) || !selected.has(comparable(path)))) {
        return {error:'unavailable'};
      }
      return this.batch(values);
    }
    if (paths?.length) return this.batch(paths);
    if (text) {
      if (typeof text !== 'string' || text.length > textLimit) return [];
      const result = await this.batch(text.trim().split(/\r?\n/).map(line=>localPath(line)));
      return Array.isArray(result) ? result : [];
    }
    try {
      if (!png?.byteLength || png.byteLength > imageLimit) return [];
      const image = this.nativeImage.createFromBuffer(Buffer.from(png));
      if (image.isEmpty()) return [];
      const data = image.toPNG();
      if (!data.length || data.length > imageLimit) return [];
      this.scratch ??= mkdtempSync(join(tmpdir(),'Agrippa-'));
      const file = join(this.scratch,'Paste-' + randomUUID().slice(0,8) + '.png');
      await writeFile(file,data,{flag:'wx',mode:0o600});
      return await this.batch([file]);
    } catch { return []; }
  }

  async batch(values) {
    if (!Array.isArray(values) || !values.length) return {error:'unavailable'};
    if (values.length > fileLimit) return {error:'tooMany'};
    const result = [];
    for (const value of values) {
      const path = absoluteFile(value,process.platform);
      if (!path) return {error:'unavailable'};
      const stat = await lstat(path).catch(()=>null);
      if (stat?.isDirectory()) return {error:'folder'};
      if (!stat?.isFile()) return {error:'unavailable'};
      const row = {path,name:basename(path),size:stat.size};
      if (stat.size <= imageLimit) {
        const preview = /\.(png|jpe?g|webp|bmp|gif|avif|tiff?|heic|heif)$/i.test(path);
        try {
          const {sha256,bytes} = await fingerprint(path,stat.size,preview);
          row.sha256 = sha256;
          if (!preview) { result.push(row); continue; }
          const image = this.nativeImage.createFromBuffer(bytes);
          if (!image.isEmpty()) {
            const {width,height} = image.getSize();
            const scale = Math.min(1,224 / Math.max(width,height));
            const preview = image.resize({width:Math.max(1,Math.round(width*scale)),
              height:Math.max(1,Math.round(height*scale))});
            row.thumbnail = 'data:image/png;base64,' + preview.toPNG().toString('base64');
          }
        } catch {}
      }
      result.push(row);
    }
    return result;
  }

  clear() {
    if (this.scratch) {
      rmSync(this.scratch,{recursive:true,force:true});
      this.scratch = null;
    }
  }
}
module.exports = {PastedFiles,localPath,references,verifyFiles};
