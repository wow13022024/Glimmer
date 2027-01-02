'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const os=require('node:os');
const http=require('node:http');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {once,getEventListeners}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {Backend}=require('../Windows/backend.cjs');
const {network,onSubnet,openLocal}=require('../Windows/lan.cjs');

const privateAddress='192.168.45.12';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
function wifi(address=privateAddress) {
    return {'Wi-Fi':[{address,netmask:'255.255.255.0',internal:false,family:'IPv4',mac:'1a:2b:3c:4d:5e:6f'}]};
}

async function wait(fn) {
    for (let n=0;n<100;n++) {
        if (fn()) return;
        await delay(10);
    }
    assert.fail('未在限定时间内收到预期请求');
}

// Only bind to loopback in tests. Simulate the private interface and peer
// address at the socket boundary without requiring access to the host LAN.
async function local(t, answer, autostart=true, owned, preferredPort, secondSize=1000) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-local-'));
    const events=[],devices=[],activity=[],calls=[];
    let interfaces=wifi(), peer='192.168.45.89', base='', busy=false;
    const engine=http.createServer(async (req,res)=>{
        let body='';
        for await(const data of req.setEncoding('utf8')) body+=data;
        const reply=obj=>res.end(JSON.stringify(obj));
        switch (req.url) {
            case '/api/tags':return reply({models:[{name:'local-a',size:1000},{name:'local-b',size:secondSize}]});
            case '/api/v1/models':return reply({models:[]});
            case '/api/show':return reply({capabilities:['completion']});
            case '/api/ps':return reply({models:owned && !owned.loaded ? []:[{name:'local-a'},{name:'local-b'}]});
            case '/api/generate': {
                if (owned && Object.hasOwn(JSON.parse(body),'keep_alive')) {
                    owned.loaded=JSON.parse(body).keep_alive!==0;
                    owned.events.push(owned.loaded?'load':'unload');
                    await owned.wait;
                    return reply({done:true});
                }
            }
            case '/api/chat':
            case '/v1/completions':
            case '/v1/responses':
            case '/v1/images/generations':
            case '/v1/videos/generations':
            case '/v1/chat/completions':{
                const payload=JSON.parse(body);
                calls.push({payload,headers:req.headers});
                if (answer) return answer(payload,res,calls.length);
                return reply({choices:[{message:{content:'ok'}}]});
            }
            default:assert.fail('不应调用此引擎接口 '+req.url);
        }
    });
    engine.listen(0,'127.0.0.1');
    await once(engine,'listening');
    const port=engine.address().port;
    t.mock.method(os,'networkInterfaces',()=>interfaces);
    const listen=http.Server.prototype.listen;
    const attempts=[],addresses=new Map();
    t.mock.method(http.Server.prototype,'listen',function(options) {
        if (options.host==='127.0.0.1') return listen.call(this,options);
        assert.equal(options.host,privateAddress);
        attempts.push(options.port);
        if (options.port===busy) {
            queueMicrotask(()=>this.emit('error',Object.assign(new Error('busy'),{code:'EADDRINUSE'})));
            return this;
        }
        this.prependOnceListener('listening',()=>{
            base='http://127.0.0.1:'+this.address().port;
            addresses.set(options.port,base);
        });
        this.prependListener('connection',socket=>Object.defineProperty(socket,'remoteAddress',{value:peer}));
        return listen.call(this,0,'127.0.0.1');
    });
    // Mock Electron's OS-bound storage with opaque handles valid only inside this test.
    const vault=new Map();
    const safeStorage={
        isEncryptionAvailable:()=>true,
        encryptString(token) {
            const handle=randomBytes(16);
            vault.set(handle.toString('hex'),token);
            return handle;
        },
        decryptString:handle=>vault.get(handle.toString('hex'))
    };
    const instances=[];
    const make=()=>{
        const instance=new Backend({dataDir:dir,home:dir,ports:{ollama:port,studio:port},env:{},safeStorage,
            notify:(event,s)=>event==='apiGenerating' ? activity.push(s):event==='shareDevices' ? devices.push(s):events.push(s)});
        instances.push(instance);
        return instance;
    };
    const b=make();
    if (preferredPort) b.enginePort=preferredPort;
    t.after(async()=>{
        for (const instance of instances) await instance.invoke('quit');
        engine.closeAllConnections();engine.close();
        fs.rmSync(dir,{recursive:true,force:true});
    });
    await b.invoke('scan');
    assert.equal(b.snapshot().shareEnabled,false);
    assert.equal(b.snapshot().sharing,false);
    assert.equal(b.shareKey(),'');
    if (autostart) {
        const running=await b.invoke('start');
        assert.equal(running.phase,'ready',running.error);
    }
    assert.equal(vault.size,0);
    const send=(route,{method,body,token=b.shareKey(),headers={},signal,url}={})=>fetch((url?addresses.get(Number(new URL(url).port)):base)+route,{
        method:method || (body?'POST':'GET'),
        headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json',...headers},
        signal,body:body?JSON.stringify(body):undefined
    });
    const chat=(body={},opts={})=>send('/v1/chat/completions',{...opts,body:{model:'local-a',messages:[{role:'user',content:'hello'}],...body}});
    return {b,make,safeStorage,vault,send,chat,events,devices,activity,calls,dir,attempts,base:()=>base,
        peer:p=>peer=p,nic:n=>interfaces=n,conflict:(port=11434)=>busy=port};
}

test('本机按请求切换 One 与具体 ID，局域网仅接受共享 ID，统计归真实模型，固定端口不顺延',async t=>{
    const {b,make,send,chat,calls}=await local(t);
    const alias='Glimmer One',legacy='Glimmer Current',base=b.s.endpoint;
    const ids=async()=> (await (await fetch(base+'/v1/models')).json()).data.map(row=>row.id);
    const post=async(model,route='/v1/chat/completions')=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model,messages:[{role:'user',content:'ok'}]})});
    assert.deepEqual(await ids(),['local-a','local-b',alias]);
    assert.equal((await post(alias,'/api/show')).status,200);
    assert.equal((await post(legacy)).status,404);
    assert.equal((await b.invoke('unifiedAccess',1)).unifiedAccess,false);
    const port=Number(new URL(base).port);
    assert.equal((await b.invoke('unifiedAccess',true)).unifiedPort,port);
    assert(!b.s.oneShareEnabled && !b.lan);
    await b.invoke('oneShare',true);
    assert.deepEqual(await ids(),[alias,'local-a','local-b']);
    assert.deepEqual((await (await fetch(base+'/api/tags')).json()).models.map(m=>m.name),await ids());
    assert.deepEqual((await (await fetch(base+'/api/ps')).json()).models.map(m=>m.name),[alias]);
    const one={token:b.shareKey(true)};
    const shared=await (await send('/v1/models',one)).json();
    assert.deepEqual(shared.data.map(m=>m.id),[alias]);
    assert.equal(shared.glimmer,undefined);
    assert.equal(shared.data[0].name,undefined);
    assert.equal(shared.data[0].capabilities.chat_vision,undefined);
    for (const model of ['local-a',legacy,alias+':latest',undefined]) {
        assert.equal((await chat({model},one)).status,400);
        if (model==='local-a') continue;
        for (const route of ['/v1/chat/completions','/v1/completions','/v1/responses','/api/chat','/api/generate','/api/show'])
            assert.equal((await post(model,route)).status,404);
    }
    const request=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await request('/api/show',{name:alias})).status,200);
    assert.equal((await request('/api/show',{name:'local-a'})).status,200);
    assert(b.s.unifiedAccess);
    assert.equal((await request('/api/show',{name:alias,model:null})).status,404);
    assert.equal((await request('/api/chat',{model:alias,name:'local-a'})).status,404);
    for (const route of ['/api/chat','/api/generate','/v1/chat/completions','/v1/responses'])
        assert.equal((await request(route,{name:alias})).status,404);
    assert.deepEqual(calls,[]);
    for (const route of ['/v1/chat/completions','/api/chat','/v1/responses'])
        assert.equal((await post(alias,route)).status,200);
    await b.invoke('idleMinutes',5);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    assert(!b.s.sleeping && b.s.borrowed);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,3);
    assert.equal((await b.invoke('select',b.s.models.find(m=>m.name==='local-b').id)).endpoint,base);
    assert.deepEqual(await ids(),[alias,'local-b','local-a']);
    const running=b.track;
    assert.equal((await post('local-b')).status,200);
    assert(!b.s.unifiedAccess && !b.s.shareEnabled && !b.s.sharing && !b.lan);
    assert.equal(b.track,running);
    await (await post(alias)).text();
    assert(b.s.unifiedAccess && b.s.oneSharing);
    assert.equal(b.track,running);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-a','local-a','local-b','local-b']);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,2);
    await b.invoke('quit');
    const taken=http.createServer();
    taken.listen({host:'127.0.0.1',port});
    await once(taken,'listening');
    t.after(()=>taken.close());
    const other=make();
    const state=await other.invoke('initialize');
    assert.equal(state.unifiedPort,port);
    assert.equal(state.idleMinutes,5);
    assert.equal(state.idleEnabled,true);
    assert.match(state.error,new RegExp(port+'.*占用'));
    const failed=await other.invoke('start');
    assert.equal(failed.phase,'off');
    assert.match(failed.error,new RegExp(port+'.*占用'));
    assert.equal(failed.endpoint,base);
    assert.equal((await other.invoke('unifiedAccess',false)).unifiedPort,null);
    const ordinary=await other.invoke('start');
    assert.notEqual(ordinary.endpoint,base);
    assert.deepEqual((await (await fetch(ordinary.endpoint+'/v1/models')).json()).data.map(m=>m.id),['local-b','local-a',alias]);
});

test('One 使用专用 OpenCode 提供商时，关闭后恢复原模型配置与端口',async t=>{
    // Both listeners are intentionally released and rebound. Keep their
    // addresses outside the ephemeral pool used by parallel HTTP clients.
    const {freePort}=require('../Windows/engine-host.cjs');
    const first=20000+process.pid%8000;
    const {b,dir}=await local(t,undefined,true,undefined,await freePort(first,first));
    const original=b.s.endpoint;
    const dedicated='http://127.0.0.1:'+await freePort(first+100,first+100);
    await b.invoke('stop');
    const config=path.join(dir,'.config','opencode','opencode.jsonc');
    fs.mkdirSync(path.dirname(config),{recursive:true});
    const before='// preserve this file\n'+JSON.stringify({provider:{
        ollama:{options:{baseURL:original+'/v1'},models:{'local-a':{}}},
        launcher:{options:{baseURL:dedicated+'/v1'},models:{'Glimmer One':{},
            pictures:{modelID:'Glimmer One',type:'image'},editing:{id:'Glimmer One',type:'image'}}}
    }});
    fs.writeFileSync(config,before);
    const {configs,sync}=require('../Windows/ports.cjs');
    assert.deepEqual(configs(dir,{}).find(p=>p.key==='launcher').models,['Glimmer One']);
    assert.equal((await b.invoke('unifiedAccess',true)).endpoint,dedicated);
    assert.equal((await b.invoke('start')).endpoint,dedicated);
    assert.equal(fs.readFileSync(config,'utf8'),before);
    await b.invoke('unifiedAccess',false);
    assert.deepEqual((await (await fetch(dedicated+'/v1/models')).json()).data.map(m=>m.id),['local-a','local-b','Glimmer One']);
    assert.equal((await b.invoke('stop')).endpoint,original);
    assert.equal((await b.invoke('start')).endpoint,original);
    assert.equal(fs.readFileSync(config,'utf8'),before);
    const mixed=before.replace('"editing":{"id":"Glimmer One"','"editing":{"id":"Other"');
    fs.writeFileSync(config,mixed);
    const entry=configs(dir,{}).find(p=>p.key==='launcher');
    assert.deepEqual(entry.models,['Glimmer One','Other']);
    assert.equal(sync(entry,entry.port===13001 ? 13002:13001),false);
    assert.equal(fs.readFileSync(config,'utf8'),mixed);
});

test('切换 One 后立即中止本机旧流式连接，复用同一端口接受新身份',async t=>{
    const {b}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"始"}}]}\n\n');
    });
    const base=b.s.endpoint;
    const post=model=>fetch(base+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model,stream:true,messages:[{role:'user',content:'hello'}]})});
    for (const enabled of [true,false]) {
        const old=enabled?'local-a':'Glimmer One';
        const stream=(await post(old)).body.getReader();
        await stream.read();
        const interrupted=assert.rejects(stream.read());
        const state=await b.invoke('unifiedAccess',enabled);
        await interrupted;
        assert.equal(state.endpoint,base);
        assert.equal(state.shareDevices+state.oneShareDevices,0);
        assert.equal((await localPost(base,old,{messages:[]})).status,400);
        assert.equal(b.s.unifiedAccess,enabled);
        assert.equal((await fetch(base+'/health')).status,200);
    }
});

test('共同唤醒期间取消本机、共享和对话请求立即释放队列，后续请求复用同一次加载',async t=>{
    const owned={events:[]},gate=Promise.withResolvers();
    const {b,calls,chat}=await local(t,null,true,owned);
    await b.invoke('share',true);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    owned.wait=gate.promise;
    const client=new AbortController();
    const localWait=assert.rejects(fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',signal:client.signal,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:'local-a',messages:[{role:'user',content:'hello'}]})}));
    const remoteWait=assert.rejects(chat({},{signal:client.signal}));
    const sent=b.invoke('send','取消对话');
    try {
        await wait(()=>b.s.waking && b.lan.busy && b.local.busy() && owned.events.length===3);
        client.abort();
        await b.invoke('cancel');
        await Promise.all([localWait,remoteWait]);
        await wait(()=>!b.lan.busy && !b.local.pending() && !b.s.generating);
        assert.equal(b.s.turns.length,0);
        assert(b.s.waking);
    } finally {gate.resolve();}
    await sent;
    assert.equal((await localPost(b.s.endpoint,'local-a')).status,200);
    assert.equal(calls.length,1);
    assert.deepEqual(owned.events,['load','unload','load']);
});

test('切换 One 时取消旧本机唤醒队列，不会在唤醒完成后补发旧身份请求',async t=>{
    const owned={events:[]};
    const {b,calls}=await local(t,null,true,owned);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    const latch=Promise.withResolvers();
    owned.wait=latch.promise;
    const waiting=assert.rejects(fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:'local-a',messages:[{role:'user',content:'hello'}]})}));
    try {
        await wait(()=>b.s.waking && owned.events.length===3);
        await b.invoke('unifiedAccess',true);
    } finally {latch.resolve();}
    await waiting;
    await wait(()=>!b.s.waking && !b.track.closeLocal.busy());
    assert.deepEqual(calls,[]);
    assert.equal(b.s.oneShareDevices,0);
});

test('旧本机偏好不授权网络共享，保留端口直到用户手动开启 Glimmer One',async t=>{
    const {b,dir,make,attempts,vault}=await local(t,null,false);
    await b.invoke('quit');
    const occupied=http.createServer();
    occupied.listen({port:0,host:'127.0.0.1'});
    await once(occupied,'listening');
    t.after(()=>occupied.close());
    const port=occupied.address().port;
    const file=path.join(dir,'local-models.json');
    const prefs=JSON.parse(fs.readFileSync(file,'utf8'));
    delete prefs.glimmerOneEnabled;
    fs.writeFileSync(file,JSON.stringify({...prefs,unifiedAccess:true,unifiedPort:port}));
    const migrated=make();
    await migrated.invoke('initialize');
    assert.equal(migrated.shareInfo().localURL,migrated.s.endpoint+'/v1');
    const started=await migrated.invoke('start');
    assert.equal(started.phase,'ready');
    assert(!started.unifiedAccess && !started.oneSharing && !started.unifiedPort);
    assert.deepEqual(attempts,[]);
    assert.equal(vault.size,0);
    await migrated.invoke('quit');
    const next=make();
    await next.invoke('initialize');
    assert.equal((await next.invoke('unifiedAccess',true)).unifiedPort,port);
    assert.equal(next.shareInfo().localURL,'http://127.0.0.1:'+port+'/v1');
    const blocked=await next.invoke('start');
    assert.equal(blocked.phase,'off');
    assert.match(blocked.error,new RegExp(port+'.*占用'));
    assert.deepEqual(attempts,[]);
    await next.invoke('unifiedAccess',false);
    assert.equal(next.shareInfo().localURL,next.s.endpoint+'/v1');
    const live=await next.invoke('start');
    const enabled=await next.invoke('unifiedAccess',true);
    assert(enabled.unifiedAccess && !enabled.oneShareEnabled && !enabled.oneSharing);
    assert.deepEqual(attempts,[]);
    assert.equal(enabled.unifiedPort,Number(new URL(live.endpoint).port));
    assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).glimmerOneEnabled,true);
});

test('普通和 One 模式互切只改变模型身份，四种组合保持共享意图，退出 One 仅更新当前模型',async t=>{
    const {b,attempts,dir,make,vault}=await local(t);
    const a=b.s.selected.id,bID=b.s.models.find(m=>m.id!==a).id;
    const check=async(one,enabled)=>{
        const state=await b.invoke('unifiedAccess',one);
        assert.equal(state.unifiedAccess,one);
        assert.equal(one ? state.oneShareEnabled:state.shareEnabled,enabled);
        assert.equal(state.oneSharing,one && enabled);
        assert.equal(state.sharing,!one && enabled);
        const ids=(await (await fetch(state.endpoint+'/v1/models')).json()).data.map(m=>m.id);
        const catalog=[state.selected.name,...state.models.filter(m=>m.id!==state.selected.id).map(m=>m.name)];
        assert.deepEqual(ids,one?['Glimmer One',...catalog]:[...catalog,'Glimmer One']);
    };
    await check(true,false);
    await check(false,false);
    assert.deepEqual(attempts,[]);
    assert.equal(vault.size,0);
    await b.invoke('share',true);
    await check(true,true);
    await b.invoke('select',bID);
    assert(b.s.oneSharing && !b.s.shareEnabled);
    await check(false,true);
    await check(true,true);
    await b.invoke('oneShare',false);
    await check(false,false);
    assert((await b.invoke('select',a)).sharing);
    assert(!(await b.invoke('select',bID)).sharing);
    await check(true,false);
    await b.invoke('quit');
    const file=path.join(dir,'local-models.json');
    const prefs=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.deepEqual(prefs.sharedModels,[a]);
    delete prefs.oneShareEnabled;
    fs.writeFileSync(file,JSON.stringify(prefs));
    const fresh=make();
    await fresh.invoke('initialize');
    const result=await fresh.invoke('start');
    assert(result.unifiedAccess && !result.oneShareEnabled && !result.oneSharing && !result.sharing);
});

test('Glimmer One 暂停单模型监听，切换与重启后保留各自授权与单模型共享偏好',async t=>{
    const {b,make,send,chat,calls,events,attempts,dir}=await local(t);
    const model='Glimmer One';
    assert.equal((await b.invoke('unifiedAccess','yes')).oneSharing,false);
    assert.deepEqual(attempts,[]);
    const {shareURL}=await b.invoke('share',true);
    const normal={url:shareURL,token:b.shareKey()};
    const ids=async opts=>(await (await send('/v1/models',opts)).json()).data.map(m=>m.id);
    assert.deepEqual(await ids(normal),['local-a']);
    assert.equal((await chat({model},normal)).status,400);
    const {oneShareURL:url,oneSharing}=await b.invoke('unifiedAccess',true);
    assert(oneSharing && !b.s.sharing && b.s.shareEnabled);
    assert.equal(b.shareKey(),'');
    assert.equal(b.shareKeyForCopy(false),'');
    assert.equal((await b.invoke('share',false)).shareEnabled,true);
    assert.notEqual(url,shareURL);
    assert.deepEqual(attempts,[11434,11435]);
    const one={url,token:b.shareKey(true)};
    assert(one.token && normal.token && one.token!==normal.token);
    assert.deepEqual(await ids(one),[model]);
    await assert.rejects(send('/v1/models',normal));
    assert.equal((await chat({model},{url,token:normal.token})).status,401);
    assert.equal((await chat({},one)).status,400);
    assert.equal((await chat({model:'Glimmer Current'},one)).status,400);
    assert.equal((await chat({model},one)).status,200);
    assert.equal((await b.usageReport(false)).periods[2].lan.calls,1);
    await b.invoke('resetOneShareKey');
    assert.equal((await chat({model},one)).status,401);
    const renewed={url,token:b.shareKey(true)};
    await b.invoke('resetShareKey');
    await assert.rejects(send('/v1/models',normal));
    assert.deepEqual(await ids(renewed),[model]);
    const second=await b.invoke('select',b.s.models.find(m=>m.name==='local-b').id);
    assert(!second.sharing && second.oneSharing);
    assert.equal(second.oneShareURL,url);
    assert.equal((await chat({model},renewed)).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-b']);
    assert.equal((await b.usageReport(false)).periods[2].lan.calls,1);
    await b.invoke('quit');
    assert.equal(b.shareKey(true),'');
    const restarted=make();
    await restarted.invoke('initialize');
    const ready=await restarted.invoke('start');
    assert(ready.oneSharing && !ready.sharing);
    assert.equal(ready.oneShareURL,url);
    assert.equal(restarted.shareKey(true),renewed.token);
    assert.equal((await restarted.invoke('share',true)).shareEnabled,false);
    const disabled=await restarted.invoke('unifiedAccess',false);
    assert(!disabled.oneSharing && !disabled.unifiedAccess && disabled.sharing && disabled.shareEnabled);
    assert.deepEqual(await ids(normal),['local-b']);
    await assert.rejects(send('/v1/models',renewed));
    const restored=await restarted.invoke('select',restarted.s.models.find(m=>m.name==='local-a').id);
    assert(restored.sharing && restored.shareEnabled && !restored.oneSharing);
    assert.equal(restored.shareURL,shareURL);
    assert.equal(restarted.shareKey(),normal.token);
    assert.deepEqual(await ids(normal),['local-a']);
    assert.equal((await chat({},{url:shareURL,token:one.token})).status,401);
    assert.equal((await restarted.invoke('unifiedAccess',true)).oneSharing,true);
    assert(!events.some(s=>s?.oneSharing && s?.sharing));
    for (const token of [normal.token,one.token,renewed.token]) {
        assert(!JSON.stringify(events).includes(token));
        for (const name of fs.readdirSync(dir)) assert(!fs.readFileSync(path.join(dir,name)).includes(token));
    }
});

test('One 关闭共享后仅保留本机，切换模型、重启与反复切换模式均保持关闭',async t=>{
    const {b,make,dir,send,attempts}=await local(t);
    const first=b.s.selected.id,second=b.s.models.find(m=>m.id!==first).id;
    await b.invoke('share',true);
    const original=b.shareKey();
    assert.equal((await b.invoke('oneShare',true)).oneShareEnabled,false);
    const state=await b.invoke('unifiedAccess',true);
    const token=b.shareKey(true),url=state.oneShareURL;
    assert(state.oneShareEnabled && state.oneSharing && !state.sharing);
    assert((await b.invoke('oneShare','false')).oneSharing);
    const off=await b.invoke('oneShare',false);
    assert(off.unifiedAccess && !off.oneShareEnabled && !off.oneSharing && !off.sharing);
    assert.equal(off.endpoint,state.endpoint);
    assert.equal(b.shareKeyForCopy(true),token);
    assert.equal(b.shareInfo().oneShareURL,url);
    await assert.rejects(send('/v1/models',{url,token}));
    const models=async()=> (await (await fetch(state.endpoint+'/v1/models')).json()).data.map(m=>m.id);
    assert.deepEqual(await models(),['Glimmer One','local-a','local-b']);
    assert((await b.invoke('share',false)).shareEnabled);
    assert(!(await b.invoke('unifiedAccess',true)).oneShareEnabled);
    assert(!(await b.invoke('select',second)).oneSharing);
    assert.deepEqual(await models(),['Glimmer One','local-b','local-a']);
    assert(!JSON.parse(fs.readFileSync(path.join(dir,'local-models.json'),'utf8')).oneShareEnabled);
    await b.invoke('quit');
    const next=make();
    await next.invoke('initialize');
    const restored=await next.invoke('start');
    assert(restored.unifiedAccess && !restored.oneShareEnabled && !restored.oneSharing);
    assert.deepEqual(await models(),['Glimmer One','local-b','local-a']);
    assert.equal(next.shareKeyForCopy(true),token);
    await next.invoke('resetOneShareKey');
    const renewed=next.shareKeyForCopy(true);
    assert(renewed && renewed!==token && !next.lan);
    assert.deepEqual(attempts,[11434,11435]);
    assert((await next.invoke('oneShare',true)).oneSharing);
    assert.equal(next.shareKey(true),renewed);
    await next.invoke('oneShare',false);
    await next.invoke('select',first);
    const ordinary=await next.invoke('unifiedAccess',false);
    assert(!ordinary.sharing && !ordinary.shareEnabled && !ordinary.oneShareEnabled);
    assert.equal(next.shareKeyForCopy(false),original);
    const reentered=await next.invoke('unifiedAccess',true);
    assert(!reentered.oneShareEnabled && !reentered.oneSharing && !reentered.sharing);
    assert.equal(next.shareKeyForCopy(true),renewed);
    assert.deepEqual(attempts,[11434,11435,11435]);
});

test('关闭 One 共享不打断进行中的本机对话，仍按一台设备统计',async t=>{
    const {b,chat}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"始"}}]}\n\n');
    });
    const model='Glimmer One';
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const stream=await fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model,stream:true,messages:[{role:'user',content:'hi'}]})});
    const remote=(await chat({model,stream:true},{token:b.shareKey(true)})).body.getReader();
    await remote.read();
    assert.equal(b.s.oneShareDevices,2);
    const closed=assert.rejects(remote.read());
    const off=await b.invoke('oneShare',false);
    await closed;
    assert(off.unifiedAccess && !off.oneSharing && off.oneShareDevices===1);
    assert(b.track.closeLocal.busy());
    await stream.body.cancel();
    await wait(()=>b.s.oneShareDevices===0);
});

