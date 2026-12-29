'use strict';

const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {pathToFileURL}=require('node:url');
const vm=require('node:vm');

const main=path.resolve(__dirname,'../Windows/main.cjs');
// Use negative screen coordinates as on a monitor to the left of the primary.
const workArea={x:-1690,y:-210,width:1640,height:920};

async function fixture({system={},execPath,backend,shell,dialog}={}) {
    let launch,tray,notify,cursor,instance,state={phase:'off',selected:{name:'local'},unifiedAccess:false};
    let focusedWindow=null;
    const windows=[],calls=[],trays=[],copies=[],icons=[];
    class Backend {
        constructor(options){notify=options.notify;instance=this;}
        syncLoginItem(){}
        snapshot(){return state;}
        shareKeyForCopy(one){return one?'test-one-secret':'test-secret';}
        shareInfo(){return {localURL:'http://127.0.0.1:'+(state.unifiedPort || 11434)+'/v1',
            shareURL:state.shareURL,oneShareURL:state.oneShareURL,shareModel:state.selected.name};}
        async invoke(action){calls.push(action);return state;}
    }
    class BrowserWindow extends EventEmitter {
        constructor(options){
            super();
            this.bounds={x:-1040,y:-100,...options};
            this.sent=[];
            this.focuses=0;
            this.webContents=Object.assign(new EventEmitter(),{
                setWindowOpenHandler(){},session:{setPermissionRequestHandler(){}},
                send:(...message)=>this.sent.push(message.length===3 && message[2]===undefined ? message.slice(0,2):message)
            });
            windows.push(this);
        }
        async loadFile(file,{hash}={}){this.webContents.mainFrame={url:pathToFileURL(file).href+(hash?'#'+hash:'')};}
        setSkipTaskbar(hidden){
            this.bounds.skipTaskbar=hidden;
            icons.push(hidden?'hide taskbar':'show taskbar');
        }
        isMinimized(){return !!this.minimized;}
        minimize(){this.minimized=true;this.blur();this.emit('minimize');}
        restore(){this.minimized=false;this.emit('restore');}
        isDestroyed(){return !!this.destroyed;}
        isVisible(){return this.visible && !this.destroyed;}
        getBounds(){return this.bounds;}
        setBounds(b){
            const {x,y,width,height}=this.bounds;
            Object.assign(this.bounds,b);
            if(x!==this.bounds.x || y!==this.bounds.y)this.emit('move');
            if(width!==this.bounds.width || height!==this.bounds.height)this.emit('resize');
        }
        show(){this.showInactive();this.focus();}
        showInactive(){this.visible=true;this.emit('show');}
        focus(){
            if(!this.isVisible() || this.minimized || this.isFocused())return;
            focusedWindow?.blur();
            focusedWindow=this;
            this.focuses++;
            this.emit('focus');
        }
        blur(){
            if(!this.isFocused())return;
            focusedWindow=null;
            this.emit('blur');
        }
        isFocused(){return focusedWindow===this;}
        hide(){this.visible=false;this.blur();this.emit('hide');}
        destroy(){this.destroyed=true;this.blur();this.emit('closed');}
    }
    class Tray extends EventEmitter {
        constructor(){super();tray=this;trays.push(this);icons.push('show tray');}
        destroy(){this.destroyed=true;this.removeAllListeners();tray=null;icons.push('hide tray');}
        setToolTip(status){this.status=status;}
        popUpContextMenu(menu){this.native=menu;}
    }
    const handlers=new Map();
    const ipcMain=Object.assign(new EventEmitter(),{handle:(channel,fn)=>handlers.set(channel,fn)});
    const app=Object.assign(new EventEmitter(),{setName(){},setAppUserModelId(){},commandLine:{appendSwitch(){}},getPath(){return __dirname;},
        requestSingleInstanceLock:()=>true,quit(){calls.push('quit');},
        whenReady:()=>({then(f){return launch=f();}}),...system});
    const powerMonitor=new EventEmitter();
    const screen=Object.assign(new EventEmitter(),{area:{...workArea},getDisplayMatching(){return {workArea:this.area};},
        getAllDisplays(){return [{workArea:this.area}];},
        getCursorScreenPoint:()=>cursor,getDisplayNearestPoint(point){assert.equal(point,cursor);return {workArea};}});
    const nativeTheme=Object.assign(new EventEmitter(),{shouldUseDarkColorsForSystemIntegratedUI:false});
    const electron={app,BrowserWindow,Tray,ipcMain,screen,powerMonitor,nativeTheme,dialog,shell:shell || {openExternal:url=>calls.push(url)},clipboard:{writeText:t=>copies.push(t)},Menu:{setApplicationMenu(){},buildFromTemplate:rows=>rows},
        nativeImage:{createFromPath:()=>({resize(){}})}};
    vm.runInNewContext(fs.readFileSync(main,'utf8'),{
        require:m=>m==='electron'?electron:m==='./backend.cjs'?{Backend:backend || Backend}:require('node:module').createRequire(main)(m),
        __dirname:path.dirname(main),process:{resourcesPath:__dirname,execPath},setTimeout,clearTimeout,AbortController
    },{filename:main});
    await launch;
    const rightClick=(x=-100,y=720)=>{
        cursor={x,y};
        tray.emit('right-click',{preventDefault(){}},{x:x-8,y:y-8,width:16,height:16});
        return windows.at(-1);
    };
    const open=(x,y)=>{
        const menu=rightClick(x,y);
        assert.equal(menu.webContents.mainFrame.url,pathToFileURL(path.join(path.dirname(main),'tray.html')).href);
        menu.webContents.emit('dom-ready');
        menu.emit('ready-to-show');
        assert(menu.isVisible());
        return menu;
    };
    const action=(win,key,frame=win.webContents.mainFrame)=>ipcMain.emit('tray:action',{sender:win.webContents,senderFrame:frame},key);
    const update=patch=>{state={...state,...patch};notify('state',state);};
    const invoke=(key,arg,source=windows[0],target)=>handlers.get('glimmer:action')({senderFrame:source.webContents.mainFrame},key,arg,target);
    const command=(key,arg,source=windows[0])=>handlers.get('glimmer:window')({senderFrame:source.webContents.mainFrame},key,arg);
    return {open,rightClick,action,update,calls,copies,main:windows[0],get tray(){return tray;},trays,icons,nativeTheme,invoke,command,app,
        windows,screen,powerMonitor,instance,notify};
}
const latest=menu=>menu.sent.filter(([channel])=>channel==='tray:state').at(-1)[1];

