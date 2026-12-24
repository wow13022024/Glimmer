'use strict';
const {app, BrowserWindow, Menu, Tray, ipcMain, clipboard, nativeTheme, screen, dialog, shell, nativeImage, safeStorage}=require('electron');
const path=require('node:path');
const {existsSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
const {release}=require('node:os');
const {Backend}=require('./backend.cjs');

const name='Glimmer';
const file=path.join(__dirname,'index.html');
const hasGlass=process.platform==='win32' && Number(release().split('.')[2])>=22621;
const actions=new Set(['state','initialize','scan','addService','select','context','start','stop','send','clear','cancel','addFolder','removeFolder','share','resetShareKey']);
let win, tray, backend, shuttingDown=false, finished=false, picked=null;
let trayPhase='', trayStatus='', trayStopTimer;
function show(){
    if (!win || win.isDestroyed()) return;
    if(win.isMinimized())win.restore();
    win.show();
    win.focus();
}
function emit(event,data){
    if(win && !win.isDestroyed())win.webContents.send('glimmer:update',event,data);
}
function syncTray(state,showStopping=false){
    if(!tray || shuttingDown)return;
    const phase=state.phase==='starting'?'loading':state.phase;
    if(phase==='stopping' && !showStopping && trayPhase!=='stopping'){
        trayStopTimer ??= setTimeout(()=>syncTray(backend.snapshot(),true),300);
        return;
    }
    clearTimeout(trayStopTimer);
    trayStopTimer=null;
    const phases={off:'已停止',loading:'正在加载',ready:'运行中',stopping:'正在停止'};
    const status=name+' · '+phases[phase]+(state.sharing?' · 网络共享中':'');
    if(status!==trayStatus){tray.setToolTip(status);trayStatus=status;}
    if(phase===trayPhase)return;
    trayPhase=phase;
    tray.setContextMenu(Menu.buildFromTemplate([
        {label:'显示窗口',click:show},
        {label:phase==='off'?'启动模型':phase==='ready'?'停止模型':phases[phase],
         enabled:phase!=='stopping',click(){
            const {phase,selected}=backend.snapshot();
            if(phase==='stopping' || shuttingDown)return;
            if(phase==='off'){show();if(!selected){emit('browse');return;}}
            void backend.invoke(phase==='off'?'start':'stop');
         }},
        {label:'网络共享',click(){show();emit('sharePanel');}},
        {label:'用量统计',click(){show();emit('usagePanel');}},
        {label:'退出软件',click:()=>app.quit()}
    ]));
}
function trusted(sender){
    return win && !win.isDestroyed() && sender.senderFrame===win.webContents.mainFrame &&
        sender.senderFrame.url===pathToFileURL(file).href;
}
// Match the 18px superellipse in style.css, including on systems without DWM rounding.
function shapeWindow(){
    if(process.platform!=='win32' || !win || win.isDestroyed() || win.isMinimized())return;
    const {width,height}=win.getContentBounds();
    const radius=18, exponent=2**1.35;
    if(width<=2*radius || height<=2*radius)return;
    const rects=[{x:0,y:radius,width,height:height-2*radius}];
    for(let y=0;y<radius;y++){
        const normal=1-(y+0.5)/radius;
        const inset=Math.round(radius*(1-(1-normal**exponent)**(1/exponent)));
        const row={x:inset,y,width:width-inset*2,height:1};
        rects.push(row,{...row,y:height-1-y});
    }
    // Native window regions may be unavailable. Keep the CSS corners and the window usable.
    try {win.setShape?.(rects);} catch (error) {console.warn('无法设置窗口圆角',error.message);}
}
function resize(height){
    if(!Number.isFinite(height)) return;
    const b=win.getBounds(),a=screen.getDisplayMatching(b).workArea;
    const h=Math.min(a.height,Math.max(305,Math.ceil(height)));
    win.setBounds({width:390,height:h,x:b.x,y:Math.max(a.y,Math.min(b.y,a.y+a.height-h))});
}
function bind(){
    ipcMain.handle('glimmer:action', async(e,action,arg)=>{
        if(!trusted(e) || !actions.has(action) || shuttingDown)return;
        if(action==='share' && typeof arg!=='boolean')return;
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
            case 'usage':return backend.usageReport(value===true ? true:'auto');
            case 'minimize':win.minimize();break;
            case 'close':win.hide();break;
            case 'height':resize(value);break;
            case 'log':return shell.openPath(backend.logfile);
            case 'copy':clipboard.writeText(backend.snapshot().endpoint);return true;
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
    Menu.setApplicationMenu(null);
    nativeTheme.themeSource='dark';
    const icon=nativeImage.createFromPath(path.join(__dirname,'Icon.png'));
    backend=new Backend({dataDir:app.getPath('userData'),resourcesDir:process.resourcesPath,safeStorage,
        notify(event,data){emit(event,data);if(event==='state')syncTray(data);}});
    win=new BrowserWindow({width:390,height:370,frame:false,show:false,title:name,icon,
        resizable:false,maximizable:false,fullscreenable:false,roundedCorners:true,
        transparent:!hasGlass,backgroundColor:'#00000000',backgroundMaterial:hasGlass?'acrylic':'none',
        webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,
            nodeIntegration:false,webSecurity:true,devTools:false,additionalArguments:hasGlass?['--glimmer-glass']:[]}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',e=>e.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
    win.on('close',e=>{if(!finished){e.preventDefault();win.hide();}});
    win.on('resize',shapeWindow);
    win.on('restore',shapeWindow);
    win.on('moved',shapeWindow);
    win.once('ready-to-show',()=>{shapeWindow();show();});
    tray=new Tray(icon.resize({width:32,height:32}));
    tray.on('click',show);syncTray(backend.snapshot());
    bind();
    await win.loadFile(file);
}
app.setName(name);
app.setAppUserModelId('local.mooebing.glimmer');
app.commandLine.appendSwitch('lang','zh-CN');
// Keep upgrades on the same profile and single-instance lock as the old product.
const previous=path.join(app.getPath('appData'),'微光智能');
if (['local-models.json','share-key.bin','usage.json','Local State'].some(file=>existsSync(path.join(previous,file)))) {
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
        clearTimeout(trayStopTimer);
        backend.invoke('quit').finally(()=>{finished=true;tray?.destroy();app.quit();});
    });
    app.whenReady().then(launch).catch(err=>{dialog.showErrorBox(name+' 启动失败',err.message);app.quit();});
}
