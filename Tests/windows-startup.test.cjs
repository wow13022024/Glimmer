'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {Backend}=require('../Windows/backend.cjs');

function fixture(t) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 启动 ')),apps=[],loads=[];
    // Two identically named files must never be substituted on cold start.
    const models=['one','two'].map(dir=>{
        const file=path.join(home,dir,'local.gguf'),name='local',backend='GGUF';
        const id=[backend,process.platform==='win32'?file.toLowerCase():file,name].join('|');
        return {name,backend,id,path:file,size:128,badges:['GGUF'],capabilities:['文本']};
    });
    function boot(){
        const app=new Backend({home,dataDir:home,env:{}});
        apps.push(app);
        app.load=async track=>{
            loads.push(track.item.id);
            await new Promise(resolve=>track.signal.addEventListener('abort',resolve,{once:true}));
        };
        return app;
    }
    t.after(async()=>{
        for (const app of apps) await app.invoke('quit');
        fs.rmSync(home,{recursive:true,force:true});
    });
    const first=boot();
    first.s.models=models;
    first.s.catalogReady=true;
    return {home,models,first,loads,boot};
}

test('One 识别共用本机地址的模型组，跳过重名提供商和混用的地址',async t=>{
    const {home,first:b,models:[item]}=fixture(t);
    b.s.unifiedAccess=true;
    const file=path.join(home,'opencode.json');
    b.env.OPENCODE_CONFIG=file;
    const options={baseURL:'http://127.0.0.1:11744/v1'};
    const group={options,models:{auto:{modelID:'Glimmer One'},manual:{id:item.name}}};
    function write(provider) {fs.writeFileSync(file,JSON.stringify({provider}));}
    write({glimmer:group});
    const endpoint=b.clientFor(item);
    assert.equal(endpoint?.port,11744);
    assert.equal(b.portFor(item,endpoint),11744);
    assert.equal(require('../Windows/ports.cjs').sync(endpoint,11745),false);
    assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify({provider:{glimmer:group}}));
    write({glimmer:group,other:{...group,options:{baseURL:'http://localhost:11746/v1'}}});
    assert.equal(b.clientFor(item),undefined);
    for (const extra of [{id:'unrelated'},{id:'remote',options:{baseURL:'https://example.org/v1'}}]) {
        write({glimmer:{...group,models:{...group.models,extra}}});
        assert.equal(b.clientFor(item),undefined);
    }
    const {auto,manual}=group.models;
    write({glimmer:{options,models:{auto}}});
    assert.equal(b.clientFor(item)?.port,11744);
    const other={baseURL:'http://localhost:11746/v1'};
    const pinned={...auto,options},local={...manual,options};
    const image={...auto,type:'image'};
    for (const models of [{auto:pinned,manual},{auto,manual:local},{auto:pinned,manual:local},
        {auto,manual,image},{auto:pinned,manual,image}]) {
        write({glimmer:{options,models}});
        const selected=b.clientFor(item);
        assert.equal(selected?.port,11744);
        assert.equal(require('../Windows/ports.cjs').sync(selected,11745),false);
        item.servicePort=11744;
        assert.equal(b.clientFor(item),undefined);
        delete item.servicePort;
    }
    // A split provider can still have only one ID on the local endpoint.
    for (const models of [{auto,remote:{options:{baseURL:'https://example.org/v1'}}},
        {auto:pinned,manual,extra:{options}},{auto:pinned,manual:{...manual,options:{baseURL:null}}},
        {auto:pinned,manual:{...manual,options:{baseURL:'http://127.0.0.1:11744/api'}}},
        {auto:{...auto,options:other},manual},{auto,manual:{...manual,options:other}}]) {
        write({glimmer:{options,models}});
        assert.equal(b.clientFor(item),undefined);
    }
    write({glimmer:group});
    item.servicePort=11744;
    assert.equal(b.clientFor(item),undefined);
});

test('旧版缓存的向量 GGUF 不得出现在对话候选，普通同名文件保留',async t=>{
    const {first,models,boot}=fixture(t);
    models[1].modelName='Qwen3 Embedding 4B';
    first.save();
    const restored=boot();
    assert.deepEqual(restored.s.models.map(m=>m.id),[models[0].id]);
});

