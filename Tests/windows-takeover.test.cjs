'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {once}=require('node:events');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const ports=require('../Windows/ports.cjs');
const {Backend}=require('../Windows/backend.cjs');

const model='fixture-7b';
const engines=[
    ['polystrata','STRATA_API_KEY','strata'],
    ['projectmaya','MAYA_API_KEY','maya'],
    ['inferssd','LLAMA_API_KEY','llamacpp'],
    ['basalt-ada','BASALT_ADA_API_KEY','basalt']
];

// Exercise both HTTP gateways without listening on the test machine's LAN.
function fakeLAN(t) {
    const host='192.168.45.12',listen=http.Server.prototype.listen;
    let endpoint;
    t.mock.method(os,'networkInterfaces',()=>({'Wi-Fi':[
        {address:host,netmask:'255.255.255.0',internal:false,family:'IPv4',mac:'1a:2b:3c:4d:5e:6f'}
    ]}));
    t.mock.method(http.Server.prototype,'listen',function(options) {
        if (options.host==='127.0.0.1') return listen.call(this,options);
        assert.equal(options.host,host);
        this.prependOnceListener('listening',()=>{endpoint='http://127.0.0.1:'+this.address().port;});
        this.prependListener('connection',socket=>Object.defineProperty(socket,'remoteAddress',{value:'192.168.45.89'}));
        return listen.call(this,0,'127.0.0.1');
    });
    return ()=>endpoint;
}

async function fixture(t,[engine,variable,owner],loaded=true) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-takeover-'));
    const key=randomBytes(24).toString('hex');
    const env={HOME:home,USERPROFILE:home,TEMP:home,TMP:home,[variable]:key};
    const unload=engine==='polystrata'?'/v1/unload':'/models/unload';
    const state={loaded,busy:false,posts:[],denied:[],releases:[]};
    const server=http.createServer(async(req,res)=>{
        let raw='';
        for await (const chunk of req) raw+=chunk;
        const body=raw?JSON.parse(raw):null;
        const json=(value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
        if (req.method==='POST') state.posts.push({route:req.url,body});
        if (req.headers.authorization!=='Bearer '+key && !(req.url==='/v1/models' && engine==='inferssd')) {
            state.denied.push(req.url);
            return json({error:{message:'unauthorized'}},401);
        }
        const status={value:state.loaded?'loaded':'unloaded'};
        const item={id:model,object:'model',owned_by:owner,status,context_length:8192};
        if (state.nested) {
            item.alias_of=null;
            item.state=status;
            delete item.status;
        }
        if (req.url==='/v1/models') {
            if (state.replaceOnUnload && state.replaced) state.probedReplacement=true;
            if (state.replaceDuringProbe) state.replaced=true;
            if (state.flags) Object.assign(item,state.flags);
            if (state.readyOnly) {
                delete item.status;
                item.is_ready=state.loaded;
                if (!state.loaded) item.is_loaded=false;
            }
            const rows=state.conflict ? [item,{...item,status:'unloaded'}]:[item];
            return json({object:'list',data:rows,error:engine==='polystrata'?false:null});
        }
        if (req.url==='/v1/models/current' && engine==='basalt-ada') return json(item);
        if (req.url==='/props' && engine==='inferssd') return json({default_generation_settings:{n_ctx:8192}});
        if (req.url==='/v1/chat/completions' && body?.model===model && state.loaded)
            return json({choices:[{message:{role:'assistant',content:'ok'}}],
                usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11,prompt_tokens_details:{cached_tokens:2}}});
        if (req.url===unload && req.method==='POST' && body?.model===model) {
            if (state.replaceOnUnload) state.replaced=true;
            if (state.changeOnUnload) state.flags={state:'reloading'};
            if (state.unsupported) return json({error:'unsupported'},404);
            if (state.busy) return json({error:{code:'busy',message:'model is busy'}},409);
            if (!state.keepLoaded) state.loaded=false;
            return json({success:true,unloaded:true,model});
        }
        return json({error:{message:'unexpected endpoint'}},404);
    });
    // Give the unrelated discovery probes a dedicated, empty fixture.
    const empty=http.createServer((_req,res)=>res.writeHead(404).end());
    for (const service of [server,empty]) {
        service.listen(0,'127.0.0.1');
        await once(service,'listening');
    }
    const port=server.address().port,other=empty.address().port;
    const lan=fakeLAN(t);
    t.mock.method(ports,'listeners',async()=>['compatible:'+port+':'+engine]);
    t.mock.method(ports,'acquireControl',async(p,kind)=>p===port && kind===engine?{port,engine}:undefined);
    t.mock.method(ports,'verifyControl',async handle=>!state.replaced && handle?.port===port && handle.engine===engine);
    t.mock.method(ports,'releaseControl',async handle=>{state.releases.push(handle);return true;});
    const vault=new Map();
    const safeStorage={
        isEncryptionAvailable:()=>true,
        encryptString(value) {
            const id=randomBytes(16);
            vault.set(id.toString('hex'),value);
            return id;
        },
        decryptString:id=>vault.get(id.toString('hex'))
    };
    const b=new Backend({dataDir:path.join(home,'prefs'),resourcesDir:home,home,env,safeStorage,
        ports:{ollama:other,studio:other}});
    t.after(async()=>{
        state.busy=false;
        try {await b.invoke('quit');}
        finally {
            for (const service of [server,empty]) {service.closeAllConnections();service.close();}
            fs.rmSync(home,{recursive:true,force:true});
        }
    });
    const initial=await b.invoke('initialize');
    assert.equal(initial.autoConnect,false);
    assert.equal(initial.selected?.apiEngine,engine,initial.error);
    assert.equal(initial.selected.name,model);
    assert(!JSON.stringify(initial).includes(key));
    return {b,state,unload,lan,port};
}