test('目录只随版本变动推送，窗口重载能重新获取，操作回执和对话窗口不影响目录同步',async()=>{
    const {main,invoke,update,windows,command,instance}=await fixture();
    const last=()=>main.sent.filter(([,event])=>event==='state').at(-1)[2];
    const a={id:'a',name:'Gemma'},b={id:'b',name:'Qwen'};
    main.emit('ready-to-show');
    update({catalogRevision:1,models:[a],selected:a,phase:'ready',turns:[{content:'private'}]});
    assert.deepEqual(last().models,[a]);
    assert.equal(last().turns.length,0);
    update({context:64});
    assert(!('models' in last()));
    assert(!('models' in await invoke('context',64)));
    assert.deepEqual((await invoke('state')).models,[a]);
    assert.deepEqual((await invoke('initialize')).models,[a]);
    update({context:32});
    assert.deepEqual(last().models,[a]);
    // A response may arrive too late to be used by the renderer.
    instance.snapshot().models=[a,b];
    instance.snapshot().catalogRevision=2;
    assert.deepEqual((await invoke('context',64)).models,[a,b]);
    assert(await command('chat',true));
    const child=windows[1];
    child.emit('ready-to-show');
    assert(!('models' in await invoke('state',null,child)));
    update({selected:b});
    assert.deepEqual(last().models,[a,b]);
    assert(!('models' in child.sent.at(-1)[2]));
    main.hide();
    update({context:32});
    assert(!('models' in last()));
    update({catalogRevision:3,models:[b]});
    main.show();
    assert.deepEqual(last().models,[b]);
    assert.deepEqual((await invoke('initialize')).models,[b]);
});

test('主窗口和对话跨屏时各自检测 DPI，仅缩放变化时推送重采样通知',async()=>{
    const {main,screen,command,update,windows}=await fixture();
    let top=1,bottom=1;
    screen.getDisplayMatching=({height})=>({scaleFactor:height===350 ? bottom:top,workArea});
    main.emit('ready-to-show');
    update({phase:'ready'});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    const counts=()=>[main,child].map(w=>w.sent.filter(([,event])=>event==='displayScale').length);
    assert.deepEqual(counts(),[0,0]);
    bottom=1.25;
    main.setBounds({x:20});
    assert.deepEqual(counts(),[0,1]);
    top=1.5;
    for(let i=0;i<100;i++)main.setBounds({x:40+i});
    assert.deepEqual(counts(),[1,1]);
    top=bottom=2;
    screen.emit('display-metrics-changed');
    assert.deepEqual(counts(),[2,2]);
});

test('对话首次定位到另一块屏幕时立即同步该屏幕的 DPI',async()=>{
    const {main,screen,command,update,windows}=await fixture();
    screen.getDisplayMatching=({y})=>({scaleFactor:y<0 ? 1.25:1.5,workArea});
    main.emit('ready-to-show');
    update({phase:'ready'});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    assert(child.getBounds().y>0);
    assert.equal(child.sent.filter(([,event])=>event==='displayScale').length,1);
});

test('断开副屏或系统唤醒时仅找回完全移出屏幕的主面板，保持对话、焦点和隐藏状态',async()=>{
    const {main,screen,powerMonitor,command,update,windows}=await fixture();
    main.emit('ready-to-show');
    update({phase:'ready'});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    child.blur();
    const origin={...main.getBounds()};
    const restored=()=>{
        const {x,y,width,height}=main.getBounds();
        assert(x>=0 && y>=0 && x+width<=screen.area.width && y+height<=screen.area.height);
        assert.deepEqual([width,height],[390,366]);
        const chat=child.getBounds();
        assert.deepEqual([chat.x,chat.y,chat.width,chat.height],[x,y+378,390,350]);
        assert(!main.isFocused() && !child.isFocused());
    };
    screen.area={x:0,y:0,width:1280,height:720};
    screen.getAllDisplays=()=>[{workArea:screen.area},{workArea}];
    powerMonitor.emit('resume');
    assert.deepEqual(main.getBounds(),origin);
    screen.getAllDisplays=()=>[];
    screen.emit('display-removed');
    assert.deepEqual(main.getBounds(),origin,'系统仍在枚举显示器，保留原位置');
    screen.getAllDisplays=()=>[{workArea:screen.area}];
    screen.emit('display-removed');
    restored();
    main.setBounds({x:30,y:700});
    powerMonitor.emit('resume');
    assert.equal(main.getBounds().y,700,'正常拖动时允许对话移到屏幕外');
    main.setBounds({x:30,y:-366});
    assert.equal(child.getBounds().y,12);
    powerMonitor.emit('resume');
    restored();
    main.hide();
    main.setBounds({x:-1200});
    powerMonitor.emit('resume');
    assert(!main.isVisible() && !child.isVisible());
    main.showInactive();
    restored();
    main.minimize();
    main.setBounds({x:1500});
    screen.emit('display-metrics-changed');
    assert(main.isMinimized() && !child.isVisible());
    main.restore();
    restored();
});

test('主窗口从首次显示起固定为 390 × 366，页面、通知和旧高度请求均不能改变尺寸',async()=>{
    const {main,command,update,notify,screen}=await fixture();
    const origin={...main.getBounds()};
    assert.deepEqual([origin.width,origin.height],[390,366]);
    assert(!origin.resizable && !origin.maximizable && !origin.fullscreenable);
    main.emit('ready-to-show');
    for(const height of [305,370,648]){
        await command('height',height);
        assert.deepEqual(main.getBounds(),origin);
    }
    for(const panel of ['browse','sharePanel','usagePanel']){
        notify(panel);
        update({error:'没有可用的本地端口'});
        assert.deepEqual(main.getBounds(),origin);
    }
    screen.area.height=330;
    screen.emit('display-metrics-changed');
    await command('height',330);
    assert.deepEqual(main.getBounds(),origin);
});

