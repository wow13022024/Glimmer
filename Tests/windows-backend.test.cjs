'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {Backend}=require('../Windows/backend.cjs');
const {setTimeout:delay}=require('node:timers/promises');

function file(root,rel,bytes) {
    const p=path.join(root,rel);
    fs.mkdirSync(path.dirname(p),{recursive:true});
    fs.writeFileSync(p,bytes);
    return p;
}

async function service(t, respond) {
    const server=http.createServer(async (req,res)=>{
        let body='';
        for await (const c of req) body+=c;
        const json=obj=>res.end(JSON.stringify(obj));
        respond(req.url,body?JSON.parse(body):null,json,res);
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    return server.address().port;
}

async function fixture(t, ollama, studio) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'微光 Windows '));
    const no=(_url,_body,_json,res)=>res.writeHead(404).end();
    const ports={ollama:await service(t,ollama||no),studio:await service(t,studio||no)};
    const opts={dataDir:path.join(home,'prefs'),resourcesDir:home,home,ports,env:{}};
    const b=new Backend(opts);
    t.after(async()=>{await b.invoke('quit');fs.rmSync(home,{force:true,recursive:true});});
    return {b,home,opts};
}

test('本机目录、分卷、云端过滤、刷新不闪、偏好、无引擎时给出提示',async t=>{
    const {b,home,opts}=await fixture(t);
    const folder=path.join(home,'自选资料');
    file(folder,'a.gguf','GGUFtest');
    file(folder,'mmproj-vision.gguf','GGUF');
    file(folder,'garbage.gguf','text');
    file(folder,'b-00001-of-00002.gguf','GGUF');
    file(folder,'b-00002-of-00002.gguf','GGUF');
    for (const tag of ['latest','cloud','8b-cloud']) {
        file(home,'.ollama/models/manifests/registry.ollama.ai/library/qwen/'+tag,
            JSON.stringify({layers:[{size:7000000000}]}));
    }
    const state=await b.invoke('scan');
    assert.deepEqual(state.models.map(i=>i.name),['qwen:latest']);
    const added=await b.invoke('addFolder',folder);
    assert.deepEqual(added.models.map(m=>m.name),['a','b-00001-of-00002','qwen:latest']);
    const item=added.models[0];
    await b.invoke('select',item.id);
    await b.invoke('context',16);
    await b.invoke('context',2048);
    const b2=new Backend(opts);
    const restored=await b2.invoke('scan');
    assert.equal(restored.context,16);
    assert.equal(restored.selected.id,item.id);
    const states=[];
    b2.notify=(_,s)=>states.push(s);
    await b2.invoke('scan');
    assert.ok(states.every(s=>s.selected.id===item.id && s.phase==='off'));
    assert.match((await b2.invoke('start')).error,/llama-server/);
    await b2.invoke('removeFolder',folder);
    assert.ok(fs.existsSync(item.path));
    await b2.invoke('quit');
});

test('Ollama 总大小含配置层，同名同大小只出现一次，同名不同大小均保留',async t=>{
    let online=true;
    const {b,home}=await fixture(t,(url,_,json)=>json({models:online ? [
        {name:'local:a',size:1409},{name:'local:b',size:1500}
    ]:[]}));
    const digest='a'.repeat(64);
    file(home,'.ollama/models/blobs/sha256-'+digest,
        JSON.stringify({max_position_embeddings:4096,text_config:{max_position_embeddings:1048576}}));
    for(const tag of ['a','b']) {
        file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/'+tag,
            JSON.stringify({config:{size:409},layers:[{name:'draft/config.json',size:10},
                {name:'config.json',size:990,digest:'sha256:'+digest}]}));
    }
    const {models,contextOptions,context}=await b.invoke('scan');
    assert.deepEqual(contextOptions,[8,16,32,64,128,256,512,1024]);
    assert.ok(context<=32);
    assert.deepEqual(models.filter(m=>m.name==='local:a').map(m=>m.backend),['Ollama 服务']);
    assert.deepEqual(models.filter(m=>m.name==='local:b').map(m=>m.size).sort(),[1409,1500]);
    for (const item of models.filter(m=>m.backend==='Ollama 服务')) b.usage.record(item,'lan',null);
    online=false;
    for (const item of (await b.invoke('scan')).models) {
        await b.invoke('select',item.id);
        assert.equal((await b.usageReport(false)).periods[2].lan.calls,item.name==='local:a' ? 1:0);
    }
});

