'use strict';
const {contextBridge,ipcRenderer}=require('electron');
const chat=location.hash==='#chat';
// Only a real click or keyboard activation on the open confirmation can authorize this IPC.
let confirmClick;
const confirmSelector=chat?'#clearDialog:modal #confirmClear':'#resetDialog:modal #confirmReset';
window.addEventListener('click',event=>{
    confirmClick=event.isTrusted && event.target.matches?.(confirmSelector) ? event:null;
},true);
contextBridge.exposeInMainWorld('glimmer',{
    invoke:async(action,arg,target)=>{
        if(action==='resetUsage' || (action==='clear' && arg===true)){
            if(!confirmClick?.eventPhase)return;
            confirmClick=null;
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