test('对话窗口始终同宽且高 350，随主窗口越过屏幕边界不缩小、不隐藏、不抢焦点',async()=>{
    const {main,windows,screen,update,command}=await fixture();
    main.emit('ready-to-show');
    assert.equal(await command('chat',true),false);
    update({phase:'ready'});
    assert.equal(windows.length,1);
    const origin={...main.getBounds()};
    assert.equal(await command('chat',true),true);
    const child=windows[1],b=child.getBounds();
    assert.equal(b.parent,main);
    assert.equal(b.height,350);
    assert(!b.movable && !b.resizable && b.skipTaskbar && b.transparent && !b.frame);
    assert.equal(b.roundedCorners,origin.roundedCorners);
    assert(b.webPreferences.sandbox && b.webPreferences.contextIsolation && !b.webPreferences.nodeIntegration);
    assert(child.webContents.mainFrame.url.endsWith('/index.html#chat'));
    child.emit('ready-to-show');
    assert(child.isVisible() && child.isFocused() && !main.isFocused());
    assert.deepEqual(main.getBounds(),origin);
    const below=()=>{
        const {x,y,width,height:h}=main.getBounds();
        assert.deepEqual([b.x,b.y,b.width,b.height],[x,y+h+12,width,350]);
        assert(child.isVisible());
    };
    below();
    const bottom=screen.area.y+screen.area.height;
    const move=space=>{
        const y=bottom-origin.height-12-space;
        main.setBounds({x:-1530,y});
        assert.deepEqual(main.getBounds(),{...origin,x:-1530,y});
    };
    main.focus();
    const focuses=child.focuses;
    for(const space of [349,255,160,159,0,-80]){
        move(space);
        below();
        assert(b.y+b.height>bottom && main.isFocused() && child.focuses===focuses);
    }
    assert.equal(await command('chat',false),false);
    assert(await command('chat',true));
    assert.deepEqual(main.sent.at(-1),['glimmer:update','chat',true]);
    below();
    child.blur();
    screen.area.height-=180;
    screen.emit('display-metrics-changed');
    below();
    move(321);
    screen.area.height+=100;
    screen.emit('display-metrics-changed');
    below();
    assert(!main.isFocused() && !child.isFocused());
    assert.equal(windows.length,2);
});

test('收起正在输入的对话时焦点回到主窗口，已切到其他应用时不抢焦点',async()=>{
    const {main,windows,update,command}=await fixture();
    main.emit('ready-to-show');
    update({phase:'ready'});
    await command('chat',true);
    const child=windows[1];
    main.blur();
    child.emit('ready-to-show');
    assert(child.isVisible() && !main.isFocused() && !child.isFocused(),'对话加载期间切到其他应用，不抢回焦点');
    main.focus();
    await command('chat',false);
    await command('chat',true);
    assert(child.isFocused() && !main.isFocused());
    await command('chat',false,child);
    assert(main.isFocused() && !child.isVisible());
    await command('chat',true);
    assert(child.isFocused() && !main.isFocused());
    child.emit('close',{preventDefault(){}});
    assert(main.isFocused() && !child.isVisible());
    await command('chat',true);
    child.blur();
    await command('chat',false,child);
    assert(!main.isFocused() && !child.isFocused());
});

test('收起、最小化、托盘和任务栏恢复保留同一对话窗口，隐藏时继续接收回复和切换模型',async()=>{
    const f=await fixture(),{main,update,command,windows,notify,instance}=f;
    main.emit('ready-to-show');
    update({phase:'ready',turns:[]});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    await command('chatDraft',true,child);
    assert(instance.chatDraft);
    await command('minimize',undefined,child);
    assert(main.isMinimized() && !child.isVisible());
    main.restore();
    assert(child.isVisible());
    await command('close');
    assert(!main.isVisible() && !child.isVisible());
    f.tray.emit('click');
    assert(main.isVisible() && child.isVisible());
    update({hideTrayIcon:true});
    await command('close');
    assert(main.isMinimized() && !child.isVisible());
    f.app.emit('second-instance');
    assert(child.isVisible());
    update({hideTrayIcon:false,hideTaskbarIcon:true,generating:true});
    assert(main.getBounds().skipTaskbar && child.getBounds().skipTaskbar);
    let prevented=false;
    child.emit('close',{preventDefault(){prevented=true;}});
    assert(prevented && !child.isVisible() && !child.isDestroyed() && main.isVisible());
    assert.equal(await command('chat'),false);
    const before=main.sent.length;
    notify('reply',{replyId:1,offset:0,text:'ok'});
    assert.equal(child.sent.at(-1)[2].text,'ok');
    assert.equal(main.sent.length,before);
    update({generating:false,selected:{id:'b',name:'next'},turns:[{role:'user',content:'new'}]});
    assert.equal(child.sent.at(-1)[2].selected.id,'b');
    assert.deepEqual(child.sent.at(-1)[2].turns,[{role:'user',content:'new'}]);
    assert.equal(main.sent.at(-1)[2].turns.length,0);
    assert(!child.isVisible() && instance.chatDraft);
    await command('chat',true);
    assert(child.isVisible() && windows.length===2);
    await command('chatDraft',false,child);
    assert(!instance.chatDraft);
    assert.equal(await command('chat',false,child),false);
    assert(!child.isVisible() && !child.isDestroyed());
});

