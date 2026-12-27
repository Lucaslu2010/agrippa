'use strict';

const readline=require('node:readline');
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const clean=text=>String(text??'').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ');
const glyphs=text=>Array.from(segmenter.segment(text),s=>s.segment);
const width=c=>/^[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\ufe0f/u.test(c)?2:1;
function wrap(value,cols) {
  const lines=[''];
  let x=0;
  for(const c of glyphs(clean(value))) {
    if(c==='\n'||x+width(c)>cols) {lines.push('');x=0;}
    if(c!=='\n'){lines[lines.length-1]+=c;x+=width(c);}
  }
  return lines;
}
const ansi=code=>'\x1b['+code+'m';
const reset=ansi(0),bold=ansi(1);
const cells=text=>glyphs(text).reduce((n,c)=>n+width(c),0);
function clip(text,limit){
  let value='',size=0;
  for(const {segment} of segmenter.segment(clean(text).replaceAll('\n',' '))){
    size+=width(segment);
    if(size>limit)break;
    value+=segment;
  }
  return value;
}
const fit=(text,limit)=>{
  const value=clip(text,limit);
  return value+' '.repeat(Math.max(0,limit-cells(value)));
};
const cancelled=Symbol('cancelled');

class Screen {
  constructor(input=process.stdin,out=process.stdout) {
    this.input=input;
    this.out=out;
    this.history=[];
    this.onKey=(s,k)=>this.key(s,k);
    this.onResize=()=>this.draw();
    this.lines=new Map();
    this.draft='';
    this.cursor=0;
    this.index=0;
    this.scroll=0;
    this.commands=[];
    this.notice='';
  }
  start() {
    const {input,out}=this;
    input.setRawMode(true);
    readline.emitKeypressEvents(input);
    input.on('keypress',this.onKey);
    out.on('resize',this.onResize);
    out.write('\x1b[?1049h\x1b[?2004h');
    input.resume();
    this.previous=null;
    this.active=true;
    this.draw();
  }
  stop() {
    if(!this.active)return;
    this.active=false;
    this.input.off('keypress',this.onKey);
    this.out.off('resize',this.onResize);
    this.input.setRawMode(false);
    this.input.pause();
    this.out.write('\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1049l');
  }
  set(text) {this.draft=text;this.cursor=text.length;this.index=0;this.draw();}
  status(text) {this.notice=text;this.draw();}
  async dialog(options) {
    const saved={draft:this.draft,cursor:this.cursor,scroll:this.scroll};
    const promise=Promise.withResolvers();
    this.modal={...options,...promise};
    this.scroll=0;
    this.set(options.initial||'');
    try {return await promise.promise;}
    finally {this.modal=null;Object.assign(this,saved);this.index=0;this.draw();}
  }
  async choose(title,items) {
    // Long confirmations need a scrollable review before the choices.
    const lines=wrap(title,Math.max(4,(this.out.columns||80)-6));
    if(lines.length>Math.max(2,(this.out.rows||24)-10)){
      await this.view('Review',title);
      title='Choose after review';
    }
    if(!items.length){this.status('No items available');throw cancelled;}
    const options=items.map((i,id)=>({...(typeof i==='string'?{label:i}:i),id}));
    return this.dialog({title,items:options,searchable:items.length>8});
  }
  ask(title,initial='',secret=false){return this.dialog({title,initial,secret});}
  async confirm(title) {if(await this.choose(title,['Cancel','Confirm'])!==1)throw cancelled;return true;}
  view(title,text) {return this.dialog({title,body:typeof text==='string'?text:JSON.stringify(text,null,2)});}
  options() {
    if(this.modal){
      const {items=[]}=this.modal;
      if(!this.modal.searchable||!this.draft)return items;
      const query=this.draft.toLowerCase();
      return items.filter(i=>(i.label+' '+(i.detail||'')).toLowerCase().includes(query));
    }
    if(!/^\/[\w-]*$/.test(this.draft))return [];
    const query=this.draft.toLowerCase();
    const prefix=this.commands.filter(c=>c.label.startsWith(query));
    if(prefix.length)return prefix.sort((a,b)=>Number(b.label===query)-Number(a.label===query));
    return this.commands.filter(c=>c.label.includes(query.slice(1))||c.detail.toLowerCase().includes(query.slice(1)));
  }
  async run(fn) {
    if(this.busy)return;
    this.busy=true;
    this.notice='';
    try {await fn();}
    catch(e){if(e!==cancelled)this.notice=this.error(e);}
    finally {this.busy=false;this.draw();this.idle?.();}
  }
  key(s,k={}) {
    if(!this.active||this.suspended)return;
    const name=k.name;
    if(name==='paste-start'){this.paste='';return;}
    if(this.paste!==undefined){
      if(name!=='paste-end'){this.paste+=(s??k.sequence??'');return;}
      s=clean(this.paste.replace(/\r\n?/g,'\n'));
      delete this.paste;
    }
    const m=this.modal, list=this.options();
    const ctrl=k.ctrl;
    if(name==='escape'||(ctrl&&name==='c')) {
      if(m)m.reject(cancelled);
      else if(this.draft)this.set('');
      else if(this.busy)this.status('Working…');
      else this.run(()=>name==='escape'?this.cancel():this.quit());
      return;
    }
    if(this.busy&&!m)return;
    if(!m&&ctrl&&name==='g')return void this.run(()=>this.submit('/heartbeat watch latest'));
    if(!m&&ctrl&&name==='p')return void this.run(()=>this.submit('/search'));
    if(!m&&ctrl&&name==='f')return void this.run(()=>this.submit('/attach'));
    if(!m&&ctrl&&name==='o')return void this.run(()=>this.submit('/settings'));
    if(name==='pageup'||name==='pagedown'||(m?.body!=null&&['up','down'].includes(name))){
      this.scroll=Math.max(0,this.scroll+(['pageup','up'].includes(name)?1:-1)*(m?.body!=null?-1:1)*
        (name.startsWith('page')?Math.max(1,this.out.rows-10):1));
    }else if(m?.body!=null){
      if(name==='return')m.resolve();
    }else if(list.length&&(name==='up'||name==='down'||name==='tab')){
      this.index=(this.index+(name==='up'||k.shift?-1:1)+list.length)%list.length;
    }else if(name==='return'&&!k.meta&&!k.shift){
      if(m){
        if(m.items&&!list.length)return;
        m.resolve(m.items?list[this.index].id:this.draft);
        return;
      }
      const item=list[this.index];
      const line=item?item.label:this.draft.trim();
      if(!line)return;
      const original=this.draft;
      this.set('');
      this.scroll=0;
      this.historyIndex=undefined;
      this.run(async()=>{
        try {
          await this.submit(line);
          if(!line.startsWith('/'))this.history.push(line);
        } catch(e) {if(!line.startsWith('/')||line.startsWith('/goal ')||line.startsWith('//'))this.set(original);throw e;}
      });
      return;
    }else if(m?.items&&!m.searchable){
      return;
    }else if(ctrl&&name==='d'&&!m&&!this.draft)return void this.run(()=>this.quit());
    else if(!m&&['up','down'].includes(name)){
      if(this.historyIndex==null)this.stash=this.draft;
      this.historyIndex=Math.min(this.history.length,Math.max(0,(this.historyIndex??this.history.length)+(name==='up'?-1:1)));
      this.set(this.history[this.historyIndex]??this.stash);
    }else{
      const left=this.draft.slice(0,this.cursor),right=this.draft.slice(this.cursor);
      const prev=()=>glyphs(left).at(-1)?.length||0,next=()=>glyphs(right)[0]?.length||0;
      if(name==='left')this.cursor-=prev();
      else if(name==='right')this.cursor+=next();
      else if(name==='home'||ctrl&&name==='a')this.cursor=0;
      else if(name==='end'||ctrl&&name==='e')this.cursor=this.draft.length;
      else if(name==='backspace'||ctrl&&['u','w'].includes(name)){
        this.cursor=ctrl&&name==='u'?0:ctrl&&name==='w'?left.replace(/\S*\s*$/,'').length:this.cursor-prev();
        this.draft=left.slice(0,this.cursor)+right;
      }else if(name==='delete')this.draft=left+right.slice(next());
      else if(ctrl&&name==='k')this.draft=left;
      else {
        const add=(name==='return'||ctrl&&name==='j')?'\n':!ctrl&&!k.meta&&s?clean(s):'';
        if(!add||this.draft.length+add.length>131072)return;
        this.draft=left+add+right;
        this.cursor+=add.length;
      }
      this.index=0;
    }
    this.draw();
  }
  draw() {
    if(!this.active||this.suspended||this.scheduled)return;
    this.scheduled=setImmediate(()=>{this.scheduled=null;if(this.active&&!this.suspended)this.paint();});
  }
  paint(){
    const cols=Math.max(8,(this.out.columns||80)-2),rows=Math.max(1,this.out.rows||24);
    const m=this.modal,list=this.options(),view=this.snapshot();
    const color=(dark,light)=>ansi('38;5;'+(view.light?light:dark));
    const muted=color(246,240),jade=color(79,23),brass=color(222,130),blue=color(111,25),red=color(210,124);
    const focus=ansi(view.light?'48;5;23;38;5;231;1':'48;5;115;38;5;234;1');
    const paper=ansi(view.light?'48;5;189;38;5;17':'48;5;24;38;5;231');
    const edge=(label,tone=jade)=>{
      const name=clip(label,cols-6);
      return tone+'╭─ '+bold+name+reset+tone+' '+'─'.repeat(cols-5-cells(name))+'╮';
    };
    const base=(tone=jade)=>tone+'╰'+'─'.repeat(cols-2)+'╯';
    const state=m?.items?'Choose':m?.body!=null?'Reading':m?'Input':this.busy?'Working':view.state||'Ready';
    const badge=(cols>=54&&view.profile?clip(view.profile,16)+'   ':'')+'● '+state;
    const brand=cols>=43?'▥  A G R I P P A   '+view.version:'▥ Agrippa';
    const header=[brass+bold+fit(brand,cols-cells(badge))+reset+(state==='Ready'?jade:brass)+badge];
    if(rows>=10){
      const model=clip(view.model,Math.floor(cols*.45));
      header.push(muted+fit(view.folder,cols-cells(model)-1)+' '+jade+model);
    }
    const note=[this.notice,view.progress].filter(Boolean).join('  ·  ');
    const context=view.context&&cols>=54?'  '+view.context:'';
    const caption=view.title&&cols>=32?'─ '+clip(view.title,Math.floor(cols*.6))+' ':'';
    if(rows>=7)header.push(note?brass+clip(note,cols):muted+caption+'─'.repeat(cols-cells(caption+context))+context);
    const footer=m?.body!=null?'↑ ↓ scroll   Enter close   Esc back':
      m?.items||list.length?'↑ ↓ move   Enter select   Esc back'+(m?.searchable?'   Type to filter':''):
      m?'Enter accept   Esc cancel':view.hints;
    const tail=rows>=6?[' '+muted+clip(footer,cols-1)]:[];
    const modalText=m?.body!=null;
    const editing=!modalText&&(!m?.items||m.searchable);
    const band=[];
    let x=0,y=0;
    if(editing){
      const text=m?.secret?'•'.repeat(this.draft.length):this.draft;
      const space=cols-4;
      const before=wrap(text.slice(0,this.cursor),space);
      x=cells(before.at(-1));
      if(x===space){before.push('');x=0;}
      const input=wrap(text,space);
      if(before.length>input.length)input.push('');
      const height=Math.max(1,Math.min(5,rows-10));
      const start=Math.max(0,before.length-height);
      const focusName=m?.items?'Filter':m?m.title:'Message';
      if(rows>=5)band.push(edge(focusName));
      y=band.length+before.length-1-start;
      for(const line of input.slice(start,start+height)){
        const field=!text&&!m?muted+fit(view.placeholder,space):reset+fit(line,space);
        band.push(jade+'│ '+field+jade+' │');
      }
      if(rows>=5)band.push(base());
    }
    const panel=[];
    const budget=rows-tail.length-band.length-header.length;
    if(list.length||m?.items){
      const title=m?.title||'Commands';
      const lines=wrap(title,cols-4);
      const count=list.length?'  '+(this.index+1)+'/'+list.length:'';
      const full=lines.length>1||cells(title+count)>cols-6;
      panel.push(edge((full?'Choose':title)+count,brass));
      if(full)for(const line of lines)panel.push(brass+'│ '+reset+fit(line,cols-4)+brass+' │');
      const limit=Math.max(1,Math.min(9,budget-panel.length-1));
      const top=Math.max(0,Math.min(this.index-Math.floor(limit/2),list.length-limit));
      const visible=list.slice(top,top+limit);
      const labelWidth=Math.min(Math.floor(cols*.42),Math.max(0,...visible.map(i=>cells(clip(i.label,cols)))));
      visible.forEach(({label,detail},i)=>{
        const active=i+top===this.index;
        const room=cols-6;
        const name=detail&&room>labelWidth+5?fit(label,labelWidth)+'  ':fit(label,room);
        const info=fit(detail,room-cells(name));
        panel.push(brass+'│'+(active?focus+' ◆ ':reset+'   ')+name+(active?'':muted)+info+' '+reset+brass+'│');
      });
      if(!list.length)panel.push(brass+'│ '+muted+fit('No matches',cols-4)+brass+' │');
      panel.push(base(brass));
    }
    const body=[];
    if(modalText){
      body.push(...wrap(m.body,cols-4).map(s=>jade+'│ '+reset+fit(s,cols-4)+jade+' │'));
      header.push(edge(m.title));
      panel.push(base());
    } else {
      if(!view.messages.some(([role])=>role==='assistant'||role==='user')&&!m&&!list.length&&cols>=46&&rows>=19){
        body.push('',brass+'  ╱╲   '+bold+'Start a task',brass+' ╱──╲  '+reset+muted+'Describe the work in the message box.',
          brass+' ║  ║  '+reset+jade+'/sessions'+muted+'  Resume a conversation',
          brass+' ╨──╨  '+reset+jade+'/settings'+muted+'  Models and permissions',
          '       '+jade+'/help'+muted+'      All commands','');
      }
      const next=new Map();
      if(this.prevCols!==cols)this.lines.clear();
      this.prevCols=cols;
      for(const [role,value,state] of view.messages){
        if(role==='tool'){
          const mark={completed:'✓',failed:'×',running:'…',interrupted:'!'}[state]||'·';
          body.push((state==='failed'?red:brass)+'  '+mark+' TOOL  '+reset+muted+clip(value,cols-10));
          continue;
        }
        const user=role==='user',agent=role==='assistant';
        const indent=user&&cols>=52?4:0;
        const size=cols-indent-4;
        const key=role+'\n'+value;
        const lines=this.lines.get(key)||wrap(value,size);
        next.set(key,lines);
        if(!view.compact&&body.length&&(user||agent))body.push('');
        if(user){
          const pad=' '.repeat(indent);
          body.push(pad+blue+'╭─ '+bold+'YOU'+reset+blue+' '+'─'.repeat(size-4)+'╮');
          for(const line of lines)body.push(pad+blue+'│'+paper+' '+fit(line,size)+' '+reset+blue+'│');
          if(!view.compact)body.push(pad+blue+'╰'+'─'.repeat(size+2)+'╯');
        }else if(agent){
          body.push(jade+bold+'◆ AGRIPPA');
          for(const line of lines)body.push(jade+'│ '+reset+line);
        }else{
          for(const line of lines)body.push(brass+'◇ '+reset+muted+line);
        }
      }
      this.lines=next;
    }
    const room=Math.max(0,rows-header.length-tail.length-panel.length-band.length);
    this.scroll=Math.min(this.scroll,Math.max(0,body.length-room));
    const offset=modalText?this.scroll:Math.max(0,body.length-room-this.scroll);
    const lines=body.slice(offset,offset+room);
    while(lines.length<room)lines.push(modalText?jade+'│'+' '.repeat(cols-2)+'│':'');
    const current=[...header,...lines,...panel,...band,...tail].slice(-rows);
    const cursor=Math.max(1,rows-tail.length-band.length+y+1);
    const frame=current.map((line,i)=>{
      if(this.previous?.[i]===line&&this.previousCols===cols&&this.previous.length===rows)return '';
      let used=0,value='';
      for(const chunk of line.split(/(\x1b\[[\d;]*m)/)){
        if(chunk.startsWith('\x1b')){value+=chunk;continue;}
        for(const c of glyphs(chunk)){used+=width(c);if(used<=cols)value+=c;}
      }
      return '\x1b['+(i+1)+';1H'+reset+'\x1b[2K '+value;
    }).join('');
    this.previous=current;
    this.previousCols=cols;
    this.out.write('\x1b[?25l'+frame+reset+(editing?'\x1b['+cursor+';'+(4+x)+'H\x1b[?25h':''));
  }
}
module.exports={Screen,clean,wrap,cancelled};
