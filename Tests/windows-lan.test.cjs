'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const os=require('node:os');
const http=require('node:http');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {Backend}=require('../Windows/backend.cjs');
const {network,onSubnet}=require('../Windows/lan.cjs');

const privateAddress='192.168.45.12';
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
async function local(t, answer, autostart=true, owned) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-local-'));
    const events=[],devices=[],calls=[];
    let interfaces=wifi(), peer='192.168.45.89', base='', busy=false;
    const engine=http.createServer(async (req,res)=>{
        let body='';
        for await(const data of req) body+=data;
        const reply=obj=>res.end(JSON.stringify(obj));
        switch (req.url) {
            case '/api/tags':return reply({models:[{name:'local-a',size:1000},{name:'local-b',size:1000}]});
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
            case '/v1/responses':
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
    const attempts=[];
    t.mock.method(http.Server.prototype,'listen',function(options) {
        if (options.host==='127.0.0.1') return listen.call(this,options);
        assert.equal(options.host,privateAddress);
        attempts.push(options.port);
        if (busy && options.port===11434) {
            queueMicrotask(()=>this.emit('error',Object.assign(new Error('busy'),{code:'EADDRINUSE'})));
            return this;
        }
        this.prependOnceListener('listening',()=>{base='http://127.0.0.1:'+this.address().port;});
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
            notify:(event,s)=>event==='shareDevices' ? devices.push(s):events.push(s)});
        instances.push(instance);
        return instance;
    };
    const b=make();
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
    const send=(route,{method,body,token=b.shareKey(),headers={},signal}={})=>fetch(base+route,{
        method:method || (body?'POST':'GET'),
        headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json',...headers},
        signal,body:body?JSON.stringify(body):undefined
    });
    const chat=(body={},opts={})=>send('/v1/chat/completions',{...opts,body:{model:'local-a',messages:[{role:'user',content:'hello'}],...body}});
    return {b,make,safeStorage,vault,send,chat,events,devices,calls,dir,attempts,base:()=>base,
        peer:p=>peer=p,nic:n=>interfaces=n,conflict:()=>busy=true};
}

test('统一接入固定本机入口，模型别名随选择切换，独立归属用量，端口冲突不顺延',async t=>{
    const {b,make,send,chat,calls}=await local(t);
    const alias='Glimmer Current',base=b.s.endpoint;
    const ids=async()=> (await (await fetch(base+'/v1/models')).json()).data.map(row=>row.id);
    const post=async(model,route='/v1/chat/completions')=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model,messages:[{role:'user',content:'ok'}]})});
    assert.deepEqual(await ids(),['local-a']);
    assert.equal((await post(alias)).status,404);
    assert.equal((await b.invoke('unifiedAccess',1)).unifiedAccess,false);
    const port=Number(new URL(base).port);
    assert.equal((await b.invoke('unifiedAccess',true)).unifiedPort,port);
    assert.deepEqual(await ids(),['local-a',alias]);
    assert.deepEqual((await (await fetch(base+'/api/tags')).json()).models.map(m=>m.name),['local-a',alias]);
    await b.invoke('share',true);
    assert.deepEqual((await (await send('/v1/models')).json()).data.map(m=>m.id),['local-a']);
    assert.equal((await chat({model:alias})).status,400);
    await (await post(alias+':latest','/api/chat')).text();
    await (await post('local-a')).text();
    await b.invoke('idleMinutes',5);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    assert(!b.s.sleeping && b.s.borrowed);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,2);
    assert.equal((await b.invoke('select',b.s.models.find(m=>m.name==='local-b').id)).endpoint,base);
    assert.deepEqual(await ids(),['local-b',alias]);
    await (await post(alias)).text();
    assert.deepEqual(calls.map(c=>c.payload.model),['local-a','local-a','local-b']);
    assert.equal((await b.usageReport(false)).periods[2].local.calls,1);
    await b.invoke('quit');
    const other=make();
    const state=await other.invoke('initialize');
    assert.equal(state.unifiedPort,port);
    assert.equal(state.idleMinutes,5);
    assert.equal(state.idleEnabled,true);
    const taken=http.createServer();
    taken.listen({host:'127.0.0.1',port});
    await once(taken,'listening');
    t.after(()=>taken.close());
    const failed=await other.invoke('start');
    assert.equal(failed.phase,'off');
    assert.match(failed.error,new RegExp(port+'.*占用'));
    assert.equal(failed.endpoint,base);
    assert.equal((await other.invoke('unifiedAccess',false)).unifiedPort,null);
    assert.notEqual((await other.invoke('start')).endpoint,base);
});