test('内存压力由主进程转送主窗口预加载桥，子窗口不重复弹出',async()=>{
    const {main:desktop,command,windows,notify,update}=await fixture();
    desktop.emit('ready-to-show');
    update({phase:'ready'});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    const source=fs.readFileSync(path.join(path.dirname(main),'preload.cjs'),'utf8');
    const ipcRenderer=new EventEmitter(),events=[];
    const contextBridge={exposeInMainWorld(_name,bridge){bridge.on((...args)=>events.push(args));}};
    vm.runInNewContext(source,{window:{addEventListener(){}},location:{hash:''},require:()=>({contextBridge,ipcRenderer})});
    for (const value of ['low','','normal']) {
        notify('memoryPressure',value);
        const [channel,event,data]=desktop.sent.at(-1);
        ipcRenderer.emit(channel,{},event,data);
    }
    assert.deepEqual(events,[['memoryPressure','low'],['memoryPressure',''],['memoryPressure','normal']]);
    assert(!child.sent.some(([,event])=>event==='memoryPressure'));
});

test('子窗口预加载脚本只转发对话请求，主窗口保留管理接口',async()=>{
    const source=fs.readFileSync(path.join(path.dirname(main),'preload.cjs'),'utf8');
    const calls=[];
    function bridge(hash){
        let api;
        const electron={
            contextBridge:{exposeInMainWorld(name,value){assert.equal(name,'glimmer');api=value;}},
            ipcRenderer:{invoke(...args){calls.push(args);}}
        };
        vm.runInNewContext(source,{window:{addEventListener(){}},location:{hash},require:()=>electron});
        return api;
    }
    const child=bridge('#chat');
    await child.invoke('share',true);
    await child.invoke('oneShare',true);
    await child.window('oneShareCopy','key');
    await child.window('chat',true);
    assert.deepEqual(calls,[]);
    const target={modelId:'a',replyId:4};
    await child.invoke('send','hi',target);
    await child.window('chatDraft',true);
    await child.window('chat',false);
    await bridge('').window('chat',true);
    assert.deepEqual(calls,[
        ['glimmer:action','send','hi',target],['glimmer:window','chatDraft',true],
        ['glimmer:window','chat',false],['glimmer:window','chat',true]
    ]);
});

test('主窗切换模型或新一轮回复开始后，子窗的旧发送、取消和清空操作不能误作用于当前会话',async()=>{
    const {main,windows,update,command,invoke,calls}=await fixture();
    main.emit('ready-to-show');
    update({phase:'ready',selected:{id:'a',name:'A'},replyId:1});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    update({selected:{id:'b',name:'B'},replyId:2});
    for (const action of ['send','clear','cancel']) {
        for (const target of [undefined,{modelId:'a',replyId:2},{modelId:'b',replyId:1}]) {
            const state=await invoke(action,'test',child,target);
            assert.equal(state.chatStale,true);
            assert.equal(state.selected.id,'b');
        }
        assert.equal(await invoke(action,'test',main),undefined);
    }
    update({conversationId:'new-digest'});
    const stale=await invoke('send','old',child,{modelId:'b',conversationId:'old-digest',replyId:2});
    assert(stale.chatStale && stale.selected.conversationId==='new-digest');
    assert.deepEqual(calls,[]);
});

test('离线图片历史可预览和另存，清空需确认，拒绝来自旧会话或主窗口的图片操作',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-save-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const saved=path.join(dir,'sample.png');
    const dialog={showSaveDialog:async()=>({filePath:saved})};
    const {main,windows,update,command,invoke,calls,instance}=await fixture({dialog});
    const item={id:'sd',name:'SDXL',imageMode:'strength',imageLimit:1},target={modelId:'sd',conversationId:'sd',replyId:0};
    main.emit('ready-to-show');
    update({selected:item,conversationId:'sd',replyId:0,phase:'off',turns:[]});
    assert.equal(await command('chat',true),false);
    instance.album={async read(id){if(id!=='image')throw Error();return Buffer.from('png');}};
    update({turns:[{role:'user',content:'private'},{role:'assistant',content:'',imageID:'image'}]});
    assert.equal((await invoke('state')).turns.length,0);
    assert.equal((await invoke('state')).imageHistory,true);
    assert.equal(await command('chat',true),true);
    const child=windows[1];
    child.emit('ready-to-show');
    assert.equal(child.sent.find(entry=>entry[1]==='state')[2].selected.imageLimit,1);
    assert.equal(await invoke('readImage','image',main,target),undefined);
    assert.equal((await invoke('readImage','image',child,{...target,replyId:2})).chatStale,true);
    assert.equal(await invoke('readImage','../text',child,target),false);
    assert.equal(await invoke('readImage','image',child,target),'data:image/png;base64,cG5n');
    assert.equal(await invoke('saveImage','image',child,target),true);
    assert.equal(fs.readFileSync(saved,'utf8'),'png');
    const jpeg=Buffer.from([255,216,255,217]);
    const album=instance.album;
    instance.album={async read(){return jpeg;}};
    const copy=path.join(dir,'sample.jpeg');
    dialog.showSaveDialog=async(_,options)=>{
        assert.match(options.defaultPath,/\.jpg$/);
        return {filePath:copy};
    };
    assert.equal(await invoke('readImage','ref',child,target),'data:image/jpeg;base64,'+jpeg.toString('base64'));
    assert.equal(await invoke('saveImage','ref',child,target),true);
    assert.deepEqual(fs.readFileSync(copy),jpeg);
    instance.album=album;
    await invoke('clear',null,child,target);
    main.focus();
    await invoke('clear',true,child,target);
    assert.deepEqual(calls,['state','state']);
    child.focus();
    await invoke('clear',true,child,target);
    assert.deepEqual(calls,['state','state','clear']);
    const pending=Promise.withResolvers();
    dialog.showSaveDialog=()=>pending.promise;
    const out=path.join(dir,'stale.png'),save=invoke('saveImage','image',child,target);
    await new Promise(resolve=>setImmediate(resolve));
    update({replyId:1,turns:[]});
    pending.resolve({filePath:out});
    await save;
    assert(!fs.existsSync(out));
    assert.equal(fs.readFileSync(saved,'utf8'),'png');
    await command('chat',false);
    update({imageHistory:true});
    assert.equal(await command('chat',true),true,'索引丢失后仍可清空残留文件');
    assert.equal((await invoke('state',null,child)).imageHistory,true);
    update({replyId:2});
    assert.equal((await invoke('clear',true,child,{...target,replyId:1})).chatStale,true);
    assert.deepEqual(calls,['state','state','clear']);
});