async function chat(endpoint,token) {
    const headers={'Content-Type':'application/json'};
    if (token) headers.Authorization='Bearer '+token;
    const res=await fetch(endpoint+'/v1/chat/completions',{method:'POST',headers,
        body:JSON.stringify({model,messages:[{role:'user',content:'你好'}],stream:false})});
    assert.equal(res.status,200);
    assert.equal((await res.json()).choices[0].message.content,'ok');
}

test('休眠后接管外部引擎须先验证对话，重试成功后监视进程并允许停止',async t=>{
    const {b,state,port}=await fixture(t,engines[0],false);
    const item=b.s.selected,abort=new AbortController();
    // A local profile went to sleep. The same model now has an external listener.
    item.backend='PolyStrata';
    t.mock.method(require('../Windows/forks.cjs'),'profile',async()=>({name:model,port}));
    const track=b.track={item,abort,signal:abort.signal,closeLocal:b.local,one:false};
    Object.assign(b.s,{phase:'ready',sleeping:true});
    await assert.rejects(b.wake(track));
    assert(b.s.sleeping && !b.s.waking);
    assert.equal(track.control,undefined);
    assert.equal(track.watch,undefined);
    state.loaded=true;
    await b.wake(track);
    assert(!b.s.sleeping && !b.s.borrowed);
    assert.equal(track.control?.port,port);
    assert.ok(track.watch);
    assert.equal((await b.invoke('stop')).phase,'off');
    assert.equal(state.loaded,false);
});

test('识别嵌套状态和空别名，未加载时不接管，卸载后重新检查状态',async t=>{
    const {b,state}=await fixture(t,engines[1],false);
    state.nested=true;
    await b.observeRunning();
    assert.equal(b.s.phase,'off');
    state.loaded=true;
    await b.observeRunning();
    assert.equal(b.s.phase,'ready');
    state.keepLoaded=true;
    await b.invoke('stop');
    assert.equal(b.s.phase,'ready');
    state.keepLoaded=false;
    await b.invoke('stop');
    assert.equal(b.s.phase,'off');
    assert.equal(state.loaded,false);
});

test('区分首次加载、重新加载、惰性加载和无状态单模型服务',()=>{
    const {serviceActivity}=require('../Windows/service-control.cjs');
    for (const value of ['loading','reloading','starting','initializing']) {
        assert.equal(serviceActivity({state:{value},is_ready:true}),'pending');
    }
    assert.equal(serviceActivity({is_ready:false}),'pending');
    assert.equal(serviceActivity({status:'loaded',is_ready:false}),'pending');
    assert.equal(serviceActivity({is_loaded:false,is_ready:false}),'unloaded');
    assert.equal(serviceActivity({state:{value:'unloaded'},is_ready:false}),'unloaded');
    assert.equal(serviceActivity({status:null}),'unreported');
    assert.equal(serviceActivity({is_ready:true}),'active');
    assert.equal(serviceActivity({is_ready:true,status:'unloaded'}),'invalid');
});