test('GGUF 读取上下文时跳过字符串数组，截断的头部回退原四档',async t=>{
    const {b,home}=await fixture(t);
    const u32=n=>{const buf=Buffer.alloc(4);buf.writeUInt32LE(n);return buf;};
    const u64=n=>Buffer.concat([u32(n),u32(0)]);
    const str=s=>Buffer.concat([u64(s.length),Buffer.from(s)]);
    const header=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(0),u64(3),
        str('general.architecture'),u32(8),str('llama'),
        str('tokenizer.ggml.tokens'),u32(9),u32(8),u64(1),str('llama.context_length'),
        str('llama.context_length'),u32(4),u32(4096)]);
    const tagged=Buffer.concat([header,str('tokenizer.chat_template'),u32(8),str('tools tool_calls enable_thinking')]);
    tagged.writeBigUInt64LE(4n,16);
    file(home,'Models/a.gguf',tagged);
    file(home,'Models/b.gguf',header.subarray(0,-1));
    const first=await b.invoke('scan');
    assert.deepEqual(first.contextOptions,[4]);
    assert.deepEqual(first.selected.capabilities,['文本','工具','思考']);
    assert.equal(first.context,4);
    assert.equal((await b.invoke('context',8)).context,4);
    assert.deepEqual((await b.invoke('select',first.models[1].id)).contextOptions,[8,16,32,64]);
});

test('只查询当前服务模型的上限，精确保存并传递非整 K 档，加载前重新检查',async t=>{
    const calls=[],loads=[];
    let limit=98000;
    const {b,opts}=await fixture(t,(url,data,json)=>{
        if (url==='/api/tags') return json({models:[{name:'a',size:100},{name:'b',size:200}]});
        if (url==='/api/show') {
            calls.push(data.model);
            return json({model_info:{'general.architecture':'llama','llama.context_length':limit}});
        }
        if (url==='/api/ps') return json({models:loads.length ? [{name:'a',context_length:loads.at(-1)}]:[]});
        if (url==='/api/generate' && data.options) loads.push(data.options.num_ctx);
        json({});
    },(url,data,json)=>json({models:[{type:'llm',key:'studio',max_context_length:131072,
        loaded_instances:[{id:'online',config:{context_length:4096}}]}]}));
    const start=await b.invoke('scan');
    assert.deepEqual(calls,['a']);
    assert.deepEqual(start.contextOptions,[8,16,32,64,limit/1024]);
    await b.invoke('context',limit/1024);
    const restored=new Backend(opts);
    assert.equal((await restored.invoke('scan')).context,limit/1024);
    await restored.invoke('quit');
    await b.invoke('start');
    await b.invoke('stop');
    assert.deepEqual(loads,[98000]);
    loads.length=0;
    limit=4096;
    assert.equal((await b.invoke('start')).context,4);
    assert.deepEqual(loads,[4096]);
    await b.invoke('stop');
    const studio=await b.invoke('select',start.models.find(m=>m.name==='studio').id);
    assert.deepEqual(studio.contextOptions,[8,16,32,64,128]);
    assert.equal((await b.invoke('start')).actualContext,4096);
});