test('未选模型或正在开启监听时关闭 One 共享，不遗留监听也不覆盖单模型偏好',async t=>{
    const {b,make,attempts,send}=await local(t,null,false);
    await b.invoke('quit');
    const next=make();
    assert(!(await next.invoke('unifiedAccess',true)).oneShareEnabled);
    assert((await next.invoke('oneShare',true)).oneShareEnabled);
    assert(!(await next.invoke('oneShare',false)).oneShareEnabled);
    await next.invoke('initialize');
    await next.invoke('start');
    assert.deepEqual(attempts,[]);
    const opening=next.invoke('oneShare',true);
    assert(next.s.oneShareBusy);
    await Promise.all([opening,next.invoke('oneShare',false)]);
    assert(next.s.unifiedAccess && !next.s.oneShareBusy && !next.s.oneSharing && !next.s.shareEnabled);
    assert.equal(next.lan,null);
    await assert.rejects(send('/v1/models',{url:next.shareInfo().oneShareURL,token:next.shareKeyForCopy(true)}));
});

test('关闭时查看信息不绑定端口和读取密钥，点击复制才创建密钥，重启后分开沿用',async t=>{
    const {b,make,attempts,nic,vault,events}=await local(t,null,false);
    const info=b.shareInfo();
    assert.deepEqual(info,{localURL:b.s.endpoint+'/v1',shareModel:'local-a',
        shareURL:'http://'+privateAddress+':11434/v1',oneShareURL:'http://'+privateAddress+':11435/v1'});
    nic({});
    assert.equal(b.shareInfo().shareURL,'');
    assert.equal(b.shareInfo().oneShareURL,'');
    nic(wifi('192.168.46.55'));
    assert.equal(b.shareInfo().oneShareURL,'http://192.168.46.55:11435/v1');
    nic(wifi());
    assert.equal(vault.size,0);
    const ordinary=b.shareKeyForCopy(false);
    assert.equal(b.shareKeyForCopy(true),'');
    await b.invoke('unifiedAccess',true);
    const one=b.shareKeyForCopy(true);
    assert(ordinary && one && ordinary!==one);
    assert(b.s.unifiedAccess && !b.s.shareEnabled);
    assert.deepEqual(attempts,[]);
    await b.invoke('quit');
    const fresh=make();
    assert.equal(fresh.shareInfo().shareModel,'');
    assert.equal(fresh.shareKeyForCopy(true),one);
    await fresh.invoke('initialize');
    await fresh.invoke('unifiedAccess',false);
    await fresh.invoke('share',true);
    await fresh.invoke('unifiedAccess',true);
    assert.deepEqual(attempts,[11434,11435]);
    const started=await fresh.invoke('start');
    assert.equal(started.shareURL,'');
    assert.equal(started.oneShareURL,info.oneShareURL);
    assert.equal(fresh.shareKey(),'');
    assert.equal(fresh.shareKey(true),one);
    assert.equal((await fresh.invoke('unifiedAccess',false)).shareURL,info.shareURL);
    assert.equal(fresh.shareKey(),ordinary);
    assert.equal(vault.size,2);
    for (const token of [one,ordinary]) assert(!JSON.stringify(events).includes(token));
});

test('Glimmer One 可预设共享，密钥丢失和端口冲突不会擅自回退到普通共享',async t=>{
    const {b,make,attempts,conflict,vault}=await local(t,null,false);
    await b.invoke('quit');
    const fresh=make();
    assert.equal(fresh.s.selected,null);
    assert((await fresh.invoke('unifiedAccess',true)).unifiedAccess);
    assert((await fresh.invoke('oneShare',true)).oneShareEnabled);
    assert.deepEqual(attempts,[]);
    await fresh.invoke('initialize');
    const first=await fresh.invoke('start');
    assert(first.oneSharing && !first.sharing);
    await fresh.invoke('unifiedAccess',false);
    assert(!fresh.s.unifiedAccess && !fresh.s.oneSharing);
    const standard=await fresh.invoke('share',true);
    const token=fresh.shareKey();
    assert(standard.sharing && standard.shareURL!==first.oneShareURL);
    assert.deepEqual(attempts,[11435,11434]);
    fs.unlinkSync(fresh.oneKeyPath);
    assert.equal(fresh.shareKeyForCopy(true),'');
    assert.equal(vault.size,2);
    const missing=await fresh.invoke('unifiedAccess',true);
    assert(missing.oneShareKeyError && !missing.oneSharing && !missing.sharing);
    assert.equal(fresh.shareKey(),'');
    assert((await fresh.invoke('resetOneShareKey')).oneSharing);
    await fresh.invoke('unifiedAccess',false);
    assert.equal(fresh.shareKey(),token);
    conflict(11435);
    const blocked=await fresh.invoke('unifiedAccess',true);
    assert.match(blocked.oneShareError,/11435/);
    assert(!blocked.oneSharing && !blocked.sharing && !blocked.shareError);
    await fresh.invoke('unifiedAccess',false);
    assert.equal(fresh.shareKey(),token);
    assert.deepEqual(attempts,[11435,11434,11435,11434,11435,11434]);
});

test('首次端口冲突避开另一预览端口，保留历史地址，变更时提示重新复制',async t=>{
    const {b,conflict,attempts,dir,make}=await local(t);
    const info=b.shareInfo();
    conflict();
    const shared=await b.invoke('share',true);
    assert.match(shared.shareURL,/:11436\/v1$/);
    assert.equal(shared.shareError,'共享端口已变更 请重新复制地址');
    assert.equal(b.shareInfo().oneShareURL,info.oneShareURL);
    await b.invoke('share',false);
    conflict(11435);
    await b.invoke('unifiedAccess',true);
    const one=await b.invoke('oneShare',true);
    assert.equal(one.oneShareError,'Glimmer One 端口已变更 请重新复制地址');
    assert.match(one.oneShareURL,/:11437\/v1$/);
    assert.deepEqual(attempts,[11434,11436,11435,11437]);
    await b.invoke('quit');
    const file=path.join(dir,'local-models.json');
    const prefs=JSON.parse(fs.readFileSync(file,'utf8'));
    prefs.sharePort=11435;
    delete prefs.oneSharePort;
    fs.writeFileSync(file,JSON.stringify(prefs));
    const next=make();
    await next.invoke('initialize');
    assert.match(next.shareInfo().shareURL,/:11435\/v1$/);
    assert.match(next.shareInfo().oneShareURL,/:11436\/v1$/);
    const started=await next.invoke('start');
    assert.equal(started.oneShareURL,next.shareInfo().oneShareURL);
    assert(!started.oneShareError);
});

test('切换模式立即撤销原共享的流式请求，重置 Glimmer One 时保留本机服务与原密钥',async t=>{
    const {b,chat,send}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"始"}}]}\n\n');
    });
    const {shareURL}=await b.invoke('share',true);
    const key=b.shareKey(),listener=b.lan.server;
    const ordinary=(await chat({stream:true},{url:shareURL})).body.getReader();
    await ordinary.read();
    const stopped=assert.rejects(ordinary.read());
    const {oneShareURL:url}=await b.invoke('unifiedAccess',true);
    await stopped;
    assert.equal(b.s.shareDevices,0);
    // The OS may reuse a closed ephemeral loopback port for the simulated One NIC.
    assert.equal(listener.listening,false);
    assert.notEqual(shareURL,url);
    assert.equal((await send('/v1/models',{url,token:key})).status,401);
    const one=(await chat({model:'Glimmer One',stream:true},{url,token:b.shareKey(true)})).body.getReader();
    await one.read();
    assert.equal(b.s.oneShareDevices,1);
    const closed=assert.rejects(one.read());
    await b.invoke('resetOneShareKey');
    await closed;
    assert.equal(b.s.oneShareDevices,0);
    assert.equal(b.s.shareDevices,0);
    assert.equal((await fetch(b.s.endpoint+'/v1/models')).status,200);
    assert((await b.invoke('unifiedAccess',false)).sharing);
    assert.equal(b.shareKey(),key);
    assert.equal((await send('/v1/models',{url:shareURL})).status,200);
});

test('休眠保留监听与授权，查询和无效请求不唤醒，内置、本机和 One 共享并发只触发一次加载',async t=>{
    const owned={events:[]};
    let finish;
    const {b,send,chat}=await local(t,({messages},res)=>{
        if (messages[0].content==='hold') {finish=()=>res.end('{"choices":[{}]}');return;}
        res.end('{"done":true,"message":{"content":"ok"},"usage":{"prompt_tokens":2,"completion_tokens":1}}');
    },true,owned);
    const base=b.s.endpoint;
    const post=(body,route='/v1/chat/completions')=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const model='Glimmer One',messages=[{role:'user',content:'ok'}];
    assert.equal((await b.invoke('idleMinutes',1)).idleMinutes,15);
    await b.invoke('share',true);
    const key=b.shareKey();
    const {oneShareURL:url}=await b.invoke('unifiedAccess',true);
    const access={url,token:b.shareKey(true)};
    assert(!b.track.idle);
    const timer=globalThis.setTimeout;
    let elapsed;
    t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
        if (ms===15*60000) elapsed=fn;
        return timer(fn,ms,...args);
    });
    await b.invoke('idleMinutes',5);
    await b.sleep(b.track);
    assert(!b.s.sleeping && !b.track.idle);
    await b.invoke('idleEnabled',true);
    assert(b.track.idle && !elapsed);
    await b.invoke('idleMinutes',15);
    assert(elapsed);
    await b.invoke('idleEnabled',false);
    await elapsed();
    assert(!b.s.sleeping && !b.track.idle);
    elapsed=null;
    await b.invoke('idleEnabled',true);
    assert(elapsed);
    await elapsed();
    assert(b.s.sleeping && b.s.oneSharing && !b.s.sharing);
    assert.deepEqual(owned.events,['load','unload']);
    assert.equal((await send('/v1/models',access)).status,200);
    assert.equal((await chat({},{token:'wrong'})).status,401);
    assert.equal((await chat({model,messages:[]},access)).status,400);
    assert.equal((await post({model:'foreign',messages})).status,404);
    assert.equal((await post({model,messages:[]})).status,400);
    assert.equal((await post({model},'/api/show')).status,503);
    assert.deepEqual(await (await fetch(base+'/api/ps')).json(),{models:[]});
    assert.equal((await chat({model},{url,token:key})).status,401);
    assert(b.s.sleeping);
    const latch=Promise.withResolvers();
    owned.wait=latch.promise;
    const calls=[post({model,messages}),chat({model},access),b.invoke('send','hello'),chat({model},access)];
    await wait(()=>b.s.waking && b.lan.busy && b.track.closeLocal.busy() && owned.events.length===3);
    const duringWake=b.snapshot();
    latch.resolve();
    assert.equal(duringWake.shareDevices,0);
    assert.equal(duringWake.oneShareDevices,2);
    const [one,two,state,three]=await Promise.all(calls);
    await Promise.all([one.text(),two.text(),three.text()]);
    assert.equal(one.status,200);
    assert.equal(two.status,200);
    assert.equal(three.status,200);
    assert.equal(state.turns.at(-1).content,'ok');
    assert.deepEqual(owned.events,['load','unload','load']);
    assert.equal(b.s.endpoint,base);
    assert.equal(b.shareKey(true),access.token);
    assert.equal(b.s.oneShareURL,url);
    assert(!b.s.sleeping && !b.s.waking);
    const usage=(await b.usageReport(false)).periods[2];
    assert.equal(usage.local.calls,2);
    assert.equal(usage.lan.calls,2);
    const active=chat({model,messages:[{role:'user',content:'hold'}]},access);
    await wait(()=>finish);
    assert(b.updateBusy() && b.s.oneShareDevices===1 && b.s.shareDevices===0);
    const blocked=await b.invoke('select',b.s.models.find(m=>m.name==='local-b').id);
    assert.equal(blocked.selected.name,'local-a');
    assert.match(blocked.error,/请求处理中/);
    await b.sleep(b.track);
    assert(!b.s.sleeping);
    finish();
    await (await active).text();
    await wait(()=>!b.updateBusy());
    await b.sleep(b.track);
    assert(b.s.sleeping);
    assert.equal((await b.invoke('idleMinutes',30)).sleeping,true);
    assert.equal((await b.invoke('idleEnabled',false)).sleeping,false);
    assert.equal(b.s.idleMinutes,30);
    assert(!b.track.idle);
    assert.equal(owned.events.at(-1),'load');
    await b.invoke('stop');
    assert.equal(owned.events.at(-1),'unload');
});

test('复用磁盘模型时共享列表和客户端用磁盘 ID，只有本机引擎用服务别名',async t=>{
    const {b,send,chat,calls}=await local(t);
    b.track.item.backend='GGUF';
    b.track.instance='engine-alias';
    const state=await b.invoke('share',true);
    assert.equal(state.shareModel,'local-a');
    assert.equal((await (await send('/v1/models')).json()).data[0].id,'local-a');
    assert.equal((await chat({model:'engine-alias'})).status,400);
    assert.equal((await chat()).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['engine-alias']);
    await b.invoke('share',false);
});

test('LM Studio 只公布稳定 ID，原实例 ID 仅兼容普通共享并始终转发给当前实例',async t=>{
    const {b,chat,send,calls}=await local(t);
    b.track.item.backend='LM Studio';
    b.track.instance='original-instance';
    assert.equal(b.shareInfo().shareModel,'local-a');
    const {shareURL,shareModel}=await b.invoke('share',true);
    assert.equal(shareModel,'local-a');
    assert.deepEqual((await (await send('/v1/models')).json()).data.map(m=>m.id),['local-a']);
    const ordinary={url:shareURL};
    assert.equal((await chat({model:'other-instance'},ordinary)).status,400);
    assert.equal((await chat({model:undefined},ordinary)).status,400);
    assert.equal((await chat({model:'original-instance'},ordinary)).status,200);
    b.track.instance='after-wake';
    assert.equal((await chat({model:'after-wake'},ordinary)).status,400);
    assert.equal((await chat({model:'original-instance'},ordinary)).status,200);
    assert.equal((await chat({},ordinary)).status,200);
    const {oneShareURL:url}=await b.invoke('unifiedAccess',true);
    const one={url,token:b.shareKey(true)};
    assert.equal((await chat({model:'original-instance'},one)).status,400);
    assert.equal((await chat({model:'after-wake'},one)).status,400);
    assert.equal((await chat({model:'Glimmer One'},one)).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['original-instance','after-wake','after-wake','after-wake']);
});

test('只选择物理私网 IPv4 并按实际掩码限制网段',t=>{
    t.mock.method(os,'networkInterfaces',()=>({
        ...wifi('169.254.1.1'),
        'vEthernet (WSL)':wifi()['Wi-Fi'],
        'VPN':wifi()['Wi-Fi'],
        'Loopback':wifi('127.0.0.1')['Wi-Fi'],
        'Cell':wifi('100.120.37.4')['Wi-Fi'],
        'Ethernet':wifi('172.18.2.9')['Wi-Fi']
    }));
    assert.equal(network().address,'172.18.2.9');
    const subnet={address:'172.18.2.91',netmask:'255.255.255.192'};
    for (const address of ['172.18.2.64','172.18.2.127','172.18.2.129','172.18.3.91','172.33.2.92','::1','127.0.0.1'])
        assert.equal(onSubnet(subnet,address),false);
    assert.equal(onSubnet(subnet,'172.18.2.67'),true);
});

test('共享默认关闭，认证、网段与路由隔离，冲突端口回退，密钥只在主进程可取',async t=>{
    const {b,events,dir,send,calls,attempts,conflict,peer}=await local(t);
    conflict();
    const state=await b.invoke('share',true);
    assert.deepEqual(attempts,[11434,11436]);
    assert.equal(state.shareURL,'http://'+privateAddress+':11436/v1');
    assert.equal(state.shareModel,'local-a');
    const token=b.shareKey();
    assert.equal(Buffer.from(token,'base64url').length,32);
    assert.equal((await send('/v1/models',{token:'wrong'})).status,401);
    assert.equal((await send('/v1/models',{headers:{Authorization:token}})).status,401);
    const models=await (await send('/v1/models')).json();
    assert.deepEqual(models.data.map(m=>m.id),['local-a']);
    assert.equal(models.glimmer,undefined);
    assert.equal(models.data[0].name,undefined);
    assert.equal(models.data[0].capabilities.chat_vision,undefined);
    for (const route of ['/api/generate','/api/show','/api/tags','/api/v1/models/unload','/v1/models?all','/v1/completions'])
        assert.equal((await send(route,{method:'POST'})).status,404);
    assert.equal(calls.length,0);
    peer('192.168.46.201');
    await assert.rejects(send('/v1/models'));
    peer('192.168.45.205');
    await b.invoke('share',false);
    assert.equal(b.shareKey(),'');
    assert.equal(b.snapshot().phase,'ready');
    await b.invoke('share',true);
    assert.equal(b.shareKey(),token);
    assert.equal((await send('/v1/models',{token})).status,200);
    assert.equal(JSON.stringify(events).includes(token),false);
    for (const name of fs.readdirSync(dir)) assert.equal(fs.readFileSync(path.join(dir,name),'utf8').includes(token),false);
});

test('共享对话保留历史拒答，单独的拒答或损坏的内容不能触发生成',async t=>{
    const {b,calls,chat}=await local(t);
    await b.invoke('share',true);
    const history={role:'assistant',content:null,refusal:'无法回答'};
    const user={role:'user',content:'继续'};
    for (const messages of [[history],[{...history,content:[null]},user],[{...history,refusal:' '},user]])
        assert.equal((await chat({messages})).status,400);
    assert.equal(calls.length,0);
    assert.equal((await chat({messages:[history,user]})).status,200);
    assert.deepEqual(calls[0].payload.messages,[{...history,content:''},user]);
});

test('仅向本机固定模型转发已验证的文本、函数调用和生成参数，不转发密钥及自定义字段',async t=>{
    const {b,calls,chat,base}=await local(t);
    await b.invoke('share',true);
    const prompt={temperature:0,stream:false,top_p:0.5,reasoning_effort:'off',
        messages:[
            {role:'user',content:[{type:'text',text:'how'}]},
            {role:'assistant',content:null,reasoning_content:'tool',tool_calls:[{type:'function',id:'call-1',function:{name:'time',arguments:'{}'}}]},
            {role:'tool',tool_call_id:'call-1',content:'5'}
        ],
        tools:[{type:'function',function:{name:'time',parameters:{type:'object',properties:{tz:{type:'string'}}}}}],
        parallel_tool_calls:true,tool_choice:'auto', keep_alive:0,metadata:{extra:'arbitrary'}
    };
    const response=await chat(prompt,{headers:{'X-Custom':'ignored'}});
    assert.equal((await response.json()).choices[0].message.content,'ok');
    const {payload,headers}=calls[0];
    assert.equal(payload.model,'local-a');
    assert.equal(payload.reasoning_effort,'off');
    assert.equal(payload.messages[0].content,'how');
    assert.equal(payload.messages[1].reasoning_content,'tool');
    assert.deepEqual(payload.messages[1].tool_calls,prompt.messages[1].tool_calls);
    assert.deepEqual(payload.messages[2],prompt.messages[2]);
    assert.deepEqual(payload.tools,prompt.tools);
    assert.equal(payload.tool_choice,'auto');
    assert.equal(payload.parallel_tool_calls,true);
    assert.equal(payload.keep_alive,undefined);
    assert.equal(payload.metadata,undefined);
    assert.equal(headers.authorization,undefined);
    assert.equal(headers['x-custom'],undefined);
    for (const invalid of [
        {model:'local-b'},
        {max_tokens:true},{max_completion_tokens:'8'},{stream:1},{parallel_tool_calls:0},
        {temperature:-1},{top_p:1.5},{frequency_penalty:3},{presence_penalty:false},
        {stop:['ok',42]},{tool_choice:'invalid'},{modalities:['audio']},
        {messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.invalid'}}]}]},
        {images:['file:///tmp/data']},
        {messages:[{role:'user',content:'no',attachments:['data']}]},
        {tools:[{type:'web_search'}]},
        {tools:[{type:'function',function:{name:'time',parameters:{$ref:'https://example.invalid'}}}]}
    ]) assert.equal((await chat(invalid)).status,400);
    // Probe the length limit before sending a body. Rejecting early is allowed
    // to close the socket while a larger fetch body is still being uploaded.
    const oversized=await new Promise((resolve,reject)=>{
        const r=http.request(base()+'/v1/chat/completions',{method:'POST',headers:{
            'Content-Type':'application/json','Content-Length':1024*1024+1,
            'Authorization':'Bearer '+b.shareKey()
        }},res=>{res.resume();resolve(res.statusCode);});
        r.on('error',reject);r.end();
    });
    assert.equal(oversized,413);
    assert.equal(calls.length,1);
    assert.deepEqual(b.snapshot().turns,[]);
});

test('One 本机客户端排队即算一台 取消后移除 预载不算使用设备',{timeout:6000},async t=>{
    const alias='Glimmer One';
    const {b,chat,devices,calls}=await local(t,({stream},res)=>{
        if (!stream) return res.end('{"done":true,"done_reason":"load"}');
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    const base=b.s.endpoint;
    const preload=await localPost(base,'local-a',{messages:undefined,prompt:'',stream:false},'/api/generate');
    assert.equal(preload.status,200);
    await preload.text();
    assert.deepEqual(devices,[]);
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const remote=await chat({model:alias,stream:true},{token:b.shareKey(true)});
    const abort=new AbortController();
    const waiting=assert.rejects(fetch(base+'/v1/chat/completions',{method:'POST',signal:abort.signal,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:alias,text_model:'local-b',messages:[{role:'user',content:'hello'}]})}));
    try {
        await wait(()=>b.oneJobs.waiting.length===1);
        assert.equal(b.s.oneShareDevices,2);
        assert(!b.local.busy(),'排队的请求不占用引擎');
    } finally {abort.abort();await waiting;}
    await wait(()=>!b.oneJobs.waiting.length && b.s.oneShareDevices===1);
    await remote.body.cancel();
    await wait(()=>b.s.oneShareDevices===0);
    assert.equal(calls.length,2);
    assert.equal(b.usage.snapshot(b.s.selected).periods[0].total.calls,0);
});

test('未共享也统计本机，多个客户端和内置对话去重，切换共享时本机仍计入当前入口',async t=>{
    const {b,devices}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    const generate=agent=>fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',
        headers:{'Content-Type':'application/json','User-Agent':agent},
        body:JSON.stringify({model:'local-a',messages:[{role:'user',content:'hello'}],stream:true})});
    const first=await generate('OpenCode');
    const second=await generate('Another client');
    assert(!b.s.sharing && !b.s.shareEnabled);
    assert.equal(b.snapshot().shareDevices,1);
    assert.deepEqual(devices,[1]);
    await first.body.cancel();
    assert.equal(b.snapshot().shareDevices,1);
    const reply=b.invoke('send','hello');
    await second.body.cancel();
    await wait(()=>!b.track.closeLocal.busy());
    assert(b.s.generating && b.s.shareDevices===1);
    const one=await b.invoke('unifiedAccess',true);
    assert(one.oneShareDevices===1 && one.shareDevices===0);
    const normal=await b.invoke('unifiedAccess',false);
    assert(normal.shareDevices===1 && normal.oneShareDevices===0 && !normal.sharing);
    await b.invoke('cancel');
    await reply;
    assert(!b.s.generating && !b.s.shareDevices);
});

test('普通与 One 模式均合并本机各网卡、回环和内置对话，仅额外计入外部设备',async t=>{
    const {b,chat,nic,peer}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    const secondary='192.168.45.14';
    nic({...wifi(),secondary:wifi(secondary)['Wi-Fi']});
    await b.invoke('share',true);
    for (const one of [false,true]) {
        if (one) await b.invoke('unifiedAccess',true);
        const field=one?'oneShareDevices':'shareDevices';
        const model=one?'Glimmer One':'local-a',token=b.shareKey(one);
        const local=await fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model,messages:[{role:'user',content:'hello'}],stream:true})});
        const reply=b.invoke('send','hello');
        peer(privateAddress);
        const self=await chat({model,stream:true},{token});
        peer(secondary);
        const another=chat({model,stream:true},{token});
        await wait(()=>b.lan.waiting.length===1);
        assert.equal(b.snapshot()[field],1);
        peer('192.168.45.100');
        const remote=chat({model,stream:true},{token,headers:{'X-Forwarded-For':privateAddress}});
        await wait(()=>b.lan.waiting.length===2);
        assert.equal(b.snapshot()[field],2);
        await local.body.cancel();
        await b.invoke('cancel');
        await reply;
        assert.equal(b.snapshot()[field],2);
        await self.body.cancel();
        await (await another).body.cancel();
        const last=await remote;
        assert.equal(b.snapshot()[field],1);
        await last.body.cancel();
        await wait(()=>b.snapshot()[field]===0);
    }
});

test('共享设备按校验后的活跃请求去重，排队计入，取消或结束立即移除，不保存地址',async t=>{
    const {b,chat,send,peer,events,devices}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    assert.equal((await b.invoke('share',true)).shareDevices,0);
    const snapshots=events.length;
    assert.equal((await fetch(b.s.endpoint+'/v1/models')).status,200);
    assert.equal((await send('/v1/models',{token:'wrong'})).status,401);
    assert.equal((await chat({messages:[]})).status,400);
    assert.equal((await send('/other')).status,404);
    assert.deepEqual(devices,[]);
    assert.equal((await send('/v1/models')).status,200);
    await wait(()=>devices.length===2);
    assert.deepEqual(devices,[1,0]);
    devices.length=0;
    const first=await chat({stream:true});
    const second=chat({stream:true},{headers:{'X-Forwarded-For':'192.168.45.77'}});
    await wait(()=>b.lan.waiting.length===1);
    assert.deepEqual(devices,[1]);
    peer('192.168.45.101');
    const abort=new AbortController();
    const third=assert.rejects(chat({stream:true},{signal:abort.signal}));
    await wait(()=>b.lan.waiting.length===2);
    assert.equal(b.snapshot().shareDevices,2);
    abort.abort();
    await third;
    await wait(()=>b.snapshot().shareDevices===1);
    await first.body.cancel();
    const next=await second;
    assert.equal(b.snapshot().shareDevices,1);
    await next.body.cancel();
    await wait(()=>b.snapshot().shareDevices===0);
    assert.deepEqual(devices,[1,2,1,0]);
    assert.equal(events.length,snapshots);
    assert(!JSON.stringify(b.snapshot()).includes('192.168.45.101'));
    assert(!fs.readFileSync(b.path,'utf8').includes('shareDevices'));
});