test('升级后旧索引保留选中的原始 ID，只要求刷新一次',async t=>{
    const {first,models,boot}=fixture(t);
    await first.invoke('select',models[1].id);
    const saved=JSON.parse(fs.readFileSync(first.path,'utf8'));
    saved.catalogVersion=9;
    fs.writeFileSync(first.path,JSON.stringify(saved));
    const interrupted=boot(),gate=Promise.withResolvers();
    interrupted.scanCatalog=async()=>{await gate.promise;throw new Error('scan interrupted');};
    const pending=interrupted.invoke('initialize');
    await interrupted.invoke('autoCheckUpdates',false);
    gate.resolve();
    await pending;
    const next=boot();
    assert.equal(next.s.autoCheckUpdates,false);
    assert.equal(next.s.catalogReady,false);
    assert.deepEqual(next.s.models.map(model=>model.id),models.map(model=>model.id));
    assert.equal(next.lastId,models[1].id);
    next.s.catalogReady=true;
    next.save();
    assert.equal(boot().s.catalogReady,false,'局部扫描不能完成旧索引升级');
    next.save(true);
    const restored=boot();
    assert.equal(restored.s.catalogReady,true);
    assert.equal((await restored.invoke('initialize')).selected.id,models[1].id);
});

test('仅在模型活动时采集实际内存，压力持续才提醒，恢复、睡眠和停止正确清理',async t=>{
    const {first:app,models}=fixture(t);
    const MiB=2**20,events=[];
    let total=32*1024*MiB,available=200*MiB;
    app.notify=(event,data)=>{if (event==='memoryPressure') events.push(data);};
    app.listenWhileIdle=async()=>{};
    app.load=async()=>app.push({phase:'loading'});
    t.mock.timers.enable({apis:['setInterval']});
    t.mock.method(os,'totalmem',()=>total);
    const read=t.mock.method(os,'freemem',()=>{
        if (available===null) throw Error('unavailable');
        return available;
    });
    const advance=(ms=3000)=>{t.mock.timers.tick(ms);return app.snapshot().memoryPressure;};
    models[0].size=2*total;
    app.apply(models[0],false);
    assert(!('memoryHint' in app.snapshot()));
    assert.equal(advance(6000),'');
    assert.equal(read.mock.callCount(),0);
    await app.invoke('start');
    assert.equal(advance(2999),'');
    available=5*1024*MiB;
    assert.equal(advance(1),'','一次短暂低余量不应报警');
    for (available of [0,null,-1,NaN,total+1,1*MiB,null]) assert.equal(advance(),'');
    assert.deepEqual(events,[]);
    app.push({phase:'ready'});
    total=128*1024*MiB;
    available=800*MiB;
    assert.equal(advance(),'');
    assert.equal(advance(),'','仅占用比例高不应报警');
    total=8*1024*MiB;
    available=400*MiB;
    assert.equal(advance(),'');
    assert.equal(advance(),'','仅可用内存低不应报警');
    available=125*MiB;
    app.push({generating:true});
    assert.equal(advance(),'');
    assert.equal(advance(),'low');
    assert.equal(advance(),'low');
    assert.deepEqual(events,['low']);
    available=500*MiB;
    assert.equal(advance(),'');
    assert.equal(advance(),'normal');
    app.push({sleeping:true,generating:false});
    const before=read.mock.callCount();
    assert.equal(advance(12000),'');
    assert.equal(read.mock.callCount(),before);
    available=100*MiB;
    app.push({waking:true});
    assert.equal(advance(),'low');
    await app.invoke('stop');
    const stopped=read.mock.callCount();
    assert.equal(advance(12000),'');
    assert.equal(read.mock.callCount(),stopped);
    assert.deepEqual(events,['low','','normal','low']);
    available=2*1024*MiB;
    await app.invoke('start');
    assert.equal(advance(),'normal');
    await app.invoke('quit');
    const quit=read.mock.callCount();
    assert.equal(advance(12000),'');
    assert.equal(read.mock.callCount(),quit);
});

test('停止失败恢复监控后，旧的存活检查不能再停止模型或重复安排监控',async t=>{
    const {first:app,models}=fixture(t);
    app.apply(models[0],false);
    app.listenWhileIdle=async()=>{};
    app.load=async track=>{track.control={pid:10001};app.push({phase:'ready'});app.watchControl(track);};
    t.mock.timers.enable({apis:['setTimeout']});
    t.mock.method(process,'kill',()=>{throw Error('verify owner');});
    t.mock.method(app,'stopControlled',async()=>{throw Error('busy');});
    const probe=Promise.withResolvers();
    const check=t.mock.method(require('../Windows/ports.cjs'),'verifyControl',()=>probe.promise);
    await app.invoke('start');
    t.mock.timers.tick(10000);
    assert.equal(check.mock.callCount(),1);
    assert.equal((await app.invoke('stop')).phase,'ready');
    const current=app.track.watch;
    probe.resolve(false);
    await probe.promise;
    assert.equal(app.s.phase,'ready');
    assert.equal(app.track.watch,current);
});