test('停止图片或视频模型后，只有当前会话的未发送草稿能单独打开对话',async()=>{
    const {main,windows,update,command,invoke,instance}=await fixture();
    main.show();
    for (const imageMode of ['strength','video']) {
        const selected={id:imageMode,name:'media',imageMode};
        update({phase:'ready',selected,conversationId:'first',turns:[],imageHistory:false});
        assert(await command('chat',true));
        const child=windows[1];
        if (!child.isVisible()) child.emit('ready-to-show');
        await command('chatDraft',true,child);
        await command('mediaDraft','first',child);
        await command('chat',false,child);
        update({phase:'off'});
        assert((await invoke('state')).imageHistory);
        assert(await command('chat',true));
        await command('chat',false);
        update({conversationId:'other'});
        assert.equal(await command('chat',true),false,'不同会话不可借用草稿');
        update({conversationId:'first'});
        await command('mediaDraft',null,child);
        assert(instance.chatDraft,'仍有其他窗口草稿');
        assert.equal(main.sent.at(-1)[2].imageHistory,false);
        assert.equal(await command('chat',true),false);
    }
    await command('mediaDraft','first',windows[1]);
    windows[1].destroy();
    assert.equal(await command('chat',true),false);
});

test('独立对话窗口只接收当前模型对话状态，不能触发管理、分享、复制、升级或调整主窗',async()=>{
    const {main,windows,update,command,invoke,calls,copies,instance}=await fixture();
    main.emit('ready-to-show');
    update({phase:'ready',selected:{id:'x',name:'m',path:'private-path'},replyId:2,shareURL:'private-network',folders:['hidden'],turns:[]});
    await command('chat',true);
    const child=windows[1];
    child.emit('ready-to-show');
    const snapshot=await invoke('state',null,child);
    assert.deepEqual(Object.keys(snapshot).sort(),['error','generating','phase','replyId','selected','turns']);
    assert.equal(snapshot.selected.path,undefined);
    for(const action of ['initialize','scan','stop','start','select','share','oneShare','resetOneShareKey','unifiedAccess','hideTrayIcon'])
        assert.equal(await invoke(action,true,child),undefined);
    for(const cmd of ['shareInfo','oneShareCopy','shareCopy','copy','folder','installUpdate','openProject','height'])
        assert.equal(await command(cmd,cmd==='height'?500:'key',child),undefined);
    assert.equal(main.getBounds().height,366);
    assert.deepEqual(calls,[]);
    assert.deepEqual(copies,[]);
    await command('chatDraft','true',child);
    assert(!instance.chatDraft);
    for(const action of ['send','cancel','clear']){
        const result=await invoke(action,'abc',child,{modelId:'x',replyId:2});
        assert.equal(result.shareURL,undefined);
    }
    assert.deepEqual(calls,['send','cancel','clear']);
    child.webContents.mainFrame.url=main.webContents.mainFrame.url;
    assert.equal(await invoke('state',null,child),undefined);
    assert.equal(await command('shareInfo',null,child),undefined);
    child.webContents.emit('render-process-gone');
    assert(!await command('chat'));
    assert(child.isDestroyed() && main.isVisible());
    assert.equal(main.sent.at(-1)[1],'chatFailed');
    await command('chat',true);
    await command('chat',false);
    windows[2].emit('ready-to-show');
    assert(!windows[2].isVisible());
});

test('关于软件读取安装版本，只有主窗口可以打开固定项目地址',async()=>{
    const {command,calls,open}=await fixture({system:{isPackaged:true,getVersion:()=>'2.3.4'}});
    const project='https://github.com/wow13022024/Glimmer';
    const info=await command('about');
    assert.equal(info.version,'2.3.4');
    assert.equal(info.project,project);
    await command('openProject',null,open());
    assert.deepEqual(calls,[]);
    await command('openProject','https://example.invalid/');
    assert.deepEqual(calls,[project]);
});

test('意见反馈仅允许主窗口打开固定收件人与当前平台和版本的邮件草稿',async()=>{
    const {command,calls,open}=await fixture({system:{isPackaged:true,getVersion:()=>'2.3.4'}});
    assert.equal((await command('about')).feedback,'mooebing@gmail.com');
    await command('openFeedback',null,open());
    assert.deepEqual(calls,[]);
    assert.equal(await command('openFeedback','mailto:other@example.invalid?subject=override'),true);
    const prefix='mailto:mooebing@gmail.com?subject=';
    assert.deepEqual(calls,[prefix+encodeURIComponent('【Glimmer】意见反馈 · Windows · v2.3.4')]);
    const dev=await fixture();
    assert.equal(await dev.command('openFeedback'),true);
    assert.deepEqual(dev.calls,[prefix+encodeURIComponent('【Glimmer】意见反馈 · Windows · v'+require('../version.json').version)]);
    const unversioned=await fixture({system:{isPackaged:true,getVersion:()=>''}});
    assert.equal(await unversioned.command('openFeedback'),true);
    assert.deepEqual(unversioned.calls,[prefix+encodeURIComponent('【Glimmer】意见反馈 · Windows · 开发版')]);
    const unavailable=await fixture({shell:{async openExternal(){throw new Error('No mail handler');}}});
    assert.equal(await unavailable.command('openFeedback'),false);
});

