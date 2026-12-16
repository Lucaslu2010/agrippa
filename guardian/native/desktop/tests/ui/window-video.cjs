'use strict';

const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {setTimeout:wait}=require('node:timers/promises');
const {join}=require('node:path');
const assert=require('node:assert/strict');

function recorder(directory) {
  const rate=10;
  let running,stopping=false,problem,start;
  async function capture(win) {
    const {width,height}=win.getContentBounds();
    const video=spawn('ffmpeg',['-loglevel','error','-nostdin','-n','-f','rawvideo','-pixel_format','bgra',
      '-video_size',width+'x'+height,'-framerate',String(rate),'-i','pipe:0','-vcodec','libx264',
      '-crf','16','-preset','veryfast','-threads','2','-pix_fmt','yuv420p',
      '-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2','-movflags','+faststart',join(directory,'desktop.mp4')],
      {stdio:['pipe','ignore','inherit']});
    const done=once(video,'close');
    video.stdin.on('error',e=>{problem=e;stopping=true;});
    async function raw(view,w,h) {
      const image=await view.capturePage(undefined,{stayAwake:true}).catch(error=>{
        if(error.message!=='UnknownVizError' && !view.isDestroyed())throw error;
      });
      if(!image || image.isEmpty())return null;
      const bytes=image.resize({width:w,height:h,quality:'best'}).toBitmap();
      assert.equal(bytes.length,w*h*4);
      return bytes;
    }
    let frames=0,previews=0;
    start=performance.now();
    try {
      while(!stopping) {
        const pixels=await raw(win.webContents,width,height);
        if(!pixels) {await wait(60);continue;}
        let valid=true;
        for(const view of win.contentView.children) {
          const child=view.webContents;
          if(child===win.webContents || !child || child.isDestroyed() || !view.getVisible())continue;
          const rect=view.getBounds();
          if(rect.width===0 || rect.height===0)continue;
          const guest=await raw(child,rect.width,rect.height);
          if(!guest || child.isDestroyed() || !view.getVisible()) {valid=false;break;}
          const {x,y,width:w,height:h}=rect;
          if(x<0 || y<0 || x+w>width || y+h>height)continue;
          for(let i=0;i<h;i++)guest.copy(pixels,((y+i)*width+x)*4,i*w*4,(i+1)*w*4);
          previews++;
        }
        if(!valid) {await wait(60);continue;}
        do {
          if(!video.stdin.write(pixels))await once(video.stdin,'drain');
          frames++;
        }while(frames<(performance.now()-start)*rate/1000-0.5);
        await wait(Math.max(0,start+frames*1000/rate-performance.now()));
      }
    } finally {
      video.stdin.end();
      const [code]=await done;
      assert.equal(code,0);
    }
    console.log('Captured',frames,'frames including',previews,'native page frames');
    assert.ok(previews>0);
  }
  return {
    start(win) {running=capture(win).catch(error=>{problem=error;});},
    cue(title) {console.log('cue',title,((performance.now()-start)/1000).toFixed(2));},
    async finish() {stopping=true; await running; if(problem)throw problem;},
  };
}
module.exports={recorder};