test('接管已加载模型，LM Studio 切换与流式解码，只卸载本应用加载的实例',async t=>{
    const calls=[];
    const {b,opts}=await fixture(t,(url,data,json,res)=>{
        calls.push(url);
        if(url==='/api/tags') return json({models:[{name:'qwen4:fixture',size:100},{name:'cloud:cloud',size:100}]});
        if(url==='/api/show') return json({capabilities:['completion']});
        if(url==='/api/ps') return json({models:[{name:'qwen4:fixture',context_length:4096}]});
        if(url==='/api/chat') {
            assert.equal(data.options,undefined);
            assert.equal(data.think,'high');
            res.write('{"message":{"thinking":"test","content":""}}\n');
            res.write('{"message":{"content":"早"}}\n');
            return res.end('{"message":{"content":"安"},"done":true,"prompt_eval_count":100,"prompt_eval_cached_count":70,"eval_count":20,"eval_duration":500000000}\n');
        }
        res.writeHead(404).end();
    },(url,data,json,res)=>{
        calls.push(url);
        if(url==='/api/v1/models') return json({models:[{key:'fixture',type:'llm',loaded_instances:[]},{type:'embedding',key:'skip'}]});
        if(url==='/api/v1/models/load') {
            assert.equal(data.context_length,16384);
            return json({instance_id:'new-instance'});
        }
        if(url==='/v1/chat/completions') {
            assert.equal(data.model,'new-instance');
            assert.equal(data.think,undefined);
            assert.equal(data.messages.length,1);
            res.write('data: {"choices":[{"delta":{"content":"test');
            assert.equal(data.stream_options.include_usage,true);
            res.end(' ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n');
            return;
        }
        if(url==='/api/v1/models/unload') {
            assert.equal(data.instance_id,'new-instance');
            return json(data);
        }
        res.writeHead(404).end();
    });
    const {models}=await b.invoke('scan');
    assert.equal(models.length,2);
    const ol=models.find(m=>m.name==='qwen4:fixture'), lm=models.find(m=>m.name==='fixture');
    await b.invoke('select',lm.id);
    await b.invoke('context',16);
    await b.invoke('select',ol.id);
    const ready=await b.invoke('start');
    assert.equal(ready.borrowed,true);
    assert.equal(ready.readySince,null);
    assert.equal(ready.actualContext,4096);
    const chat=await b.invoke('send','私密消息');
    assert.equal(chat.turns[1].content,'早安');
    const switched=await b.invoke('select',lm.id);
    assert.equal(switched.phase,'ready');
    assert.equal(switched.turns.length,0);
    const reply=await b.invoke('send','hello');
    assert.equal(reply.turns[1].content,'test ok');
    const usage=(await b.usageReport(false)).periods[2];
    assert.deepEqual(usage.total,{calls:1,reported:1,input:10,output:5,cache:0,seconds:0,timedTokens:0});
    const restored=new Backend(opts);
    assert.equal((await restored.usageReport(false)).periods[2].total.calls,0);
    await restored.invoke('scan');
    assert.deepEqual((await restored.usageReport(false)).periods[2],usage);
    await restored.invoke('quit');
    assert.ok(!fs.readFileSync(path.join(opts.dataDir,'usage.json'),'utf8').includes('私密消息'));
    await b.invoke('select',ol.id);
    assert.deepEqual((await b.usageReport(false)).periods[2].total,
        {calls:1,reported:1,input:30,output:20,cache:70,seconds:0.5,timedTokens:20});
    const done=await b.invoke('stop');
    assert.equal(done.phase,'off');
    assert.equal(done.turns[1].content,'早安');
    assert.equal(calls.filter(p=>p==='/api/v1/models/unload').length,1);
    assert.ok(!calls.includes('/api/generate'));
    assert.ok(!fs.readFileSync(path.join(opts.dataDir,'Glimmer.log'),'utf8').includes('私密消息'));
});

test('Ollama 本地服务加载、取消对话和停止实例',async t=>{
    const payloads=[];
    let chatBegan;
    const waiting=new Promise(r=>{chatBegan=r;});
    const {b}=await fixture(t,(url,data,json,res)=>{
        if(url==='/api/tags') return json({models:[{name:'local',size:100}]});
        if(url==='/api/show') return json({});
        if(url==='/api/ps') return json({models:payloads.length ? [{name:'local',context_length:8192}]:[]});
        if(url==='/api/generate') {payloads.push(data);return json({});}
        if(url==='/api/chat') {assert.equal(data.think,undefined);chatBegan();return;}
        res.writeHead(404).end();
    });
    await b.invoke('scan');
    await b.invoke('context',8);
    await b.invoke('start');
    const sending=b.invoke('send','long');
    await waiting;
    await b.invoke('cancel');
    const cancelled=await sending;
    assert.deepEqual(cancelled.turns,[]);
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
    assert.equal(cancelled.error,'');
    await b.invoke('quit');
    assert.equal(payloads[0].options.num_ctx,8192);
    assert.deepEqual(payloads[1],{model:'local',keep_alive:0});
});

