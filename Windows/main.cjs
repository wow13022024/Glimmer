'use strict';
const {app, BrowserWindow, Menu, Tray, ipcMain, clipboard, nativeTheme, screen, powerMonitor, dialog, nativeImage, safeStorage, shell}=require('electron');
const path=require('node:path');
const {existsSync,readFileSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
const {Backend}=require('./backend.cjs');
const {alias}=require('./lan.cjs');

const name='Glimmer';
const project='https://github.com/wow13022024/Glimmer';
const feedback='mooebing@gmail.com';
const appVersion=()=>app.isPackaged ? app.getVersion():require('../version.json').version;
const appId='local.mooebing.glimmer';
const file=path.join(__dirname,'index.html');
const trayFile=path.join(__dirname,'tray.html');
const mainURL=pathToFileURL(file).href,chatURL=mainURL+'#chat';
const chatHeight=350;
const chatActions=new Set(['state','send','cancel','clear','readImage','thumbnail','saveImage']);
const actions=new Set(['state','initialize','scan','addService','select','context','imageSettings','start','stop','addFolder','removeFolder','share','resetShareKey','launchAtLogin','autoConnect','hideTrayIcon','hideTaskbarIcon','resetUsage','autoCheckUpdates','reasoningEffort','idleEnabled','idleMinutes','unifiedAccess','oneShare','resetOneShareKey']);
let win, tray, backend, updater, shuttingDown=false, finished=false, picked=null;
let chat=null,chatOpen=false,chatReady=false,mediaDraft=null,resettingUsage=false;
let trayIcon, trayPhase='', trayStatus='', trayBorrowed=false, trayStopTimer, popup, taskbarHidden=false;
const phases={off:'已停止',loading:'正在加载',ready:'运行中',stopping:'正在停止'};
function loginItem(enabled){
    if(!app.isPackaged)return false;
    // Electron parses this lookup as a command line. Quote even when passing
    // only an executable so a space in the user profile doesn't split its path.
    const read=()=>app.getLoginItemSettings({path:'"'+process.execPath+'"',args:[]}).launchItems
        .some(item=>item.scope==='user' && item.name===appId && !item.args.length && item.enabled);
    const active=read();
    if(typeof enabled!=='boolean' || active===enabled)return active;
    app.setLoginItemSettings({name:appId,path:process.execPath,args:[],openAtLogin:enabled,enabled});
    return read();
}
function show(){
    if (!win || win.isDestroyed()) return;
    if(win.isMinimized())win.restore();
    win.show();
    win.focus();
    restorePanels();
}
function closeWindow(){
    chat?.hide();
    if(tray)win.hide();
    else win.minimize();
}
function chatState({phase,selected,conversationId,turns,imageHistory,replyId,generating,error}){
    return {phase,selected:selected && {id:selected.id,name:selected.name,conversationId,imageMode:selected.imageMode,imageLimit:selected.imageLimit},
        turns,...(imageHistory && {imageHistory}),replyId,generating,error};
}
// Full snapshots bootstrap a fresh renderer. Only pushed states acknowledge
// a catalog change — an async action's return value may be discarded.
let sentCatalog;
function mainState(state,full=false){
    const draft=mediaDraft && mediaDraft===(state.conversationId ?? state.selected?.id);
    const output={...state,turns:[]};
    if(state.selected?.imageMode && (state.turns?.length || draft))output.imageHistory=true;
    if(!full && sentCatalog!==undefined && sentCatalog===state.catalogRevision)delete output.models;
    return output;
}
function sendMainState(state){
    win.webContents.send('glimmer:update','state',mainState(state));
    sentCatalog=state.catalogRevision;
}
function setMediaDraft(id){
    if(id===mediaDraft || !(id===null || typeof id==='string'))return;
    mediaDraft=id;
    if(!shuttingDown && !win.isDestroyed())sendMainState(backend.snapshot());
}
function emit(event,data){
    if(event!=='reply' && win && !win.isDestroyed()){
        if(event==='state')sendMainState(data);
        else win.webContents.send('glimmer:update',event,data);
    }
    if(chatReady && chat && !chat.isDestroyed() && ['state','reply','chat'].includes(event))
        chat.webContents.send('glimmer:update',event,event==='state'?chatState(data):data);
}
// A DPI transition can leave the fixed-size CSS viewport unchanged, with no
// resize or media-query event. Each panel may be on a different monitor.
const displayScales=new WeakMap();
function syncScale(panel){
    const scale=screen.getDisplayMatching(panel.getBounds()).scaleFactor;
    if(!scale || displayScales.get(panel)===scale)return;
    if(displayScales.has(panel))panel.webContents.send('glimmer:update','displayScale');
    displayScales.set(panel,scale);
}
// A detached monitor can leave the main panel unreachable even when chat is
// still visible. Never constrain a drag or move a partially visible panel.
function restorePanels(){
    if(shuttingDown || win.isDestroyed() || !win.isVisible() || win.isMinimized())return;
    const {x,y,width,height}=win.getBounds();
    const areas=screen.getAllDisplays().map(d=>d.workArea).filter(a=>a.width>0 && a.height>0);
    if(!areas.length)return;
    if(!areas.some(a=>x<a.x+a.width && x+width>a.x && y<a.y+a.height && y+height>a.y)){
        const area=areas[0];
        win.setBounds({x:area.x+Math.max(0,Math.floor((area.width-width)/2)),
                       y:area.y+Math.max(0,Math.floor((area.height-height)/2))});
    }
    placeChat();
}
function placeChat(focus=false){
    if(shuttingDown || win.isDestroyed())return;
    syncScale(win);
    if(!chatReady || !chat || chat.isDestroyed())return;
    if(!chatOpen || !win.isVisible() || win.isMinimized()){
        if(chat.isVisible())chat.hide();
        return;
    }
    const {x,y,width,height}=win.getBounds();
    const bounds={x,y:y+height+12,width,height:chatHeight};
    const current=chat.getBounds();
    if(Object.keys(bounds).some(key=>bounds[key]!==current[key]))chat.setBounds(bounds);
    syncScale(chat);
    if(focus && win.isFocused()){
        chat.show();
        chat.focus();
    }else if(!chat.isVisible())chat.showInactive();
}
function setChat(open){
    if(typeof open!=='boolean' || chatOpen===open || shuttingDown)return chatOpen;
    if(open){
        const current=mainState(backend.snapshot());
        if(current.phase!=='ready' && !(current.phase==='off' && current.selected?.imageMode && current.imageHistory))return false;
    }
    chatOpen=open;
    emit('chat',open);
    if(!open){
        // Hide instead of destroying the renderer. Unsent drafts stay in that window.
        const returnFocus=chat?.isFocused();
        chat?.hide();
        if(returnFocus && !win.isDestroyed() && win.isVisible() && !win.isMinimized())win.focus();
        return false;
    }
    if(chat){placeChat(true);return true;}
    const child=chat=new BrowserWindow({...panelOptions(),parent:win,width:390,height:chatHeight,
        movable:false,minimizable:false,skipTaskbar:true,title:'Glimmer · 对话'});
    protect(child);
    child.on('close',e=>{
        if(!shuttingDown){e.preventDefault();setChat(false);}
    });
    child.on('closed',()=>{
        if(child!==chat)return;
        chat=null;
        chatReady=false;
        backend.chatDraft=false;
        setMediaDraft(null);
        if(!shuttingDown)setChat(false);
    });
    const failed=()=>{
        if(child!==chat || shuttingDown)return;
        child.destroy();
        emit('chatFailed');
    };
    child.webContents.once('render-process-gone',failed);
    child.webContents.once('preload-error',failed);
    child.once('ready-to-show',()=>{
        if(child!==chat || shuttingDown)return;
        chatReady=true;
        syncScale(child); // Capture the original scale before attaching to the main panel.
        child.webContents.send('glimmer:update','state',chatState(backend.snapshot()));
        child.webContents.send('glimmer:update','chat',chatOpen);
        placeChat(true);
    });
    child.loadFile(file,{hash:'chat'}).catch(failed);
    return true;
}
function syncTray(state,showStopping=false){
    if(shuttingDown)return;
    // Restore the other entry point before removing either icon.
    if(!state.hideTrayIcon && !tray){
        tray=new Tray(trayIcon);
        tray.on('click',show);
        tray.on('right-click',openPopup);
        trayPhase=trayStatus='';
        showStopping=true;
    }
    const skipTaskbar=!state.hideTrayIcon && state.hideTaskbarIcon===true;
    if(taskbarHidden!==skipTaskbar){
        win.setSkipTaskbar(skipTaskbar);
        taskbarHidden=skipTaskbar;
    }
    if(state.hideTrayIcon){
        if(!tray)return;
        // A close event may have hidden the window just before the preference arrived.
        if(!win.isVisible() && !win.isMinimized()){
            win.showInactive();
            win.minimize();
        }
        clearTimeout(trayStopTimer);
        trayStopTimer=null;
        closePopup();
        tray.destroy();
        tray=null;
        return;
    }
    const phase=state.phase==='starting'?'loading':state.phase;
    if(phase==='stopping' && !showStopping && trayPhase!=='stopping'){
        trayStopTimer ??= setTimeout(()=>syncTray(backend.snapshot(),true),300);
        return;
    }
    clearTimeout(trayStopTimer);
    trayStopTimer=null;
    const rest=phase==='ready' && (state.waking?'正在唤醒':state.sleeping?'休眠中':'');
    const status=name+' · '+(rest || phases[phase])+(state.sharing || state.oneSharing?' · 网络共享中':'');
    if(status!==trayStatus){tray.setToolTip(status);trayStatus=status;}
    const borrowed=phase==='ready' && !!state.borrowed;
    if(phase===trayPhase && borrowed===trayBorrowed)return;
    trayPhase=phase;
    trayBorrowed=borrowed;
    updatePopup();
}
function trayItems(){
    return [
        {id:'show',label:'显示窗口',click:show},
        {id:'toggle',label:trayPhase==='off'?'启动模型':trayBorrowed?'断开连接':trayPhase==='ready'?'停止模型':phases[trayPhase],
         enabled:trayPhase!=='stopping',click(){
            const {phase,selected}=backend.snapshot();
            if(phase==='stopping' || shuttingDown)return;
            if(phase==='off'){show();if(!selected){emit('browse');return;}}
            void backend.invoke(phase==='off'?'start':'stop');
         }},
        {id:'share',label:'网络共享',click(){show();emit('sharePanel');}},
        {id:'usage',label:'用量统计',click(){show();emit('usagePanel');}},
        {id:'quit',label:'退出软件',click:()=>app.quit()}
    ];
}
function closePopup(){
    const menu=popup;
    popup=null;
    if(menu && !menu.isDestroyed())menu.destroy();
}
function updatePopup(){
    if(!popup || popup.isDestroyed())return;
    const items=trayItems().map(({id,label,enabled=true})=>({id,label,enabled}));
    popup.webContents.send('tray:state',{items,dark:nativeTheme.shouldUseDarkColorsForSystemIntegratedUI});
}
function openPopup(){
    if(!tray || shuttingDown)return;
    closePopup();
    const fallback=()=>tray.popUpContextMenu(Menu.buildFromTemplate(trayItems()));
    if(nativeTheme.shouldUseHighContrastColors || nativeTheme.inForcedColorsMode)return fallback();
    // Electron reports the cursor and display work area in the same logical units.
    const point=screen.getCursorScreenPoint(),area=screen.getDisplayNearestPoint(point).workArea;
    const width=112,height=170; // Five 30 DIP rows, 4 DIP inset and 6 DIP shadow on each edge.
    if(area.width<width || area.height<height)return fallback();
    const x=Math.max(area.x,Math.min(point.x-width/2,area.x+area.width-width));
    const y=Math.max(area.y,Math.min(point.y-height>=area.y ? point.y-height:point.y,area.y+area.height-height));
    const menu=popup=new BrowserWindow({x,y,width,height,frame:false,show:false,title:name,
        resizable:false,maximizable:false,minimizable:false,fullscreenable:false,skipTaskbar:true,
        transparent:true,backgroundColor:'#00000000',thickFrame:false,hasShadow:false,roundedCorners:false,alwaysOnTop:true,
        webPreferences:{preload:path.join(__dirname,'tray.cjs'),sandbox:true,contextIsolation:true,
            nodeIntegration:false,webSecurity:true,devTools:false}});
    const failed=()=>{if(popup===menu){closePopup();if(!shuttingDown)fallback();}};
    menu.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    menu.webContents.on('will-navigate',e=>e.preventDefault());
    menu.webContents.once('render-process-gone',failed);
    menu.webContents.once('preload-error',failed);
    menu.webContents.once('dom-ready',()=>{if(popup===menu)updatePopup();});
    menu.once('ready-to-show',()=>{
        if(popup!==menu || shuttingDown)return;
        updatePopup();
        menu.show();
        menu.focus();
    });
    menu.on('blur',()=>{if(popup===menu)closePopup();});
    menu.on('closed',()=>{if(popup===menu)popup=null;});
    menu.loadFile(trayFile).catch(failed);
}
function trusted(sender,target=win,url=mainURL){
    return target && !target.isDestroyed() && sender.senderFrame===target.webContents.mainFrame &&
        sender.senderFrame?.url===url;
}
function bind(){
    ipcMain.on('tray:action',(e,id)=>{
        if(shuttingDown || !popup || !popup.isVisible() || e.sender!==popup.webContents ||
           e.senderFrame!==popup.webContents.mainFrame || e.senderFrame.url!==pathToFileURL(trayFile).href)return;
        const item=trayItems().find(row=>row.id===id);
        if(id!=='close' && (!item || item.enabled===false))return;
        closePopup();
        item?.click();
    });
    ipcMain.handle('glimmer:action', async(e,action,arg,target)=>{
        if(trusted(e,chat,chatURL)){
            if(shuttingDown || !chatActions.has(action))return;
            const current=chatState(backend.snapshot());
            if(action==='state')return current;
            // The main window may have switched models before the child sees the new state.
            if(!chatOpen || !chat.isVisible() || !current.selected || target?.modelId!==current.selected.id ||
                target?.conversationId!==current.selected.conversationId || target?.replyId!==current.replyId)
                return {...current,chatStale:true};
            const album=backend.album;
            const stale=()=>shuttingDown || !chatOpen || !trusted(e,chat,chatURL) || !chat.isVisible() ||
                album!==backend.album || current.replyId!==backend.snapshot().replyId;
            if(action==='readImage' || action==='thumbnail' || action==='saveImage'){
                if(!album)return;
                try{
                    const bytes=await album.read(arg);
                    if(stale())return;
                    const video=current.turns.some(t=>t.imageID===arg && t.video);
                    if(action==='thumbnail'){
                        if(video)return;
                        const image=nativeImage.createFromBuffer(bytes);
                        const {width,height}=image.getSize();
                        return image.resize(width>=height ? {width:336}:{height:336}).toDataURL();
                    }
                    const jpeg=bytes[0]===255 && bytes[1]===216;
                    if(action==='readImage')return 'data:'+(video?'video/mp4':jpeg?'image/jpeg':'image/png')+';base64,'+bytes.toString('base64');
                    const extensions=video?['mp4']:jpeg?['jpg','jpeg']:['png'];
                    const save=await dialog.showSaveDialog(chat,{title:video?'保存视频':'保存图片',defaultPath:'Glimmer-'+arg.slice(0,8)+'.'+extensions[0],
                        filters:[{name:video?'MP4 视频':jpeg?'JPEG 图片':'PNG 图片',extensions}]});
                    if(save.canceled || stale())return null;
                    if(!extensions.some(ext=>save.filePath?.toLowerCase().endsWith('.'+ext)))return false;
                    await require('node:fs/promises').writeFile(save.filePath,bytes);
                    return true;
                }catch{return false;}
            }
            if(action==='clear' && album && (arg!==true || !chat.isFocused() || current.generating))return;
            const result=await backend.invoke(action,arg);
            const next=chatState(result);
            if(result.chatCleared)next.chatCleared=true;
            if(result.chatRolledBack)next.chatRolledBack=true;
            return next;
        }
        if(!trusted(e) || !actions.has(action) || shuttingDown)return;
        if(action==='initialize')sentCatalog=undefined;
        if(['share','oneShare','launchAtLogin','autoConnect','hideTrayIcon','hideTaskbarIcon','autoCheckUpdates','idleEnabled','unifiedAccess'].includes(action) && typeof arg!=='boolean')return;
        if((action==='share' || action==='oneShare') && (action==='oneShare')!==backend.snapshot().unifiedAccess)return;
        if(action==='reasoningEffort' && (typeof arg?.id!=='string' || typeof arg.value!=='string'))return;
        if(action==='idleMinutes' && ![5,15,30,60].includes(arg))return;
        if(action==='resetUsage'){
            if(arg!==true || resettingUsage || !win.isVisible() || !win.isFocused() || win.isMinimized())return;
            resettingUsage=true;
            try{return mainState(await backend.invoke(action));}
            finally{resettingUsage=false;}
        }
        if(action==='resetShareKey' || action==='resetOneShareKey'){
            const one=action==='resetOneShareKey';
            if(one!==backend.snapshot().unifiedAccess)return;
            const {response}=await dialog.showMessageBox(win,{
                type:'warning',title:'重置密钥',message:one?'重置 Glimmer One 访问密钥？':'重置网络共享访问密钥？',
                detail:'旧密钥将立即失效，使用该密钥的对话会断开。'+(one?'单模型共享的密钥不变。':'Glimmer One 的密钥不变。'),
                buttons:['取消','重置密钥'],defaultId:0,cancelId:0
            });
            if(response!==1 || shuttingDown || !trusted(e) || one!==backend.snapshot().unifiedAccess)return;
        }
        if(action==='addFolder'){
            if(!picked || picked!==arg) return mainState(backend.snapshot());
            picked=null;
        }
        const state=await backend.invoke(action,arg);
        if(action==='autoCheckUpdates')updater?.schedule();
        return mainState(state,action==='initialize' || action==='state');
    });
    ipcMain.handle('glimmer:window',async(e,cmd,value)=>{
        if(trusted(e,chat,chatURL)){
            if(shuttingDown)return;
            if(cmd==='chatDraft' && typeof value==='boolean')backend.chatDraft=value;
            if(cmd==='mediaDraft')setMediaDraft(value);
            if(cmd==='close' || (cmd==='chat' && value===false))return setChat(false);
            if(cmd==='minimize')win.minimize();
            return;
        }
        if(!trusted(e))return;
        switch(cmd){
            case 'chat':return setChat(value);
            case 'modelRules':return require('./model-metadata.cjs').rules;
            case 'about':return {version:appVersion(),project,feedback};
            case 'openProject':return shell.openExternal(project);
            case 'openFeedback':{
                const version=appVersion();
                const subject='【'+name+'】意见反馈 · Windows · '+(version ? 'v'+version:'开发版');
                try {
                    await shell.openExternal('mailto:'+feedback+'?subject='+encodeURIComponent(subject));
                    return true;
                } catch {return false;}
            }
            case 'checkUpdates':
                if(!updater)emit('update',{phase:'error',message:'请先安装正式版 Glimmer'});
                else void updater.check();
                break;
            case 'installUpdate':{
                if(!updater)break;
                const expected=path.join(process.env.LOCALAPPDATA || '','Programs','GlimmerLocalAI','Glimmer.exe');
                if(path.resolve(process.execPath).toLowerCase()!==expected.toLowerCase())
                    updater.publish('error',{message:'安装目录已更改 请手动更新'});
                else void updater.install(value===true || backend.chatDraft===true);
                break;
            }
            case 'dismissUpdate':updater?.dismiss();break;
            case 'usage':return backend.usageReport(value===true ? true:'auto');
            case 'minimize':win.minimize();break;
            case 'close':closeWindow();break;
            case 'copyAgentInfo':{
                if(shuttingDown || !backend.local?.port)return false;
                const text=require('./model-routing.cjs').agentConnectionText(backend.local.port,backend.routingSnapshot());
                if(!text)return false;
                clipboard.writeText(text);
                return true;
            }
            case 'copy':clipboard.writeText(backend.snapshot().endpoint);return true;
            case 'shareInfo':return backend.shareInfo();
            case 'oneShareCopy':
            case 'shareCopy':{
                if(shuttingDown)return false;
                const one=cmd==='oneShareCopy';
                if(one!==backend.snapshot().unifiedAccess)return false;
                let text;
                if(value==='localURL')text=backend.shareInfo().localURL;
                else if(value==='key'){
                    // Keep credentials in the main process, including when copying before startup.
                    text=backend.shareKeyForCopy(one);
                } else if(value==='url'){
                    const info=backend.shareInfo();
                    text=one?info.oneShareURL:info.shareURL;
                } else if(value==='model')text=one?alias:backend.shareInfo().shareModel;
                if(!text)return false;
                clipboard.writeText(text);
                return true;
            }
            case 'folder':{
                const result=await dialog.showOpenDialog(win,{title:'添加模型目录',properties:['openDirectory']});
                picked=result.canceled?null:result.filePaths[0];return picked;
            }
        }
    });
}
function panelOptions(){
    // Chromium clips the matching rounded outlines for both transparent windows.
    return {frame:false,show:false,resizable:false,maximizable:false,fullscreenable:false,roundedCorners:false,
        transparent:true,backgroundColor:'#00000000',thickFrame:false,hasShadow:false,
        webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,
            nodeIntegration:false,webSecurity:true,devTools:false}};
}
function protect(panel){
    panel.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    panel.webContents.on('will-navigate',e=>e.preventDefault());
}
async function launch(){
    // The main window opts into dark colors in its own stylesheet.
    Menu.setApplicationMenu(null);
    const icon=nativeImage.createFromPath(path.join(__dirname,'Icon.png'));
    trayIcon=icon.resize({width:32,height:32});
    backend=new Backend({dataDir:app.getPath('userData'),resourcesDir:process.resourcesPath,safeStorage,loginItem,forIPC:true,
        notify(event,data){emit(event,data);if(event==='state')syncTray(data);}});
    win=new BrowserWindow({...panelOptions(),width:390,height:366,title:name,icon});
    protect(win);
    win.webContents.session.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
    win.on('close',e=>{if(!finished){e.preventDefault();closeWindow();}});
    win.on('focus',()=>{backend.syncLoginItem();updater?.replay();});
    for(const event of ['move','resize'])win.on(event,()=>placeChat());
    for(const event of ['restore','show'])win.on(event,restorePanels);
    for(const event of ['hide','minimize'])win.on(event,()=>chat?.hide());
    for(const event of ['display-metrics-changed','display-removed','display-added'])screen.on(event,restorePanels);
    powerMonitor.on('resume',restorePanels);
    win.once('ready-to-show',show);
    nativeTheme.on('updated',updatePopup);
    syncTray(backend.snapshot());
    bind();
    await win.loadFile(file);
    if(app.isPackaged && process.platform==='win32' && !shuttingDown){
        const {Updater}=require('./updater.cjs');
        let key='';
        try{key=readFileSync(path.join(__dirname,'UpdateKey.txt'),'utf8').trim();}catch{}
        updater=new Updater({
            backend,dir:path.join(app.getPath('userData'),'Updates'),installed:require('./package.json'),
            key,notify:data=>emit('update',data),quit:()=>app.quit(),
            async confirm(version){
                const {response}=await dialog.showMessageBox(win,{
                    type:'question',title:'软件更新',message:'安装 Glimmer '+version+' 并重启？',
                    detail:'临时对话和草稿将清空，模型和共享连接会断开。设置和用量记录会保留。',
                    buttons:['稍后','安装并重启'],defaultId:1,cancelId:0
                });
                return response===1 && !shuttingDown;
            }
        });
        win.webContents.on('did-finish-load',()=>updater.replay());
        const failed=app.commandLine.hasSwitch('update-failed');
        void updater.start(failed);
        if(failed)
            updater.publish('error',{message:'安装失败 已恢复原版本'});
    }
}
app.setName(name);
app.setAppUserModelId(appId);
app.commandLine.appendSwitch('lang','zh-CN');
// Keep upgrades on the same profile and single-instance lock as the old product.
const previous=path.join(app.getPath('appData'),'微光智能');
if (['local-models.json','share-key.bin','usage.json','usage.sqlite','Local State'].some(file=>existsSync(path.join(previous,file)))) {
    app.setPath('userData',previous);
    app.setPath('sessionData',previous);
}
if(!app.requestSingleInstanceLock()){app.quit();}
else {
    app.on('second-instance',show);
    app.on('before-quit',e=>{
        if(finished||!backend)return;
        e.preventDefault();
        if(shuttingDown)return;
        shuttingDown=true;
        updater?.close();
        clearTimeout(trayStopTimer);
        closePopup();
        backend.invoke('quit').finally(()=>{finished=true;tray?.destroy();app.quit();});
    });
    app.whenReady().then(launch).catch(()=>{dialog.showErrorBox(name+' 启动失败','请检查应用文件和访问权限后重试。');app.quit();});
}