test('引擎已开始流式响应时，首个字到达前就能收到响应头并取消生成',async t=>{
    let upstream;
    const {b,chat,calls}=await local(t,(_body,res)=>{
        upstream=res;
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    await b.invoke('share',true);
    const stream=await chat({stream:true},{signal:AbortSignal.timeout(3000)});
    assert.equal(stream.status,200);
    assert.match(stream.headers.get('content-type'),/event-stream/);
    assert.equal(calls[0].payload.reasoning_effort,undefined);
    await stream.body.cancel();
    await wait(()=>upstream.destroyed && b.lan.jobs.size===0 && !b.lan.busy);
});

test('流式文本实时到达，串行三路等待，超过上限拒绝，断连清理',async t=>{
    const open=[];
    const {b,chat,calls,peer,devices}=await local(t,(_body,res)=>{
        open.push(res);
        res.write('data: {"choices":[{"delta":{"content":"早"}}]}\n\n');
    });
    await b.invoke('share',true);
    const first=await chat({stream:true});
    assert.match(first.headers.get('content-type'),/event-stream/);
    const reader=first.body.getReader();
    const text=new TextDecoder().decode((await reader.read()).value);
    assert.match(text,/早/);
    const waiting=[1,2,3].map(()=>chat({stream:true}));
    await wait(()=>b.lan.waiting.length===3);
    peer('192.168.45.101');
    assert.equal((await chat({stream:true})).status,429);
    assert.deepEqual(devices,[1]);
    assert.equal(calls.length,1);
    open[0].end('data: [DONE]\n\n');
    await wait(()=>open.length===2);
    assert.equal(calls.length,2);
    await reader.cancel();
    await Promise.allSettled([b.invoke('share',false),...waiting]);
    assert.equal(b.snapshot().shareDevices,0);
    await wait(()=>open[1].destroyed);
    assert.equal(calls.length,2);
    assert.equal(b.shareKey(),'');
});

test('网络变更、切换和退出撤销共享，停止模型后保留授权入口',async t=>{
    const {b,nic,send,base,chat}=await local(t,(_payload,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    const connect=async()=>{
        const live=await chat({stream:true});
        assert.equal(b.snapshot().shareDevices,1);
        return {closed:assert.rejects(live.text())};
    };
    nic({});
    assert.ok((await b.invoke('share',true)).shareError);
    assert.equal(b.snapshot().shareEnabled,true);
    assert.equal(b.snapshot().sharing,false);
    assert.equal(b.snapshot().phase,'ready');
    nic(wifi());
    await b.invoke('share',true);
    const lost=await connect();
    nic(wifi('192.168.45.13'));
    await assert.rejects(send('/v1/models'));
    await lost.closed;
    assert.equal(b.snapshot().shareDevices,0);
    assert.equal(b.snapshot().sharing,false);
    assert.equal(b.snapshot().shareEnabled,true);
    assert.equal(b.snapshot().phase,'ready');
    nic(wifi());
    await b.invoke('share',true);
    const prior=base();
    const next=b.snapshot().models.find(m=>m.name==='local-b');
    const switched=await connect();
    await b.invoke('select',next.id);
    await switched.closed;
    assert.equal(b.snapshot().shareDevices,0);
    assert.equal(b.snapshot().phase,'ready');
    assert.equal(b.snapshot().shareEnabled,false);
    assert.equal(b.shareKey(),'');
    await assert.rejects(fetch(prior+'/v1/models'));
    await b.invoke('share',true);
    const saved=b.shareKey();
    await b.invoke('stop');
    assert.equal(b.shareKey(),saved);
    assert.equal(b.snapshot().sharing,true);
    assert.equal(b.snapshot().shareEnabled,true);
    assert.equal((await b.invoke('start')).sharing,true);
    await b.invoke('quit');
    assert.equal(b.shareKey(),'');
    assert.equal(b.snapshot().sharing,false);
});

test('每个模型单独记住开关，停机仍可接收已授权请求，共用本机密钥',async t=>{
    const {b,make,attempts,vault,send,events}=await local(t,null,false);
    const [a,other]=b.snapshot().models;
    const armed=await b.invoke('share',true);
    assert.equal(armed.phase,'off');
    assert.equal(armed.shareEnabled,true);
    assert.equal(armed.sharing,true);
    assert.ok(b.shareKey());
    assert.equal(attempts.length,1);
    assert.equal((await b.invoke('select',other.id)).shareEnabled,false);
    assert.equal((await b.invoke('start')).sharing,false);
    assert.equal((await b.invoke('select',a.id)).sharing,true);
    const token=b.shareKey();
    assert.ok(token);
    assert.equal((await b.invoke('select',other.id)).sharing,false);
    await b.invoke('stop');
    const loading=b.invoke('start');
    assert.equal(b.snapshot().phase,'loading');
    assert.equal((await b.invoke('share',true)).sharing,false);
    assert.equal((await loading).sharing,true);
    assert.equal(b.shareKey(),token);
    await b.invoke('quit');
    assert.equal(b.shareKey(),'');
    const again=make();
    const found=await again.invoke('scan');
    assert.equal(found.selected.id,other.id);
    assert.equal(found.shareEnabled,true);
    assert.equal(found.sharing,true);
    assert.equal((await again.invoke('start')).sharing,true);
    assert.equal(again.shareKey(),token);
    assert.equal((await send('/v1/models',{token})).status,200);
    assert.equal(vault.size,1);
    assert.equal((await again.invoke('share',false)).sharing,false);
    assert.equal((await again.invoke('select',a.id)).sharing,true);
    assert.equal((await again.invoke('select',other.id)).sharing,false);
    await again.invoke('quit');
    const third=make();
    assert.equal((await third.invoke('scan')).shareEnabled,false);
    assert.equal((await third.invoke('start')).sharing,false);
    assert.equal((await third.invoke('select',a.id)).sharing,true);
    await third.invoke('stop');
    assert.equal((await third.invoke('share',false)).shareEnabled,false);
    assert.equal((await third.invoke('start')).sharing,false);
    assert.ok(events.every(s=>!s.sharing || (s.shareEnabled && s.shareURL && s.shareModel)));
});

test('手动重置原子替换密钥，保留端口，立即断开流式对话和队列中的所有请求',async t=>{
    let live;
    const {b,make,attempts,chat,calls,send,events,dir,base}=await local(t,(_payload,res,n)=>{
        if (n!==1) return res.end('{}');
        live=res;
        res.write('data: {"choices":[{"delta":{"content":"早"}}]}\n\n');
    });
    const before=await b.invoke('share',true);
    const url=base(),token=b.shareKey();
    const reader=(await chat({stream:true})).body.getReader();
    await reader.read();
    const streamClosed=assert.rejects(reader.read());
    const requests=[1,2,3].map(()=>assert.rejects(chat({stream:true})));
    await wait(()=>b.lan.waiting.length===3);
    assert.equal(b.snapshot().shareDevices,1);
    const reset=await b.invoke('resetShareKey');
    assert.equal(reset.shareDevices,0);
    const renewed=b.shareKey();
    assert.equal(reset.shareKeyError,'');
    assert.equal(reset.shareEnabled,true);
    assert.equal(reset.sharing,true);
    assert.equal(reset.shareURL,before.shareURL);
    assert.equal(base(),url);
    assert.deepEqual(attempts,[11434]);
    assert.ok(renewed && renewed!==token);
    assert.equal(b.lan.jobs.size,0);
    assert.equal(b.lan.waiting.length,0);
    await Promise.all([streamClosed,...requests]);
    await wait(()=>live.destroyed);
    assert.equal(calls.length,1);
    assert.equal((await send('/v1/models',{token})).status,401);
    assert.equal((await chat({},{token})).status,401);
    assert.equal((await chat()).status,200);
    assert.equal(calls.length,2);
    await b.invoke('quit');
    const again=make();
    await again.invoke('scan');
    assert.equal((await again.invoke('start')).sharing,true);
    assert.equal(again.shareKey(),renewed);
    for (const secret of [token,renewed]) {
        assert.equal(JSON.stringify(events).includes(secret),false);
        for (const name of fs.readdirSync(dir))
            assert.equal(fs.readFileSync(path.join(dir,name)).includes(secret),false);
    }
});

test('密钥可在未选模型或未启动时重置，不改变共享偏好，也不会意外开启监听',async t=>{
    const {b,make,attempts,nic,vault}=await local(t,null,false);
    await b.invoke('quit');
    const fresh=make();
    assert.equal(fresh.snapshot().selected,null);
    const initial=await fresh.invoke('resetShareKey');
    assert.equal(initial.shareKeyError,'');
    assert.equal(initial.shareEnabled,false);
    assert.equal(vault.size,1);
    const first=[...vault.values()][0];
    assert.equal(fresh.shareKey(),'');
    await fresh.invoke('scan');
    await fresh.invoke('share',true);
    assert.deepEqual(attempts,[11434]);
    assert.equal((await fresh.invoke('start')).sharing,true);
    assert.equal(fresh.shareKey(),first);
    await fresh.invoke('stop');
    const reset=await fresh.invoke('resetShareKey');
    assert.equal(reset.shareEnabled,true);
    assert.equal(reset.sharing,true);
    assert.deepEqual(attempts,[11434]);
    nic({});
    assert(!fresh.lan.validNetwork());
    const failed=await fresh.invoke('start');
    assert.ok(failed.shareError);
    assert.equal(failed.shareKeyError,'');
    const retry=await fresh.invoke('resetShareKey');
    assert.equal(retry.shareError,failed.shareError);
    assert.equal(retry.shareKeyError,'');
    assert.equal(retry.sharing,false);
    nic(wifi());
    assert.equal((await fresh.invoke('share',true)).sharing,true);
    assert.notEqual(fresh.shareKey(),first);
    assert.equal(vault.size,3);
});

test('安全存储不可用、密钥损坏或丢失时不降级、不静默重建，支持修复后重试',async t=>{
    const {b,make,safeStorage,vault,attempts}=await local(t);
    safeStorage.isEncryptionAvailable=()=>false;
    const unavailable=await b.invoke('share',true);
    assert.ok(unavailable.shareKeyError);
    assert.equal(unavailable.shareEnabled,true);
    assert.equal(unavailable.sharing,false);
    assert.deepEqual(attempts,[]);
    assert.equal(vault.size,0);
    assert.equal(fs.existsSync(b.keyPath),false);
    safeStorage.isEncryptionAvailable=()=>true;
    assert.equal((await b.invoke('share',true)).sharing,true);
    const first=b.shareKey();
    await b.invoke('quit');
    fs.unlinkSync(b.keyPath);
    const again=make();
    await again.invoke('scan');
    const missing=await again.invoke('start');
    assert.equal(missing.sharing,false);
    assert.ok(missing.shareKeyError);
    assert.equal(missing.phase,'ready');
    assert.equal(vault.size,1);
    assert.equal(fs.existsSync(b.keyPath),false);
    fs.writeFileSync(b.keyPath,'corrupted');
    const broken=await again.invoke('share',true);
    assert.equal(broken.sharing,false);
    assert.ok(broken.shareKeyError);
    assert.equal(vault.size,1);
    assert.equal(fs.readFileSync(b.keyPath,'utf8'),'corrupted');
    const reset=await again.invoke('resetShareKey');
    assert.equal(reset.shareKeyError,'');
    assert.equal(reset.sharing,false);
    assert.equal(reset.shareEnabled,true);
    assert.equal((await again.invoke('share',true)).sharing,true);
    assert.notEqual(again.shareKey(),first);
});

test('写入或加密失败时原密钥和服务保持有效，不传递底层错误或残留临时文件',async t=>{
    const {b,safeStorage,events,dir,send}=await local(t);
    await b.invoke('share',true);
    const token=b.shareKey(),ciphertext=fs.readFileSync(b.keyPath);
    const encrypt=safeStorage.encryptString;
    const assertIntact=async()=>{
        const state=await b.invoke('resetShareKey');
        assert.ok(state.shareKeyError);
        assert.equal(state.sharing,true);
        assert.equal(b.shareKey(),token);
        assert.deepEqual(fs.readFileSync(b.keyPath),ciphertext);
        assert.equal((await send('/v1/models',{token})).status,200);
        assert.equal(JSON.stringify(events).includes(token),false);
        assert.equal(fs.readdirSync(dir).some(name=>name.endsWith('.tmp')),false);
    };
    safeStorage.encryptString=()=>{throw new Error(token);};
    await assertIntact();
    safeStorage.encryptString=s=>Buffer.from(s);
    await assertIntact();
    safeStorage.encryptString=encrypt;
    const rename=fs.renameSync;
    t.mock.method(fs,'renameSync',(tmp,target)=>{
        if (target===b.keyPath) throw new Error(token);
        return rename(tmp,target);
    });
    await assertIntact();
});

function installGGUF(b,dir,name) {
    fs.mkdirSync(path.join(dir,'Models'));
    b.resources=dir;
    fs.mkdirSync(path.join(dir,'Engine'));
    fs.writeFileSync(path.join(dir,'Engine','llama-server.exe'),'MZ',{mode:0o755});
    const gguf=Buffer.alloc(128);
    gguf.write('GGUF');
    gguf.writeUInt32LE(3,4);
    gguf.writeBigUInt64LE(1n,8);
    gguf.writeBigUInt64LE(1n,16);
    gguf.writeBigUInt64LE(20n,24);
    gguf.write('general.architecture',32);
    gguf.writeUInt32LE(8,52);
    gguf.writeBigUInt64LE(5n,56);
    gguf.write('llama',64);
    const file=path.join(dir,'Models',name+'.gguf');
    fs.writeFileSync(file,gguf);
    return file;
}

test('同名不同来源模型不继承共享偏好，加载中关停可阻止自动监听',async t=>{
    const {b,dir,attempts}=await local(t,null,false);
    const a=b.snapshot().selected;
    await b.invoke('share',true);
    installGGUF(b,dir,a.name);
    const {models}=await b.invoke('scan');
    const other=models.find(m=>m.name===a.name && m.id!==a.id);
    assert.equal((await b.invoke('select',other.id)).shareEnabled,false);
    assert.equal((await b.invoke('select',a.id)).shareEnabled,true);
    const starting=b.invoke('start');
    assert.equal(b.snapshot().phase,'loading');
    await b.invoke('share',false);
    assert.equal((await starting).sharing,false);
    assert.deepEqual(attempts,[11434,11434]);
});

test('共享监听进行中切换 One，迟到的回调不能恢复旧端口或覆盖当前模式',async t=>{
    const {b,send,events}=await local(t);
    const {shareURL,oneShareURL}=b.shareInfo();
    const start=b.invoke('share',true);
    assert(b.s.shareBusy);
    await Promise.all([start,b.invoke('unifiedAccess',true)]);
    assert(b.s.oneSharing && !b.s.sharing && !b.s.shareBusy);
    await assert.rejects(send('/v1/models',{url:shareURL}));
    const swap=b.invoke('unifiedAccess',false);
    assert(b.s.shareBusy);
    await Promise.all([swap,b.invoke('unifiedAccess',true)]);
    assert(b.s.oneSharing && !b.s.sharing && !b.s.shareBusy);
    assert.equal((await send('/v1/models',{url:oneShareURL,token:b.shareKey(true)})).status,200);
    await assert.rejects(send('/v1/models',{url:shareURL}));
    assert(!events.some(s=>s && (s.unifiedAccess ? s.sharing || s.shareBusy:s.oneSharing || s.oneShareBusy)));
});

test('正在开启监听时重置或停止不会恢复旧密钥，退出后释放端口',async t=>{
    const {b,send,vault,base}=await local(t);
    const opening=b.invoke('share',true);
    assert.equal(b.snapshot().shareBusy,true);
    const first=[...vault.values()][0];
    await b.invoke('resetShareKey');
    assert.equal((await opening).sharing,true);
    assert.notEqual(b.shareKey(),first);
    assert.equal((await send('/v1/models',{token:first})).status,401);
    await b.invoke('share',false);
    const reopening=b.invoke('share',true);
    await b.invoke('stop');
    await reopening;
    assert.equal(b.snapshot().shareEnabled,true);
    assert.equal(b.snapshot().sharing,true);
    assert.equal(b.snapshot().shareBusy,false);
    assert.notEqual(b.shareKey(),first);
    assert.equal((await send('/v1/models',{token:first})).status,401);
    await b.invoke('quit');
    assert.equal(b.lan,null);
    assert.equal(b.shareKey(),'');
    await assert.rejects(fetch(base()+'/v1/models'));
});

test('偏好保存失败时默认不监听，关闭仍立即生效，退出前重试持久化关闭设置',async t=>{
    const {b,attempts,make,base}=await local(t);
    const rename=fs.renameSync;
    let writable=false;
    t.mock.method(fs,'renameSync',(tmp,target)=>{
        if (!writable && target===b.path) throw new Error('locked');
        return rename(tmp,target);
    });
    const failed=await b.invoke('share',true);
    assert.ok(failed.shareError);
    assert.equal(failed.shareEnabled,false);
    assert.equal(failed.sharing,false);
    assert.deepEqual(attempts,[]);
    writable=true;
    assert.equal((await b.invoke('share',true)).sharing,true);
    writable=false;
    const disabled=await b.invoke('share',false);
    assert.equal(disabled.shareEnabled,false);
    assert.equal(disabled.sharing,false);
    assert.ok(disabled.shareError);
    await assert.rejects(fetch(base()+'/v1/models'));
    writable=true;
    await b.invoke('quit');
    const again=make();
    assert.equal((await again.invoke('scan')).shareEnabled,false);
    assert.equal((await again.invoke('start')).sharing,false);
});

test('本机与局域网生成允许空闲 20 分钟，查询与模型详情仍用短超时',async t=>{
    const {b,chat}=await local(t);
    await b.invoke('share',true);
    const timeouts=[];
    const original=http.ClientRequest.prototype.setTimeout;
    t.mock.method(http.ClientRequest.prototype,'setTimeout',function(ms,callback){
        timeouts.push([this.path,ms]);
        return original.call(this,ms,callback);
    });
    const post={method:'POST',headers:{'Content-Type':'application/json'},body:'{}'};
    const base=b.snapshot().endpoint;
    for (const route of ['/api/ps','/api/show','/v1/responses']) {
        const res=await fetch(base+route,route==='/api/ps'?{}:post);
        assert.equal(res.status,200);
        await res.text();
    }
    await (await chat()).text();
    assert.deepEqual(timeouts,[['/api/ps',240000],['/api/show',240000],['/v1/responses',1200000],['/v1/chat/completions',1200000]]);
});

test('Strata Qwen4 短请求保留思考与输出上限，耗尽时明确报错且不重放',async t=>{
    const {b,calls,chat}=await local(t,(body,res)=>{
        const short=(body.max_completion_tokens ?? body.max_tokens)<=128;
        const empty=short && body.reasoning_effort!=='none' && body.messages[0].content==='exhaust';
        const answer={content:empty?'':'ok'},finish_reason=empty?'length':'stop';
        if (body.stream) {
            res.setHeader('Content-Type','text/event-stream');
            return res.end('data: '+JSON.stringify({choices:[{delta:answer,finish_reason}]})+'\n\ndata: [DONE]\n\n');
        }
        res.end(JSON.stringify({choices:[{message:answer,finish_reason}]}));
    });
    const model=b.track.item,base=b.s.endpoint;
    model.apiEngine='strata';
    model.name='qwen4-35b-a3b-ud-q4_k_xl';
    const messages=[{role:'user',content:'short'}];
    assert.deepEqual(b.snapshot().reasoningLevels,[]);
    for (const [id,key,cap] of [[model.name,'max_tokens',8],['Glimmer One','max_completion_tokens',64]]) {
        const result=await localPost(base,id,{messages,[key]:cap});
        assert.equal((await result.json()).choices[0].message.content,'ok');
        assert.equal(calls.at(-1).payload[key],cap);
        assert.equal(calls.at(-1).payload.reasoning_effort,'high');
        assert.deepEqual(calls.at(-1).payload.messages,messages);
    }
    await b.invoke('oneShare',true);
    const result=await chat({model:'Glimmer One',messages,stream:true,max_tokens:128},{token:b.shareKey(true)});
    assert.match(await result.text(),/"content":"ok"/);
    assert.equal(calls.at(-1).payload.max_tokens,128);
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    const count=calls.length;
    const limited=await localPost(base,'Glimmer One',{messages:[{role:'user',content:'exhaust'}],max_tokens:2});
    assert.equal(limited.status,422);
    const failure=await limited.json();
    assert.equal(failure.error.code,'empty_output_limit');
    assert.doesNotMatch(failure.error.message,/关闭思考/);
    assert.equal(calls.length,count+1);
    assert.equal(calls.at(-1).payload.max_tokens,2);
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    const remote=fields=>chat({model:'Glimmer One',messages,max_tokens:8,...fields},{token:b.shareKey(true)});
    for (const [fields,effort] of require('./model-capabilities.json').shortReplies) {
        const reply=await remote(fields);
        assert.equal(reply.status,200,JSON.stringify(fields));
        assert.equal((await reply.json()).choices[0].message.content,'ok');
        const {payload}=calls.at(-1);
        assert.equal(payload.reasoning_effort,effort);
        assert.equal(payload.max_tokens,8);
        for (const key of Object.keys(fields)) assert(!Object.hasOwn(payload,key));
    }
    for (const fields of [{think:false,reasoning_effort:'high'},{enable_thinking:false,think:true},
        {think:0},{think:false,max_tokens:129}]) {
        await (await remote({...fields,messages:[{role:'user',content:'other'}]})).text();
        assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    }
    for (const extra of [{max_tokens:129},{max_tokens:null},{reasoning_effort:'high'},
        {think:true},{reasoning:{effort:'medium'}},{thinking_budget:20},{chat_template_kwargs:{enable_thinking:true}}]) {
        await (await localPost(base,'Glimmer One',{max_tokens:64,...extra})).text();
        assert.equal(calls.at(-1).payload.reasoning_effort,extra.reasoning?.effort ?? 'high');
    }
    await (await localPost(base,model.name,{input:'ok',max_output_tokens:32},'/v1/responses')).text();
    assert.deepEqual(calls.at(-1).payload.reasoning,{effort:'high'});
    model.apiEngine=undefined;
    await (await localPost(base,model.name,{max_tokens:8})).text();
    assert.equal(calls.at(-1).payload.reasoning_effort,undefined);
});

test('本机、共享和 One 对完整聊天回复按有效输出或实际用量记账，兼容 UTF-8 BOM',async t=>{
    const {documents}=require('./reply-events.json');
    const {b,chat}=await local(t,({messages},res)=>{
        const {body,bom}=documents[Number(messages[0].content)];
        res.end((bom ? '\uFEFF':'')+JSON.stringify(body));
    });
    await b.invoke('share',true);
    for (const mode of ['lan','local-a','Glimmer One']) {
        const source=mode==='lan'?'lan':'local';
        let {calls,input,output}=(await b.usageReport(false)).periods[2][source];
        for (const [i,{body,count}] of documents.entries()) {
            const data={stream:false,messages:[{role:'user',content:String(i)}]};
            const response=await (mode==='lan'?chat(data):localPost(b.s.endpoint,mode,data));
            assert.deepEqual(await response.json(),body);
            calls+=Number(count);
            input+=body.usage?.prompt_tokens ?? 0;
            output+=body.usage?.completion_tokens ?? 0;
            const row=(await b.usageReport(false)).periods[2][source];
            assert.deepEqual([row.calls,row.input,row.output],[calls,input,output],mode+' document '+i);
        }
    }
});

test('结构化回复按实际内容判断上限，空文本块和工具占位不计量',async t=>{
    const {structured}=require('./reply-events.json');
    const {b,chat}=await local(t,({messages,stream},res)=>{
        const {message,usage}=structured[Number(messages[0].content)];
        if (!stream) return res.end(JSON.stringify({choices:[{message,finish_reason:'length'}],usage}));
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        for (const part of [{choices:[{delta:message}]},{choices:[{delta:{},finish_reason:'length'}]},{choices:[],usage}])
            res.write('data: '+JSON.stringify(part)+'\n\n');
        res.end('data: [DONE]\n\n');
    });
    await b.invoke('share',true);
    let calls=0,output=0;
    for (const stream of [false,true]) for (const [i,{count,visible,usage}] of structured.entries()) {
        const data={stream,messages:[{role:'user',content:String(i)}]};
        const reply=await (stream?chat(data):localPost(b.s.endpoint,'local-a',data));
        assert.equal(reply.status,!stream && !visible ? 422:200,'case '+i);
        assert.equal((await reply.text()).includes('empty_output_limit'),!visible,'case '+i);
        calls+=Number(count);
        output+=usage?.completion_tokens ?? 0;
        const total=(await b.usageReport(false)).periods[2].total;
        assert.deepEqual([total.calls,total.output],[calls,output],'case '+i);
    }
});

test('补全与 Responses 不为无状态空壳记账，保留显式终态和有效用量',async t=>{
    const {textRoutes}=require('./reply-events.json');
    const {b}=await local(t,(_,res,n)=>res.end(JSON.stringify(textRoutes[n-1].body)));
    let calls=0;
    for (const {route,body,count} of textRoutes) {
        const request=route==='responses'?{input:'hi'}:{prompt:'hi'};
        const reply=await localPost(b.s.endpoint,'local-a',{...request,stream:false,messages:undefined},'/v1/'+route);
        assert.deepEqual(await reply.json(),body);
        calls+=Number(count);
        assert.equal((await b.usageReport(false)).periods[2].total.calls,calls,JSON.stringify(body));
    }
});

test('达到上限无正文时明确报错，工具调用、部分回答和用量保留',async t=>{
    const {b,calls,chat}=await local(t,({stream,messages,model},res)=>{
        const type=messages.at(-1).content;
        const msg=type==='tool'?{content:null,tool_calls:[{id:'call'}]}:
            type==='partial'?{content:'答'}:{content:'  ',reasoning_content:'hidden'};
        const usage={prompt_tokens:3,completion_tokens:8};
        if (!stream) return res.end(JSON.stringify({model,choices:[{message:msg,finish_reason:'length'}],usage}));
        res.setHeader('Content-Type','text/event-stream');
        for (const event of [{model,choices:[{delta:msg}]},{model,choices:[{delta:{},finish_reason:'length'}]},{choices:[],usage}])
            res.write('data: '+JSON.stringify(event)+'\n\n');
        res.end('data: [DONE]\n\n');
    });
    await b.invoke('share',true);
    for (const stream of [false,true]) for (const content of ['empty','partial','tool']) {
        const body={stream,messages:[{role:'user',content}],max_tokens:8,reasoning_effort:'high'};
        const r=stream ? await chat(body):await localPost(b.s.endpoint,'local-a',body);
        assert.equal(r.status,!stream && content==='empty'?422:200);
        const text=await r.text();
        if (content==='empty') {
            assert.match(text,/empty_output_limit/);
            if (!stream) assert.doesNotMatch(text,/hidden/);
        }else {
            assert.doesNotMatch(text,/empty_output_limit/);
            assert.match(text,content==='tool'?/tool_calls/:/答/);
        }
        if (stream) assert.match(text,/\[DONE\]/);
    }
    assert.equal(calls.length,6);
    const usage=(await b.usageReport(false)).periods[2];
    for (const row of [usage.local,usage.lan]) assert.deepEqual([row.calls,row.input,row.output],[3,9,24]);
});

test('兼容引擎退回完整 JSON 时内置聊天和共享均正常，思考耗尽上限仅统计一次',async t=>{
    const usage={prompt_tokens:30,completion_tokens:2};
    const {b,chat}=await local(t,({messages},res)=>{
        const prompt=messages.at(-1).content;
        if (prompt==='limit' || prompt==='error') {
            res.writeHead(200,{'Content-Type':'text/event-stream'});
            const choice={delta:{reasoning_content:'hidden'},finish_reason:'length'};
            res.write('data: '+JSON.stringify({choices:[choice]})+'\n\n');
            res.write('data: '+JSON.stringify({choices:[],usage})+'\n\n');
            if (prompt==='error') res.write('data: {"error":{"message":"interrupted"}}\n\n');
            return res.end('data: [DONE]\n\n');
        }
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
        const choice={message:{content:'完整回复'},finish_reason:'stop'};
        if (prompt==='pretty') delete choice.finish_reason;
        res.end(JSON.stringify({choices:[choice],usage},null,prompt==='pretty'?2:0));
    });
    b.track.item.backend='本机 API';
    for (const prompt of ['single','pretty']) {
        const state=await b.invoke('send',prompt);
        assert.equal(state.error,'');
        assert.equal(state.turns.at(-1).content,'完整回复');
    }
    for (const prompt of ['limit','error']) {
        const state=await b.invoke('send',prompt);
        assert.ok(state.error);
        if (prompt==='limit') assert.match(state.error,/输出上限/);
        assert.equal(state.turns.length,4);
    }
    await b.invoke('share',true);
    const res=await chat({stream:true,messages:[{role:'user',content:'pretty'}]});
    assert.match(res.headers.get('content-type'),/^application\/json/);
    assert.equal((await res.json()).choices[0].message.content,'完整回复');
    const {local:here,lan}= (await b.usageReport(false)).periods[2];
    assert.deepEqual([here.calls,here.input,here.output],[3,90,6]);
    assert.deepEqual([lan.calls,lan.input,lan.output],[1,30,2]);
});

test('本机 One 只替换对外模型 ID，保留正文、工具参数和实际模型用量',async t=>{
    const alias='Glimmer One',usage={prompt_tokens:5,completion_tokens:2};
    const {b}=await local(t,({model,stream,input},res)=>{
        assert.equal(model,'local-a');
        const message={content:model,tool_calls:[{function:{arguments:JSON.stringify({model})}}]};
        if (input) return res.end(JSON.stringify({response:{model,status:'completed',usage}}));
        if (!stream) return res.end(JSON.stringify({model,choices:[{message}],usage}));
        const data=JSON.stringify({model,choices:[{delta:message}]});
        res.write('data: '+data.slice(0,10));
        res.end(data.slice(10)+'\r\n\r\ndata: '+JSON.stringify({model,choices:[],usage})+'\n\ndata: [DONE]\n\n');
    });
    const base=b.s.endpoint;
    for (const stream of [false,true]) {
        const res=await localPost(base,alias,{stream,stream_options:{include_usage:true}});
        const rows=stream ? (await res.text()).split('\n').filter(s=>s.startsWith('data: {')).map(s=>JSON.parse(s.slice(6))):[await res.json()];
        assert.deepEqual(rows.map(o=>o.model),stream?[alias,alias]:[alias]);
        const msg=rows[0].choices[0][stream?'delta':'message'];
        assert.equal(msg.content,'local-a');
        assert.equal(JSON.parse(msg.tool_calls[0].function.arguments).model,'local-a');
        assert.deepEqual(rows.at(-1).usage,usage);
    }
    const nested=await localPost(base,alias,{input:'hello'},'/v1/responses');
    assert.equal((await nested.json()).response.model,alias);
    assert.equal((await (await localPost(base,'local-a')).json()).model,'local-a');
    const {local:totals}=(await b.usageReport(false)).periods[2];
    assert.deepEqual([totals.calls,totals.input,totals.output],[4,20,8]);
});

test('拆分的 UTF-8 BOM 不丢首帧、不漏发错误路径，误标 JSON 时仍按流计量',async t=>{
    const {b,chat}=await local(t,({messages},res)=>{
        const kind=messages[0].content;
        res.writeHead(200,{'Content-Type':kind==='probe'?'application/json':'text/event-stream'});
        res.write(Buffer.from([0xef]));
        setImmediate(()=>{
            res.write(Buffer.from([0xbb,0xbf]));
            if (kind==='fail') return res.end('event: error\ndata: {"message":"private-path"}\n\n');
            res.end('data: {"choices":[{"delta":{"content":"开头"}}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
        });
    });
    await b.invoke('share',true);
    const body=content=>({messages:[{role:'user',content}],stream:true});
    const failure=await (await chat(body('fail'))).text();
    assert.doesNotMatch(failure,/private-path/);
    assert.match(failure,/event: error/);
    for(const kind of ['declared','probe']) {
        const reply=await localPost(b.s.endpoint,'Glimmer One',body(kind));
        assert.match(reply.headers.get('content-type'),/event-stream/);
        assert.match(await reply.text(),/开头/);
    }
    const {local:here,lan}=(await b.usageReport(false)).periods[2];
    assert.deepEqual([here.calls,here.input,here.output,lan.calls],[2,16,4,0]);
});

test('One 在本机与局域网逐事件解析多行 SSE，保留正文、元数据和独立用量',async t=>{
    const alias='Glimmer One';
    const {b,chat}=await local(t,({model},res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('event: message\r\nid: 12\r\ndata: {"model":"'+model+'",\r');
        res.write('\n: heartbeat\r\ndata: "choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\r\n\r\n');
        res.end('data: {"choices":[],\ndata: "usage":{"prompt_tokens":9,\ndata: "completion_tokens":3}}\n\ndata: [DONE]\n\n');
    });
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    for (const remote of [false,true]) for (const include_usage of [false,true]) {
        const body={model:alias,stream:true,stream_options:{include_usage}};
        const response=await (remote ? chat(body,{token:b.shareKey(true)}):localPost(b.s.endpoint,alias,body));
        const answer=await response.text();
        assert.match(answer,/event: message\r?\nid: 12/);
        assert.match(answer,/data: \[DONE\]\n\n$/);
        const rows=answer.split('\n').filter(s=>s.startsWith('data: {')).map(s=>JSON.parse(s.slice(6)));
        assert.equal(rows.length,include_usage?2:1);
        assert.equal(rows[0].model,alias);
        assert.equal(rows[0].choices[0].delta.content,'你好');
        if (include_usage) assert.equal(rows[1].usage.prompt_tokens,9);
    }
    const {local:here,lan}=(await b.usageReport(false)).periods[2];
    for (const source of [here,lan]) assert.deepEqual([source.calls,source.input,source.output],[2,18,6]);
});

test('本机 One 兼容 Ollama 普通 JSON、逐行传输和误标为 JSON 的流',async t=>{
    const alias='Glimmer One';
    const {b}=await local(t,({model,prompt},res)=>{
        const last={model,done:true,prompt_eval_count:9,eval_count:2};
        res.writeHead(200,{'Content-Type':prompt==='ndjson'?'application/x-ndjson':'application/json'});
        if (prompt==='pretty') return res.end(JSON.stringify(last,null,2)+'\n');
        const first=JSON.stringify({model,done:false,response:'正文 '+model});
        res.write(first.slice(0,8));
        res.end(first.slice(8)+'\r\n'+JSON.stringify(last)+(prompt==='tail'?'':'\n'));
    });
    for (const prompt of ['pretty','ndjson','json','tail']) {
        const res=await localPost(b.s.endpoint,alias,{stream:true,prompt},'/api/generate');
        const rows=prompt==='pretty'?[await res.json()]:(await res.text()).trim().split('\n').map(s=>JSON.parse(s));
        assert.deepEqual(rows.map(row=>row.model),prompt==='pretty'?[alias]:[alias,alias]);
        if (rows.length>1) assert.equal(rows[0].response,'正文 local-a');
        assert.equal(rows.at(-1).done,true);
    }
    const {local:totals}=(await b.usageReport(false)).periods[2];
    assert.deepEqual([totals.calls,totals.input,totals.output],[4,36,8]);
});

test('托管 mistral.rs 仅向引擎发送路径 ID，本机及共享的 JSON、SSE 和错误信息都不回显路径',async t=>{
    const pathID='C:\\PrivateUser\\models\\local-a',usage={prompt_tokens:8,completion_tokens:2};
    const {b,chat}=await local(t,(body,res)=>{
        assert.equal(body.model,pathID);
        if (body.messages[0].content==='failed') return res.writeHead(409).end(JSON.stringify({error:pathID}));
        if (body.messages[0].content==='error') return res.end(JSON.stringify({error:{message:pathID}}));
        if (!body.stream) return res.end(JSON.stringify({model:pathID,choices:[{message:{content:'answer'}}],usage}));
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        const chunk=JSON.stringify({model:pathID,choices:[{delta:{content:'answer'}}]});
        res.write('data: '+chunk.slice(0,16));
        res.write(chunk.slice(16)+'\r\n\r\n');
        res.write('data: '+JSON.stringify({model:pathID,choices:[],usage})+'\n\n');
        res.end('data: [DONE]\n\n');
    });
    b.track.item.backend='mistral.rs';
    b.track.instance=pathID;
    const base=b.s.endpoint;
    await b.invoke('share',true);
    for (const call of [fields=>localPost(base,'local-a',fields),fields=>chat(fields)]) {
        for (const stream of [false,true]) {
            const result=await call({stream}),text=await result.text();
            assert.equal(result.status,200);
            assert.doesNotMatch(text,/PrivateUser/);
            assert.match(text,/"model":"local-a"/);
            assert.match(text,/answer/);
            if (stream) {
                assert.match(text,/\[DONE\]/);
                assert.doesNotMatch(text,/prompt_tokens/);
            }
        }
        for (const content of ['failed','error']) {
            const res=await call({messages:[{role:'user',content}]});
            assert.doesNotMatch(await res.text(),/PrivateUser/);
        }
    }
    assert.equal((await localPost(base,pathID)).status,404);
    const one=await localPost(base,'Glimmer One',{stream:true,stream_options:{include_usage:true}});
    const value=await one.text();
    assert.doesNotMatch(value,/PrivateUser/);
    assert.match(value,/"model":"Glimmer One"/);
    assert.match(value,/prompt_tokens/);
    const totals=(await b.usageReport(false)).periods[2];
    assert.deepEqual([totals.local.calls,totals.lan.calls],[3,2]);
});

test('Ollama 的 JSON 标头兼容多行单文档和逐行回复，读到结束帧立即断开仍只计一次',async t=>{
    const final={done:true,prompt_eval_count:11,eval_count:4};
    const {b}=await local(t,({prompt},res)=>{
        res.writeHead(200,{'Content-Type':'application/json'});
        if (prompt==='pretty') return res.end(JSON.stringify(final,null,2));
        if (prompt==='truncated') return res.end('{"done":false,"response":"无终态"}');
        res.write('{"done":false,"response":"前半');
        res.write('段"}\r\n');
        if (prompt==='abort') return res.end();
        res.write(JSON.stringify(final)+'\n');
    });
    const post=prompt=>localPost(b.s.endpoint,'local-a',{stream:true,prompt},'/api/generate');
    assert.deepEqual(await (await post('pretty')).json(),final);
    assert.match(await (await post('abort')).text(),/前半段/);
    assert.equal((await (await post('truncated')).json()).done,false);
    const reader=(await post('stream')).body.getReader();
    let data='';
    while (!data.includes('"done":true')) {
        const {done,value}=await reader.read();
        assert(!done);
        data+=Buffer.from(value).toString();
    }
    await reader.cancel();
    await wait(()=>!b.local.pending());
    const {local:here}=(await b.usageReport(false)).periods[2];
    assert.deepEqual([here.calls,here.input,here.output],[2,22,8]);
});

test('Ollama 空预载不推迟智能休眠，生成完成后才重新计时',async t=>{
    const {b,activity}=await local(t,({prompt},res)=>{
        res.end(JSON.stringify({done:true,done_reason:prompt?'stop':'load',response:prompt?'ok':''}));
    },true,{events:[],loaded:false});
    await b.invoke('idleEnabled',true);
    const refresh=t.mock.method(b.track.idle,'refresh');
    const generate=async prompt=>{
        const res=await localPost(b.s.endpoint,'local-a',{prompt,messages:undefined,stream:false},'/api/generate');
        assert.equal((await res.json()).done_reason,prompt?'stop':'load');
        await wait(()=>!b.local.pending());
    };
    await generate('');
    assert.equal(refresh.mock.callCount(),0);
    assert.deepEqual(activity,[]);
    await generate('hello');
    assert.equal(refresh.mock.callCount(),1);
    assert.deepEqual(activity,[true,false]);
});

test('Ollama 预载和卸载不计量，正常生成按终态计一次',async t=>{
    const {b}=await local(t,({stream,prompt},res)=>{
        res.writeHead(200,{'Content-Type':stream?'application/x-ndjson':'application/json'});
        res.end(JSON.stringify({done:true,done_reason:prompt,response:prompt==='stop'?'ok':''})+'\n');
    });
    for (const stream of [false,true]) for (const prompt of ['load','unload','stop']) {
        const res=await fetch(b.snapshot().endpoint+'/api/generate',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model:'local-a',stream,prompt})});
        assert.equal((await res.json()).done_reason,prompt);
    }
    assert.equal((await b.usageReport(false)).periods[2].local.calls,2);
});

test('局域网按成功调用计量，流式统计帧按客户端要求透传，鉴权失败不计入',async t=>{
    const {b,chat,send}=await local(t,(body,res)=>{
        const usage={prompt_tokens:100,completion_tokens:20,prompt_tokens_details:{cached_tokens:80}};
        if (!body.stream) return res.end(JSON.stringify({choices:[{message:{content:'ok'}}],usage}));
        assert.deepEqual(body.stream_options,{include_usage:true});
        res.write('data: {"choices":[{"delta":{"content":"答"},"finish_reason":"stop"}],"timings":{"prompt_n":20,"cache_n":80,"predicted_n":20,"predicted_ms":500}}\n\ndata: {"choices":[],"usa');
        res.end('ge":'+JSON.stringify(usage)+'}\r\n\r\ndata: [DONE]\n\n');
    });
    await b.invoke('share',true);
    assert.equal((await send('/v1/models',{token:'bad'})).status,401);
    await (await chat({stream:false})).text();
    for (const include_usage of [false,true]) {
        const result=await (await chat({stream:true,stream_options:{include_usage}})).text();
        assert.match(result,/答/);
        assert.match(result,/\[DONE\]/);
        assert.equal(result.includes('usage'),include_usage);
    }
    await wait(()=>b.usage.rows.some(r=>r.source==='lan' && r.values.calls===3));
    const report=(await b.usageReport(false)).periods[0];
    assert.deepEqual(report.lan,{calls:3,reported:3,input:60,output:60,cache:240,timedTokens:40,seconds:1});
    assert.equal(report.local.calls,0);
});

test('本机客户端读到流式结束标记即关闭连接时仍计量一次，提前取消不计入',async t=>{
    let closed=0;
    const {b}=await local(t,({finish},res)=>{
        res.once('close',()=>closed++);
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n'+
            (finish?'data: [DONE]\n\n':''));
        // Deliberately keep the upstream HTTP connection open after the SSE marker.
    });
    for (const finish of [false,true]) {
        const res=await fetch(b.snapshot().endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({stream:true,finish})});
        const reader=res.body.getReader();
        let text='';
        while (!text.includes(finish?'[DONE]':'ok')) text+=Buffer.from((await reader.read()).value).toString();
        await reader.cancel();
        await wait(()=>closed===(finish?2:1));
        const values=(await b.usageReport(false)).periods[2].local;
        assert.deepEqual([values.calls,values.input,values.output],finish?[1,7,2]:[0,0,0]);
    }
});