test('接管只接受真实布尔值，忽略矛盾状态和无效的就绪标志',async t=>{
    const {b,state}=await fixture(t,engines[1],false);
    state.loaded=true;
    for (const flags of [{is_ready:'false'},{is_loaded:1},{status:''},{state:{value:'unloaded'}},{is_ready:false}]) {
        state.flags=flags;
        await b.observeRunning();
        assert.equal(b.s.phase,'off',JSON.stringify(flags));
    }
    state.flags={is_loaded:true,is_ready:true,state:{value:'active'}};
    await b.observeRunning();
    assert.equal(b.s.phase,'ready');
});

test('卸载确认后模型仍报告就绪时保留运行状态',async t=>{
    const {b,state}=await fixture(t,engines[1],false);
    state.loaded=state.readyOnly=true;
    await b.observeRunning();
    assert.equal(b.s.phase,'ready');
    state.keepLoaded=true;
    const refused=await b.invoke('stop');
    assert.equal(refused.phase,'ready');
    assert.match(refused.error,/卸载/);
    state.keepLoaded=false;
    assert.equal((await b.invoke('stop')).phase,'off');
});

test('同一服务对一个 ID 返回冲突状态时保留列表项，但不自动接管',async t=>{
    const {b,state}=await fixture(t,engines[1],false);
    state.loaded=state.conflict=true;
    await b.observeRunning();
    assert.equal(b.s.models.filter(m=>m.name===model).length,1);
    assert.equal(b.s.phase,'off');
    assert.equal(state.posts.length,0);
    state.conflict=false;
    await b.observeRunning();
    assert.equal(b.s.phase,'ready');
});

test('监听进程被替换时不向新进程发送卸载请求',async t=>{
    const {b,state,unload}=await fixture(t,engines[0]);
    for (let n=0;n<300 && b.s.phase!=='ready';n++) await delay(10);
    assert.equal(b.s.phase,'ready');
    state.replaced=true;
    const stopped=await b.invoke('stop');
    assert.equal(stopped.phase,'off');
    assert.match(stopped.error,/变化/);
    assert(!state.posts.some(p=>p.route===unload));
    assert.equal(state.releases.length,0);
});

test('停止前和 InferSSD 受控退出前均复查状态，加载中和状态冲突不卸载',async t=>{
    const {b,state,unload}=await fixture(t,engines[2],false);
    state.loaded=true;
    await b.observeRunning();
    assert.equal(b.s.phase,'ready');
    state.unsupported=true;
    for (const flags of [{state:'reloading'},{is_ready:false},{is_ready:'true'},{state:'unloaded'}]) {
        state.flags=flags;
        assert.equal((await b.invoke('stop')).phase,'ready');
        assert(!state.posts.some(p=>p.route===unload));
        assert.deepEqual(state.releases,[]);
    }
    state.flags=null;
    state.changeOnUnload=true;
    assert.equal((await b.invoke('stop')).phase,'ready');
    assert.equal(state.posts.filter(p=>p.route===unload).length,1);
    assert.deepEqual(state.releases,[]);
    state.flags=null;
    state.changeOnUnload=false;
    assert.equal((await b.invoke('stop')).phase,'off');
    assert.equal(state.releases.length,1);
});

test('InferSSD 卸载期间进程被替换时不再发起带密钥的复查',async t=>{
    const {b,state}=await fixture(t,engines[2],false);
    state.loaded=true;
    await b.observeRunning();
    assert.equal(b.s.phase,'ready');
    state.unsupported=state.replaceOnUnload=true;
    const stopped=await b.invoke('stop');
    assert.equal(stopped.phase,'off');
    assert.match(stopped.error,/变化/);
    assert(state.replaced && !state.probedReplacement);
    assert.deepEqual(state.releases,[]);
});

test('仅独占的 InferSSD worker 在无卸载接口时走受控退出',async t=>{
    const {b,state,port}=await fixture(t,engines[2]);
    for (let n=0;n<300 && b.s.phase!=='ready';n++) await delay(10);
    assert.equal(b.s.phase,'ready');
    state.unsupported=true;
    assert.equal((await b.invoke('stop')).phase,'off');
    assert.deepEqual(state.releases,[{port,engine:'inferssd'}]);
});