test('切换只在旧模型释放后内存仍紧张时短暂等待，恢复、取消和未知读数均不阻塞',async()=>{
    const {waitForRelease}=require('../Windows/lifecycle.cjs');
    let count=0;
    await waitForRelease(()=>true,()=>++count<2?'low':'normal');
    assert.equal(count,2);
    await waitForRelease(()=>false,()=>assert.fail('用户已取消切换'));
    count=0;
    await waitForRelease(()=>true,()=>{count++;return '';});
    assert.equal(count,1);
    count=0;
    await waitForRelease(()=>true,()=>{count++;return 'low';});
    assert.equal(count,6);
});

test('默认不开启，选择模型后下次冷启动只触发一次且可取消', {timeout:3000},async t=>{
    const {first,models,loads,boot}=fixture(t);
    const initial=await first.invoke('initialize');
    assert.equal(initial.launchAtLogin,false);
    assert.equal(initial.autoConnect,false);
    assert.equal((await first.invoke('autoConnect','true')).autoConnect,false);
    await first.invoke('autoConnect',true);
    await first.invoke('select',models[1].id);
    await first.invoke('initialize');
    assert.deepEqual(loads,[]);
    const second=boot();
    const [restored]=await Promise.all([second.invoke('initialize'),second.invoke('initialize')]);
    assert.equal(restored.autoConnect,true);
    assert.equal(restored.launchAtLogin,false);
    assert.equal(restored.phase,'starting');
    assert.deepEqual(loads,[models[1].id]);
    assert.equal((await second.invoke('stop')).phase,'off');
    await second.invoke('initialize');
    second.scanCatalog=async()=>true;
    await second.invoke('scan');
    assert.deepEqual(loads,[models[1].id]);
    await second.invoke('autoConnect',false);
    const third=await boot().invoke('initialize');
    assert.equal(third.autoConnect,false);
    assert.equal(third.selected.id,models[1].id);
    assert.deepEqual(loads,[models[1].id]);
});

test('关闭自动连接只取消正在自动加载的模型，保留手动启动和已就绪的模型',async t=>{
    const {first,boot}=fixture(t);
    await first.invoke('initialize');
    await first.invoke('autoConnect',true);
    const app=boot();
    assert.equal((await app.invoke('initialize')).phase,'starting');
    assert.equal((await app.invoke('autoConnect',false)).phase,'off');
    await app.invoke('autoConnect',true);
    const manual=app.invoke('start');
    assert.equal((await app.invoke('autoConnect',false)).phase,'starting');
    await app.invoke('stop');
    await manual;
    await app.invoke('autoConnect',true);
    const ready=boot();
    ready.load=async()=>ready.push({phase:'ready'});
    await ready.invoke('initialize');
    assert.equal((await ready.invoke('autoConnect',false)).phase,'ready');
});

test('自动连接等待目录恢复，扫描过程中关闭开关可取消本次计划',async t=>{
    const {first,boot,loads,models}=fixture(t);
    await first.invoke('initialize');
    await first.invoke('autoConnect',true);
    for (const cancel of [true,false]) {
        first.save();
        const app=boot(),gate=Promise.withResolvers();
        app.s.catalogReady=false;
        app.scanCatalog=async()=>{
            await gate.promise;
            app.s.catalogReady=true;
            app.apply(models[0],false);
        };
        const init=app.invoke('initialize');
        await app.invoke('initialize');
        assert.deepEqual(loads,[]);
        if (cancel) await app.invoke('autoConnect',false);
        gate.resolve();
        await init;
        assert.deepEqual(loads,cancel?[]:[models[0].id]);
    }
});

test('原模型消失后，即使名称相同或再次重启也不会启动兜底项',async t=>{
    const {first,boot,models,loads}=fixture(t);
    await first.invoke('initialize');
    await first.invoke('autoConnect',true);
    first.s.models=[models[1]];
    first.save();
    const second=boot();
    const missing=await second.invoke('initialize');
    assert.equal(missing.selected.id,models[1].id);
    assert.match(missing.error,/模型不可用/);
    second.save();
    const third=boot();
    await third.invoke('initialize');
    assert.deepEqual(loads,[]);
    await third.invoke('select',models[1].id);
    await boot().invoke('initialize');
    assert.deepEqual(loads,[models[1].id]);
});