for (const shared of [false,true]) test((shared?'共享':'本机')+'完整 SSE 结束事件释放等待队列，不等上游关闭 HTTP',async t=>{
    let ended=false,release;
    const {b,chat}=await local(t,({stream},res)=>{
        if (!stream) return res.end('{"choices":[{"message":{"content":"next"}}]}');
        res.on('close',()=>ended=true);
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"finish_reason":"stop"}]}\r\n\r\n');
        release=()=>{
            res.write('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\r\n\r\ndata: [DO');
            setImmediate(()=>res.write('NE]\r\n\r\n'));
        };
        // The engine has finished but deliberately never sends HTTP EOF.
    });
    if (shared) await b.invoke('share',true);
    const signal=AbortSignal.timeout(2000);
    const first=await (shared ? chat({stream:true},{signal}):fetch(b.s.endpoint+'/v1/chat/completions',{
        method:'POST',headers:{'Content-Type':'application/json'},signal,
        body:JSON.stringify({model:'local-a',messages:[{role:'user',content:'hi'}],stream:true})}));
    assert.equal(first.status,200);
    const behind=shared ? chat({},{signal}):null;
    release();
    const text=await first.text();
    assert.match(text,/finish_reason/);
    assert.match(text,/data: \[DONE\]\r\n\r\n$/);
    assert(!text.includes('usage'));
    await wait(()=>ended);
    const next=await (behind || localPost(b.s.endpoint,'local-b'));
    assert.equal((await next.json()).choices[0].message.content,'next');
    const counts=b.usage.rows.find(r=>r.source===(shared?'lan':'chat')).values;
    assert.deepEqual([counts.reported,counts.input,counts.output],[1,7,2]);
});

test('首次成功共享后独立保存端口，重启复用，已固定的端口被占用时不漂移',async t=>{
    const {b,make,attempts,conflict,dir}=await local(t);
    conflict();
    const first=await b.invoke('share',true);
    assert.match(first.shareURL,/:11436\/v1$/);
    await b.invoke('quit');
    const next=make();
    await next.invoke('initialize');
    assert.equal((await next.invoke('start')).shareURL,first.shareURL);
    assert.deepEqual(attempts,[11434,11436,11436]);
    await next.invoke('quit');
    const file=path.join(dir,'local-models.json');
    const prefs=JSON.parse(fs.readFileSync(file,'utf8'));
    prefs.sharePort=11434;
    fs.writeFileSync(file,JSON.stringify(prefs));
    const blocked=make();
    await blocked.invoke('initialize');
    const run=await blocked.invoke('start');
    assert.equal(run.phase,'ready');
    assert.equal(run.sharing,false);
    assert.match(run.shareError,/11434/);
    assert.deepEqual(attempts,[11434,11436,11436,11434,11434]);
});

test('One 以 UTF-8 字节限制单帧，长中文 Responses 终帧正确计量，超限脱敏且释放队列',async t=>{
    const {events}=require('./reply-events.json');
    const {b}=await local(t,(_,res,index)=>{
        const {responses,bytes}=events[index-1];
        const prefix=responses ? 'event: response.completed\r\ndata: {"response":{':'data: {';
        const suffix=responses ? '}}\r\n\r\n':',"choices":[{"finish_reason":"stop"}]}\r\n\r\n';
        const start=prefix+'"error":false,"model":"private-path","usage":{"input_tokens":100,"output_tokens":50000},"text":"';
        const count=bytes-start.length-suffix.length-1;
        const body=Buffer.from(start+'文'.repeat(Math.floor(count/3))+'a'.repeat(count%3)+'"'+suffix);
        assert.equal(body.length,bytes);
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write(body.subarray(0,start.length+1));
        res.write(body.subarray(start.length+1,-1));
        res.write(body.subarray(-1));
        res.write('data: [DONE]\n\n'); // No HTTP EOF. The protocol must release the slot.
    });
    let calls=0;
    for (const {responses,success} of events) {
        const route=responses ? '/v1/responses':'/v1/chat/completions';
        const fields=responses ? {input:'hello'}:{messages:[{role:'user',content:'hello'}]};
        const result=await fetch(b.s.endpoint+route,{method:'POST',headers:{'Content-Type':'application/json'},
            signal:AbortSignal.timeout(4000),body:JSON.stringify({model:'Glimmer One',stream:true,...fields})});
        const answer=await result.text();
        assert(!answer.includes('private-path'));
        if (success) {
            assert(answer.includes('Glimmer One') && answer.includes('文文文') && !answer.includes('\uFFFD'));
            calls++;
        } else assert(answer.includes('本机模型服务不可用'));
        const total=(await b.usageReport(false)).periods[2].local;
        assert.deepEqual([total.calls,total.input,total.output],[calls,100*calls,50000*calls]);
    }
});

test('SSE 进度修订和乱序计时只记一次，保留总量与同一批分项',async t=>{
    const {usageStreams}=require('./reply-events.json');
    const {b}=await local(t,(_,res,index)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        for (const frame of usageStreams[index-1].frames) res.write('data: '+JSON.stringify(frame)+'\n\n');
        res.end('data: [DONE]\n\n');
    });
    const sum={};
    for (const {responses,expected} of usageStreams) {
        const route=responses ? '/v1/responses':'/v1/chat/completions';
        const fields=responses ? {input:'hello'}:{messages:[{role:'user',content:'hello'}]};
        const res=await fetch(b.s.endpoint+route,{method:'POST',headers:{'Content-Type':'application/json'},
            signal:AbortSignal.timeout(4000),body:JSON.stringify({model:'Glimmer One',stream:true,...fields})});
        assert.equal(res.status,200);
        await res.text();
        for (const [key,value] of Object.entries(expected)) sum[key]=(sum[key] ?? 0)+value;
        assert.deepEqual((await b.usageReport(false)).periods[2].local,sum);
    }
});

test('Responses API 普通和流式按实际终态计量，保留截断时返回的用量',async t=>{
    const {b}=await local(t,({stream,input},res)=>{
        const response={status:input.status,error:null,usage:input.metrics ?
            {input_tokens:6,output_tokens:2,input_tokens_details:{cached_tokens:1}}:null};
        if (!stream) return res.end(JSON.stringify(response));
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.end('data: '+JSON.stringify({type:'response.'+input.status,response})+'\n\ndata: [DONE]\n\n');
    });
    let calls=0,reported=0;
    for (const stream of [true,false]) for (const status of ['completed','incomplete','failed','cancelled','queued','in_progress']) {
        for (const metrics of [true,false]) {
            const res=await fetch(b.snapshot().endpoint+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({stream,input:{status,metrics}})});
            const rejected=!stream && ['failed','cancelled'].includes(status);
            assert.equal(res.status,rejected ? 502:200);
            assert.match(await res.text(),rejected ? /"error"/:new RegExp(status));
            if (status==='completed' || (status==='incomplete' && metrics)) {
                calls++;
                if (metrics) reported++;
            }
            const total=(await b.usageReport(false)).periods[2].local;
            assert.deepEqual([total.calls,total.reported,total.input,total.output,total.cache],[calls,reported,5*reported,2*reported,reported]);
        }
    }
});

test('聊天流结束时只有角色或空白不计量，保留先前有效内容和末帧用量',async t=>{
    const {chatDeltas}=require('./reply-events.json');
    const {b,chat}=await local(t,({messages},res)=>{
        const {delta,usage}=chatDeltas[Number(messages[0].content)];
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        for (const event of [{choices:[{delta}]},{choices:[{delta:{},finish_reason:'stop'}]},{choices:[],usage}])
            res.write('data: '+JSON.stringify(event)+'\n\n');
        res.end('data: [DONE]\n\n');
    });
    await b.invoke('share',true);
    let calls=0;
    const routes=[body=>chat(body),body=>localPost(b.s.endpoint,'local-a',body),
        body=>localPost(b.s.endpoint,'Glimmer One',body),
        body=>chat({...body,model:'Glimmer One'},{token:b.shareKey(true)})];
    for (const send of routes) {
        for (const [index,{count}] of chatDeltas.entries()) {
            const response=await send({stream:true,messages:[{role:'user',content:String(index)}]});
            assert.equal(response.status,200);
            assert.match(await response.text(),/\[DONE\]/);
            calls+=Number(count);
            assert.equal((await b.usageReport(false)).periods[2].total.calls,calls,'delta '+index);
        }
    }
});

test('SSE 支持混合换行，受保护的流在空数据错误事件或非对象帧中止且不计量',{timeout:6000},async t=>{
    const {streams}=require('./reply-events.json');
    let input;
    const {b,chat}=await local(t,(_,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        const bytes=Buffer.from(input);
        for (let i=0;i<bytes.length;i++) res.write(bytes.subarray(i,i+1));
        // A terminal event must release the request without waiting for HTTP EOF.
    });
    await b.invoke('share',true);
    const calls=[()=>chat({stream:true}),()=>localPost(b.s.endpoint,'local-a',{stream:true,stream_options:{include_usage:true}}),
        ()=>localPost(b.s.endpoint,'Glimmer One',{stream:true}),
        ()=>chat({stream:true,model:'Glimmer One'},{token:b.shareKey(true)})];
    let expected=0;
    for (const [index,call] of calls.entries()) {
        for (const {separator:eol,event,success:valid,localTokens} of streams) {
            const success=valid || (index===1 && localTokens!=null);
            const prefix='data: {"choices":[{"delta":{"content":"正文"}}],"usage":{"completion_tokens":8}}'+eol+eol;
            input=prefix+event+'data: [DONE]'+eol+eol;
            const text=await (await call()).text();
            assert.match(text,/正文/);
            assert.equal(text.includes('[DONE]'),success);
            if (index===1) assert.equal(text,success?input:prefix+event);
            else {
                assert.equal(text.includes('本机模型服务不可用'),!success);
                assert.doesNotMatch(text,/private-path/);
            }
            if (success) expected++;
            assert.equal((await b.usageReport(false)).periods[2].total.calls,expected);
        }
    }
});

