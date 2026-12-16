(function inspectPage(operation,record) {
  'use strict';
  const previous=globalThis.agrippaInspector;
  if (operation==='poll') return previous?.result || {cancelled:true};
  if (operation==='cancel') {
    previous?.stop();
    delete globalThis.agrippaInspector;
    return {cancelled:true};
  }
  const excluded='input,textarea,select,option,iframe,frame,object,embed,[contenteditable],[aria-hidden="true"]';
  const interactive='a,button,[role="button"],[role="link"],label,summary';
  function targetAt(x,y) {
    const hit=document.elementFromPoint(x,y);
    if (!hit || hit.closest(excluded)) return null;
    const target=hit.closest(interactive) || hit;
    if (target.matches('html,body')) return null;
    return target;
  }
  function path(element) {
    const parts=[];
    for (let node=element;node && node!==document.documentElement;node=node.parentElement) {
      if (parts.length>=16 || !/^[a-z][a-z0-9-]*$/.test(node.localName)) return '';
      if (/^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/.test(node.id) && document.querySelectorAll('#'+node.id).length===1) {
        parts.unshift(node.localName+'#'+node.id);
        break;
      }
      let index=1;
      for (let sib=node.previousElementSibling;sib;sib=sib.previousElementSibling) {
        if (sib.localName===node.localName) index++;
      }
      parts.unshift(node.localName+':nth-of-type('+index+')');
    }
    return parts.join(' > ');
  }
  function label(target) {
    if (!target || target.querySelector(excluded) || target.childElementCount>4 || target.childNodes.length>12) return '';
    return (target.innerText || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/gu,' ').trim().slice(0,140);
  }
  function box(rect) {
    return Object.fromEntries(['x','y','width','height'].map(key=>[key,Math.round(rect[key])]));
  }
  function current(selected) {
    if (!selected?.selector || selected.selector.length>1800) return null;
    const anchor=document.querySelector(selected.selector);
    if (!anchor || anchor.closest(excluded) || !anchor.getClientRects().length ||
        anchor.localName!==selected.tag || getComputedStyle(anchor).visibility!=='visible') return null;
    const rect=box(anchor.getBoundingClientRect());
    if (selected.kind==='area') {
      if (selected.viewport.width!==innerWidth ||
          Object.keys(rect).some(key=>Math.abs(rect[key]-selected.anchor[key])>2)) return null;
      return selected;
    }
    if (label(anchor)!==selected.text) return null;
    return {...selected,rect,viewport:{width:innerWidth,height:innerHeight}};
  }
  if (operation==='check') {
    const match=current(record);
    return match?{valid:true,record:match}:{valid:false};
  }
  if (operation!=='start') return {cancelled:true};
  previous?.stop();
  const shield=document.createElement('div');
  const ring=document.createElement('div');
  const listeners=new AbortController();
  const state=globalThis.agrippaInspector={result:{active:true},stop(){
    listeners.abort();
    shield.remove();
    ring.remove();
    state.result={cancelled:true};
  }};
  const style={position:'fixed',zIndex:'2147483647',boxSizing:'border-box',margin:'0',padding:'0',display:'block'};
  Object.assign(shield.style,style,{inset:'0',cursor:'crosshair',touchAction:'none',userSelect:'none',background:'transparent'});
  Object.assign(ring.style,style,{pointerEvents:'none',display:'none',outline:'2px solid #248565',
    background:'rgba(35,155,104,0.12)',borderRadius:'4px'});
  document.documentElement.append(shield,ring);
  let start;
  function hitAt(x,y) {
    shield.style.pointerEvents='none';
    const el=targetAt(x,y);
    shield.style.pointerEvents='auto';
    return el;
  }
  function area(a,b) {
    const width=Math.abs(a.x-b.x),height=Math.abs(a.y-b.y);
    return width>6 && height>6 ? {x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width,height} : null;
  }
  function highlight(rect) {
    if (!rect) {ring.style.display='none';return;}
    Object.assign(ring.style,{display:'block',left:rect.x+'px',top:rect.y+'px',width:rect.width+'px',height:rect.height+'px'});
  }
  function on(node,event,handle) {
    node.addEventListener(event,e=>{
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      handle(e);
    },{capture:true,signal:listeners.signal,passive:false});
  }
  on(window,'keydown',e=>{if (e.key==='Escape') state.stop();});
  on(shield,'pointerdown',e=>{
    if (e.button!==0) {state.stop();return;}
    start={x:e.clientX,y:e.clientY};
    shield.setPointerCapture(e.pointerId);
  });
  on(shield,'pointermove',e=>{
    const drag=start && area(start,e);
    highlight(drag || hitAt(e.clientX,e.clientY)?.getBoundingClientRect());
  });
  on(shield,'pointercancel',()=>state.stop());
  on(shield,'pointerup',e=>{
    if (!start) return;
    const drag=area(start,e), x=drag?drag.x+drag.width/2:e.clientX, y=drag?drag.y+drag.height/2:e.clientY;
    let el=hitAt(x,y);
    if (drag && !el) el=document.body;
    const selector=el && path(el);
    if (!el || !selector) {state.stop();state.result={error:'private'};return;}
    const anchor=box(el.getBoundingClientRect());
    const selection={kind:drag?'area':'element',tag:el.localName,selector,text:drag?'':label(el),
      rect:drag ? box(drag):anchor,anchor,viewport:{width:innerWidth,height:innerHeight}};
    state.stop();
    state.result={record:selection};
    highlight(selection.rect);
    document.documentElement.appendChild(ring);
    setTimeout(()=>ring.remove(),1200);
  });
  return state.result;
})