test('休眠与 Glimmer One 只接受有效设置，复制值取自已固定端口',async()=>{
    const {invoke,command,calls,update,tray,copies,open}=await fixture();
    for(const bad of [null,true,0,2,5.5,'15',90,Infinity])await invoke('idleMinutes',bad);
    await invoke('idleEnabled',1);
    await invoke('unifiedAccess',1);
    await invoke('unifiedAccess',true,open());
    assert.deepEqual(calls,[]);
    await invoke('idleMinutes',15);
    await invoke('idleEnabled',true);
    await invoke('unifiedAccess',true);
    assert.deepEqual(calls,['idleMinutes','idleEnabled','unifiedAccess']);
    assert(!await command('oneShareCopy','model'));
    update({unifiedAccess:true});
    assert(await command('oneShareCopy','localURL'));
    update({phase:'ready',sleeping:true,unifiedPort:11572});
    assert.match(tray.status,/休眠中/);
    update({waking:true});
    assert.match(tray.status,/正在唤醒/);
    assert(await command('oneShareCopy','localURL'));
    assert(await command('oneShareCopy','model'));
    assert(!await command('shareCopy','localURL'));
    assert.deepEqual(copies,['http://127.0.0.1:11434/v1','http://127.0.0.1:11572/v1','Glimmer One']);
});

test('共享开关仅接受当前模式的主窗口布尔值，拒绝过期操作',async()=>{
    const {invoke,update,calls,open}=await fixture();
    await invoke('oneShare',true);
    await invoke('share',true);
    update({unifiedAccess:true});
    await invoke('share',false);
    await invoke('oneShare','false');
    await invoke('oneShare',false,open());
    await invoke('oneShare',false);
    update({unifiedAccess:false});
    await invoke('oneShare',true);
    assert.deepEqual(calls,['share','oneShare']);
});

test('重置统计仅允许当前主窗明确确认一次，拒绝后台、重复确认和过期窗口',async()=>{
    const {invoke,command,update,main,windows,open,calls}=await fixture();
    main.show();
    await invoke('resetUsage');
    await invoke('resetUsage',true,open());
    await invoke('resetUsage',true);
    main.show();
    const stale={webContents:{mainFrame:{...main.webContents.mainFrame}}};
    await invoke('resetUsage',true,stale);
    main.hide();
    await invoke('resetUsage',true);
    main.show();main.minimize();
    await invoke('resetUsage',true);
    main.restore();main.show();
    update({phase:'ready'});
    await command('chat',true);
    const child=windows.at(-1);
    child.emit('ready-to-show');
    await invoke('resetUsage',true,child);
    await command('chat',false);
    assert.deepEqual(calls,[]);
    await Promise.all([invoke('resetUsage',true),invoke('resetUsage',true)]);
    assert.deepEqual(calls,['resetUsage']);
});

test('重置统计和清空媒体记录仅在各自确认按钮的本次可信点击内授权一次',async()=>{
    const source=fs.readFileSync(path.join(path.dirname(main),'preload.cjs'),'utf8');
    let api,click;
    const calls=[];
    const electron={
        contextBridge:{exposeInMainWorld(name,value){api=value;}},
        ipcRenderer:{invoke(...args){calls.push(args);}}
    };
    const window={addEventListener(name,fn,capture){assert.equal(name,'click');assert(capture);click=fn;}};
    for(const [hash,action,selector] of [['','resetUsage','#resetDialog:modal #confirmReset'],['#chat','clear','#clearDialog:modal #confirmClear']]){
        vm.runInNewContext(source,{window,location:{hash},require:()=>electron});
        const confirm=()=>api.invoke(action,true);
        await confirm();
        for(const [isTrusted,matching,eventPhase] of [[false,true,2],[true,false,2],[true,true,0],[true,true,2]]){
            click({isTrusted,eventPhase,target:{matches:value=>matching && value===selector}});
            await confirm();
            await confirm();
        }
        assert.deepEqual(calls.splice(0),[['glimmer:action',action,true,undefined]]);
    }
});

test('仅主窗口可操作当前共享模式，重置确认后须复核窗口与共享模式',async()=>{
    let response=0,confirmations=0;
    const dialog={async showMessageBox(win,options){
        confirmations++;
        assert.equal(options.defaultId,0);
        assert.equal(options.cancelId,0);
        return {response};
    }};
    const {command,invoke,update,open,main,copies,calls}=await fixture({dialog});
    const menu=open();
    assert(!await command('shareInfo',null,menu));
    assert(!await command('shareCopy','key',menu));
    assert(!await command('oneShareCopy','key',menu));
    assert(!await command('shareCopy','localURL',menu));
    assert(!await command('oneShareCopy','url'));
    update({shareURL:'http://192.168.1.83:11434/v1',oneShareURL:'http://192.168.1.83:11435/v1'});
    const info=await command('shareInfo');
    assert.equal(await command('shareCopy','localURL'),true);
    assert.equal(await command('oneShareCopy','localURL'),false);
    assert.equal(await command('shareCopy','url'),true);
    assert.equal(await command('oneShareCopy','url'),false);
    assert.equal(await command('shareCopy','model'),true);
    assert.equal(await command('shareCopy','key'),true);
    assert.equal(await command('oneShareCopy','key'),false);
    await invoke('resetOneShareKey');
    update({unifiedAccess:true});
    assert.equal(await command('oneShareCopy','url'),true);
    assert.equal(await command('oneShareCopy','model'),true);
    assert.equal(await command('oneShareCopy','key'),true);
    assert.equal(await command('shareCopy','key'),false);
    assert.deepEqual(copies,[info.localURL,info.shareURL,'local','test-secret',info.oneShareURL,'Glimmer One','test-one-secret']);
    await invoke('share',false);
    await invoke('resetShareKey');
    await invoke('resetShareKey',null,menu);
    await invoke('resetOneShareKey',null,menu);
    assert.equal(confirmations,0);
    update({unifiedAccess:false});
    await invoke('resetShareKey');
    assert.deepEqual(calls,[]);
    response=1;
    await invoke('resetShareKey');
    const stale=invoke('resetShareKey');
    update({unifiedAccess:true});
    await stale;
    await invoke('resetOneShareKey');
    const pending=invoke('resetOneShareKey');
    main.webContents.mainFrame={...main.webContents.mainFrame};
    await pending;
    assert.equal(confirmations,5);
    assert.deepEqual(calls,['resetShareKey','resetOneShareKey']);
});