test('SSE 事件名标记的失败不能当成完成 请求中断也不计量',async t=>{
    const {b,chat}=await local(t,(_,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"part"}}],"usage":{"completion_tokens":8}}\n\n');
        res.end('event: error\r\ndata: {"message":"private-path"}\r\n\r\ndata: [DONE]\n\n');
    });
    await b.invoke('share',true);
    const calls=[()=>chat({stream:true}),()=>localPost(b.s.endpoint,'local-a',{stream:true}),
        ()=>localPost(b.s.endpoint,'Glimmer One',{stream:true})];
    for (const [index,call] of calls.entries()) {
        const text=await (await call()).text();
        assert.match(text,/part/);
        assert.match(text,/event: error/);
        if (index!==1) assert.doesNotMatch(text,/private-path/);
    }
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
});

test('引擎在流式响应中断开时释放共享队列 不补发第二个 HTTP 响应或计量',{timeout:6000},async t=>{
    let upstream;
    const {b,chat}=await local(t,(_,res)=>{
        upstream=res;
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"part"}}],"usage":{"completion_tokens":8}}\n\n');
    });
    await b.invoke('share',true);
    const reply=await chat({stream:true});
    assert.equal(reply.status,200);
    const reader=reply.body.getReader();
    assert.match(Buffer.from((await reader.read()).value).toString(),/part/);
    upstream.destroy();
    await assert.rejects(reader.read());
    await wait(()=>!b.lan.busy && !b.s.shareDevices);
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
});

test('引擎中途断开 JSON 回复时本机与共享均返回 502 释放队列且不计量',{timeout:6000},async t=>{
    const {b,chat}=await local(t,(_,res,n)=>{
        const body='{"choices":[{"message":{"content":"private-partial"}}],"usage":{"completion_tokens":8}}';
        if (n>3) return res.end('{"choices":[{"message":{"content":"ok"}}]}');
        res.writeHead(200,{'Content-Type':'application/json','Content-Length':body.length+20,'Connection':'close'});
        res.end(body);
    });
    await b.invoke('share',true);
    for (const send of [()=>chat(),()=>localPost(b.s.endpoint,'local-a'),()=>localPost(b.s.endpoint,'Glimmer One')]) {
        const reply=await send();
        assert.equal(reply.status,502);
        const error=await reply.json();
        assert(error.error && !JSON.stringify(error).includes('private-partial'));
    }
    await wait(()=>!b.local.pending() && !b.oneJobs.running.size);
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
    assert.equal((await localPost(b.s.endpoint,'Glimmer One')).status,200);
    assert.equal((await b.usageReport(false)).periods[2].total.calls,1);
});

test('上游仅返回错误对象时也释放队列，失败和残留用量不计量，共享不传引擎路径',async t=>{
    const {b,chat}=await local(t,({stream,prompt},res)=>{
        const failure='{"error":{"message":"private-path"},"choices":[],"usage":{"completion_tokens":8}}';
        if (!stream) return res.end(failure);
        res.writeHead(200,{'Content-Type':prompt || 'text/event-stream'});
        res.write(prompt ? failure+'\n':'data: '+failure+'\n\n');
        // No [DONE] or EOF. The next request should still be able to enter.
    });
    await b.invoke('share',true);
    for (const stream of [false,true]) {
        const response=await chat({stream},{signal:AbortSignal.timeout(2000)});
        const text=await response.text();
        assert.match(text,/"error"/);
        assert.doesNotMatch(text,/private-path/);
    }
    for (const prompt of [undefined,'application/x-ndjson','application/json']) {
        const request=prompt ? {prompt}:{messages:[{role:'user',content:'hello'}]};
        const reply=await fetch(b.s.endpoint+(prompt?'/api/generate':'/v1/chat/completions'),{
            method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(2000),
            body:JSON.stringify({model:'local-a',stream:true,...request})});
        assert.match(await reply.text(),/"error"/);
    }
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
});

test('只用 SSE 事件名声明 Responses 完成也释放队列并准确计量',async t=>{
    const {b}=await local(t,({input},res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('event: response.'+input+'\r\ndata: {"response":{"usage":{"input_tokens":7,"output_tokens":2}}}\r\n\r\n');
    });
    for (const input of ['completed','incomplete','failed','cancelled']) {
        const reply=await fetch(b.s.endpoint+'/v1/responses',{
            method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(2000),
            body:JSON.stringify({model:'local-a',stream:true,input})});
        assert.match(await reply.text(),new RegExp('event: response\\.'+input));
    }
    const {calls,input,output}=(await b.usageReport(false)).periods[2].local;
    assert.deepEqual([calls,input,output],[2,14,4]);
});

test('只有结束标记的流不计入本机或网络调用',async t=>{
    const {b,chat}=await local(t,(_,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.end(': keepalive\n\ndata: [DONE]\n\n');
    });
    await b.invoke('share',true);
    for (const reply of [await chat({stream:true}),await localPost(b.s.endpoint,'local-a',{stream:true})]) {
        assert.equal(reply.status,200);
        assert.match(await reply.text(),/\[DONE\]/);
    }
    const {local:here,lan}=(await b.usageReport(false)).periods[2];
    assert.deepEqual([here.calls,lan.calls],[0,0]);
});

for (const mime of ['text/event-stream','application/x-ndjson','application/json']) {
    test('终态后上游保持连接仍能切换模型且只计一次 '+mime,async t=>{
        const responses=mime==='text/event-stream';
        const last=responses ? 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":2}}}\n\n'
            :'{"done":true,"prompt_eval_count":7,"eval_count":2,"response":"ok"}\n';
        const {b}=await local(t,({stream},res)=>{
            if (!stream) return res.end('{"choices":[{"message":{"content":"next"}}]}');
            res.writeHead(200,{'Content-Type':mime});
            res.write(last);
        });
        const fields=responses ? {input:'hello'}:{prompt:'hello'};
        const reply=await fetch(b.s.endpoint+(responses?'/v1/responses':'/api/generate'),{
            method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(3000),
            body:JSON.stringify({model:'local-a',stream:true,...fields})
        });
        assert.equal(reply.status,200);
        assert.equal(await reply.text(),last);
        const {calls,input,output}=(await b.usageReport(false)).periods[2].local;
        assert.deepEqual([calls,input,output],[1,7,2]);
        const next=await localPost(b.s.endpoint,'local-b');
        assert.equal(next.status,200);
        assert.match(await next.text(),/next/);
    });
}

function localPost(base,model,fields={},route='/v1/chat/completions',headers={}) {
    return fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...headers},
        body:JSON.stringify({model,messages:[{role:'user',content:'hello'}],...fields})});
}

test('One 冷启动读取真实用量样本，已有模型不按速度重载，超出当前上下文时切换',async t=>{
    t.mock.method(os,'freemem',()=>Math.floor(os.totalmem()/2));
    const {b,calls}=await local(t,null,false);
    const [a,other]=b.s.models,model='Glimmer One';
    const base=b.s.endpoint;
    for (let i=0;i<3;i++) for (const [item,rate] of [[a,12],[other,40]]) {
        b.usage.record(item,item===a?'chat':'lan',{calls:1,reported:1,input:1,cache:0,output:rate,timedTokens:rate,seconds:1});
    }
    assert.deepEqual([b.usage.speed(a),b.usage.speed(other)],[12,40]);
    assert.equal((await localPost(base,model)).status,200);
    assert.equal((await localPost(base,model,{text_model:a.name})).status,200);
    assert.equal((await localPost(base,model)).status,200);
    b.s.actualContext=4096;
    assert.equal((await localPost(base,model,{max_tokens:6000})).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),[other.name,a.name,a.name,other.name]);
});

test('One 使用系统内存压力与已知权重大小，处于会话中时不切换',async t=>{
    const {b,calls}=await local(t,null,true,undefined,undefined,500);
    const [a,other]=b.s.models,model='Glimmer One';
    t.mock.method(os,'freemem',()=>1024);
    const messages=[{role:'assistant',content:'ok'},{role:'user',content:'continue'}];
    assert.equal((await localPost(b.s.endpoint,model,{messages})).status,200);
    assert.equal((await localPost(b.s.endpoint,model)).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),[a.name,other.name]);
});

test('排队期间同 ID 的权重、来源或计量归属变更时不允许替代原模型',async t=>{
    const {b,calls}=await local(t);
    const [active,queued]=b.s.models;
    const {signal}=new AbortController();
    for (const change of [null,{servicePort:1},{size:1},{digest:'a'.repeat(64)},{usageID:'changed'}]) {
        b.s.models=change?[active,{...queued,...change}]:[active];
        await assert.rejects(b.activateRequest(queued,signal,true,false),{statusCode:503});
        assert.equal(b.s.selected,active);
    }
    assert.equal(calls.length,0);
});

for (const shared of [false,true]) test((shared?'共享':'本机')+' One 排队切换时完整刷新，保留目标和用量归属',{timeout:8000},async t=>{
    const hold=Promise.withResolvers(),model='Glimmer One';
    const {b,chat,calls}=await local(t,async(_,res,n)=>{
        if (n===1) await hold.promise;
        res.end(JSON.stringify({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:3,completion_tokens:2}}));
    });
    await b.invoke('unifiedAccess',true);
    if (shared) await b.invoke('oneShare',true);
    const first=localPost(b.s.endpoint,model,{text_model:'local-a'});
    await wait(()=>calls.length===1);
    const target=b.s.models.find(m=>m.name==='local-b');
    // The first scan after restoring a cached row can also fill in an unknown size.
    if (shared) target.size=0;
    const second=shared ? chat({model,text_model:target.name},{token:b.shareKey(true)}):
        localPost(b.s.endpoint,model,{text_model:target.name});
    try {
        await wait(()=>b.oneJobs.waiting.length===1);
        assert.equal(await b.scan(),true);
        assert.equal(b.s.selected.name,'local-a');
        assert.equal(calls.length,1);
    } finally {hold.resolve();}
    for (const response of await Promise.all([first,second])) assert.equal(response.status,200,await response.text());
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-b']);
    assert.equal(b.s.selected.id,target.id);
    const {local:here,lan}=b.usage.snapshot(target).periods[2];
    assert.deepEqual([here.calls,lan.calls],shared?[0,1]:[1,0]);
});

for (const shared of [false,true]) test((shared?'共享':'本机')+'流式对话只回收写入停滞的连接，保留等待首字的请求',{timeout:6000},async t=>{
    let engine,downstream;
    const {b,chat}=await local(t,(_,res)=>{
        engine=res;
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    if (shared) await b.invoke('share',true);
    const flush=http.ServerResponse.prototype.flushHeaders;
    t.mock.method(http.ServerResponse.prototype,'flushHeaders',function(){
        if (this.req.headers['x-test-stall']) downstream=this;
        return flush.call(this);
    });
    const headers={'X-Test-Stall':'yes'};
    const reply=await (shared ? chat({stream:true},{headers}):localPost(b.s.endpoint,'local-a',{stream:true},undefined,headers));
    const reader=reply.body.getReader();
    assert.equal(downstream.socket.timeout,240000);
    downstream.emit('timeout');
    assert(!downstream.destroyed);
    engine.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    assert.match(Buffer.from((await reader.read()).value).toString(),/hello/);
    // Simulate a blocked write without filling the platform-specific TCP send buffer.
    Object.defineProperty(downstream,'writableNeedDrain',{value:true});
    downstream.emit('timeout');
    await assert.rejects(reader.read());
    await wait(()=>engine.destroyed && !b.s.apiGenerating && !b.local.pending() && !b.lan?.busy);
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
});

for (const shared of [false,true]) test((shared?'共享':'本机')+'回复已发送但连接延迟关闭时可切换模型，计量仅一次',async t=>{
    const {b,chat,base}=await local(t);
    if (shared) await b.invoke('share',true);
    const endpoint=b.s.endpoint,original=b.s.selected;
    const port=Number(new URL(shared ? base():endpoint).port);
    const emit=http.ServerResponse.prototype.emit;
    let close;
    t.mock.method(http.ServerResponse.prototype,'emit',function(event,...args) {
        if (!close && event==='close' && this.writableFinished && this.req.socket.localPort===port) {
            close=()=>emit.call(this,event,...args);
            return true;
        }
        return emit.call(this,event,...args);
    });
    try {
        const reply=await (shared ? chat():localPost(endpoint,'local-a'));
        assert.equal((await reply.json()).choices[0].message.content,'ok');
        await wait(()=>!!close);
        assert.equal((await localPost(endpoint,'local-b')).status,200);
        assert.equal(b.s.selected.name,'local-b');
    } finally {close?.();}
    const counts=b.usage.snapshot(original).periods[0];
    assert.equal(counts[shared?'lan':'local'].calls,1);
    assert.equal(counts.total.calls,1);
});

for (const target of ['local-a','local-b']) test('手动启动期间 One 等待就绪后只向目标模型发送一次 '+target,async t=>{
    const gate=Promise.withResolvers(),owned={events:[],wait:gate.promise};
    const {b,calls}=await local(t,null,false,owned);
    const {endpoint}=b.s;
    const start=b.invoke('start');
    let response;
    try {
        await wait(()=>b.s.phase==='loading' && owned.events.length===1);
        response=localPost(endpoint,'Glimmer One',{text_model:target});
        await wait(()=>b.activating?.wanted());
        assert.equal(calls.length,0);
    } finally {gate.resolve();}
    await start;
    assert.equal((await response).status,200);
    assert.equal(b.s.selected.name,target);
    assert.equal(b.s.endpoint,endpoint);
    assert(b.s.unifiedAccess);
    assert.deepEqual(calls.map(c=>c.payload.model),[target]);
    assert.deepEqual(owned.events,target==='local-a' ? ['load']:['load','unload','load']);
});

for (const revoke of [false,true]) test('等待手动加载时局域网 One '+(revoke?'关闭共享后取消切换':'在同一地址切换并计量一次'),async t=>{
    const gate=Promise.withResolvers(),owned={events:[],wait:gate.promise};
    const {b,calls,chat}=await local(t,null,false,owned);
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const share=b.lan,endpoint=b.s.endpoint;
    const start=b.invoke('start');
    let response;
    try {
        await wait(()=>b.s.phase==='loading' && owned.events.length===1);
        response=chat({model:'Glimmer One',text_model:'local-b'},{token:b.shareKey(true)});
        await wait(()=>b.activating?.wanted());
        if (revoke) {
            const cancelled=assert.rejects(response);
            await b.invoke('oneShare',false);
            await cancelled;
            await wait(()=>!b.activating.wanted());
        }
    } finally {gate.resolve();}
    await start;
    if (!revoke) {
        assert.equal((await response).status,200);
        assert.equal(b.lan,share);
        assert.equal((await b.usageReport(false)).periods[2].lan.calls,1);
    }
    await wait(()=>!b.activating);
    assert.equal(b.s.selected.name,revoke?'local-a':'local-b');
    assert.deepEqual(calls.map(c=>c.payload.model),revoke?[]:['local-b']);
    assert.equal(b.s.endpoint,endpoint);
    assert.equal(b.s.unifiedAccess,true);
    assert.equal(b.s.oneShareEnabled,!revoke);
});

for (const stop of [false,true]) test('等待手动加载时'+(stop?'停止模型':'客户端断开')+'不会延迟启动另一个模型',async t=>{
    const gate=Promise.withResolvers(),owned={events:[],wait:gate.promise};
    const {b,calls}=await local(t,null,false,owned);
    const {endpoint}=b.s;
    const start=b.invoke('start');
    let stopping;
    try {
        await wait(()=>b.s.phase==='loading' && owned.events.length===1);
        const controller=new AbortController();
        const cancelled=assert.rejects(fetch(endpoint+'/v1/chat/completions',{method:'POST',signal:controller.signal,
            headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'Glimmer One',text_model:'local-b',
                messages:[{role:'user',content:'hi'}]})}));
        await wait(()=>b.activating?.wanted());
        if (stop) stopping=b.invoke('stop');
        else controller.abort();
        await cancelled;
        await wait(()=>!b.local.pending());
    } finally {gate.resolve();}
    await Promise.all([start,stopping]);
    await wait(()=>!b.activating);
    assert.equal(b.s.phase,stop?'off':'ready');
    assert.equal(b.s.selected.name,'local-a');
    assert.equal(b.s.unifiedAccess,false);
    assert.equal(calls.length,0);
    assert.deepEqual(owned.events,stop ? ['load','unload']:['load']);
    assert.equal((await localPost(endpoint,'local-a')).status,200);
});

test('冷启动只接受有效的生成请求 同一 ID 共用一次加载 切换保留首个请求与启动偏好',async t=>{
    const gate=Promise.withResolvers(),owned={events:[],wait:gate.promise};
    t.after(()=>gate.resolve());
    const {b,calls,make}=await local(t,null,false,owned);
    await b.invoke('autoConnect',true);
    const {endpoint,selected}=b.s;
    const post=(id,fields,route,headers)=>localPost(endpoint,id,fields,route,headers);
    const read=async path=>(await fetch(endpoint+path)).json();
    assert.deepEqual((await read('/v1/models')).data.map(m=>m.id),['local-a','local-b','Glimmer One']);
    assert.equal((await read('/health')).status,'ok');
    assert.deepEqual((await read('/api/tags')).models.map(m=>m.name),['local-a','local-b','Glimmer One']);
    assert.deepEqual((await read('/api/ps')).models,[]);
    assert.equal((await post('local-b',{},'/api/show')).status,503);
    assert.equal((await post('local-b',{},undefined,{Origin:'https://example.invalid'})).status,403);
    assert.equal((await post('unknown')).status,404);
    assert.equal((await post(undefined)).status,400);
    assert.equal((await post('local-b',{messages:[]})).status,400);
    assert.equal((await post('local-b',{messages:[{}]})).status,400);
    assert.equal((await post('local-b',{prompt:'bad'},'/v1/images/generations')).status,404);
    assert.equal((await post('local-b',{prompt:''},'/api/generate')).status,400);
    assert.equal(b.s.phase,'off');
    assert.deepEqual(owned.events,[]);
    assert.deepEqual(calls,[]);
    const first=post('local-b:latest'),another=post('local-b',{},'/api/chat');
    await wait(()=>owned.events.length===1 && b.s.phase==='loading');
    assert.equal((await post('local-a')).status,409);
    gate.resolve();
    for (const response of await Promise.all([first,another])) {
        assert.equal(response.status,200);
        assert.equal((await response.json()).choices[0].message.content,'ok');
    }
    assert.equal((await b.usageReport(false)).periods[2].local.calls,2);
    assert.deepEqual(owned.events,['load']);
    assert.equal(b.s.selected.name,'local-b');
    assert.equal(b.lastId,selected.id);
    assert.equal(b.s.endpoint,endpoint);
    assert.equal((await post('local-a',{input:'hi'},'/v1/responses')).status,200);
    assert.deepEqual(owned.events,['load','unload','load']);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,1);
    assert.equal((await post('local-b',{prompt:'hi'},'/api/generate')).status,200);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,3);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-b','local-b','local-a','local-b']);
    assert.equal(JSON.parse(fs.readFileSync(b.path,'utf8')).lastId,selected.id);
    await b.invoke('stop');
    assert.equal((await read('/v1/models')).data[0].id,'local-b');
    assert.equal(b.s.phase,'off');
    await b.invoke('quit');
    await assert.rejects(fetch(endpoint+'/health'));
    const reopened=make();
    assert.equal((await reopened.invoke('initialize')).selected.id,selected.id);
    await wait(()=>reopened.s.phase==='ready');
    assert.equal(reopened.s.endpoint,endpoint);
});

test('One 按需开启 具体 ID 临时退出 连续切换和休眠不恢复 最终停止恢复 手动改动优先',async t=>{
    const gate=Promise.withResolvers(),owned={events:[],wait:gate.promise};
    t.after(()=>gate.resolve());
    const {b,make}=await local(t,null,false,owned);
    const base=b.s.endpoint,one='Glimmer One';
    const post=(name,options)=>localPost(base,name,options);
    const prefs=()=>JSON.parse(fs.readFileSync(b.path,'utf8'));
    assert.equal((await post(one,{messages:[]})).status,400);
    assert(!b.s.unifiedAccess && b.s.phase==='off');
    const first=post(one);
    await wait(()=>owned.events.length===1);
    assert.equal((await post('local-a')).status,409);
    gate.resolve();
    assert.equal((await first).status,200);
    assert(b.s.unifiedAccess && prefs().glimmerOneEnabled && !b.lan);
    const port=b.s.unifiedPort;
    await b.invoke('stop');
    assert(b.s.unifiedAccess);
    assert.equal((await post('local-b')).status,200);
    assert(!b.s.unifiedAccess && b.s.selected.name==='local-b');
    assert(prefs().glimmerOneEnabled && prefs().unifiedPort===port);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    assert(b.s.sleeping && !b.s.unifiedAccess);
    assert.equal((await post('local-b')).status,200);
    assert(!b.s.unifiedAccess && !b.s.sleeping);
    assert.equal((await post('local-a')).status,200);
    assert(!b.s.unifiedAccess && b.s.selected.name==='local-a');
    const stopped=await b.invoke('stop');
    assert(stopped.unifiedAccess && stopped.unifiedPort===port && stopped.endpoint===base);
    assert(!stopped.oneSharing && !stopped.shareEnabled);
    assert.equal((await post('local-a')).status,200);
    await b.invoke('unifiedAccess',true);
    await b.invoke('unifiedAccess',false);
    assert(!(await b.invoke('stop')).unifiedAccess);
    assert.equal((await post('local-b')).status,200);
    assert(!(await b.invoke('stop')).unifiedAccess);
    assert.equal((await post(one)).status,200);
    assert.equal((await post('local-b')).status,200);
    assert(!b.s.unifiedAccess);
    await b.invoke('quit');
    const next=make();
    assert((await next.invoke('initialize')).unifiedAccess);
    assert.equal(next.s.endpoint,base);
});

test('临时退出 One 不复活已关闭的共享或把无授权的其他模型暴露给旧密钥',async t=>{
    const {b,make,send}=await local(t);
    const base=b.s.endpoint,first=b.s.selected.id;
    const prefs=()=>JSON.parse(fs.readFileSync(b.path,'utf8'));
    await b.invoke('share',true);
    const original={url:b.s.shareURL,token:b.shareKey()};
    await b.invoke('unifiedAccess',true);
    const one={url:b.s.oneShareURL,token:b.shareKey(true)};
    await b.invoke('oneShare',false);
    assert(b.s.shareEnabled && !b.s.oneShareEnabled);
    assert.equal((await localPost(base,'local-a')).status,200);
    assert(!b.s.unifiedAccess && !b.s.shareEnabled && !b.lan);
    assert(prefs().glimmerOneEnabled && !prefs().oneShareEnabled);
    assert.deepEqual(prefs().sharedModels,[first]);
    await b.invoke('stop');
    assert(b.s.unifiedAccess && !b.s.oneShareEnabled && !b.lan);
    await b.invoke('oneShare',true);
    assert.equal((await localPost(base,'local-b')).status,200);
    assert(!b.s.unifiedAccess && !b.s.shareEnabled && !b.lan);
    assert.deepEqual(prefs().sharedModels,[first]);
    await assert.rejects(send('/v1/models',one));
    await assert.rejects(send('/v1/models',original));
    assert.equal((await localPost(base,'local-a')).status,200);
    assert(!b.s.shareEnabled && !b.lan);
    await b.invoke('quit');
    const next=make();
    const state=await next.invoke('initialize');
    assert(state.unifiedAccess && state.oneShareEnabled && state.oneSharing);
    assert.equal(next.shareKey(true),one.token);
});

test('同一模型临时退出 One 也需独立共享授权，自动恢复沿用 One 的密钥，手动关闭优先',async t=>{
    const {b,send}=await local(t);
    const base=b.s.endpoint;
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const one={url:b.s.oneShareURL,token:b.shareKey(true)};
    assert.equal((await localPost(base,'local-a')).status,200);
    assert(!b.s.unifiedAccess && !b.s.shareEnabled && !b.lan);
    await assert.rejects(send('/v1/models',one));
    assert.equal((await localPost(base,'Glimmer One')).status,200);
    assert(b.s.oneSharing && b.shareKey(true)===one.token);
    assert.equal((await send('/v1/models',one)).status,200);
    assert.equal((await localPost(base,'local-b')).status,200);
    assert(!b.s.shareEnabled && !b.lan);
    await b.invoke('stop');
    assert(b.s.unifiedAccess && b.s.oneSharing && b.shareKey(true)===one.token);
    assert.equal((await localPost(base,'local-b')).status,200);
    assert(!b.s.shareEnabled && !b.lan);
    await b.invoke('share',true);
    assert(b.s.sharing && b.shareKey()!==one.token);
    const ordinary=b.shareKey();
    await b.invoke('stop');
    assert(b.s.oneSharing && b.shareKey(true)===one.token);
    assert.equal((await localPost(base,'local-b')).status,200);
    assert(b.s.sharing && b.shareKey()===ordinary);
    await b.invoke('share',false);
    await b.invoke('stop');
    assert(b.s.unifiedAccess && !b.s.oneShareEnabled && !b.lan);
    assert(!JSON.parse(fs.readFileSync(b.path,'utf8')).oneShareEnabled);
});

test('启动失败或引擎退出后恢复 One 预检失败保留已有模式',async t=>{
    const {b}=await local(t,null,false);
    const base=b.s.endpoint;
    const resolve=b.resolveEngine.bind(b);
    const probe=t.mock.method(b,'resolveEngine',async()=>{throw Error('unavailable');});
    assert.equal((await localPost(base,'Glimmer One')).status,502);
    assert(!b.s.unifiedAccess);
    await b.invoke('unifiedAccess',true);
    assert.equal((await localPost(base,'local-b')).status,502);
    assert(b.s.unifiedAccess && b.s.selected.name==='local-a');
    probe.mock.mockImplementation(resolve);
    const load=t.mock.method(b,'load',async()=>{throw Error('failed');});
    assert.equal((await localPost(base,'local-b')).status,503);
    assert(b.s.unifiedAccess && b.s.phase==='off' && b.s.endpoint===base);
    load.mock.restore();
    assert.equal((await localPost(base,'local-a')).status,200);
    assert(!b.s.unifiedAccess);
    await b.stop(null,true);
    assert(b.s.unifiedAccess && b.s.phase==='off' && b.s.endpoint===base);
});

