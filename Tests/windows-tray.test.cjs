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

async function fixture({system={},execPath,backend,shell}={}) {
    let launch,tray,notify,cursor,state={phase:'off',selected:{name:'local'}};
    const windows=[],calls=[],trays=[],copies=[],icons=[];
    class Backend {
        constructor(options){notify=options.notify;}
        snapshot(){return state;}
        async invoke(action){calls.push(action);}
    }
    class BrowserWindow extends EventEmitter {
        constructor(options){
            super();
            this.bounds={...options};
            this.sent=[];
            this.webContents=Object.assign(new EventEmitter(),{
                setWindowOpenHandler(){},session:{setPermissionRequestHandler(){}},
                send:(...message)=>this.sent.push(message.length===3 && message[2]===undefined ? message.slice(0,2):message)
            });
            windows.push(this);
        }
        async loadFile(file){this.webContents.mainFrame={url:pathToFileURL(file).href};}
        setSkipTaskbar(hidden){
            this.bounds.skipTaskbar=hidden;
            icons.push(hidden?'hide taskbar':'show taskbar');
        }
        isMinimized(){return !!this.minimized;}
        minimize(){this.minimized=true;}
        restore(){this.minimized=false;}
        isDestroyed(){return !!this.destroyed;}
        isVisible(){return this.visible && !this.destroyed;}
        getBounds(){return this.bounds;}
        show(){this.visible=true;}
        showInactive(){this.visible=true;}
        focus(){}
        hide(){this.visible=false;}
        destroy(){this.destroyed=true;this.emit('closed');}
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
    const screen={getCursorScreenPoint:()=>cursor,getDisplayNearestPoint(point){assert.equal(point,cursor);return {workArea};}};
    const nativeTheme=Object.assign(new EventEmitter(),{shouldUseDarkColorsForSystemIntegratedUI:false});
    const electron={app,BrowserWindow,Tray,ipcMain,screen,nativeTheme,shell:shell || {openExternal:url=>calls.push(url)},clipboard:{writeText:t=>copies.push(t)},Menu:{setApplicationMenu(){},buildFromTemplate:rows=>rows},
        nativeImage:{createFromPath:()=>({resize(){}})}};
    vm.runInNewContext(fs.readFileSync(main,'utf8'),{
        require:m=>m==='electron'?electron:m==='./backend.cjs'?{Backend:backend || Backend}:require('node:module').createRequire(main)(m),
        __dirname:path.dirname(main),process:{resourcesPath:__dirname,execPath},setTimeout,clearTimeout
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
    const invoke=(key,arg,source=windows[0])=>handlers.get('glimmer:action')({senderFrame:source.webContents.mainFrame},key,arg);
    const command=(key,arg,source=windows[0])=>handlers.get('glimmer:window')({senderFrame:source.webContents.mainFrame},key,arg);
    return {open,rightClick,action,update,calls,copies,main:windows[0],get tray(){return tray;},trays,icons,nativeTheme,invoke,command,app};
}
const latest=menu=>menu.sent.filter(([channel])=>channel==='tray:state').at(-1)[1];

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

test('休眠与统一接入只接受有效设置，复制值取自已固定端口',async()=>{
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
    assert(!await command('localCopy','localAlias'));
    update({unifiedAccess:true});
    assert(!await command('localCopy','localURL'));
    update({phase:'ready',sleeping:true,unifiedPort:11572});
    assert.match(tray.status,/休眠中/);
    update({waking:true});
    assert.match(tray.status,/正在唤醒/);
    assert(await command('localCopy','localURL'));
    assert(await command('localCopy','localAlias'));
    assert(!await command('localCopy','key'));
    assert.deepEqual(copies,['http://127.0.0.1:11572/v1','Glimmer Current']);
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