test('休眠保留监听与授权，查询和无效请求不唤醒，内置、本机、共享并发请求只触发一次加载',async t=>{
    const owned={events:[]};
    let finish;
    const {b,send,chat}=await local(t,({messages},res)=>{
        if (messages[0].content==='hold') {finish=()=>res.end('{"choices":[{}]}');return;}
        res.end('{"done":true,"message":{"content":"ok"},"usage":{"prompt_tokens":2,"completion_tokens":1}}');
    },true,owned);
    const base=b.s.endpoint;
    const post=(body,route='/v1/chat/completions')=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const model='Glimmer Current',messages=[{role:'user',content:'ok'}];
    assert.equal((await b.invoke('idleMinutes',1)).idleMinutes,15);
    await b.invoke('unifiedAccess',true);
    const share=await b.invoke('share',true);
    const key=b.shareKey();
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
    assert(b.s.sleeping && b.s.sharing);
    assert.deepEqual(owned.events,['load','unload']);
    assert.equal((await send('/v1/models')).status,200);
    assert.equal((await chat({},{token:'wrong'})).status,401);
    assert.equal((await chat({messages:[]})).status,400);
    assert.equal((await post({model:'foreign',messages})).status,404);
    assert.equal((await post({model,messages:[]})).status,400);
    assert.equal((await post({model},'/api/show')).status,503);
    assert.deepEqual(await (await fetch(base+'/api/ps')).json(),{models:[]});
    assert(b.s.sleeping);
    const latch=Promise.withResolvers();
    owned.wait=latch.promise;
    const calls=[post({model,messages}),chat(),b.invoke('send','hello')];
    await wait(()=>b.s.waking && b.lan.busy && b.track.closeLocal.busy() && owned.events.length===3);
    assert.equal(b.snapshot().shareDevices,1);
    latch.resolve();
    const [one,two,state]=await Promise.all(calls);
    await Promise.all([one.text(),two.text()]);
    assert.equal(one.status,200);
    assert.equal(two.status,200);
    assert.equal(state.turns.at(-1).content,'ok');
    assert.deepEqual(owned.events,['load','unload','load']);
    assert.equal(b.s.endpoint,base);
    assert.equal(b.shareKey(),key);
    assert.equal(b.s.shareURL,share.shareURL);
    assert(!b.s.sleeping && !b.s.waking);
    const usage=(await b.usageReport(false)).periods[2];
    assert.equal(usage.local.calls,2);
    assert.equal(usage.lan.calls,1);
    const active=chat({messages:[{role:'user',content:'hold'}]});
    await wait(()=>finish);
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
    assert.deepEqual(attempts,[11434,11435]);
    assert.equal(state.shareURL,'http://'+privateAddress+':11435/v1');
    assert.equal(state.shareModel,'local-a');
    const token=b.shareKey();
    assert.equal(Buffer.from(token,'base64url').length,32);
    assert.equal((await send('/v1/models',{token:'wrong'})).status,401);
    assert.equal((await send('/v1/models',{headers:{Authorization:token}})).status,401);
    const models=await (await send('/v1/models')).json();
    assert.deepEqual(models.data.map(m=>m.id),['local-a']);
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

test('网络变更、切换、停止和退出均撤销共享，保持本机服务独立',async t=>{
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
    await b.invoke('stop');
    assert.equal(b.shareKey(),'');
    assert.equal(b.snapshot().sharing,false);
    assert.equal(b.snapshot().shareEnabled,true);
    assert.equal((await b.invoke('start')).sharing,true);
    await b.invoke('quit');
    assert.equal(b.shareKey(),'');
    assert.equal(b.snapshot().sharing,false);
});

test('每个模型单独记住开关，停机和加载时可更改，仅在就绪时恢复，共用本机密钥',async t=>{
    const {b,make,attempts,vault,send,events}=await local(t,null,false);
    const [a,other]=b.snapshot().models;
    const armed=await b.invoke('share',true);
    assert.equal(armed.phase,'off');
    assert.equal(armed.shareEnabled,true);
    assert.equal(armed.sharing,false);
    assert.equal(b.shareKey(),'');
    assert.equal(attempts.length,0);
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
    assert.equal(found.sharing,false);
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
    assert.ok(events.every(s=>!s.sharing || (s.shareEnabled && s.phase==='ready' && s.shareURL && s.shareModel)));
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
    assert.deepEqual(attempts,[]);
    assert.equal((await fresh.invoke('start')).sharing,true);
    assert.equal(fresh.shareKey(),first);
    await fresh.invoke('stop');
    const reset=await fresh.invoke('resetShareKey');
    assert.equal(reset.shareEnabled,true);
    assert.equal(reset.sharing,false);
    assert.deepEqual(attempts,[11434]);
    nic({});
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

test('同名不同来源模型不继承共享偏好，加载中关停可阻止自动监听',async t=>{
    const {b,dir,attempts}=await local(t,null,false);
    const a=b.snapshot().selected;
    await b.invoke('share',true);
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
    fs.writeFileSync(path.join(dir,'Models',a.name+'.gguf'),gguf);
    const {models}=await b.invoke('scan');
    const other=models.find(m=>m.name===a.name && m.id!==a.id);
    assert.equal((await b.invoke('select',other.id)).shareEnabled,false);
    assert.equal((await b.invoke('select',a.id)).shareEnabled,true);
    const starting=b.invoke('start');
    assert.equal(b.snapshot().phase,'loading');
    await b.invoke('share',false);
    assert.equal((await starting).sharing,false);
    assert.deepEqual(attempts,[]);
});

test('正在开启监听时重置或停止，不会恢复旧密钥或遗留端口',async t=>{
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
    assert.equal(b.snapshot().sharing,false);
    assert.equal(b.snapshot().shareBusy,false);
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

test('首次成功共享后独立保存端口，重启复用，已固定的端口被占用时不漂移',async t=>{
    const {b,make,attempts,conflict,dir}=await local(t);
    conflict();
    const first=await b.invoke('share',true);
    assert.match(first.shareURL,/:11435\/v1$/);
    await b.invoke('quit');
    const next=make();
    await next.invoke('initialize');
    assert.equal((await next.invoke('start')).shareURL,first.shareURL);
    assert.deepEqual(attempts,[11434,11435,11435]);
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
    assert.deepEqual(attempts,[11434,11435,11435,11434]);
});

test('Responses API 普通和流式按实际终态计量，保留截断时返回的用量',async t=>{
    const {b}=await local(t,({stream,input},res)=>{
        const response={status:input.status,error:null,usage:input.metrics ?
            {input_tokens:6,output_tokens:2,input_tokens_details:{cached_tokens:1}}:null};
        if (!stream) return res.end(JSON.stringify(response));
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.end('data: '+JSON.stringify({type:'response.'+input.status,response})+'\n\n');
    });
    let calls=0,reported=0;
    for (const stream of [true,false]) for (const status of ['completed','incomplete','failed','cancelled','queued','in_progress']) {
        for (const metrics of [true,false]) {
            const res=await fetch(b.snapshot().endpoint+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({stream,input:{status,metrics}})});
            assert.equal(res.status,200);
            assert.match(await res.text(),new RegExp(status));
            if (status==='completed' || (status==='incomplete' && metrics)) {
                calls++;
                if (metrics) reported++;
            }
            const total=(await b.usageReport(false)).periods[2].local;
            assert.deepEqual([total.calls,total.reported,total.input,total.output,total.cache],[calls,reported,5*reported,2*reported,reported]);
        }
    }
});