test('无模型时可开启自动连接，手动启动后才记住目标，加载报错后不重试',async t=>{
    const {first,models,boot,loads}=fixture(t);
    first.s.models=[];
    await first.invoke('initialize');
    await first.invoke('autoConnect',true);
    first.s.models=models;
    first.apply(models[0],false);
    first.save();
    const second=boot();
    await second.invoke('initialize');
    assert.deepEqual(loads,[]);
    const manual=second.invoke('start');
    await second.invoke('stop');
    await manual;
    const third=boot();
    let attempts=0;
    third.load=async()=>{attempts++;throw Object.assign(new Error(),{code:'ENOENT'});};
    await third.invoke('initialize');
    await new Promise(setImmediate);
    const state=await third.invoke('initialize');
    assert.match(state.error,/找不到/);
    assert.equal(state.phase,'off');
    assert.equal(attempts,1);
});

test('智能休眠开关和时长独立保存，沿用旧时长且不误启用关闭或损坏的偏好',async t=>{
    const {first,boot}=fixture(t);
    const check=(app,enabled,minutes)=>{
        assert.equal(app.s.idleEnabled,enabled);
        assert.equal(app.s.idleMinutes,minutes);
    };
    check(first,false,15);
    for (const bad of [0,1,'15',true]) await first.invoke('idleMinutes',bad);
    await first.invoke('idleEnabled',1);
    check(first,false,15);
    await first.invoke('idleMinutes',60);
    check(boot(),false,60);
    await first.invoke('idleEnabled',true);
    await first.invoke('idleMinutes',30);
    check(boot(),true,30);
    await first.invoke('idleEnabled',false);
    const restored=boot();
    check(restored,false,30);
    await restored.invoke('idleEnabled',true);
    check(restored,true,30);
    for (const old of [0,9,'15',5]) {
        fs.writeFileSync(first.path,JSON.stringify({idleMinutes:old}));
        check(boot(),old===5,old===5?5:15);
    }
});

test('托盘和任务栏只能隐藏一个，兼容旧值，保存失败同时恢复两个开关',async t=>{
    const {first,home,boot}=fixture(t);
    const check=(state,tray,taskbar)=>assert.deepEqual([state.hideTrayIcon,state.hideTaskbarIcon],[tray,taskbar]);
    check(first.snapshot(),false,false);
    for(const saved of [{hideTrayIcon:true},{hideTrayIcon:true,hideTaskbarIcon:true}]){
        fs.writeFileSync(first.path,JSON.stringify(saved));
        check(boot().snapshot(),true,false);
    }
    const app=boot();
    check(await app.invoke('hideTaskbarIcon',1),true,false);
    check(await app.invoke('hideTaskbarIcon',false),true,false);
    check(await app.invoke('hideTaskbarIcon',true),false,true);
    check(boot().snapshot(),false,true);
    check(await app.invoke('hideTrayIcon',true),true,false);
    check(boot().snapshot(),true,false);
    check(await app.invoke('hideTrayIcon',false),false,false);
    check(boot().snapshot(),false,false);
    const file=path.join(home,'blocked');
    fs.writeFileSync(file,'');
    for (const [active,other] of [['hideTrayIcon','hideTaskbarIcon'],['hideTaskbarIcon','hideTrayIcon']]) {
        const instance=boot();
        await instance.invoke(active,true);
        instance.path=path.join(file,'local-models.json');
        const failed=await instance.invoke(other,true);
        assert(failed[active] && !failed[other]);
        assert.match(failed.error,/未能保存/);
        assert(boot().snapshot()[active]);
    }
});

test('偏好保存失败回滚开关并报告错误',async t=>{
    const {first,home}=fixture(t);
    await first.invoke('initialize');
    const file=path.join(home,'file');
    fs.writeFileSync(file,'');
    first.path=path.join(file,'local-models.json');
    const state=await first.invoke('autoConnect',true);
    assert.equal(state.autoConnect,false);
    assert.match(state.error,/未能保存/);
    const failed=await first.invoke('hideTrayIcon',true);
    assert.equal(failed.hideTrayIcon,false);
    assert.match(failed.error,/未能保存/);
    assert.equal((await first.invoke('idleEnabled',true)).idleEnabled,false);
    assert.equal((await first.invoke('idleMinutes',60)).idleMinutes,15);
});
