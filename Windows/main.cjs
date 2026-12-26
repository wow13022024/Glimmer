'use strict';
const {app, BrowserWindow, Menu, Tray, ipcMain, clipboard, nativeTheme, screen, dialog, nativeImage, safeStorage, shell}=require('electron');
const path=require('node:path');
const {existsSync,readFileSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
const {Backend}=require('./backend.cjs');

const name='Glimmer';
const project='https://github.com/wow13022024/Glimmer';
const feedback='mooebing@gmail.com';
const appVersion=()=>app.isPackaged ? app.getVersion():require('../version.json').version;
const appId='local.mooebing.glimmer';
const file=path.join(__dirname,'index.html');
const trayFile=path.join(__dirname,'tray.html');
const actions=new Set(['state','initialize','scan','addService','select','context','start','stop','send','clear','cancel','addFolder','removeFolder','share','resetShareKey','launchAtLogin','autoConnect','hideTrayIcon','hideTaskbarIcon','autoCheckUpdates','idleEnabled','idleMinutes','unifiedAccess']);
let win, tray, backend, updater, shuttingDown=false, finished=false, picked=null;
let trayIcon, trayPhase='', trayStatus='', trayStopTimer, popup, taskbarHidden=false;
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
}
function closeWindow(){
    if(tray)win.hide();
    else win.minimize();
}
function emit(event,data){
    if(win && !win.isDestroyed())win.webContents.send('glimmer:update',event,data);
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
    const status=name+' · '+(rest || phases[phase])+(state.sharing?' · 网络共享中':'');
    if(status!==trayStatus){tray.setToolTip(status);trayStatus=status;}
    if(phase===trayPhase)return;
    trayPhase=phase;
    updatePopup();
}
function trayItems(){
    return [
        {id:'show',label:'显示窗口',click:show},
        {id:'toggle',label:trayPhase==='off'?'启动模型':trayPhase==='ready'?'停止模型':phases[trayPhase],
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
function trusted(sender){
    return win && !win.isDestroyed() && sender.senderFrame===win.webContents.mainFrame &&
        sender.senderFrame.url===pathToFileURL(file).href;
}
function resize(height){
    if(!Number.isFinite(height)) return;
    const b=win.getBounds(),a=screen.getDisplayMatching(b).workArea;
    const h=Math.min(a.height,Math.max(305,Math.ceil(height)));
    win.setBounds({width:390,height:h,x:b.x,y:Math.max(a.y,Math.min(b.y,a.y+a.height-h))});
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
    ipcMain.handle('glimmer:action', async(e,action,arg)=>{
        if(!trusted(e) || !actions.has(action) || shuttingDown)return;
        if(['share','launchAtLogin','autoConnect','hideTrayIcon','hideTaskbarIcon','autoCheckUpdates','idleEnabled','unifiedAccess'].includes(action) && typeof arg!=='boolean')return;
        if(action==='idleMinutes' && ![5,15,30,60].includes(arg))return;
        if(action==='autoCheckUpdates'){
            const state=await backend.invoke(action,arg);
            updater?.schedule();
            return state;
        }
        if(action==='resetShareKey'){
            const {response}=await dialog.showMessageBox(win,{
                type:'warning',title:'重置密钥',message:'重置访问密钥？',
                detail:'旧密钥将立即失效，共享中的对话会断开。其他设备需要更新密钥。',
                buttons:['取消','重置密钥'],defaultId:0,cancelId:0
            });
            if(response!==1 || shuttingDown || !trusted(e))return;
        }
        if(action==='addFolder'){
            if(!picked || picked!==arg) return backend.snapshot();
            picked=null;
        }
        return backend.invoke(action,arg);
    });
    ipcMain.handle('glimmer:window',async(e,cmd,value)=>{
        if(!trusted(e))return;
        switch(cmd){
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
                else void updater.install(value);
                break;
            }
            case 'dismissUpdate':updater?.dismiss();break;
            case 'usage':return backend.usageReport(value===true ? true:'auto');
            case 'minimize':win.minimize();break;
            case 'close':closeWindow();break;
            case 'height':resize(value);break;
            case 'copy':clipboard.writeText(backend.snapshot().endpoint);return true;
            case 'localCopy':{
                const {unifiedAccess,unifiedPort}=backend.snapshot();
                if(shuttingDown || !unifiedAccess)return false;
                if(value==='localAlias')clipboard.writeText('Glimmer Current');
                else if(value==='localURL' && unifiedPort)clipboard.writeText('http://127.0.0.1:'+unifiedPort+'/v1');
                else return false;
                return true;
            }
            case 'shareCopy':{
                const state=backend.snapshot();
                if(shuttingDown || state.phase!=='ready' || !state.sharing || state.shareBusy)return false;
                // Copy the secret directly, never through the renderer or the state stream.
                const text=value==='key'?backend.shareKey():value==='url'?state.shareURL:value==='model'?state.shareModel:'';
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
async function launch(){
    // The main window opts into dark colors in its own stylesheet.
    Menu.setApplicationMenu(null);
    const icon=nativeImage.createFromPath(path.join(__dirname,'Icon.png'));
    trayIcon=icon.resize({width:32,height:32});
    backend=new Backend({dataDir:app.getPath('userData'),resourcesDir:process.resourcesPath,safeStorage,loginItem,
        notify(event,data){emit(event,data);if(event==='state')syncTray(data);}});
    // Let Chromium antialias the CSS outline at the current DPI. Native window regions
    // clip whole pixels and a system backdrop paints beyond the transparent corners.
    win=new BrowserWindow({width:390,height:370,frame:false,show:false,title:name,icon,
        resizable:false,maximizable:false,fullscreenable:false,roundedCorners:false,
        transparent:true,backgroundColor:'#00000000',thickFrame:false,hasShadow:false,
        webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,
            nodeIntegration:false,webSecurity:true,devTools:false}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',e=>e.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
    win.on('close',e=>{if(!finished){e.preventDefault();closeWindow();}});
    win.on('focus',()=>{backend.syncLoginItem();updater?.replay();});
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