test('查询模型列表时进程发生变化，停止前再次核对归属',async t=>{
    const {b,state,unload}=await fixture(t,engines[0]);
    for (let n=0;n<300 && b.s.phase!=='ready';n++) await delay(10);
    assert.equal(b.s.phase,'ready');
    state.replaceDuringProbe=true;
    const stopped=await b.invoke('stop');
    assert(state.replaced);
    assert.equal(stopped.phase,'off');
    assert(!state.posts.some(p=>p.route===unload));
    assert.match(stopped.error,/变化/);
});

test('只使用已确认的回环引擎凭据，不向重用代理端口或不同引擎转发',async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-auth-'));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const env={OPENCODE_CONFIG:path.join(home,'client.json')};
    const client={models:{fixture:{}},options:{baseURL:'http://localhost:29430/v1',apiKey:'key-fixture'}};
    const write=()=>fs.writeFileSync(env.OPENCODE_CONFIG,JSON.stringify({provider:{local:client}}));
    write();
    const b=new Backend({home,env,dataDir:home});
    t.after(()=>b.invoke('quit'));
    const endpoint=ports.configs(home,env)[0];
    const listener=['compatible:29430:basalt-ada'];
    assert.equal(await b.serviceKey(29430,listener),'key-fixture');
    assert.equal(await b.serviceKey(29430,[]),undefined);
    assert.equal(await b.serviceKey(29430,['compatible:29430:llama.cpp']),undefined);
    b.apiRoutes=[{provider:ports.providerID(endpoint),upstream:29430,proxy:29431,name:'fixture',owner:'',engine:'basalt-ada'}];
    client.options.baseURL='http://localhost:29431/v1';
    write();
    assert.equal(await b.serviceKey(29430,listener),'key-fixture');
    assert.equal(await b.serviceKey(29431,['compatible:29431:basalt-ada']),undefined);
    assert.equal(await b.serviceKey(29430,['compatible:29430:inferssd']),undefined);
    client.options.apiKey='{env:UNRELATED}';
    write();
    assert.equal(await b.serviceKey(29430,listener),undefined);
    assert(!JSON.stringify(b.snapshot()).includes('key-fixture'));
});

for (const spec of engines) {
    const engine=spec[0];
    test(engine+' 接管已加载模型并分别统计本机和网络请求，忙碌时保留运行状态', {timeout:12000},async t=>{
        const {b,state,unload,lan,port}=await fixture(t,spec);
        for (let n=0;n<300 && b.s.phase!=='ready';n++) await delay(10);
        const ready=b.snapshot();
        assert.equal(ready.phase,'ready',ready.error);
        assert.equal(ready.borrowed,false);
        assert.notEqual(Number(new URL(ready.endpoint).port),port);
        await chat(ready.endpoint);
        const shared=await b.invoke('share',true);
        assert.equal(shared.sharing,true,shared.shareError);
        assert(b.shareKey() && lan());
        await chat(lan(),b.shareKey());
        const usage=(await b.usageReport(true)).periods[2];
        for (const source of [usage.local,usage.lan])
            assert.deepEqual([source.calls,source.input,source.output,source.cache],[1,6,3,2]);
        const attempts=()=>state.posts.filter(p=>p.route===unload).map(p=>p.body?.model);
        state.busy=true;
        assert.equal((await b.invoke('stop')).phase,'ready');
        assert.deepEqual(attempts(),[model]);
        assert.deepEqual(state.releases,[]);
        assert(state.loaded);
        state.busy=false;
        state.keepLoaded=true;
        const refused=await b.invoke('stop');
        assert.equal(refused.phase,'ready');
        assert.match(refused.error,/卸载/);
        assert.equal(refused.sharing,true);
        state.keepLoaded=false;
        const stopped=await b.invoke('stop');
        assert.equal(stopped.phase,'off',stopped.error);
        assert.equal(stopped.sharing,true); // Authenticated standby keeps the listener, not the engine.
        assert.deepEqual(attempts(),[model,model,model]);
        assert.equal(state.loaded,false);
        assert.deepEqual(state.denied,[]);
    });

    test(engine+' 外部模型已卸载时初始化和刷新均不自动唤醒', {timeout:6000},async t=>{
        const {b,state}=await fixture(t,spec,false);
        await delay(100);
        assert.equal(b.s.phase,'off');
        await b.invoke('scan');
        await delay(100);
        assert.equal(b.s.phase,'off');
        assert.deepEqual(state.posts,[]);
        assert.deepEqual(state.releases,[]);
        assert.deepEqual(state.denied,[]);
    });
}