for (const remote of [false,true]) test((remote?'共享':'本机')+' One 启动失败只向兼容备选转发和计量一次',async t=>{
    const {b,chat,calls}=await local(t,(body,res)=>res.end(JSON.stringify({
        model:body.model,choices:[{message:{content:'ok'}}],usage:{prompt_tokens:3,completion_tokens:2}})),false);
    const model='Glimmer One',[first,second]=b.s.models,attempts=[];
    if (remote) {
        await b.invoke('unifiedAccess',true);
        await b.invoke('oneShare',true);
    }
    const token=b.shareKey(true),share=b.lan;
    const send=fields=>remote ? chat({model,...fields},{token}):localPost(b.s.endpoint,model,fields);
    // Cover failure during preflight (before changing mode) and after the load begins.
    const method=remote?'load':'resolveEngine',original=b[method].bind(b);
    t.mock.method(b,method,async (arg,...rest)=>{
        const item=remote?arg.item:arg;
        attempts.push(item.name);
        if (item===first) throw Error('engine missing');
        return original(arg,...rest);
    });
    assert.equal((await send({text_model:first.name})).status,remote?503:502);
    assert.deepEqual(attempts,[first.name]);
    assert.equal(calls.length,0);
    const response=await send({max_tokens:10});
    assert.equal(response.status,200);
    assert.equal((await response.json()).model,model);
    assert.deepEqual(attempts,[first.name,first.name,second.name]);
    assert.deepEqual(calls.map(c=>[c.payload.model,c.payload.max_tokens]),[[second.name,10]]);
    assert.equal(b.s.selected,second);
    assert(b.s.unifiedAccess);
    assert.equal(b.lan ?? null,share ?? null);
    assert.equal(b.usage.snapshot(first).periods[2].total.calls,0);
    assert.equal(b.usage.snapshot(second).periods[2][remote?'lan':'local'].calls,1);
    assert.equal(b.oneJobs.running.size+b.oneJobs.waiting.length,0);
});

test('One 同时唤醒失败后合并备选启动，原请求不重放',async t=>{
    const {b,calls}=await local(t,null,false,{events:[]});
    await b.invoke('unifiedAccess',true);
    await b.invoke('idleEnabled',true);
    await b.invoke('start');
    await b.sleep(b.track);
    const gate=Promise.withResolvers(),load=b.load.bind(b),loads=[];
    t.mock.method(b,'load',async (track,plan)=>{
        loads.push(track.item.name);
        if (track.item.name==='local-a') {await gate.promise;throw Error('failed to resume');}
        return load(track,plan);
    });
    const pair=Promise.all([1,2].map(()=>localPost(b.s.endpoint,'Glimmer One')));
    try {await wait(()=>b.track.wakeClients?.clients.size===2);} finally {gate.resolve();}
    assert.deepEqual((await pair).map(r=>r.status),[200,200]);
    assert.deepEqual(loads,['local-a','local-b']);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-b','local-b']);
    assert.equal(b.oneJobs.running.size+b.oneJobs.waiting.length,0);
});

for (const remote of [false,true]) test('One 启动失败前'+(remote?'撤销共享':'取消本机请求')+'不会继续加载备选',async t=>{
    const {b,calls,chat}=await local(t,null,false);
    await b.invoke('unifiedAccess',true);
    if (remote) await b.invoke('oneShare',true);
    const attempts=[],gate=Promise.withResolvers(),model='Glimmer One',abort=new AbortController();
    t.mock.method(b,'load',async track=>{
        attempts.push(track.item.name);
        await gate.promise;
        throw Error('failed');
    });
    const cancelled=assert.rejects(remote ? chat({model},{token:b.shareKey(true)}):
        fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
            signal:abort.signal,body:JSON.stringify({model,messages:[{role:'user',content:'test'}]})}));
    try {
        await wait(()=>attempts.length===1);
        if (remote) await b.invoke('oneShare',false);
        else abort.abort();
        await cancelled;
        await wait(()=>!b.activating.wanted());
    } finally {gate.resolve();}
    await wait(()=>!b.activating && !b.oneJobs.preparing);
    assert.deepEqual(attempts,['local-a']);
    assert.equal(calls.length+b.oneJobs.running.size+b.oneJobs.waiting.length,0);
});

test('One 启动失败最多回退一次，忙、权限、刷新失效与生成错误不触发回退',async t=>{
    const {b,calls}=await local(t,(_,res)=>res.writeHead(500).end(),false);
    await b.invoke('unifiedAccess',true);
    const [first,second]=b.s.models,attempts=[];
    b.s.models.push({...second,name:'third',id:'third'});
    const send=()=>localPost(b.s.endpoint,'Glimmer One');
    const {NoticeError}=require('../Windows/lan.cjs');
    let failure;
    const mocked=t.mock.method(b,'load',async track=>{attempts.push(track.item.name);throw failure;});
    for (failure of [new NoticeError('模型文件已变更'),Object.assign(Error(),{code:'EACCES'}),
        ...[401,403,409,429].map(statusCode=>Object.assign(Error(),{statusCode}))]) {
        assert.equal((await send()).status,503);
        assert.deepEqual(attempts.splice(0),[first.name]);
    }
    failure=Error('out of memory');
    assert.equal((await send()).status,503);
    assert.deepEqual(attempts,[first.name,second.name]);
    assert.equal(calls.length,0);
    mocked.mock.restore();
    assert.equal((await send()).status,500);
    assert.deepEqual(calls.map(c=>c.payload.model),[second.name]);
    assert.equal(b.usage.snapshot(second).periods[2].total.calls,0);
});

for (const video of [false,true]) test('One '+(video?'视频':'图片')+' 备选沿用请求参数并读取自身默认分辨率',async t=>{
    const b64_json=video?Buffer.from('000000106674797069736f6d00000001000000096d6f6f7600000000016d6461740000000000000011ff','hex').toString('base64'):png;
    const {b,calls,send}=await local(t,(_,res)=>res.end(JSON.stringify({data:[{b64_json}]})),false);
    const [first,second]=b.s.models;
    for (const [i,item] of b.s.models.entries()) {
        Object.assign(item,{backend:'Diffusers',imageMode:video?'video':'both',videoSizes:[i?'448x704':'704x448']});
        b.imageSettings.set(item.id,{size:i?'1024x1024':'768x768'});
    }
    b.apply(first,false);
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    t.mock.method(b,'resolveEngine',async()=>({}));
    t.mock.method(b,'prepareEngine',async track=>{
        if (track.item===first) throw Error('engine startup failed');
        track.borrowed=true;
        track.port=b.ports.ollama;
    });
    const route=video?'/v1/videos/generations':'/v1/images/generations',field=video?'seconds':'steps';
    const post=extra=>send(route,{token:b.shareKey(true),body:{model:'Glimmer One',prompt:'test',[field]:3,...extra}});
    assert.equal((await post({[video?'video_model':'image_model']:first.name})).status,503);
    assert.equal((await post()).status,200);
    assert.equal(calls.length,1);
    assert.equal(calls[0].payload.model,second.name);
    assert.equal(calls[0].payload.size,video?'448x704':'1024x1024');
    assert.equal(calls[0].payload[field],3);
    assert.equal(b.usage.snapshot(second).periods[2].lan.calls,1);
});

test('Ollama 按工具名配对的空结果不阻止下一轮问题唤醒 One',async t=>{
    const {b,calls}=await local(t,null,false);
    const post=tool_name=>localPost(b.s.endpoint,'Glimmer One',{stream:false,messages:[
        {role:'assistant',content:'',tool_calls:[{function:{name:'list',arguments:{}}}]},
        {role:'tool',tool_name,content:''},{role:'user',content:'继续'}
    ]},'/api/chat');
    assert.equal((await post('missing')).status,400);
    assert.equal(b.s.phase,'off');
    assert.equal((await post('list')).status,200);
    assert.equal(calls.length,1);
    assert.equal(calls[0].payload.messages[1].tool_name,'list');
});

test('Agent 的空工具结果可唤醒模型，缺失或不匹配的调用 ID 不唤醒',async t=>{
    const {b,calls}=await local(t,null,false);
    const assistant={role:'assistant',content:null,tool_calls:[{id:'call1',type:'function',function:{name:'run',arguments:'{}'}}]};
    const post=tool_call_id=>localPost(b.s.endpoint,'Glimmer One',{
        messages:[assistant,{role:'tool',content:'',tool_call_id}]});
    assert.equal((await post('missing')).status,400);
    assert.equal((await post(undefined)).status,400);
    assert.equal(b.s.phase,'off');
    assert.equal((await post('call1')).status,200);
    assert.equal(calls.length,1);
    assert.equal(calls[0].payload.messages[1].content,'');
});

test('Agent 本机接入使用实际端口与同一分组，仅发布对话模型的视觉能力和已知上下文',async t=>{
    const {entry}=require('../Windows/model-metadata.cjs');
    const text=entry('GGUF','qwen4-35b-a3b-Q4_K_M','C:\\private\\file.gguf');
    text.maxContext=131072;
    const edit={id:'img',backend:'Diffusers',name:'editor',imageMode:'edit',maxContext:512};
    const state={models:[text,edit],selected:edit,one:false,ready:false};
    const close=await openLocal({port:0,snapshot:()=>state});
    t.after(close);
    const base='http://127.0.0.1:'+close.port;
    const get=async route=>(await fetch(base+route)).json();
    const response=await get('/v1/models');
    assert.deepEqual(response.glimmer,{provider_id:'glimmer',group_id:'glimmer-windows',provider_name:'Glimmer · Windows',platform:'Windows',
        protocol:'openai-compatible',authentication:'none',base_url:base+'/v1',group_by:'base_url',
        opencode:{config:'/v1/opencode.json',discovery:'/v1/opencode/models'},
        unified_model:'Glimmer One',routes:{chat:{path:'/chat/completions',selector:'text_model'},
            image_edit:{path:'/images/edits',selector:'image_model'}}});
    assert.deepEqual(await get('/models'),response);
    const [editor,chat,one]=response.data;
    assert.deepEqual(response.data.map(m=>m.id),[edit.name,text.name,'Glimmer One']);
    assert.equal(one.name,'Glimmer One');
    assert.equal(chat.name,'Qwen4 35B-A3B');
    assert.equal(chat.max_context,131072);
    assert.equal(chat.capabilities.pdf_text,true);
    assert.equal(editor.capabilities.pdf_text,undefined);
    assert.equal(one.context_length,131072);
    state.contextLimit=()=>8192;
    const discovered=await get('/v1/opencode/models');
    assert.deepEqual(discovered.data.map(m=>[m.id,m.context_length]),[[text.name,8192],['Glimmer One',8192]]);
    delete state.contextLimit;
    assert.equal(editor.max_context,undefined);
    assert.equal(one.max_context,undefined);
    assert.equal(one.capabilities.chat_vision,false);
    assert.ok(one.input_modalities.includes('image'));
    assert.deepEqual(await get('/models/'+text.name),chat);
    assert.ok(!JSON.stringify(response).includes('private'));
    assert.deepEqual(await get('/api/tags'),{models:[]});
    state.one=true;
    text.capabilities=['视觉'];
    text.maxContext=-1;
    for (const title of ['C:\\private\\internal','/private/hidden','private\\dir','file:///private/hidden']) {
        text.modelName=title;
        const refreshed=await get('/v1/models');
        assert.equal(refreshed.data[0].capabilities.chat_vision,true);
        assert.equal(refreshed.data[2].name,text.name);
        assert.equal(refreshed.data[2].max_context,undefined);
    }
    const req=http.get(base+'/models',{headers:{Host:'localhost:1'}});
    const [res]=await once(req,'response');
    let raw='';
    for await (const part of res) raw+=part;
    assert.equal(JSON.parse(raw).glimmer.base_url,base+'/v1');
    state.selected=null;
    const empty=await get('/v1/models');
    assert.deepEqual(empty.data,[]);
    assert.deepEqual(empty.glimmer.routes,{});
    assert.equal(empty.glimmer.unified_model,undefined);
});

test('Agent 可预检 Glimmer One 并按工具需求选模型，局域网不暴露单模型',async t=>{
    const {b,send,chat,calls}=await local(t);
    const model='Glimmer One',detail='/v1/models/Glimmer%20One',base=b.s.endpoint;
    const {features}=require('../Windows/model-metadata.cjs');
    assert.deepEqual(features({capabilities:{tools:false,tool_calling:true},supported_parameters:['tools'],
        chat_template:'tools and tool_calls'}),['文本']);
    b.s.models.find(m=>m.name==='local-b').capabilities=features({capabilities:['text','tool_use','tool_calling','function_calling']});
    const tools=[{type:'function',function:{name:'read',parameters:{type:'object'}}}];
    const request=async extra=>fetch(base+'/v1/chat/completions',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({model,messages:[{role:'user',content:'check'}],...extra})});
    const catalog=await (await fetch(base+'/v1/models')).json();
    const one=catalog.data.find(m=>m.id===model);
    assert.equal(one.capabilities.tools,true);
    assert.deepEqual(await (await fetch(base+detail)).json(),one);
    for (const row of catalog.data) {
        assert.deepEqual(await (await fetch(base+'/v1/models/'+encodeURIComponent(row.id))).json(),row);
    }
    assert.equal((await fetch(base+'/v1/models/%FF')).status,404);
    assert.deepEqual((await (await fetch(base+'/models')).json()).data,catalog.data);
    assert.equal((await fetch(base+'/v1/models/missing')).status,404);
    assert.equal(b.s.unifiedAccess,false);
    assert.equal(calls.length,0);
    assert.equal((await request({tools,model:'local-a'})).status,200);
    assert.equal((await request({tools,tool_choice:'none'})).status,200);
    assert.equal((await request({tools:[]})).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-a','local-a']);
    await b.invoke('oneShare',true);
    const token=b.shareKey(true);
    assert.equal((await send(detail,{token:'wrong'})).status,401);
    assert.equal((await send('/v1/models/local-b',{token})).status,404);
    assert.deepEqual((await (await send(detail,{token})).json()).supported_parameters,['tools']);
    assert.equal(b.s.selected.name,'local-a');
    assert.equal((await chat({model,tools},{token})).status,200);
    assert.equal(calls.at(-1).payload.model,'local-b');
    assert.deepEqual(calls.at(-1).payload.tools,tools);
    assert.equal(b.s.selected.name,'local-b');
});

test('Glimmer One 本机与共享可点名文本模型 保留统一身份且不向引擎传递选模参数',async t=>{
    const {b,chat,calls}=await local(t,(body,res)=>res.end(JSON.stringify({model:body.model,choices:[{message:{content:'ok'}}]})));
    const model='Glimmer One',post=(fields,route)=>localPost(b.s.endpoint,model,fields,route);
    await b.invoke('share',true);
    assert.equal((await chat({text_model:'local-b'})).status,400);
    assert.equal((await post({model:'local-a',text_model:'local-b'})).status,400);
    assert.equal((await post({text_model:'local-b'},'/v1/responses')).status,400);
    assert(!b.s.unifiedAccess);
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const token=b.shareKey(true),share=b.lan,remote=fields=>chat({model,...fields},{token});
    assert.equal((await chat({model,text_model:'local-b'},{token:'bad'})).status,401);
    for (const fields of [{text_model:''},{text_model:' '},{text_model:null},{text_model:42},{text_model:model},
        {text_model:'local-b',image_model:'photo'},{text_model:'local-b',video_model:'video'}]) {
        assert.equal((await post(fields)).status,400);
        assert.equal((await remote(fields)).status,400);
    }
    assert.equal((await post({text_model:'missing'})).status,404);
    assert.equal((await remote({text_model:'missing'})).status,404);
    assert.equal(b.s.selected.name,'local-a');
    assert.equal(calls.length,0);
    for (const [send,text_model] of [[remote,'local-b'],[post,'local-a']]) {
        const response=await send({text_model});
        assert.equal(response.status,200);
        assert.equal((await response.json()).model,model);
        assert.equal(b.s.selected.name,text_model);
        assert.equal(calls.at(-1).payload.model,text_model);
        assert(!Object.hasOwn(calls.at(-1).payload,'text_model'));
        assert(b.lan===share && b.s.unifiedAccess && b.s.oneSharing);
    }
});

test('One 文本提示拒绝重名和不匹配的模型 不回退到自动选择',()=>{
    const {localTarget,alias}=require('../Windows/model-routing.cjs');
    const selected={name:'text',capabilities:['文本']};
    const picture={name:'photo',backend:'Diffusers',imageMode:'both'};
    const state={models:[selected,picture],selected,one:true,recent:[]};
    const pick=(text_model,messages)=>localTarget(state,'/v1/chat/completions',{model:alias,text_model,messages});
    assert.equal(pick('photo'),undefined);
    assert.equal(pick('text',[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]}]),undefined);
    state.models.push({...picture,name:'text'});
    assert.equal(pick('text'),selected);
    state.models.push({...selected});
    assert.equal(pick('text'),undefined);
});

test('本机流式回复即使漏报类型也要及时输出首帧，并正确识别实际为 JSON 的回复',{timeout:8000},async t=>{
    const {b}=await local(t,({type},res)=>{
        if (type==='json') return res.end(JSON.stringify({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:1,completion_tokens:2}}));
        if (type) res.setHeader('Content-Type',type);
        res.write('da');
        setImmediate(()=>res.write('ta: {"choices":[{"delta":{"content":"开始"}}]}\n\n'));
    });
    for (const type of [null,'application/json','text/plain','json']) {
        const res=await fetch(b.s.endpoint+'/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(1500),
            headers:{'Content-Type':'application/json'},body:JSON.stringify({type,stream:true})});
        if (type==='json') {
            assert.equal((await res.json()).usage.completion_tokens,2);
        } else {
            assert.match(res.headers.get('content-type'),/event-stream/);
            const reader=res.body.getReader();
            assert.match(Buffer.from((await reader.read()).value).toString(),/开始/);
            await reader.cancel();
        }
    }
    assert.equal((await b.usageReport(false)).periods[2].local.calls,1);
});

test('本机连接只接收一次生成请求，关闭前不启动无法返回的后续请求',{timeout:5000},async t=>{
    const selected={id:'t',name:'text',backend:'Ollama'};
    const gate=Promise.withResolvers();
    let activations=0;
    const close=await openLocal({port:0,snapshot:()=>({models:[selected],selected,one:false,ready:true}),
        activate:async ()=>{activations++;await gate.promise;throw Error('probe');}});
    const client=require('node:net').connect(close.port,'127.0.0.1');
    t.after(()=>{gate.resolve();client.destroy();close();});
    const body=JSON.stringify({model:selected.name,messages:[{role:'user',content:'hi'}]});
    const message='POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: '+body.length+'\r\n\r\n'+body;
    let reply='';
    client.on('data',chunk=>reply+=chunk);
    client.write(message.repeat(3));
    await wait(()=>activations);
    const ended=once(client,'close');
    gate.resolve();
    await ended;
    assert.equal(reply.match(/HTTP\/1.1/g)?.length,1);
    assert.equal(activations,1);
    await wait(()=>!close.pending());
});

test('One 同一文本模型可并发，排队后失效的空请求不能切回旧模型',{timeout:6000},async t=>{
    const {alias,openLocal}=require('../Windows/lan.cjs');
    const text={id:'t',name:'text',backend:'Ollama'},film={id:'v',name:'clip',backend:'Diffusers',imageMode:'video'};
    const state={models:[text,film],selected:text,one:true,recent:[],ready:true};
    const batch=Promise.withResolvers(),video=Promise.withResolvers(),calls=[];
    const close=await openLocal({port:0,snapshot:()=>state,activate:async item=>{
        calls.push(item.id);
        if (item===text) await batch.promise;
        else {await video.promise;state.selected=film;}
        throw Error('probe');
    }});
    t.after(()=>{batch.resolve();video.resolve();close();});
    const send=(route,body)=>fetch('http://127.0.0.1:'+close.port+'/v1/'+route,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:alias,...body})
    });
    const chats=Array.from({length:6},()=>send('chat/completions',{messages:[{role:'user',content:'hi'}]}));
    await wait(()=>calls.length===chats.length);
    batch.resolve();
    assert((await Promise.all(chats)).every(res=>res.status===502));
    const pending=send('videos/generations',{prompt:'clip'});
    await wait(()=>calls.at(-1)==='v');
    const empty=send('chat/completions',{messages:[]});
    await delay(40);
    video.resolve();
    assert.equal((await pending).status,502);
    assert.equal((await empty).status,400);
    assert.deepEqual(calls,['t','t','t','t','t','t','v']);
});

test('One 局域网可重叠两路已就绪的 LM Studio 对话，第三路排队，本机流和用量相互独立',{timeout:7000},async t=>{
    const responses=[],alias='Glimmer One';
    const {b,chat,calls}=await local(t,({model},res,n)=>{
        responses.push(res);
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: '+JSON.stringify({model,choices:[{delta:{content:'reply-'+n}}]})+'\n\n');
    });
    b.track.item.backend='LM Studio';
    b.track.instance='private-instance';
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const remote=()=>chat({model:alias,stream:true},{token:b.shareKey(true)});
    const first=await remote(),second=await remote(),third=remote();
    await wait(()=>b.lan.waiting.length===1);
    assert.equal(b.track.apiCalls,2);
    assert.equal(calls.length,2);
    const here=await localPost(b.s.endpoint,alias,{stream:true});
    assert.equal(b.track.apiCalls,3);
    assert.equal((await chat({model:alias},{token:'invalid'})).status,401);
    const finish=async (n,result)=>{
        responses[n-1].end('data: {"choices":[],"usage":{"prompt_tokens":6,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
        const data=await result.text();
        assert(data.includes('reply-'+n) && data.includes(alias) && !data.includes('private-instance'));
    };
    await finish(2,second);
    const next=await third;
    await finish(3,here);
    await finish(4,next);
    await first.body.cancel();
    await wait(()=>!b.lan.jobs.size && !b.s.apiGenerating && !b.oneJobs.running.size);
    assert.equal(b.lan.waiting.length,0);
    const {lan,local:loopback}=b.usage.snapshot(b.s.selected).periods[0];
    assert.deepEqual([lan.calls,lan.input,lan.output,loopback.calls,loopback.input],[2,12,4,1,6]);
});

test('本机与网络排队超时不误切换、不计量、不打断已在生成的请求，随后可以重试',{timeout:7000},async t=>{
    const {queueTimeoutMs}=require('../Windows/scheduler.cjs');
    const alias='Glimmer One';
    const {b,chat,calls}=await local(t,({stream},res)=>{
        if (!stream) return res.end('{"choices":[{"message":{"content":"ok"}}]}');
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const send=fields=>chat({model:alias,...fields},{token:b.shareKey(true)});
    const live=await send({stream:true});
    // Compress only the queue timer, leaving the HTTP and engine clocks intact.
    const schedule=setTimeout;
    const clock=t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>schedule(fn,ms===queueTimeoutMs?50:ms,...args));
    const fields={text_model:'local-b'};
    const expired=await Promise.all([send(fields),localPost(b.s.endpoint,alias,fields)]);
    clock.mock.restore();
    assert.deepEqual(expired.map(res=>res.status),[503,503]);
    for (const res of expired) assert.match((await res.json()).error.message,/排队超时/);
    await wait(()=>b.lan.jobs.size===1 && !b.local.pending());
    assert.equal(b.oneJobs.waiting.length,0);
    assert.equal(b.oneJobs.running.size,1);
    assert.equal(b.s.selected.name,'local-a');
    assert.equal(calls.length,1);
    assert.equal(b.usage.snapshot(b.s.selected).periods[0].total.calls,0);
    await live.body.cancel();
    await wait(()=>!b.lan.busy && !b.s.apiGenerating);
    assert.equal((await send(fields)).status,200);
    assert.equal(b.s.selected.name,'local-b');
    assert.equal(calls.length,2);
    assert.equal(b.usage.snapshot(b.s.selected).periods[0].lan.calls,1);
});

function selectMedia(b,video=false) {
    const item=b.track.item,base=b.s.endpoint;
    Object.assign(item,{backend:'Diffusers',imageMode:video?'video':'both',videoSizes:['704x448']});
    b.apply(item,false);
    return {item,base};
}

test('本机与共享的媒体回包只返回单个成功结果及规范用量',async t=>{
    const route='/v1/images/generations';
    const {b,send}=await local(t,({prompt},res)=>{
        const image={b64_json:png,path:'/private/path'};
        const data=prompt==='multiple' ? [image,image]:[image];
        res.end(JSON.stringify({status:prompt,model:'/private/path',data,
            usage:{path:'/private/path',prompt_tokens:5,prompt_tokens_details:{cached_tokens:2},completion_tokens:9}}));
    });
    const {item,base}=selectMedia(b);
    await b.invoke('share',true);
    for (const call of [prompt=>send(route,{body:{model:item.name,prompt}}),
        prompt=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:item.name,prompt})})]) {
        for (const prompt of ['failed','cancelled','multiple','completed']) {
            const reply=await call(prompt),raw=await reply.text();
            assert.doesNotMatch(raw,/private/);
            assert.equal(reply.status,prompt==='completed'?200:502);
            if (prompt==='completed') {
                const output=JSON.parse(raw);
                assert.deepEqual(output.data,[{b64_json:png}]);
                assert.equal(output.usage.total_tokens,14);
                assert.equal(output.usage.prompt_tokens_details.cached_tokens,2);
            }
        }
    }
    const {local:here,lan}=b.usage.snapshot(item).periods[2];
    for (const count of [here,lan])
        assert.deepEqual([count.calls,count.input,count.output,count.cache,count.images],[1,3,9,2,1]);
});

for (const video of [false,true]) test((video?'视频':'图片')+' 点名和 One 的本机、共享与内置请求共用单槽，取消和超额不计量',{timeout:8000},async t=>{
    const route=video?'/v1/videos/generations':'/v1/images/generations';
    const b64_json=video?Buffer.from('000000106674797069736f6d00000001000000096d6f6f7600000000016d6461740000000000000011ff','hex').toString('base64'):png;
    let hold,busy=false;
    const {b,send,calls}=await local(t,async({prompt},res)=>{
        if (busy) return res.writeHead(429).end();
        busy=true;
        if (prompt==='hold') await hold.promise;
        busy=false;
        res.end(JSON.stringify({data:[{b64_json}]}));
    });
    const {item,base}=selectMedia(b,video);
    const url=base+route;
    await b.invoke('share',true);
    for (const one of [false,true]) {
        if (one) await b.invoke('unifiedAccess',true);
        const model=one?'Glimmer One':item.name,token=b.shareKey(one);
        const post=prompt=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,prompt})});
        const remote=prompt=>send(route,{body:{model,prompt},token});
        const before=calls.length,queued=n=>wait(()=>b.oneJobs.waiting.length===n);
        hold=Promise.withResolvers();
        const first=one?remote('hold'):post('hold');
        let second,third,builtIn;
        try {
            await wait(()=>busy);
            second=post('second');
            await queued(1);
            third=one?post('third'):remote('third');
            await queued(2);
            const cancelled=b.invoke('send',{prompt:'cancelled'});
            await queued(3);
            assert.equal((await post('overflow')).status,429);
            await b.invoke('cancel');
            assert((await cancelled).chatRolledBack);
            await queued(2);
            builtIn=b.invoke('send',{prompt:'built-in'});
            await queued(3);
            assert.equal(calls.length,before+1);
        } finally {hold.resolve();}
        for (const result of await Promise.all([first,second,third])) assert.equal(result.status,200);
        assert(!(await builtIn).chatRolledBack,b.s.error);
        assert.deepEqual(calls.slice(before).map(c=>c.payload.prompt),['hold','second','third','built-in']);
        assert.equal(b.oneJobs.running.size+b.oneJobs.waiting.length+b.oneJobs.preparing,0);
        assert.equal(b.s.unifiedAccess,one);
    }
    const {total,local:here,lan}=b.usage.snapshot(item).periods[0];
    assert.deepEqual([total.calls,total.images,here.images,lan.images],[8,8,6,2]);
});

