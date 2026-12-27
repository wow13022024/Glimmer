'use strict';
const {contextBridge,ipcRenderer}=require('electron');
const chat=location.hash==='#chat';
// Only a real click or keyboard activation on the open confirmation can authorize this IPC.
let resetClick;
if(!chat)window.addEventListener('click',event=>{
    resetClick=event.isTrusted && event.target.matches?.('#resetDialog:modal #confirmReset') ? event:null;
},true);
contextBridge.exposeInMainWorld('glimmer',{
    invoke:async(action,arg,target)=>{
        if(action==='resetUsage'){
            if(!resetClick?.eventPhase)return;
            resetClick=null;
        }
        if(!chat || ['state','send','cancel','clear','readImage','thumbnail','saveImage'].includes(action))
            return ipcRenderer.invoke('glimmer:action',action,arg,target);
    },
    window:async(cmd,value)=>{
        if(!chat || ['chatDraft','mediaDraft','close','minimize'].includes(cmd) || (cmd==='chat' && value===false))
            return ipcRenderer.invoke('glimmer:window',cmd,value);
    },
    on:(fn)=>{
        const handler=(_event,name,data)=>fn(name,data);
        ipcRenderer.on('glimmer:update',handler);
        return ()=>ipcRenderer.removeListener('glimmer:update',handler);
    }
});
