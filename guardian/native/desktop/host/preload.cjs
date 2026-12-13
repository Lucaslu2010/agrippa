'use strict';

const {contextBridge,ipcRenderer} = require('electron');

if (process.isMainFrame) {
  let listening = false;
  contextBridge.exposeInMainWorld('agrippaDesktop',{
    postMessage({action,payload}) {
      ipcRenderer.send('desktop:action',{action,payload});
    },
    subscribe(receive,report,acknowledge) {
      if (listening) return;
      listening = true;
      ipcRenderer.on('desktop:view',(_event,state,connection)=>receive(state,connection));
      ipcRenderer.on('desktop:error',(_event,error)=>report(error));
      ipcRenderer.on('desktop:ack',(_event,action)=>acknowledge(action));
      ipcRenderer.send('desktop:ready');
    },
  });
}