for(const stalled of [false,true]) test(stalled?'媒体下载停滞后释放执行名额':'等待共享图片写完再切换模型',{timeout:6000},async t=>{
    const {b,send,calls}=await local(t,({model},res)=>res.end(JSON.stringify(model==='local-a'?
        {data:[{b64_json:png}]}:{choices:[{message:{content:'ok'}}]})));
    const {item,base}=selectMedia(b);
    await b.invoke('share',true);
    // Simulate a blocked final write while keeping real loopback sockets and HTTP events.
    const end=http.ServerResponse.prototype.end;
    let pending;
    t.mock.method(http.ServerResponse.prototype,'end',function(data){
        if (!this.req.headers['x-test-pause']) return end.apply(this,arguments);
        pending=this;
        this.write(data);
        return this;
    });
    const response=await send('/v1/images/generations',{body:{model:item.name,prompt:'hold'},headers:{'X-Test-Pause':'1'}});
    assert.equal(response.status,200);
    assert.equal(pending.socket.timeout,240000);
    const download=response.json();
    const queued=localPost(base,'local-b');
    await wait(()=>b.oneJobs.waiting.length===1);
    assert.equal(calls.length,1);
    if (stalled) {
        pending.emit('timeout');
        await assert.rejects(download);
    } else {
        end.call(pending);
        assert.equal((await download).data[0].b64_json,png);
    }
    assert.equal((await queued).status,200);
    assert.equal(b.s.selected.name,'local-b');
    assert.equal(b.usage.snapshot(item).periods[0].lan.calls,1);
});

test('取消正在运行的内置生图后，排队的指定文本模型可切换且不会计入取消的生成',{timeout:6000},async t=>{
    const {b,calls}=await local(t,({model},res)=>{
        if (model==='local-b') res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
    });
    const {item,base}=selectMedia(b);
    const image=b.invoke('send',{prompt:'hold'});
    await wait(()=>calls.length===1);
    const queued=localPost(base,'local-b');
    await wait(()=>b.oneJobs.waiting.length===1);
    await b.invoke('cancel');
    assert((await image).chatRolledBack);
    assert.equal((await queued).status,200);
    assert.equal(b.s.selected.name,'local-b');
    assert.equal(b.usage.snapshot(item).periods[0].total.calls,0);
    assert.equal(b.usage.snapshot(b.s.selected).periods[0].total.calls,1);
});

test('One 续接按实际响应来源绑定，切换、冷启动、重复 ID 和权重替换均不串模型',async t=>{
    const {alias,StartupError}=require('../Windows/lan.cjs');
    const a={id:'a',name:'a',backend:'Ollama',size:10,maxContext:8192};
    const b={...a,id:'b',name:'b',size:5,maxContext:131072};
    const state={models:[a,b],selected:a,recent:[],one:true,ready:true};
    const attempts=[],recorded=[];
    const engine=http.createServer(async(req,res)=>{
        let data='';
        for await (const chunk of req) data+=chunk;
        const body=JSON.parse(data);
        const native=req.url==='/api/generate';
        const id=Array.isArray(body.input)?'reused':body.input;
        const reply=native ? {done:true,response:'ok',context:[1,2,3],model:body.model}:
            {id,status:id==='invalid'?'failed':'completed',model:body.model,output_text:'ok',output:[{id:'msg-'+id,type:'message'}]};
        if (body.prompt==='long') reply.context=Array(50000).fill(12345);
        if (body.prompt==='bad') reply.context=Array(50000).fill(-12345);
        if (body.prompt==='excess') reply.response='x'.repeat(300000);
        if (!body.stream) return res.end(JSON.stringify(reply));
        res.setHeader('Content-Type',native?'application/x-ndjson':'text/event-stream');
        if (native) return res.end(JSON.stringify(reply)+'\n');
        res.write('event: response.created\ndata: '+JSON.stringify({response:{id:reply.id}})+'\n\n');
        res.write('event: response.output_item.done\ndata: '+JSON.stringify({item:reply.output[0]})+'\n\n');
        delete reply.id;
        delete reply.output;
        res.end('event: response.completed\ndata: '+JSON.stringify({response:reply})+'\n\n');
    });
    engine.listen(0,'127.0.0.1');
    await once(engine,'listening');
    t.after(()=>engine.close());
    let failure;
    const stop=await openLocal({port:0,snapshot:()=>state,activate:async item=>{
        attempts.push(item.id);
        if (item.id===failure) throw new StartupError(503,'fixture');
        return {activity(){},idle(){},upstream:async()=>({port:engine.address().port,model:item.name})};
    },onUsage:item=>recorded.push(item.id)});
    t.after(stop);
    const post=async(body,code=200)=>{
        const route=body.prompt?'/api/generate':'/v1/responses';
        const res=await fetch('http://127.0.0.1:'+stop.port+route,{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model:alias,...body})});
        const text=await res.text();
        assert.equal(res.status,code,text);
        return text;
    };
    await post({input:'first',stream:true});
    await post({input:'second'});
    await post({prompt:'start',stream:true});
    await post({input:'invalid'},502);
    state.selected=b;
    const next={input:'follow',previous_response_id:'first'},native={prompt:'next',context:[1,2,3]};
    await post(next);
    await post(native);
    await post({...next,previous_response_id:'second'});
    assert.deepEqual(recorded,Array(6).fill('a'));
    const refs=(...ids)=>({input:ids.map(id=>({type:'item_reference',id}))});
    await post(refs('msg-first'));
    await post({...refs('msg-first','msg-second'),previous_response_id:'second'});
    assert.deepEqual(recorded,Array(8).fill('a'));
    attempts.length=0;
    await post(refs('msg-invalid'),409);
    await post(refs('msg-unknown'),409);
    await post(refs(''),400);
    for (const id of ['invalid','unknown']) await post({...next,previous_response_id:id},409);
    await post({...native,options:{num_predict:8190}},409);
    await post({...native,context:[1,true]},400);
    assert.deepEqual(attempts,[]);
    failure='a';
    await post(next,503);
    await post(native,503);
    assert.deepEqual(attempts,['a','a']);
    failure=null;
    await post({input:'first'});
    await post(next,409);
    await post(refs('msg-first'),409);
    await post({input:'other'});
    await post({...refs('msg-second'),previous_response_id:'other'},409);
    await post(refs('msg-second','msg-other'),409);
    a.size++;
    await post(native,409);
    await post(refs('msg-second'),409);
    assert.deepEqual(attempts,['a','a','b','b']);
    assert.deepEqual(recorded.slice(8),['b','b']);
    for (const prompt of ['bad','excess']) assert.match(await post({prompt,stream:true}),/本机模型服务不可用/);
    const long=JSON.parse(await post({prompt:'long',stream:true}));
    assert.equal(long.context?.length,50000);
    assert.equal(long.model,alias);
    state.selected=a;
    await post({prompt:'more',context:long.context});
    assert.deepEqual(recorded.slice(10),['b','b']);
    a.reasoningLevels=[];
    a.capabilities=['文本','工具'];
    state.selected=a;
    await post({input:'budget-anchor'});
    const follow={input:'hi',previous_response_id:'budget-anchor',thinking_budget:16384};
    await post(follow);
    assert.equal(recorded.at(-1),'a');
    await post({...follow,max_output_tokens:16384},409);
});

test('One 视频任务不重叠，短对话可提前一次，连续对话不会饿死视频',{timeout:6000},async t=>{
    const {alias,openLocal}=require('../Windows/lan.cjs');
    const text={id:'t',name:'text',backend:'Ollama'},film={id:'v',name:'clip',backend:'Diffusers',imageMode:'video'};
    const state={models:[text,film],selected:text,one:true,recent:[]};
    const gate=Promise.withResolvers(),calls=[];
    const close=await openLocal({port:0,snapshot:()=>state,activate:async item=>{
        calls.push(item.id);
        await gate.promise;
        throw Error('probe');
    }});
    t.after(()=>{gate.resolve();close();});
    const base='http://127.0.0.1:'+close.port+'/v1';
    const send=video=>fetch(base+(video?'/videos/generations':'/chat/completions'),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:alias,...(video?{prompt:'clip'}:{messages:[{role:'user',content:'hi'}]})})
    });
    const pending=[send(true)];
    await wait(()=>calls.length>0);
    pending.push(send(true));
    await delay(40);
    pending.push(send(false),send(false));
    await delay(40);
    assert.deepEqual(calls,['v']);
    assert.equal((await fetch(base+'/models')).status,200);
    assert.equal((await send(false)).status,429);
    gate.resolve();
    assert((await Promise.all(pending)).every(res=>res.status===502));
    assert.deepEqual(calls,['v','t','v','t']);
});

test('One 带图提问在唤醒前跳过纯文本和生图模型，保留能力未知的本机模型与显式选择',async t=>{
    const {alias,openLocal}=require('../Windows/lan.cjs');
    const text={id:'t',name:'text',backend:'Ollama',capabilities:['文本','工具']};
    const unknown={...text,id:'u',name:'unknown',capabilities:[]};
    const visual={...text,id:'v',name:'vision',capabilities:['视觉']};
    const models=[text,{id:'g',name:'gen',backend:'Diffusers',imageMode:'both'}];
    const calls=[];
    const stop=await openLocal({port:0,snapshot:()=>({models,selected:text,one:true,recent:[]}),
        activate:async item=>{calls.push(item.id);throw Error('probe');}});
    t.after(stop);
    const url='data:image/png;base64,AA==';
    const requests=[
        ['/v1/chat/completions',{messages:[{role:'user',content:[{type:'image_url',image_url:{url}}]}]}],
        ['/v1/responses',{input:[{type:'input_image',image_url:url}]}],
        ['/api/chat',{messages:[{role:'user',content:'看图',images:['AA==']}]}],
        ['/api/generate',{prompt:'看图',images:['AA==']}]
    ];
    async function send([route,body],model=alias) {
        const res=await fetch('http://127.0.0.1:'+stop.port+route,{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model,...body})});
        await res.text();
        return res.status;
    }
    for (const req of requests) assert.equal(await send(req),404);
    assert.deepEqual(calls,[]);
    models.push(unknown);
    for (const req of requests) await send(req);
    models.push(visual);
    for (const req of requests) await send(req);
    await send(requests[0],text.name);
    assert.deepEqual(calls,['u','u','u','u','v','v','v','v','t']);
});

test('普通共享和 One 校验结构化输出，仅按实际转发的格式和消息选模',async t=>{
    const {b,chat,calls}=await local(t);
    const schema={type:'object',properties:{answer:{$ref:'#/$defs/value'}},$defs:{value:{type:'string'}}};
    const specification={name:'reply',strict:true,description:'回答',schema};
    await b.invoke('share',true);
    for (const one of [false,true]) {
        if (one) {
            b.s.selected.maxContext=b.s.actualContext=b.track.actual=8192;
            b.s.models.find(m=>m.name==='local-b').maxContext=32768;
            await b.invoke('unifiedAccess',true);
            await b.invoke('oneShare',true);
        }
        const model=one ? 'Glimmer One':'local-a';
        const send=(response_format,extra={})=>chat({model,response_format,...extra},{token:b.shareKey(one)});
        const count=calls.length;
        for (const bad of ['json',{}, {type:'unknown'}, {type:'json_schema'},
            ...[{name:''},{schema:[]},{strict:1},{description:2},{schema:{items:{$ref:'https://example.invalid'}}}]
                .map(fields=>({type:'json_schema',json_schema:{...specification,...fields}}))]) {
            assert.equal((await send(bad)).status,400);
        }
        assert.equal(calls.length,count);
        for (const format of [{type:'text'},{type:'json_object'},{type:'json_schema',json_schema:specification}]) {
            // These extension fields are filtered before estimating the context.
            const junk='字'.repeat(10000);
            assert.equal((await send({...format,extra:junk},{instructions:junk})).status,200);
            assert.equal(calls.at(-1).payload.model,'local-a');
            assert.deepEqual(calls.at(-1).payload.response_format,format);
            assert.equal(calls.at(-1).payload.instructions,undefined);
        }
        if (one) {
            const large={type:'json_schema',json_schema:{...specification,description:'字'.repeat(10000)}};
            assert.equal((await send(large)).status,200);
            assert.equal(calls.at(-1).payload.model,'local-b');
            assert.deepEqual(calls.at(-1).payload.response_format,large);
        }
    }
});

test('One 局域网带图对话仅允许内嵌图片 优先视觉模型 不暴露内部名称',async t=>{
    const {b,chat,calls,send}=await local(t,(body,res)=>res.end(JSON.stringify({model:body.model,choices:[{message:{content:'ok'}}]})));
    b.s.models.find(m=>m.name==='local-b').capabilities=['视觉'];
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const token=b.shareKey(true),model='Glimmer One',share=b.lan;
    const photo=url=>chat({model,messages:[{role:'user',content:[
        {type:'text',text:'describe'},{type:'image_url',image_url:{url,extra:'strip'}}]}]},{token});
    assert.deepEqual((await (await send('/v1/models',{token})).json()).data[0].input_modalities,['text','image']);
    for (const bad of ['file:///private.jpg','https://example.org/a.png','data:image/png;base64,QQ==']) {
        assert.equal((await photo(bad)).status,400);
        assert.equal(b.s.selected.name,'local-a');
    }
    const url='data:image/png;base64,'+png;
    const result=await photo(url);
    assert.equal(result.status,200);
    assert.equal((await result.json()).model,model);
    assert.equal(b.s.selected.name,'local-b');
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].payload.messages[0].content[1],{type:'image_url',image_url:{url}});
    assert.equal(calls[0].payload.model,'local-b');
    assert(b.lan===share && b.s.unifiedAccess);
});

test('普通和 One 模式的局域网待机入口只允许凭密钥唤起当前模型',async t=>{
    const owned={events:[]};
    const {b,calls,send,chat,base}=await local(t,null,false,owned);
    await b.invoke('share',true);
    for (const one of [false,true]) {
        const state=await b.invoke('unifiedAccess',one);
        assert.equal(state.phase,'off');
        const token=b.shareKey(one),model=one?'Glimmer One':'local-a';
        const before=owned.events.slice();
        assert.deepEqual((await (await send('/v1/models',{token})).json()).data.map(m=>m.id),[model]);
        assert.equal((await chat({model:'local-b'},{token})).status,400);
        assert.equal((await chat({model},{token:'denied'})).status,401);
        assert.equal((await chat({model,messages:[]},{token})).status,400);
        if (one) {
            assert.equal((await localPost(state.endpoint,'local-b',{messages:[]})).status,400);
            assert(b.s.unifiedAccess);
            assert.equal((await chat({model:'local-a'},{token})).status,400);
        }
        assert.deepEqual(owned.events,before);
        assert.equal((await chat({model},{token})).status,200);
        assert.equal(b.s.selected.name,'local-a');
        assert.equal(b.s.phase,'ready');
        assert.deepEqual(owned.events,[...before,'load']);
        await b.invoke('stop');
        assert.equal(b.shareKey(one),token);
    }
    assert.equal((await b.usageReport(false)).periods[2].lan.calls,2);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-a']);
    await b.invoke('oneShare',false);
    await assert.rejects(fetch(base()+'/v1/models'));
    assert.equal((await localPost(b.s.endpoint,'Glimmer One')).status,200);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,1);
});

test('切换不会打断进行中的生成 不接管同名歧义目标 不终止独立启动的服务',async t=>{
    let stream;
    const {b,calls}=await local(t,(payload,res)=>{
        if (!payload.stream) return res.end('{"choices":[{"message":{"content":"ok"}}]}');
        stream=res;
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
    });
    const base=b.s.endpoint;
    const duplicate={...b.s.models[1],id:'same-name-different-source'};
    b.s.models.push(duplicate);
    assert.deepEqual((await (await fetch(base+'/v1/models')).json()).data.map(m=>m.id),['local-a','Glimmer One']);
    assert.equal((await localPost(base,'local-b')).status,404);
    assert.equal((await localPost(base,'local-b:latest')).status,404);
    b.s.models.pop();
    const reply=await localPost(base,'local-a',{stream:true});
    assert.equal((await localPost(base,'Glimmer One')).status,409);
    assert(!b.s.unifiedAccess);
    assert.equal((await localPost(base,'local-b')).status,409);
    assert.equal(b.s.selected.name,'local-a');
    const deferred=await b.invoke('select',b.s.models[1].id);
    assert.equal(deferred.selected.name,'local-a');
    assert.match(deferred.error,/请求处理中/);
    stream.end('data: [DONE]\n\n');
    assert.match(await reply.text(),/\[DONE\]/);
    b.track.control={engine:'polystrata'};
    let externalStops=0;
    t.mock.method(b,'stopControlled',async()=>{externalStops++;});
    assert.equal((await localPost(base,'local-b')).status,200);
    assert.equal(externalStops,0);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-b']);
    assert.equal(b.s.selected.name,'local-b');
});

test('切换前核对目标 失败或客户端断开时保留原入口 重新请求可以恢复',async t=>{
    const {b,calls}=await local(t,null,false);
    const base=b.s.endpoint,resolve=b.resolveEngine.bind(b);
    const gate=Promise.withResolvers();
    let mode='fail';
    t.mock.method(b,'resolveEngine',async(item,signal)=>{
        if (item.name==='local-b') {
            if (mode==='fail') throw Error('unavailable');
            if (mode==='wait') await gate.promise;
        }
        return resolve(item,signal);
    });
    assert.equal((await localPost(base,'local-b')).status,502);
    assert.equal(b.s.phase,'off');
    assert.equal(b.s.selected.name,'local-a');
    assert.equal((await localPost(base,'local-a')).status,200);
    const track=b.track;
    assert.equal((await localPost(base,'local-b')).status,502);
    assert.equal(b.track,track);
    mode='wait';
    const abort=new AbortController();
    const cancelled=assert.rejects(fetch(base+'/v1/chat/completions',{method:'POST',signal:abort.signal,
        headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'local-b',messages:[{role:'user',content:'hi'}]})}));
    try {
        await wait(()=>!!b.preflight);
        abort.abort();
        await cancelled;
        await wait(()=>!b.activating.wanted());
        await wait(()=>!b.local.pending());
    } finally {gate.resolve();}
    await wait(()=>!b.activating);
    assert.equal(b.track,track);
    mode='ready';
    assert.equal((await localPost(base,'local-b')).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-b']);
});

test('重复并发冷启动、热切换、休眠再唤醒和停止后无残留调用或计量偏差',async t=>{
    const owned={events:[]},cycles=100;
    const {b,calls,events,activity,devices}=await local(t,null,false,owned);
    await b.invoke('idleEnabled',true);
    const base=b.s.endpoint;
    const pair=async (id,one)=>{
        const request=()=>one ? localPost(base,'Glimmer One',{text_model:id}):localPost(base,id);
        const responses=await Promise.all([request(),request()]);
        for (const response of responses) {
            assert.equal(response.status,200);
            assert.equal((await response.json()).choices[0].message.content,'ok');
        }
        await wait(()=>!b.local.busy() && !b.local.pending() && !b.s.apiGenerating);
        assert.equal(b.s.selected.name,id);
        assert.equal(b.s.phase,'ready');
        assert(!b.activating);
        assert(!b.track.wake);
    };
    for (let i=0;i<cycles;i++) {
        const one=i%2===1;
        await pair('local-a',one);
        await pair('local-b',one);
        await b.sleep(b.track);
        assert(b.s.sleeping);
        await pair('local-b',one);
        assert.equal((await b.invoke('stop')).phase,'off');
        assert(!b.track);
        assert.equal(b.s.endpoint,base);
        assert(!owned.loaded);
        assert.equal(owned.events.length,6);
        assert.equal(calls.length,6);
        assert.equal(b.oneJobs.running.size+b.oneJobs.waiting.length+b.oneJobs.preparing,0);
        // Discard the mock's copies of old responses and state, as the UI would.
        for (const captured of [events,activity,devices,calls,owned.events]) captured.length=0;
    }
    assert.equal((await b.usageReport(false)).periods[2].local.calls,cycles*4);
});

test('合并模型预检时立即释放已取消的请求，首位断开后仍能服务后来者',async t=>{
    const {b,calls}=await local(t);
    const gate=Promise.withResolvers(),target=b.s.models[1],resolve=b.resolveEngine.bind(b);
    let attempts=0;
    t.mock.method(b,'resolveEngine',async (item,signal)=>{
        attempts++;
        await gate.promise;
        return resolve(item,signal);
    });
    const cancelled=[],keeper=new AbortController();
    const activate=signal=>b.activateRequest(target,signal,true,false);
    let released=0,ready;
    try {
        for (let i=0;i<128;i++) {
            const client=new AbortController();
            cancelled.push(activate(client.signal).then(()=>null,error=>{
                released++;
                return error.name;
            }));
            if (!i) ready=activate(keeper.signal);
            client.abort();
            assert.equal(getEventListeners(client.signal,'abort').length,0);
        }
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(released,128);
        assert(b.activating.wanted());
        assert.equal(attempts,1);
    } finally {
        gate.resolve();
        await ready;
    }
    assert((await Promise.all(cancelled)).every(name=>name==='AbortError'));
    assert.equal(getEventListeners(keeper.signal,'abort').length,0);
    assert.equal(b.s.selected,target);
    assert(!b.activating);
    assert.equal((await localPost(b.s.endpoint,target.name)).status,200);
    assert.deepEqual(calls.map(call=>call.payload.model),[target.name]);
});

test('运行灯只跟随实际生成 并发到最后一个结束 断开、错误、停机均复位',async t=>{
    const {b,activity,send,chat}=await local(t,(body,res)=>{
        if (body.messages?.[0]?.content==='fail') return res.writeHead(500).end();
        if (!body.stream) return res.end('{"choices":[{"message":{"content":"ok"}}]}');
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.flushHeaders();
    });
    const base=b.s.endpoint;
    await b.invoke('share',true);
    assert.equal((await fetch(base+'/health')).status,200);
    assert.equal((await fetch(base+'/v1/models')).status,200);
    assert.equal((await send('/v1/models')).status,200);
    assert.equal((await localPost(base,'local-a',{},'/api/show')).status,200);
    assert.equal((await chat({},{token:'denied'})).status,401);
    assert.equal((await chat({messages:[]})).status,400);
    assert.equal(b.snapshot().apiGenerating,false);
    assert.deepEqual(activity,[]);
    const first=await localPost(base,'local-a',{stream:true});
    const remote=await chat({stream:true});
    const last=await localPost(base,'local-a',{stream:true});
    assert.deepEqual(activity,[true]);
    assert(b.snapshot().apiGenerating);
    await first.body.cancel();
    await remote.body.cancel();
    await wait(()=>b.track.apiCalls===1);
    assert(b.snapshot().apiGenerating);
    assert.deepEqual(activity,[true]);
    await last.body.cancel();
    await wait(()=>!b.snapshot().apiGenerating);
    assert.deepEqual(activity,[true,false]);
    assert.equal((await chat({messages:[{role:'user',content:'fail'}]})).status,502);
    assert.equal((await localPost(base,'local-a')).status,200);
    await wait(()=>!b.snapshot().apiGenerating);
    assert.deepEqual(activity,[true,false,true,false,true,false]);
    const pending=await localPost(base,'local-a',{stream:true});
    const interrupted=assert.rejects(pending.text());
    assert.equal((await b.invoke('stop')).apiGenerating,false);
    await interrupted;
    assert.equal((await b.invoke('start')).apiGenerating,false);
});