test('对话中断保留正文，兼容无换行的末帧与 SSE 元数据，空回复和手动停止各自处理', {timeout:5000},async t=>{
    const reply=(data,res,ollama)=>{
        const prompt=data.messages.at(-1).content;
        const done=prompt==='重试' || prompt==='空';
        const content=prompt==='空'?'':done?'完整':'半截';
        if (ollama) {
            res.write(JSON.stringify({message:{content},done}));
        } else {
            res.write(': keep-alive\r\nevent: message\r\nid: q1\r\nretry: 1000\r\n');
            res.write('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:done?'stop':null}]})+'\r\n\r\n');
        }
        if (prompt==='截断') res.end(ollama?'\n{"message":':'data: {"choices":');
        else if (prompt!=='取消') res.end();
        else if (ollama) res.write('\n');
    };
    const {b}=await fixture(t,(url,data,json,res)=>{
        if (url==='/api/tags') return json({models:[{name:'local',size:100}]});
        if (url==='/api/show') return json({});
        if (url==='/api/ps') return json({models:[{name:'local'}]});
        if (url==='/api/chat') return reply(data,res,true);
        res.writeHead(404).end();
    },(url,data,json,res)=>{
        if (url==='/api/v1/models') return json({models:[{key:'studio',type:'llm',loaded_instances:[{id:'borrowed'}]}]});
        if (url==='/v1/chat/completions') return reply(data,res,false);
        res.writeHead(404).end();
    });
    const {models}=await b.invoke('scan');
    assert.equal(models.length,2);
    for (const item of models) {
        await b.invoke('select',item.id);
        await b.invoke('start');
        for (const prompt of ['缺结束标记','截断']) {
            const interrupted=await b.invoke('send',prompt);
            assert.equal(interrupted.turns.at(-1).content,'半截');
            assert.match(interrupted.error,/回复中断/);
            assert.equal(interrupted.generating,false);
        }
        const completed=await b.invoke('send','重试');
        assert.equal(completed.error,'');
        assert.equal(completed.turns.at(-1).content,'完整');
        const empty=await b.invoke('send','空');
        assert.match(empty.error,/未收到文本回复/);
        assert.deepEqual(empty.turns,completed.turns);
        const partial=new Promise(resolve=>{
            b.notify=(_,state)=>{if (state.generating && state.turns.at(-1)?.content==='半截') resolve();};
        });
        const sending=b.invoke('send','取消');
        await partial;
        await b.invoke('cancel');
        const cancelled=await sending;
        assert.equal(cancelled.error,'');
        assert.equal(cancelled.turns.at(-1).content,'半截');
        await b.invoke('stop');
    }
});

for (const studio of [false,true]) {
    test(`${studio?'LM Studio':'Ollama'} 外部服务加载期间停止，只卸载本次加载的实例`,{timeout:5000},async t=>{
        const released=[];
        let loading;
        const began=new Promise(resolve=>{loading=resolve;});
        const serve=(url,data,json,res)=>{
            if (url==='/api/tags') return json({models:[{name:'local',size:100}]});
            if (url==='/api/show') return json({});
            if (url==='/api/ps') return json({models:[]});
            if (url==='/api/v1/models') return json({models:[{key:'local',type:'llm'}]});
            if (url==='/api/v1/models/unload' || (url==='/api/generate' && data.keep_alive===0)) {
                released.push(data);
                return json({});
            }
            if (url==='/api/v1/models/load' || url==='/api/generate') return loading(json);
            res.writeHead(404).end();
        };
        const {b}=studio?await fixture(t,null,serve):await fixture(t,serve);
        await b.invoke('scan');
        const starting=b.invoke('start');
        const finish=await began;
        const stopping=b.invoke('stop');
        finish(studio?{instance_id:'fresh-id'}:{done:true});
        const [started,stopped]=await Promise.all([starting,stopping]);
        assert.equal(started.phase,'off');
        assert.equal(stopped.error,'');
        assert.deepEqual(released,[studio?{instance_id:'fresh-id'}:{model:'local',keep_alive:0}]);
    });
}

test('本地服务重定向不会被跟随',async t=>{
    let hits=0;
    const other=await service(t,(_,__,json)=>{hits++;json({models:[]});});
    const {b}=await fixture(t,(_,__,___,res)=>res.writeHead(302,{location:'http://127.0.0.1:'+other+'/'}).end());
    const state=await b.invoke('scan');
    assert.equal(hits,0);
    assert.equal(state.models.length,0);
});

test('用真实本机子进程模拟 GGUF 服务，验证端口回退、启动中止及停止', {skip:process.platform==='win32'}, async t=>{
    const {b,home,opts}=await fixture(t);
    const engine=file(home,'Engine/Ollama/lib/ollama/llama-server.exe',`#!/usr/bin/env node
const http = require('node:http')
const port = Number(process.argv[process.argv.indexOf('--port')+1])
if (!process.argv.includes('--offline') || process.env.HF_HUB_OFFLINE !== '1') process.exit(2)
http.createServer((req,res)=>res.end(JSON.stringify({default_generation_settings:{n_ctx:8192}}))).listen(port,'127.0.0.1')`);
    fs.chmodSync(engine,0o755);
    opts.env.PATH=path.dirname(process.execPath);
    file(home,'Models/test.gguf','GGUF');
    await b.invoke('scan');
    const starting=b.invoke('start');
    await delay(20);
    await b.invoke('stop');
    assert.equal((await starting).phase,'off');
    const run=await b.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert(run.readySince>0 && run.readySince<=Date.now());
    assert.equal(run.actualContext,8192);
    assert.notEqual(run.endpoint,'http://127.0.0.1:'+opts.ports.ollama);
    const stopped=await b.invoke('stop');
    assert.equal(stopped.phase,'off');
    assert.equal(stopped.readySince,null);
    await assert.rejects(fetch(run.endpoint));
});

test('今日、本月、累计按本机日期分组，OpenCode 只读同名 Ollama 记录，刷新不重复累加',async t=>{
    const {b,home}=await fixture(t,(_url,_data,json)=>json({models:[{name:'local',size:100},{name:'remote',size:120}]}),
        (_url,_data,json)=>json({models:[{key:'local',type:'llm'}]}));
    const {DatabaseSync}=require('node:sqlite');
    const {report,responseCounts}=require('../Windows/usage.cjs');
    const db=new DatabaseSync(file(home,'.local/share/opencode/opencode.db',''));
    db.exec('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
    const insert=db.prepare('INSERT INTO session_message VALUES (?,?,?)');
    for (const [type,providerID,id] of [['assistant','ollama','local'],['compaction','ollama','local'],
        ['user','ollama','local'],['assistant','other','local'],['assistant','ollama','remote']]) {
        insert.run(type,Date.now(),JSON.stringify({model:{id,providerID},tokens:{input:30,output:5,cache:{read:10}},time:type==='assistant'?{firstToken:100,streamed:300}:{},content:'do not store'}));
    }
    db.close();
    const {models}=await b.invoke('scan');
    const local=models.find(m=>m.name==='local' && m.backend==='Ollama 服务');
    await b.invoke('select',local.id);
    for (let i=0;i<2;i++) {
        const day=(await b.usageReport(true)).periods[0];
        assert.equal(day.openCode.calls,2);
        assert.equal(day.openCode.timedTokens/day.openCode.seconds,20);
        assert.equal(day.local.input+day.local.output+day.local.cache,90);
    }
    assert.equal(b.usage.rows.length,0);
    const first=b.usageReport(true);
    await b.invoke('select',models.find(m=>m.name==='remote').id);
    const second=b.usageReport(true);
    await b.invoke('select',models.find(m=>m.backend==='LM Studio').id);
    assert.equal((await b.usageReport(true)).periods[2].total.calls,0);
    await b.invoke('select',local.id);
    const all=await Promise.all([first,second,b.usageReport(true)]);
    assert.deepEqual(all.map(data=>data.periods[2].openCode.calls),[2,1,2]);
    const values=responseCounts({prompt_eval_count:12,eval_count:10,eval_duration:2e9});
    b.usage.record(b.s.selected,'chat',values,new Date(2025,11,31));
    b.usage.record(b.s.selected,'lan',values,new Date(2026,0,1));
    b.usage.record(b.s.selected,'chat',null,new Date(2026,0,3));
    const periods=[0,1,2].map(i=>report(b.usage.rows,i,new Date(2026,0,3)).total);
    assert.deepEqual(periods.map(s=>s.calls),[1,2,3]);
    assert.deepEqual(periods.map(s=>s.reported),[0,1,2]);
    assert.equal(periods[2].timedTokens/periods[2].seconds,5);
    assert.equal(fs.readFileSync(b.usage.file,'utf8').includes('do not store'),false);
});

test('自动统计复用快照，跟踪 OpenCode 数据库和 WAL，跨月及本机写入不重复计数',async t=>{
    const {b,home}=await fixture(t,(_url,_data,json)=>json({models:[{name:'local',size:100}]}));
    await b.invoke('initialize');
    const read=()=>b.usageReport('auto');
    assert.equal((await read()).periods[2].total.calls,0);
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(file(home,'.local/share/opencode/opencode.db',''));
    t.after(()=>db.close());
    t.mock.timers.enable({apis:['Date'],now:new Date(2026,0,31,23,59,59)});
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
    const add=()=>db.prepare('INSERT INTO session_message VALUES (?,?,?)').run('assistant',Date.now(),
        JSON.stringify({model:{id:'local',providerID:'ollama'},tokens:{input:10,output:5}}));
    add();
    const first=await read(),query=b.usage.external;
    assert.deepEqual(first.periods.map(p=>p.total.calls),[1,1,1]);
    assert.equal(await read(),first);
    assert.equal(b.usage.external,query);
    const mtime=fs.statSync(b.usage.db).mtimeMs;
    add();
    assert.equal(fs.statSync(b.usage.db).mtimeMs,mtime);
    const [second,other]=await Promise.all([read(),read()]);
    assert.equal(second.periods[0].openCode.calls,2);
    assert.equal(second,other);
    const walQuery=b.usage.external;
    assert.notEqual(walQuery,query);
    b.usage.record(b.s.selected,'chat',null);
    assert.deepEqual((await read()).periods.map(p=>p.total.calls),[3,3,3]);
    t.mock.timers.tick(2000);
    assert.deepEqual((await read()).periods.map(p=>p.total.calls),[0,0,3]);
    assert.equal(b.usage.external,walQuery);
    b.usage.record(b.s.selected,'lan',null);
    assert.deepEqual((await read()).periods.map(p=>p.total.calls),[1,1,4]);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE');
    assert.equal((await read()).periods[2].total.calls,4);
    add();
    assert.equal((await read()).periods[2].total.calls,5);
    const current=b.usage.external;
    assert.equal((await b.usageReport(true)).periods[2].total.calls,5);
    assert.notEqual(b.usage.external,current);
    assert.equal(b.usage.rows.length,2);
});

test('自动统计在模型切换和退出时取消，数据库暂时不可用时保留同模型结果并允许强制重试',async t=>{
    const {b,home}=await fixture(t,(_url,_data,json)=>json({models:[{name:'one',size:100},{name:'two',size:200}]}));
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(file(home,'.local/share/opencode/opencode.db',''));
    t.after(()=>db.close());
    db.exec('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
    db.prepare('INSERT INTO session_message VALUES (?,?,?)').run('assistant',Date.now(),
        JSON.stringify({model:{id:'one',providerID:'ollama'},tokens:{input:10,output:5}}));
    const {models}=await b.invoke('initialize');
    const select=name=>b.invoke('select',models.find(m=>m.name===name).id);
    const read=()=>b.usageReport('auto');
    await select('one');
    const old=read();
    await select('two');
    assert.equal((await old).unavailable,true);
    assert.equal((await read()).periods[2].total.calls,0);
    await select('one');
    assert.equal((await read()).periods[2].total.calls,1);
    db.exec('BEGIN EXCLUSIVE');
    const blocked=await b.usageReport(true);
    assert.equal(blocked.unavailable,true);
    assert.equal(blocked.periods[2].total.calls,1);
    assert.equal(await read(),blocked);
    db.exec('ROLLBACK');
    assert.equal((await b.usageReport(true)).unavailable,false);
    t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
    const slow=b.usageReport(true);
    t.mock.timers.tick(15000);
    const timeout=await slow;
    assert.equal(timeout.unavailable,true);
    assert.equal(timeout.periods[2].total.calls,1);
    t.mock.timers.tick(59999);
    assert.equal(await read(),timeout);
    t.mock.timers.tick(1);
    assert.equal((await read()).unavailable,false);
    t.mock.timers.reset();
    const quitting=b.usageReport(true);
    await b.invoke('quit');
    assert.equal((await quitting).unavailable,true);
});

test('同名文件独立计量，旧记录仅在同名唯一时合并，切回恢复且不存模型路径',async t=>{
    const {home,opts}=await fixture(t);
    const values={calls:1,reported:1,input:500,output:10,cache:0,seconds:0,timedTokens:0};
    file(opts.dataDir,'usage.json',JSON.stringify([{day:'2026-01-01',model:'local',source:'chat',values}]));
    file(home,'Models/one/local.gguf','GGUFtest');
    const app=new Backend(opts);
    t.after(()=>app.invoke('quit'));
    const read=async()=> (await app.usageReport(true)).periods[2];
    const {selected:first}=await app.invoke('scan');
    assert.equal((await read()).total.input,500);
    app.usage.record(first,'lan',values);
    file(home,'Models/two/local.gguf','GGUFtest');
    const second=(await app.invoke('scan')).models.find(m=>m.id!==first.id);
    assert.equal((await read()).local.calls,0);
    assert.equal((await read()).lan.calls,1);
    await app.invoke('select',second.id);
    assert.equal((await read()).total.calls,0);
    app.usage.record(second,'chat',{...values,input:700});
    assert.equal((await read()).total.input,700);
    await app.invoke('select',first.id);
    assert.equal((await read()).total.input,500);
    assert.equal(app.usage.rows.length,3);
    assert.ok(!fs.readFileSync(app.usage.file,'utf8').includes('local.gguf'));
});

test('首次扫描后缓存空列表，仅手动刷新重新发现，单独添加目录不查询服务',async t=>{
    let queries=0;
    const {b,home,opts}=await fixture(t,(_url,_data,json)=>{queries++;json({models:[]});});
    assert.equal((await b.invoke('initialize')).models.length,0);
    file(home,'.cache/modelscope/hub/added-Q4_K_M.gguf','GGUFtest');
    const restored=new Backend(opts);
    assert.equal((await restored.invoke('initialize')).models.length,0);
    const dir=path.join(home,'fixture');
    file(dir,'manual.gguf','GGUFtest');
    assert.equal((await restored.invoke('addFolder',dir)).models.length,1);
    assert.equal((await restored.invoke('removeFolder',dir)).models.length,0);
    assert.equal(queries,1);
    const result=await restored.invoke('scan');
    assert.equal(queries,2);
    assert(result.selected.badges.includes('Q4_K_M'));
    const reopened=new Backend(opts);
    assert.deepEqual((await reopened.invoke('initialize')).models,result.models);
    assert.equal(queries,2);
});

test('读取磁盘和已选服务模型的功能，去重并保留 LM Studio 的量化和推理信息',async t=>{
    const {b,home}=await fixture(t,(route,_data,json)=>json(route==='/api/tags' ?
        {models:[{name:'a',size:125,max_context_length:4096}]} : {capabilities:['completion','tools','tools','thinking']}),
        (_url,_data,json)=>json({models:[{key:'studio',type:'llm',quantization:{name:'q4_k_m'},
            capabilities:{vision:true,trained_for_tool_use:true,reasoning:{options:['on','off']}}}]}));
    file(home,'Models/nested/manifests/registry.ollama.ai/library/local/latest',
        JSON.stringify({config:{digest:'sha256:'+'a'.repeat(64)},layers:[{size:140}]}));
    file(home,'Models/nested/blobs/sha256-'+'a'.repeat(64),JSON.stringify({capabilities:['completion','vision','audio']}));
    const {selected,models}=await b.invoke('initialize');
    assert.deepEqual(selected.capabilities,['文本','工具','思考']);
    assert.deepEqual(models.find(m=>m.name==='local:latest').capabilities,['文本','视觉','音频']);
    assert.deepEqual(models.find(m=>m.name==='studio').badges,['LM Studio','Q4_K_M']);
    assert.deepEqual(models.find(m=>m.name==='studio').capabilities,['文本','视觉','工具','思考']);
});