test('隐藏托盘后关闭保留任务栏，重启不创建托盘，恢复后沿用托盘关闭行为',async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 托盘 '));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    class AppBackend extends require('../Windows/backend.cjs').Backend {
        constructor(opts){super({...opts,home,env:{}});}
    }
    const boot=()=>fixture({system:{getPath:()=>home},backend:AppBackend});
    const first=await boot(),{main,invoke,command,tray}=first;
    assert.deepEqual(await command('modelRules'),require('../Resources/ModelRules.json'));
    main.emit('ready-to-show');
    assert.equal((await invoke('state')).hideTrayIcon,false);
    assert(!main.getBounds().skipTaskbar);
    const menu=first.open();
    assert.equal(await invoke('hideTrayIcon','true'),undefined);
    assert.equal(await invoke('hideTrayIcon',true,menu),undefined);
    assert(!tray.destroyed);
    assert.equal((await invoke('hideTrayIcon',true)).hideTrayIcon,true);
    assert(menu.isDestroyed() && tray.destroyed && !first.tray);
    assert(main.isVisible() && !main.isMinimized());
    await command('close');
    assert(main.isMinimized() && main.isVisible());
    first.app.emit('second-instance');
    assert(main.isVisible() && !main.isMinimized());
    let prevented=false;
    main.emit('close',{preventDefault(){prevented=true;}});
    assert(prevented && main.isMinimized() && main.isVisible());

    const next=await boot();
    next.main.emit('ready-to-show');
    assert.equal((await next.invoke('state')).hideTrayIcon,true);
    assert.equal(next.trays.length,0);
    await next.command('close');
    assert(next.main.isMinimized());
    next.main.restore();
    assert.equal((await next.invoke('hideTrayIcon',false)).hideTrayIcon,false);
    assert.equal(next.trays.length,1);
    assert.equal(next.tray.status,'Glimmer · 已停止');
    await next.command('close');
    assert(!next.main.isVisible() && !next.main.isMinimized());
    next.tray.emit('click');
    assert(next.main.isVisible());
    next.main.emit('close',{preventDefault(){}});
    assert(!next.main.isVisible());
    assert((await boot()).tray);
});

test('隐藏任务栏时保留托盘，切换和重启始终先恢复另一个入口',async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 任务栏 '));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    class AppBackend extends require('../Windows/backend.cjs').Backend {
        constructor(opts){super({...opts,home,env:{}});}
    }
    const boot=()=>fixture({system:{getPath:()=>home},backend:AppBackend});
    const f=await boot();
    f.main.emit('ready-to-show');
    assert.equal((await f.invoke('state')).hideTaskbarIcon,false);
    const menu=f.open();
    assert.equal(await f.invoke('hideTaskbarIcon','true'),undefined);
    assert.equal(await f.invoke('hideTaskbarIcon',true,menu),undefined);
    await f.invoke('hideTrayIcon',true);
    await f.invoke('hideTaskbarIcon',true);
    await f.invoke('autoCheckUpdates',false);
    assert.deepEqual(f.icons,['show tray','hide tray','show tray','hide taskbar']);
    assert(f.main.getBounds().skipTaskbar && f.main.isVisible());
    await f.command('minimize');
    f.tray.emit('click');
    assert(f.main.isVisible() && !f.main.isMinimized());
    await f.command('close');
    assert(!f.main.isVisible());
    f.action(f.open(),'show');
    assert(f.main.isVisible() && f.main.getBounds().skipTaskbar);

    const next=await boot();
    assert.deepEqual(next.icons,['show tray','hide taskbar']);
    next.main.emit('ready-to-show');
    next.main.emit('close',{preventDefault(){}});
    assert(!next.main.isVisible());
    await next.invoke('hideTrayIcon',true);
    assert.deepEqual(next.icons,['show tray','hide taskbar','show taskbar','hide tray']);
    assert(!next.tray && !next.main.getBounds().skipTaskbar && next.main.isMinimized());
    next.app.emit('second-instance');
    await next.invoke('hideTaskbarIcon',true);
    await next.invoke('hideTaskbarIcon',false);
    assert(next.tray && !next.main.getBounds().skipTaskbar && next.main.isVisible());
});