for (const remote of [false,true]) test((remote?'共享':'本机')+' One 扫描后 GGUF 消失才自动改选，损坏、替换、无权限或点名时不转发',async t=>{
    const {b,dir,calls,chat}=await local(t,null,false);
    const file=installGGUF(b,dir,'Atlas-7B');
    await b.invoke('scan');
    const disk=b.s.models.find(m=>m.path===file);
    assert.ok(disk);
    await b.invoke('select',disk.id);
    await b.invoke('unifiedAccess',true);
    if (remote) await b.invoke('oneShare',true);
    const model='Glimmer One',token=b.shareKey(true);
    const send=fields=>remote ? chat({model,...fields},{token}):localPost(b.s.endpoint,model,fields);
    const realpath=fs.promises.realpath;
    const denied=t.mock.method(fs.promises,'realpath',async (name,...args)=>{
        if (name===file) throw Object.assign(Error(),{code:'EACCES',path:name});
        return realpath(name,...args);
    });
    assert.equal((await send()).status,503);
    denied.mock.restore();
    fs.appendFileSync(file,Buffer.alloc(64));
    assert.equal((await send()).status,503);
    fs.writeFileSync(file,Buffer.alloc(disk.size));
    assert.equal((await send()).status,503);
    fs.unlinkSync(file);
    assert.equal((await send({text_model:disk.name})).status,503);
    assert.equal(calls.length,0);
    assert.equal((await send()).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a']);
    assert.equal(b.usage.snapshot(disk).periods[2].total.calls,0);
    assert.equal(b.usage.snapshot(b.s.selected).periods[2][remote?'lan':'local'].calls,1);
});

test('One 运行时刷新同一 API 的能力和实际上下文，空响应或来源变化不覆盖',async t=>{
    const {b,calls}=await local(t,null,false);
    let row={id:'Atlas-7B',owned_by:'local',capabilities:['completion','tools','vision'],context_length:32768};
    const api=http.createServer((req,res)=>{
        if (req.url==='/v1/models') return res.end(JSON.stringify({data:[row]}));
        assert.equal(req.url,'/v1/chat/completions');
        res.end('{"choices":[{"message":{"content":"ok"}}]}');
    });
    api.listen({port:0,host:'127.0.0.1'});
    await once(api,'listening');
    t.after(()=>{api.closeAllConnections();api.close();});
    b.env.GLIMMER_API_PORTS=String(api.address().port);
    await b.invoke('scan');
    const active=b.s.models.find(m=>m.name===row.id);
    await b.invoke('select',active.id);
    await b.invoke('unifiedAccess',true);
    assert.equal((await b.invoke('start')).phase,'ready');
    const track=b.track;
    assert.equal(b.s.actualContext,32768);
    assert.deepEqual(active.capabilities,['文本','视觉','工具']);
    row={id:row.id,owned_by:'local',capabilities:['completion'],context_length:4096};
    await b.invoke('scan');
    for (const partial of [{id:row.id,owned_by:'local'},{id:row.id,owned_by:'other',context_length:65536}]) {
        row=partial;
        await b.invoke('scan');
        assert.equal(b.s.selected,active);
        assert.equal(b.track,track);
        assert.deepEqual(active.capabilities,['文本']);
        assert.deepEqual(b.s.contextOptions,[4]);
        assert.deepEqual([active.maxContext,track.actual,b.s.actualContext,b.routingSnapshot().contextLimit(active)],[4096,4096,4096,4096]);
    }
    assert.equal((await localPost(b.s.endpoint,'Glimmer One',{max_tokens:6000})).status,200);
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a']);
});

for (const shared of [false,true]) for (const stage of ['启动','并发启动','结构化并发启动','唤醒','排队'])
test((shared?'共享':'本机')+' One '+stage+'后按实际上下文改选，仅转发一次',{timeout:8000},async t=>{
    const {b,chat,calls}=await local(t,null,false,{events:[]});
    const [first,second]=b.s.models,model='Glimmer One',loads=[];
    for (const item of [first,second]) item.maxContext=32768;
    await b.invoke('unifiedAccess',true);
    if (shared) await b.invoke('oneShare',true);
    const count=stage.endsWith('并发启动')?4:1;
    if (!stage.endsWith('启动')) {
        await b.invoke('idleEnabled',true);
        await b.invoke('start');
        if (stage==='唤醒') await b.sleep(b.track);
    }
    const load=b.load.bind(b);
    t.mock.method(b,'load',async (track,...args)=>{
        loads.push(track.item.name);
        if (loads.length===1 && count>1) await wait(()=>b.oneJobs.running.size+b.oneJobs.waiting.length===count);
        await load(track,...args);
        b.s.actualContext=track.actual=track.item===first ? 4096:32768;
    });
    const fields=stage==='结构化并发启动' ? {max_tokens:128,response_format:{type:'json_schema',
        json_schema:{name:'reply',schema:{type:'object',description:'字'.repeat(5000)}}}}:{max_tokens:12000};
    const send=()=>shared ? chat({model,...fields},{token:b.shareKey(true)}):localPost(b.s.endpoint,model,fields);
    const release=stage==='排队' && await b.oneJobs.enter({id:'clip',backend:'Diffusers',imageMode:'video'},new AbortController().signal);
    const result=Promise.all(Array.from({length:count},send));
    if (release) {
        try {
            await wait(()=>b.oneJobs.waiting.length===1);
            b.s.actualContext=b.track.actual=4096;
        } finally {release();}
    }
    assert.deepEqual((await result).map(r=>r.status),Array(count).fill(200));
    assert.deepEqual(calls.map(c=>c.payload.model),Array(count).fill(second.name));
    for (const {payload} of calls) assert.deepEqual(payload.response_format,fields.response_format);
    assert.deepEqual(loads,stage==='排队' ? [second.name]:[first.name,second.name]);
    assert.equal(b.oneJobs.running.size+b.oneJobs.waiting.length,0);
});

for (const shared of [false,true]) for (const scenario of ['点名失配','自动改选','并发改选','启动失败后改选'])
test((shared?'共享':'本机')+' One 排队刷新后重新核对视觉能力 '+scenario,{timeout:8000},async t=>{
    const hold=Promise.withResolvers(),model='Glimmer One',forwarded=[],attempts=[];
    const {b,chat,calls}=await local(t,async(_,res)=>{
        await hold.promise;
        res.end('{"choices":[{"message":{"content":"ok"}}]}');
    });
    const vision={id:'Atlas-7B',owned_by:'local',capabilities:['completion','vision']};
    let rows=[vision];
    const api=http.createServer(async(req,res)=>{
        if (req.url==='/v1/models') return res.end(JSON.stringify({data:rows}));
        let data='';
        for await (const chunk of req) data+=chunk;
        const body=JSON.parse(data);
        if (Array.isArray(body.messages[0].content)) forwarded.push(body.model);
        res.end('{"choices":[{"message":{"content":"ok"}}],"usage":{"prompt_tokens":3,"completion_tokens":1}}');
    });
    api.listen({port:0,host:'127.0.0.1'});
    await once(api,'listening');
    t.after(()=>{api.closeAllConnections();api.close();});
    b.env.GLIMMER_API_PORTS=String(api.address().port);
    await b.invoke('scan');
    await b.invoke('unifiedAccess',true);
    if (shared) await b.invoke('oneShare',true);
    const send=fields=>shared ? chat({model,...fields},{token:b.shareKey(true)}):localPost(b.s.endpoint,model,fields);
    const active=localPost(b.s.endpoint,model,{text_model:'local-a'});
    const messages=[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+png}}]}];
    const named=scenario==='点名失配',fallback=scenario==='启动失败后改选';
    const resolve=b.resolveEngine.bind(b);
    t.mock.method(b,'resolveEngine',async(item,...args)=>{
        attempts.push(item.name);
        if (fallback && item.name===vision.id) throw Error('engine missing');
        return resolve(item,...args);
    });
    const count=scenario==='并发改选'?3:1;
    let queued;
    try {
        await wait(()=>calls.length===1);
        queued=Promise.all(Array.from({length:count},()=>send({messages,...(named && {text_model:vision.id})})));
        await wait(()=>b.oneJobs.waiting.length===count);
        rows=[fallback ? vision:{...vision,capabilities:['completion']},{...vision,id:'Vega-7B'}];
        assert.equal(await b.scan(),true);
    } finally {hold.resolve();}
    assert.equal((await active).status,200);
    assert.deepEqual((await queued).map(r=>r.status),Array(count).fill(named ? 404:200));
    assert.deepEqual(attempts,named ? []:fallback ? [vision.id,'Vega-7B']:['Vega-7B']);
    assert.deepEqual(forwarded,named ? []:Array(count).fill('Vega-7B'));
    assert.equal(b.s.selected.name,named ? 'local-a':'Vega-7B');
    const target=b.s.models.find(m=>m.name==='Vega-7B');
    assert.equal(b.usage.snapshot(target).periods[2][shared?'lan':'local'].calls,named ? 0:count);
    assert.equal(b.oneJobs.running.size+b.oneJobs.waiting.length,0);
});

test('思考强度偏好跨启动保存，接受有效请求后同步档位，网络发现不泄漏本机分组',async t=>{
    const {b,make,send,chat,calls}=await local(t);
    const base=b.s.endpoint,model=b.s.selected;
    model.capabilities=['文本','思考','工具'];
    b.track.item.capabilities=model.capabilities;
    assert.equal(b.snapshot().reasoningEffort,'auto');
    assert.deepEqual(b.snapshot().reasoningLevels,[]);
    const set=value=>b.invoke('reasoningEffort',{id:model.id,value});
    assert.equal((await set('high')).reasoningEffort,'auto');
    model.reasoningLevels=['none','low','medium','high'];
    model.defaultReasoningLevel='low';
    b.invalidateCatalog();
    assert.deepEqual((await set('high')).reasoningLevels,['low','medium','high']);
    assert.equal(b.snapshot().selected.defaultReasoningLevel,'low');
    assert.equal((await set('xhigh')).reasoningEffort,'high');
    assert.equal((await b.invoke('reasoningEffort','medium')).reasoningEffort,'high');
    const saved=make();
    assert.equal(saved.preferredReasoning(saved.s.models.find(m=>m.id===model.id)),'high');
    const info=require('../Windows/model-routing.cjs').agentConnectionText(b.local.port,b.routingSnapshot());
    assert.ok(info.includes('Glimmer · Windows（glimmer-windows）') && info.includes('Glimmer One'));
    for (const route of ['/models','/opencode.json','/responses','/chat/completions'])
        assert.ok(info.includes(base+'/v1'+route));
    assert.ok(info.includes('local-a') && !info.includes('/images/') && !info.includes('/videos/'));
    const config=await (await fetch(base+'/v1/opencode.json')).json();
    const provider=config.providers['glimmer-windows'];
    assert.equal(provider.settings.baseURL,base+'/v1');
    assert.equal(provider.discovery.format,'openrouter');
    assert.equal((await fetch(base+provider.discovery.path,{headers:{origin:'https://example.com'}})).status,403);
    assert.equal(calls.length,0);
    const localChat=async(route,extra)=>{
        const request={model:model.name,messages:[{role:'user',content:'Hi'}],...extra};
        const r=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)});
        assert.equal(r.status,200,await r.text());
        return calls.at(-1).payload;
    };
    assert.equal((await localChat('/v1/chat/completions')).reasoning_effort,'high');
    assert.equal((await localChat('/v1/chat/completions',{reasoning_effort:'low'})).reasoning_effort,'low');
    assert.equal(b.snapshot().reasoningEffort,'low');
    assert.equal(make().preferredReasoning(model),'low');
    assert.equal((await localChat('/v1/chat/completions',{think:false})).reasoning_effort,'low');
    assert.equal((await localChat('/v1/responses',{input:'Hello',reasoning:{summary:'auto',effort:'medium'}})).reasoning.effort,'medium');
    assert.equal((await set('none')).reasoningEffort,'medium');
    assert.equal((await localChat('/api/chat')).think,'medium');
    assert.equal((await localChat('/api/chat',{think:'HIGH'})).think,'high');
    assert.equal(b.snapshot().reasoningEffort,'high');
    assert.equal((await localChat('/api/chat',{think:false})).think,'high');
    await b.invoke('share',true);
    const remote=await (await send(provider.discovery.path)).json();
    assert.deepEqual(remote.data.map(row=>row.id),[model.name]);
    assert.equal((await send(provider.discovery.path,{token:'invalid'})).status,401);
    assert.equal((await send('/v1/opencode.json')).status,404);
    assert.equal((await chat()).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    assert.equal((await chat({reasoning_effort:'none'})).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    assert.equal((await chat({thinking_budget:256})).status,200);
    assert.equal(calls.at(-1).payload.thinking_budget,256);
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    await set('medium');
    assert.equal((await chat({reasoning:{effort:'low'}})).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,'low');
    assert.equal((await chat()).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,'low');
    assert.equal(make().preferredReasoning(model),'low');
    assert.equal((await chat({chat_template_kwargs:{enable_thinking:false}})).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,'low');
    model.reasoningLevels=['none','on'];
    assert.equal(b.snapshot().reasoningEffort,'auto');
    assert.equal((await chat()).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,undefined);
    assert.deepEqual(calls.at(-1).payload.chat_template_kwargs,{enable_thinking:true});
    assert.equal((await set('on')).reasoningEffort,'auto');
    model.reasoningLevels=['low','medium'];
    assert.equal((await set('auto')).reasoningEffort,'low');
    assert.equal(make().preferredReasoning(model),'low');
});

test('One 点名切换只应用目标模型的偏好，陈旧操作及保存失败都不覆盖当前值',async t=>{
    const {b,chat,calls}=await local(t);
    const [a,other]=b.s.models,model='Glimmer One';
    a.reasoningLevels=['low','high'];
    other.reasoningLevels=['low','medium'];
    const set=(id,value)=>b.invoke('reasoningEffort',{id,value});
    assert.equal((await set(a.id,'high')).reasoningEffort,'high');
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const named=async item=>{
        const r=await chat({model,text_model:item.name},{token:b.shareKey(true)});
        assert.equal(r.status,200,await r.text());
        assert.equal(b.s.selected.id,item.id);
        return calls.at(-1).payload;
    };
    assert.equal((await named(other)).reasoning_effort,'medium');
    assert.equal((await set(a.id,'low')).reasoningEffort,'medium');
    assert.equal((await set(other.id,'low')).reasoningEffort,'low');
    assert.equal((await named(a)).reasoning_effort,'high');
    assert.equal(b.snapshot().reasoningEffort,'high');
    assert.equal((await named(other)).reasoning_effort,'low');
    const response=await localPost(b.s.endpoint,model,{text_model:a.name});
    assert.equal(response.status,200,await response.text());
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
    const write=t.mock.method(b.preferences,'write',()=>{throw new Error('disk full');});
    const state=await set(a.id,'low');
    assert.equal(state.reasoningEffort,'high');
    assert.ok(state.error);
    write.mock.restore();
    assert.equal((await set(a.id,'low')).reasoningEffort,'low');
});

test('内置聊天按当前模型下发原生思考参数，恢复默认仍会启用',async t=>{
    const {b,calls}=await local(t,(_,res)=>res.end(JSON.stringify({message:{role:'assistant',content:'ok'},done:true})));
    const item=b.s.selected;
    item.reasoningLevels=['low','high'];
    for (const [value,expected] of [['high','high'],['low','low'],['auto','high']]) {
        await b.invoke('reasoningEffort',{id:item.id,value});
        assert.equal((await b.invoke('send','hello')).error,'');
        assert.equal(calls.at(-1).payload.think,expected);
    }
});

test('旧版全局强度不会跨模型继承，停机和休眠时修改无需提前唤醒',async t=>{
    const owned={events:[]};
    const {b,calls,make}=await local(t,null,false,owned);
    const item=b.s.selected;
    item.reasoningLevels=['low','high'];
    const old=JSON.parse(fs.readFileSync(b.path,'utf8'));
    fs.writeFileSync(b.path,JSON.stringify({...old,catalogVersion:10,reasoningEffort:'low'}));
    const upgraded=make();
    assert.equal(upgraded.s.catalogReady,false);
    assert.equal(upgraded.preferredReasoning(item),'high');
    const set=value=>b.invoke('reasoningEffort',{id:item.id,value});
    assert.equal((await set('low')).reasoningEffort,'low');
    assert.deepEqual(owned.events,[]);
    await b.invoke('idleEnabled',true);
    await b.invoke('start');
    await b.sleep(b.track);
    assert.equal((await set('high')).sleeping,true);
    assert.deepEqual(owned.events,['load','unload']);
    const response=await localPost(b.s.endpoint,item.name);
    assert.equal(response.status,200,await response.text());
    assert.deepEqual(owned.events,['load','unload','load']);
    assert.equal(calls.at(-1).payload.reasoning_effort,'high');
});

test('共享仅接受已声明的内嵌音视频并过滤外部引用，One 不暴露真实模型列表',async t=>{
    const {b,send,chat,calls}=await local(t);
    const media=[{type:'input_audio',input_audio:{format:'wav',data:'UklGRjAAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQwAAAAAAAAAAAAAAAAAAAA=',extra:1}},
        {type:'video_url',video_url:{url:'data:video/mp4;base64,AAAADGZ0eXAxMjM0AAAADG1vb3YxMjM0AAAADG1kYXQxMjM0',extra:1}}];
    const messages=[{role:'user',content:media}];
    await b.invoke('share',true);
    assert.equal((await chat({messages})).status,400);
    await b.invoke('share',false);
    b.track.item.capabilities=b.s.selected.capabilities=['audio','video','reasoning'];
    b.s.selected.reasoningLevels=['low','xhigh'];
    await b.invoke('reasoningEffort',{id:b.s.selected.id,value:'xhigh'});
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const opts={token:b.shareKey(true)},model='Glimmer One';
    const list=await (await send('/v1/opencode/models',opts)).json();
    assert.deepEqual(list.data.map(m=>m.id),[model]);
    assert.deepEqual(list.data[0].architecture.input_modalities,['text','audio','video','file']);
    for (const url of ['file:///tmp/m.mp4','https://example.org/v.mp4','data:video/mp4;base64,AA==']) {
        assert.equal((await chat({model,messages:[{role:'user',content:[{type:'video_url',video_url:{url}}]}]},opts)).status,400);
    }
    assert.equal(calls.length,0);
    const res=await chat({model,messages},opts);
    assert.equal(res.status,200,await res.text());
    const payload=calls.at(-1).payload;
    assert.equal(payload.reasoning_effort,'xhigh');
    assert.equal(payload.model,'local-a');
    assert.ok(!JSON.stringify(payload).includes('extra'));
});

test('One 本机与网络发现只公布共同档位和可用上下文，旧档位不得静默升档',async t=>{
    const {b,send,chat,calls}=await local(t);
    const [a,other]=b.s.models,model='Glimmer One';
    a.reasoningLevels=['low','high'];
    other.reasoningLevels=['medium','xhigh'];
    other.capabilities=['文本','工具'];
    a.maxContext=32768;
    other.maxContext=16384;
    b.s.actualContext=b.track.actual=8192;
    b.invalidateCatalog();
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const opts={token:b.shareKey(true)};
    const [entry]=(await (await send('/v1/opencode/models',opts)).json()).data;
    assert.equal(entry.context_length,8192);
    assert.deepEqual(entry.reasoning.supported_efforts,[]);
    assert.equal(entry.variants,undefined);
    assert.equal(entry.reasoning_effort,undefined);
    const [shared]=(await (await send('/v1/models',opts)).json()).data;
    assert.equal(shared.context_length,undefined);
    const fields={reasoning_effort:'low',tool_choice:'required'};
    for (const r of [await chat({model,...fields},opts),await localPost(b.s.endpoint,model,fields)]) {
        assert.equal(r.status,422);
        assert.match((await r.json()).error.message,/思考档位/);
    }
    assert.equal(calls.length,0);
    assert.equal(b.s.selected.id,a.id);
    assert.equal((await chat({model,reasoning_effort:'medium'},opts)).status,200);
    assert.equal(calls.at(-1).payload.reasoning_effort,'medium');
    assert.equal(b.s.selected.id,other.id);
    assert.equal(b.snapshot().reasoningEffort,'medium');
});

for (const shared of [false,true]) test((shared?'共享':'本机')+' One 选用明确不支持思考的工具模型时移除思考参数',async t=>{
    const {b,chat,calls}=await local(t);
    const [a,worker]=b.s.models,model='Glimmer One';
    a.reasoningLevels=['low','high'];
    worker.reasoningLevels=[];
    worker.capabilities=['文本','工具'];
    b.invalidateCatalog();
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const fields={tool_choice:'required',reasoning_effort:'low'};
    const result=await (shared ? chat({model,...fields},{token:b.shareKey(true)}) : localPost(b.s.endpoint,model,fields));
    assert.equal(result.status,200);
    const {payload}=calls.at(-1);
    assert.equal(payload.model,worker.name);
    assert.equal(payload.tool_choice,'required');
    assert.equal(Object.hasOwn(payload,'reasoning_effort'),false);
});

for (const shared of [false,true]) test((shared?'共享':'本机')+' One 根据嵌套预算选模并向引擎转发有效预算',async t=>{
    const {b,chat,calls}=await local(t);
    const [a,roomy]=b.s.models,model='Glimmer One';
    a.reasoningLevels=roomy.reasoningLevels=['low','high'];
    a.capabilities=roomy.capabilities=['文本','思考'];
    a.maxContext=b.s.actualContext=b.track.actual=8192;
    roomy.maxContext=32768;
    b.invalidateCatalog();
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    for (const [key,budget,target] of [['thinking',4096,a],['reasoning',16384,roomy]]) {
        const fields={[key]:{budget_tokens:budget,ignored:'x'}};
        const result=await (shared ? chat({model,...fields},{token:b.shareKey(true)}) : localPost(b.s.endpoint,model,fields));
        assert.equal(result.status,200);
        const {payload}=calls.at(-1);
        assert.equal(payload.model,target.name);
        assert.equal(payload[key]?.budget_tokens,budget);
        if (shared) assert.equal(Object.hasOwn(payload[key],'ignored'),false);
    }
});

for (const shared of [false,true]) test((shared?'共享':'本机')+' One 兼容共享预算和冲突的思考指令',async t=>{
    const {b,chat,calls}=await local(t);
    const [a,roomy]=b.s.models,model='Glimmer One';
    a.reasoningLevels=[];
    roomy.reasoningLevels=['low','high'];
    a.capabilities=['文本','工具'];
    roomy.capabilities=['文本','工具','思考'];
    a.maxContext=b.s.actualContext=b.track.actual=8192;
    roomy.maxContext=32768;
    b.invalidateCatalog();
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    for (const [flags,target] of [[{think:false,thinking_budget:128},a],
            [{reasoning:{enabled:false,budget_tokens:128}},a],[{thinking_budget:128},roomy]]) {
        const fields={...flags,tool_choice:'required'};
        const result=await (shared ? chat({model,...fields},{token:b.shareKey(true)}) : localPost(b.s.endpoint,model,fields));
        assert.equal(result.status,200);
        const {payload}=calls.at(-1);
        assert.equal(payload.model,target.name);
        assert.equal(payload.tool_choice,'required');
        assert.equal(payload.thinking_budget,target===roomy?128:undefined);
        assert.equal(payload.reasoning?.budget_tokens,undefined);
    }
});

test('Agent 切档以生成结果为准，校验错误状态与用量相互独立',async t=>{
    const {gateway}=require('./reply-events.json');
    const {b,calls,chat}=await local(t,({messages},res)=>{
        const row=gateway[Number(messages[0].content)];
        res.writeHead(200,{'Content-Type':row.mime || (row.stream?'text/event-stream':'application/json')});
        res.end(row.body.padEnd(row.bytes));
    });
    const item=b.s.selected;
    item.reasoningLevels=['low','high'];
    b.invalidateCatalog();
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const token=b.shareKey(true);
    for (const mode of ['lan','Glimmer One',item.name]) {
        for (const [i,row] of gateway.entries()) {
            await b.invoke('reasoningEffort',{id:item.id,value:'high'});
            const before=(await b.usageReport(false)).periods[2].total;
            const fields={messages:[{role:'user',content:String(i)}],reasoning_effort:'low',stream:!!row.stream};
            if ('include' in row) fields.stream_options={include_usage:row.include};
            const result=await (mode==='lan'?chat({model:'Glimmer One',...fields},{token}):localPost(b.s.endpoint,mode,fields));
            const text=await result.text(),label=mode+' #'+i;
            assert.equal(calls.at(-1).payload.reasoning_effort,'low',label);
            assert.equal(result.status,row.status,label);
            if (row.status>=400 || row.error) assert.match(text,/error/,label);
            if (mode!==item.name) assert.doesNotMatch(text,/private-path/,label);
            assert.equal(b.snapshot().reasoningEffort,row.accept?'low':'high',label);
            const after=(await b.usageReport(false)).periods[2].total;
            assert.equal(after.calls,before.calls+Number(!!row.meter),label);
            for (const field of row.keep ?? []) assert(text.includes(field),label+' lost '+field);
            if (row.counts) {
                const diff=key=>(after[key] ?? 0)-(before[key] ?? 0);
                assert.deepEqual(['input','output','cache'].map(diff),row.counts,label);
                assert.equal(diff('unassigned'),0,label);
            }
            if (row.protocolError) {
                assert.match(text,/"error":/,label);
                assert.doesNotMatch(text,/private-path|\[DONE\]/,label);
            }
            if ('include' in row) {
                for (const field of ['prompt_tokens','total_completion_time_sec']) assert.equal(text.includes(field),row.include,label);
                assert.match(text,/"ok"[\s\S]*\[DONE\]/,label);
                assert.equal(after.timedTokens-before.timedTokens,10,label);
                assert.equal(after.seconds-before.seconds,0.5,label);
            }
        }
    }
});

test('Agent 切档仅在引擎接受后记住，不能被失败请求、迟到响应和旧模型覆盖',async t=>{
    const replies=[];
    const {b,calls,events,make,chat}=await local(t,(_,res)=>replies.push(status=>{
        res.writeHead(status,{'content-type':'application/json'});
        res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
    }));
    const [item,other]=b.s.models,model='Glimmer One';
    item.reasoningLevels=['low','medium','high'];
    other.reasoningLevels=['low','high'];
    b.invalidateCatalog();
    const set=value=>b.invoke('reasoningEffort',{id:item.id,value});
    await set('high');
    await b.invoke('unifiedAccess',true);
    await b.invoke('oneShare',true);
    const token=b.shareKey(true),current=()=>b.snapshot().reasoningEffort;
    const issue=async (level,target=item,remote=false)=>{
        const index=replies.length;
        const fields={text_model:target.name,reasoning_effort:level};
        const request=remote ? chat({model,...fields},{token}):localPost(b.s.endpoint,model,fields);
        await wait(()=>replies[index]);
        return async (status=200)=>{
            replies[index](status);
            const r=await request;
            await r.text();
            return r.status;
        };
    };
    const first=await issue('LOW',item,true);
    assert.equal(current(),'high');
    assert.equal(calls[0].payload.reasoning_effort,'low');
    assert.equal(await first(),200);
    assert.equal(current(),'low');
    assert.equal(events.findLast(e=>e?.reasoningEffort)?.reasoningEffort,'low');
    assert.equal(make().preferredReasoning(item),'low');
    assert.equal((await chat({model,reasoning_effort:'medium'},{token:'invalid'})).status,401);
    assert.equal(await (await issue('high'))(503),503);
    assert.equal(current(),'low');
    const slow=await issue('high');
    const fast=await issue('medium');
    assert.equal(await fast(),200);
    assert.equal(await slow(),200);
    assert.equal(current(),'medium');
    const pending=await issue('high');
    assert.equal((await set('medium')).reasoningEffort,'medium');
    await pending();
    assert.equal(current(),'medium');
    await (await issue(undefined))();
    assert.equal(calls.at(-1).payload.reasoning_effort,'medium');
    await (await issue('low',other,true))();
    assert.equal(b.s.selected.id,other.id);
    assert.equal(current(),'low');
    assert.equal(make().preferredReasoning(other),'low');
    await (await issue(undefined))();
    assert.equal(b.s.selected.id,item.id);
    assert.equal(current(),'medium');
    const write=t.mock.method(b.preferences,'write',()=>{throw new Error('disk full');});
    await (await issue('low'))();
    assert.equal(current(),'medium');
    assert.ok(b.s.error);
    write.mock.restore();
    assert.equal(make().preferredReasoning(item),'medium');
});
