'use strict';
// The isolated preload only handles local menu commands. No backend or window API is exposed.
const {ipcRenderer}=require('electron');
const send=id=>ipcRenderer.send('tray:action',id);
window.addEventListener('DOMContentLoaded',()=>{
    const menu=document.querySelector('[role=menu]');
    ipcRenderer.on('tray:state',(_event,{items,dark})=>{
        document.documentElement.classList.toggle('dark',dark);
        for(const [index,{id,label,enabled}] of items.entries()){
            let button=menu.children[index];
            if(!button){
                button=document.createElement('button');
                button.setAttribute('role','menuitem');
                button.tabIndex=-1;
                button.addEventListener('click',()=>send(id));
                menu.append(button);
            }
            button.textContent=label;
            button.disabled=!enabled;
        }
    });
    menu.addEventListener('pointermove',()=>{
        if(menu.contains(document.activeElement))document.activeElement.blur();
    });
    window.addEventListener('keydown',event=>{
        const buttons=[...menu.querySelectorAll('button:enabled')];
        const i=buttons.indexOf(document.activeElement);
        let next;
        switch(event.key){
            case 'Escape':case 'Tab':event.preventDefault();send('close');return;
            case 'Home':next=0;break;
            case 'End':next=buttons.length-1;break;
            case 'ArrowDown':next=(i+1)%buttons.length;break;
            case 'ArrowUp':next=i<=0?buttons.length-1:i-1;break;
            default:return;
        }
        event.preventDefault();
        buttons[next]?.focus();
    });
    window.addEventListener('pointerdown',event=>{if(!menu.contains(event.target))send('close');});
    window.addEventListener('contextmenu',event=>event.preventDefault());
});
