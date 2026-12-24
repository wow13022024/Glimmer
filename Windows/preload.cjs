'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('glimmer',{
    glass:process.argv.includes('--glimmer-glass'),
    invoke:(action,arg)=>ipcRenderer.invoke('glimmer:action',action,arg),
    window:(cmd,value)=>ipcRenderer.invoke('glimmer:window',cmd,value),
    on:(fn)=>{
        const handler=(_event,name,data)=>fn(name,data);
        ipcRenderer.on('glimmer:update',handler);
        return ()=>ipcRenderer.removeListener('glimmer:update',handler);
    }
});