test('隐藏时继续运行模型，恢复时显示最新状态，隐藏后显式退出仍会清理',async()=>{
    const f=await fixture();
    f.main.emit('ready-to-show');
    await f.command('close');
    f.update({phase:'starting',hideTrayIcon:true});
    assert(f.main.isVisible() && f.main.isMinimized());
    f.update({phase:'ready',sharing:true});
    assert.equal(f.trays.length,1);
    f.update({hideTrayIcon:false});
    assert.equal(f.tray.status,'Glimmer · 运行中 · 网络共享中');
    assert.equal(latest(f.open()).items[1].label,'停止模型');
    f.update({hideTrayIcon:true});
    await f.command('close');
    assert.deepEqual(f.calls,[]);
    f.app.emit('before-quit',{preventDefault(){}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.calls,['quit','quit']); // Backend cleanup then app.quit().
    f.main.emit('close',{preventDefault(){assert.fail('显式退出不应再阻止关闭');}});
});

test('右键菜单在副屏四边和角落都留在工作区内，失焦关闭',async()=>{
    const {open}=await fixture();
    const {x,y,width,height}=workArea;
    for(const [cx,cy] of [[x-10,y],[x+width+10,y+height],[x+width-1,y-10],[x,y+height+10]]) {
        const menu=open(cx,cy),b=menu.getBounds();
        assert(b.x>=x && b.x+b.width<=x+width);
        assert(b.y>=y && b.y+b.height<=y+height);
        assert(cx>=b.x-10 && cx<=b.x+b.width+10 && cy>=b.y-10 && cy<=b.y+b.height+10);
        menu.emit('blur');
        assert(menu.isDestroyed());
    }
});

test('菜单按运行状态更新启停项，缺少模型时打开选择器',async()=>{
    const {open,action,update,calls,main}=await fixture();
    const menu=open();
    assert.deepEqual(Array.from(latest(menu).items,item=>item.id),['show','toggle','share','usage','quit']);
    for(const [phase,label] of [['off','启动模型'],['starting','正在加载'],['ready','停止模型']]) {
        update({phase});
        const state=latest(menu).items[1];
        assert.equal(state.label,label);
        assert.equal(state.enabled,true);
    }
    update({borrowed:true});
    assert.equal(latest(menu).items[1].label,'断开连接');
    update({borrowed:false});
    assert.equal(latest(menu).items[1].label,'停止模型');
    action(menu,'toggle');
    update({phase:'stopping'});
    const stopping=open();
    await new Promise(resolve=>setTimeout(resolve,350));
    assert.equal(latest(stopping).items[1].label,'正在停止');
    assert(!latest(stopping).items[1].enabled);
    action(stopping,'toggle');
    assert(stopping.isVisible());
    update({phase:'off',selected:null});
    action(open(),'toggle');
    assert.deepEqual(main.sent.at(-1),['glimmer:update','browse']);
    update({selected:{name:'local'}});
    action(open(),'toggle');
    assert.deepEqual(calls,['stop','start']);
});

test('快速重复右击时忽略旧窗口回调，当前菜单加载失败才回退到原生菜单',async()=>{
    const {rightClick,action,calls,tray}=await fixture();
    const old=rightClick(),current=rightClick();
    assert(old.isDestroyed());
    old.emit('ready-to-show');
    old.webContents.emit('preload-error');
    assert(!tray.native);
    action(current,'quit');
    assert.deepEqual(calls,[]);
    current.webContents.emit('preload-error');
    assert(current.isDestroyed());
    assert(tray.native);
});

test('菜单随系统界面主题切换，高对比度模式保留原生菜单',async()=>{
    const {open,rightClick,main,tray,nativeTheme}=await fixture();
    const menu=open();
    assert.equal(latest(menu).dark,false);
    nativeTheme.shouldUseDarkColorsForSystemIntegratedUI=true;
    nativeTheme.emit('updated');
    assert.equal(latest(menu).dark,true);
    menu.emit('blur');
    nativeTheme.shouldUseHighContrastColors=true;
    nativeTheme.emit('updated');
    rightClick();
    assert.deepEqual(Array.from(tray.native,m=>m.label),['显示窗口','启动模型','网络共享','用量统计','退出软件']);
    tray.native[2].click();
    assert.deepEqual(main.sent.at(-1),['glimmer:update','sharePanel']);
});

test('仅接收当前托盘菜单主框架的单次操作，拒绝其他窗口、子框架和过期请求',async()=>{
    const {open,action,calls,main}=await fixture();
    const old=open();
    old.emit('blur');
    const menu=open();
    action(menu,'invalid');
    assert(menu.isVisible());
    action(old,'quit');
    action(main,'quit');
    action(main,'quit',menu.webContents.mainFrame);
    action(menu,'quit',{...menu.webContents.mainFrame});
    const frame=menu.webContents.mainFrame,url=frame.url;
    frame.url='about:blank';
    action(menu,'quit');
    frame.url=url;
    assert.deepEqual(calls,[]);
    action(menu,'share');
    action(menu,'share');
    action(open(),'usage');
    assert.deepEqual(main.sent,[['glimmer:update','sharePanel'],['glimmer:update','usagePanel']]);
    main.hide();
    action(open(),'show');
    assert(main.isVisible());
    const close=open();
    action(close,'close');
    assert(!close.isVisible());
    action(open(),'quit');
    assert.deepEqual(calls,['quit']);
});

test('只切换本用户的 Glimmer 启动项，系统禁用后如实回读且不影响自动连接',async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 登录 '));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const execPath='C:\\Users\\Local User\\Programs\\Glimmer.exe',id='local.mooebing.glimmer';
    const own={name:id,args:[],scope:'user',enabled:false},writes=[];
    let blocked=false;
    const system={isPackaged:true,getPath:()=>home,
        getLoginItemSettings(options){
            assert.equal(options.path,'"'+execPath+'"');
            return {openAtLogin:true,executableWillLaunchAtLogin:true,
                launchItems:[own,{...own,name:'other',enabled:true},{...own,scope:'machine',enabled:true}]};
        },
        setLoginItemSettings(options){
            assert.equal(options.name,id);
            assert.equal(options.path,execPath);
            assert.equal(options.args.length,0);
            assert.equal(options.enabled,options.openAtLogin);
            writes.push(options.openAtLogin);
            if (!blocked) own.enabled=options.openAtLogin;
        }};
    class AppBackend extends require('../Windows/backend.cjs').Backend {
        constructor(opts){super({...opts,home,env:{}});}
    }
    const {invoke,main,open}=await fixture({system,execPath,backend:AppBackend});
    assert.equal((await invoke('state')).launchAtLogin,false);
    assert.equal(await invoke('launchAtLogin','yes'),undefined);
    assert.equal(await invoke('launchAtLogin',true,open()),undefined);
    assert.equal((await invoke('autoConnect',true)).autoConnect,true);
    assert.deepEqual(writes,[]);
    assert.equal((await invoke('launchAtLogin',true)).launchAtLogin,true);
    own.enabled=false;
    main.emit('focus');
    assert.equal(main.sent.at(-1)[2].launchAtLogin,false);
    assert.equal((await invoke('state')).launchAtLogin,false);
    assert.deepEqual(writes,[true]);
    blocked=true;
    const denied=await invoke('launchAtLogin',true);
    assert.equal(denied.launchAtLogin,false);
    assert.match(denied.error,/开机自启/);
    blocked=false;
    assert.equal((await invoke('launchAtLogin',true)).launchAtLogin,true);
    const off=await invoke('launchAtLogin',false);
    assert.equal(off.launchAtLogin,false);
    assert.equal(off.autoConnect,true);
    assert.deepEqual(writes,[true,true,true,false]);
    assert(!Object.hasOwn(JSON.parse(fs.readFileSync(path.join(home,'local-models.json'))),'launchAtLogin'));
});
