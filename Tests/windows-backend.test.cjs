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

function checkUsagePrivacy(book,text) {
    assert.ok(!fs.readFileSync(book.file,'utf8').includes(text));
    const wal=book.file+'-wal';
    if (fs.existsSync(wal)) assert.ok(!fs.readFileSync(wal,'utf8').includes(text));
}

function engineFile(home,exe='llama-server.exe') {
    const engine=file(home,'Engine/'+exe,'MZ');
    fs.chmodSync(engine,0o755);
    return engine;
}
function gguf(arch='llama',title) {
    const b=Buffer.alloc(title ? 256:128);
    b.write('GGUF');
    b.writeUInt32LE(3,4);
    b.writeBigUInt64LE(1n,8);
    b.writeBigUInt64LE(1n,16);
    b.writeBigUInt64LE(20n,24);
    b.write('general.architecture',32);
    b.writeUInt32LE(8,52);
    b.writeBigUInt64LE(BigInt(arch.length),56);
    b.write(arch,64);
    if (title) {
        b.writeBigUInt64LE(2n,16);
        const offset=64+arch.length;
        b.writeBigUInt64LE(12n,offset);
        b.write('general.name',offset+8);
        b.writeUInt32LE(8,offset+20);
        b.writeBigUInt64LE(BigInt(Buffer.byteLength(title)),offset+24);
        b.write(title,offset+32);
    }
    return b;
}
function layer(size) {return {size,digest:'sha256:'+'b'.repeat(64),mediaType:'application/vnd.ollama.image.tensor'};}
function blob(repo,size) {file(repo,'blobs/sha256-'+'b'.repeat(64),Buffer.alloc(size));}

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

test('GGUF 使用头部的模型名，保留文件别名和量化标签，忽略无效或丢失参数量的名称',async t=>{
    const {b,home,opts}=await fixture(t);
    engineFile(home);
    file(home,'Models/weights-Q4_K_M.gguf',gguf('llama','Llama-3.2-3B-Instruct'));
    file(home,'Models/other.gguf',gguf('llama','title\nexample'));
    file(home,'Models/Llama-3.2-8B.gguf',gguf('llama','Llama'));
    file(home,'Models/DeepSeek-R1-Distill.gguf',gguf('llama','llama.cpp'));
    const check=state=>{
        assert.equal(state.models.length,4);
        const item=state.models.find(m=>m.name==='weights-Q4_K_M');
        assert.equal(item.modelName,'Llama-3.2-3B-Instruct');
        assert(item.badges.includes('Q4_K_M'));
        assert.equal(state.models.filter(m=>m.modelName).length,1);
    };
    check(await b.invoke('initialize'));
    const cached=new Backend(opts);
    t.after(()=>cached.invoke('quit'));
    check(await cached.invoke('initialize'));
});

test('启动逐条修正旧缓存中的引擎标题，保留手动端口和真实的模型别名',async t=>{
    const {b,home,opts}=await fixture(t);
    const {combine}=require('../Windows/service-catalog.cjs');
    engineFile(home);
    file(home,'Models/DeepSeek-R1.gguf',gguf());
    const {selected}=await b.invoke('initialize');
    const api=(id,servicePort,display_name)=>combine([],null,null,{models:[{id,servicePort,display_name,is_loaded:true}]})[0];
    const bad={...api('worker',17781),name:'llama.cpp',id:'本机 API|17781|llama.cpp'};
    const valid=api('Strata',17782,'Qwen4-35B');
    const prefs={...JSON.parse(fs.readFileSync(b.path)),lastId:bad.id,catalog:[bad,valid,{...selected,modelName:'vLLM'}]};
    delete prefs.catalogSlot;
    delete prefs.apiPorts;
    fs.writeFileSync(b.path,JSON.stringify(prefs));
    const app=new Backend(opts);
    t.after(()=>app.invoke('quit'));
    assert.deepEqual([...app.apiPorts],[17781,17782]);
    const state=await app.invoke('initialize');
    assert.deepEqual(state.models.map(m=>m.modelName || m.name),['Qwen4-35B','DeepSeek-R1']);
    assert.equal(state.selected.id,valid.id);
});

test('常用量化拼写归一，保留非量化词和服务声明的精度',()=>{
    const {entry,readMetadata}=require('../Windows/model-metadata.cjs');
    for (const [suffix,expected] of [['ud_q4-k-xl','UD-Q4_K_XL'],['gsq-rco-iq2-ch','GSQ-RCO-IQ2_CH'],
        ['q4-k-m-instruct','Q4_K_M'],['q4_0-4-8','Q4_0_4_8'],['iq3-xxs','IQ3_XXS'],['tq1-0','TQ1_0'],['4-bit','4bit']]) {
        const item=entry('GGUF','Orbit-7b-'+suffix);
        assert.deepEqual(item.badges,['GGUF',expected],suffix);
    }
    for (const suffix of ['ultra','4bitPlus','q4Plus','iq23','instruct','chat','balanced']) {
        assert.deepEqual(entry('GGUF','Orbit-7b-'+suffix).badges,['GGUF'],suffix);
    }
    const item=entry('LM Studio','Orbit-7b-q4-k-m');
    readMetadata(item,{quantization:{name:'q5-k-s'}});
    assert.deepEqual(item.badges,['LM Studio','Q5_K_S']);
    assert.deepEqual(readMetadata(item,{quantization:{name:'CUSTOM-HALF'}}).badges,['LM Studio','CUSTOM-HALF']);
    for (const kind of ['Diffusers','SD.cpp']) assert.deepEqual(entry(kind,'Orbit-abliterated').badges,[kind]);
});

test('Jan 内置目录和 GGUF 量化标记，逐卷验证编号，合并后零分卷可用',async t=>{
    const {b,home,opts}=await fixture(t);
    engineFile(home);
    const dir=path.join(home,'AppData/Roaming/Jan/data/llamacpp/models/org/Chat');
    const field=(name,n,kind=2)=>{
        const data=Buffer.alloc(12+name.length+(kind===2 ? 2:4));
        data.writeBigUInt64LE(BigInt(name.length));data.write(name,8);
        data.writeUInt32LE(kind,8+name.length);
        data.writeUIntLE(n,12+name.length,kind===2 ? 2:4);
        return data;
    };
    const shard=(i,n,quant=15)=>{
        const base=gguf().subarray(0,i ? 24:69);
        base.writeBigUInt64LE(i ? 2n:4n,16);
        return Buffer.concat([base,field('split.no',i),field('split.count',n),
            ...(i ? []:[field('general.file_type',quant,4)]),Buffer.alloc(96)]);
    };
    // --no-tensor-first-split can put the split keys after a large tokenizer.
    const head=shard(0,2);
    head.writeBigUInt64LE(0n,8);
    head.writeBigUInt64LE(5n,16);
    const data=Buffer.alloc(1024*1024);
    const description=Buffer.concat([field('general.description',data.length,8),Buffer.alloc(4)]);
    file(dir,'Chat-00001-of-00002.gguf',Buffer.concat([head.subarray(0,69),description,data,head.subarray(69)]));
    const empty=gguf();
    empty.writeBigUInt64LE(0n,8);
    file(dir,'empty-00001-of-00002.gguf',empty);
    file(dir,'empty-00002-of-00002.gguf',shard(1,2));
    const second=file(dir,'Chat-00002-of-00002.gguf',shard(1,2));
    file(dir,'merged.gguf',shard(0,0,32));
    file(dir,'renamed.gguf',shard(0,2));
    file(dir,'wrong-00001-of-00002.gguf',shard(0,2));
    file(dir,'wrong-00002-of-00002.gguf',shard(0,2));
    file(dir,'orphan.gguf',shard(1,2));
    file(dir,'model-mtp-BF16.gguf',gguf());
    const check=state=>{
        assert.deepEqual(state.models.map(m=>m.name),['Chat-00001-of-00002','merged']);
        assert.equal(state.selected.modelName,'Chat');
        assert.deepEqual(state.models.map(m=>m.badges),[['GGUF','Q4_K_M'],['GGUF','BF16']]);
    };
    check(await b.invoke('initialize'));
    const again=new Backend(opts);
    t.after(()=>again.invoke('quit'));
    check(await again.invoke('initialize'));
    fs.writeFileSync(second,shard(1,3));
    assert.match((await again.invoke('start')).error,/完整的 GGUF/);
});

test('Ollama 只返回 model 时仍能发现并复用已加载模型，刷新保留身份且不接入云端',async t=>{
    const name='qwen4:fixture';
    let includeName=false;
    const {b,opts}=await fixture(t,(route,body,json)=>{
        if (route==='/api/tags') return json({models:[null,
            {model:name,...(includeName && {name}),size:100,remote_host:null,remote_model:null,capabilities:['COMPLETION']},
            {model:'other:cloud',size:100},{model:'remote',remote_host:'example.invalid',size:100},
            {model:'embeddinggemma:latest',size:100},{model:'multilingual-e5-large:latest',size:100,capabilities:[]},
            {model:'vectors',size:100,capabilities:['embedding']}]});
        if (route==='/api/ps') return json({models:[{model:name,context_length:4096}]});
        assert.equal(route,'/api/show');
        assert.equal(body.model,name);
        json({remote_host:null,capabilities:['COMPLETION','tools']});
    });
    const first=await b.invoke('initialize');
    assert.deepEqual(first.models.map(m=>m.name),[name]);
    assert.equal(first.selected.servicePort,opts.ports.ollama);
    const loaded=await b.invoke('start');
    assert.equal(loaded.phase,'ready',loaded.error);
    assert.equal(loaded.actualContext,4096);
    assert.equal(b.track.borrowed,true);
    await b.invoke('stop');
    includeName=true;
    assert.equal((await b.invoke('scan')).selected.id,first.selected.id);
});

test('兼容 API 保留路径形式的调用 ID，过滤非对话端点，读取服务实际上下文及流式速度',async t=>{
    const {b,opts}=await fixture(t);
    const id='D:\\Models\\Qwen4-35B-A3B-Q4_K_M-00001-of-00002.gguf';
    let seen=0;
    const port=await service(t,(route,body,json,res)=>{
        if (route==='/v1/models') return json({data:[null,{id,object:'group'},
            {id,owned_by:'llamacpp',context_length:8192,meta:{n_ctx_train:131072},architecture:{input_modalities:['text','image']}},
            {id:'tts',type:'tts'}, {id:'embed',capabilities:['embedding']},
            {id:'broken',status:{value:'failed'}},{id:'reranker',task:'rerank'},
            {id:'vision',architecture:{output_modalities:['image']}}]});
        assert.equal(body.model,id);
        seen++;
        if (!body.stream) return json({choices:[{message:{content:'ready'}}]});
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"timings":{"predicted_n":4,"predicted_ms":80}}\n\n'+
            'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4}}\n\ndata: [DONE]\n\n');
    });
    opts.env.GLIMMER_API_PORTS=String(port);
    const initial=await b.invoke('initialize');
    assert.deepEqual(initial.models.map(m=>m.modelName),['Qwen4-35B-A3B-Q4_K_M']);
    assert.equal(initial.selected.name,id);
    assert.deepEqual(initial.selected.capabilities,['文本','视觉']);
    const run=await b.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.actualContext,8192);
    const result=await fetch(run.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:id,stream:true,messages:[{role:'user',content:'Hi'}]})});
    assert.match(await result.text(),/\[DONE\]/);
    const {total}=(await b.usageReport(true)).periods[0];
    assert.equal(seen,2);
    assert.deepEqual([total.calls,total.input,total.output,total.timedTokens/total.seconds],[1,11,4,50]);
});

test('Windows 底栏保留精简后的处理器型号和系统总内存',async t=>{
    const {opts}=await fixture(t);
    let model;
    t.mock.method(os,'cpus',()=>model ? [{model}] : []);
    for (const [raw,expected] of [
        ['AMD Ryzen 7 9700X 8-Core Processor','AMD Ryzen 7 9700X'],
        ['AMD Ryzen 7 9800X3D 8-Core Processor','AMD Ryzen 7 9800X3D'],
        ['AMD Ryzen Threadripper PRO 7995WX 96-Cores','AMD Ryzen Threadripper PRO 7995WX'],
        ['AMD Ryzen AI 9 HX 370 w/ Radeon 890M','AMD Ryzen AI 9 HX 370'],
        ['AMD Ryzen 5 5600G with Radeon Graphics','AMD Ryzen 5 5600G'],
        ['13th Gen Intel(R) Core(TM) i9-13900HX','Intel Core i9-13900HX'],
        ['Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz','Intel Core i7-10700'],
        ['Intel® Core™ Ultra 9 285K','Intel Core Ultra 9 285K'],
        ['Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz','Intel Xeon E5-2680 v4'],
        ['Snapdragon(R) X Elite - X1E80100 - Qualcomm(R) Oryon(TM) CPU','Snapdragon X Elite - X1E80100'],
        ['','']
    ]) {
        model=raw;
        const b=new Backend(opts);
        assert.equal(b.snapshot().hardware,expected);
        assert.equal(b.snapshot().memoryGB,Math.round(os.totalmem()/2**30));
        await b.invoke('quit');
    }
});

test('本机目录、分卷、云端过滤、刷新不闪、偏好、无引擎时给出提示',async t=>{
    const {b,home,opts}=await fixture(t);
    const folder=path.join(home,'自选资料');
    file(folder,'a.gguf',gguf());
    file(folder,'mmproj-vision.gguf',gguf());
    file(folder,'Qwen3-Embedding-8B-Q4_K_M.gguf',gguf());
    file(folder,'whisper-large-v3-q8_0.gguf',gguf());
    file(folder,'garbage.gguf','text');
    file(folder,'b-00001-of-00002.gguf',gguf());
    file(folder,'b-00002-of-00002.gguf',gguf());
    engineFile(home,'ollama.exe');
    blob(path.join(home,'.ollama/models'),70);
    file(home,'.ollama/models/manifests/registry.ollama.ai/library/embeddinggemma/latest',JSON.stringify({layers:[layer(70)]}));
    for (const tag of ['latest','cloud','8b-cloud']) {
        file(home,'.ollama/models/manifests/registry.ollama.ai/library/qwen/'+tag,
            JSON.stringify({layers:[layer(70)]}));
    }
    const state=await b.invoke('scan');
    assert.deepEqual(state.models.map(i=>i.name),['qwen:latest']);
    const unavailable=await b.invoke('addFolder',folder);
    assert.match(unavailable.error,/llama-server/);
    assert.deepEqual(unavailable.models.map(m=>m.name),['qwen:latest']);
    const engine=engineFile(home);
    const added=await b.invoke('addFolder',folder);
    assert.equal(added.error,'');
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
    fs.unlinkSync(engine);
    const previous=file(opts.dataDir,'Glimmer.log','之前的记录');
    const failed=await b2.invoke('start');
    assert.match(failed.error,/llama-server/);
    states.length=0;
    const retry=b2.invoke('start');
    await b2.invoke('start');
    assert.equal((await retry).error,failed.error);
    assert.deepEqual(states.map(s=>s.phase),['starting','stopping','off']);
    assert.equal(fs.readFileSync(previous,'utf8'),'之前的记录');
    await b2.invoke('removeFolder',folder);
    assert.ok(fs.existsSync(item.path));
    await b2.invoke('quit');
});

test('Ollama 总大小含配置层，同名同大小只出现一次，同名不同大小均保留',async t=>{
    let online=true;
    const {b,home}=await fixture(t,(url,_,json)=>json({models:online ? [
        {name:'local:a',size:1409},{name:'local:b',size:1500}
    ]:[]}));
    engineFile(home,'ollama.exe');
    file(home,'.ollama/models/blobs/sha256-'+'b'.repeat(64),'{}'.padEnd(411));
    file(home,'.ollama/models/blobs/sha256-'+'c'.repeat(64),Buffer.alloc(8));
    const digest='a'.repeat(64);
    file(home,'.ollama/models/blobs/sha256-'+digest,
        JSON.stringify({max_position_embeddings:4096,text_config:{max_position_embeddings:1048576}}).padEnd(990));
    for(const tag of ['a','b']) {
        file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/'+tag,
            JSON.stringify({config:{size:411,digest:'sha256:'+'b'.repeat(64)},layers:[
                {name:'config.json',size:990,digest:'sha256:'+digest},{...layer(8),digest:'sha256:'+'c'.repeat(64)}]}));
    }
    const {models,contextOptions,context}=await b.invoke('scan');
    assert.deepEqual(contextOptions,[8,16,32,64,128,256,512,1024]);
    assert.equal(context,1024);
    assert.deepEqual(models.filter(m=>m.name==='local:a').map(m=>m.backend),['Ollama 服务']);
    assert.deepEqual(models.filter(m=>m.name==='local:b').map(m=>m.size).sort(),[1409,1500]);
    for (const item of models.filter(m=>m.backend==='Ollama 服务')) b.usage.record(item,'lan',null);
    online=false;
    for (const item of (await b.invoke('scan')).models) {
        await b.invoke('select',item.id);
        assert.equal((await b.usageReport(false)).periods[2].lan.calls,item.name==='local:a' ? 1:0);
    }
});

test('优先读取文本配置中的上下文上限，不猜测多架构的未知上限',async t=>{
    const fields=['max_seq_len','max_context_length','max_model_len','max_sequence_length','n_positions'];
    const {b}=await fixture(t,null,(_url,_,json)=>json({models:[
        ...fields.map(key=>({key,type:'llm',max_position_embeddings:4096,text_config:{[key]:98000}})),
        {key:'fallback',type:'llm',text_config:{max_context_length:true},max_seq_len:8192},
        {key:'train',type:'llm','llama.context_length':8192,context_length:2048},
        {key:'nested',type:'llm','vision.context_length':512,text_config:{max_seq_len:8192}},
        {key:'mixed',type:'llm','vision.context_length':512,'llama.context_length':16384,max_seq_len:8192}
    ]}));
    const {models}=await b.invoke('scan');
    assert.equal(models.length,fields.length+4);
    for (const model of models) assert.equal(model.maxContext,fields.includes(model.name)?98000:8192,model.name);
});

test('GGUF 读取上下文时跳过字符串数组，截断时排除，未知上限回退原四档',async t=>{
    const {b,home}=await fixture(t);
    const u32=n=>{const buf=Buffer.alloc(4);buf.writeUInt32LE(n);return buf;};
    const u64=n=>Buffer.concat([u32(n),u32(0)]);
    const str=s=>Buffer.concat([u64(s.length),Buffer.from(s)]);
    const header=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(1),u64(3),
        str('general.architecture'),u32(8),str('llama'),
        str('tokenizer.ggml.tokens'),u32(9),u32(8),u64(1),str('llama.context_length'),
        str('llama.context_length'),u32(4),u32(4096)]);
    const tagged=Buffer.concat([header,str('tokenizer.chat_template'),u32(8),str('tools tool_calls enable_thinking')]);
    tagged.writeBigUInt64LE(4n,16);
    engineFile(home);
    const directory=Buffer.concat([tagged,str('a'),u32(1),u64(1),u32(0),u64(0)]);
    const dataStart=Math.ceil(directory.length/32)*32;
    file(home,'Models/a.gguf',Buffer.concat([directory,Buffer.alloc(dataStart-directory.length+4)]));
    file(home,'Models/b.gguf',header.subarray(0,-1));
    file(home,'Models/c.gguf',gguf());
    const first=await b.invoke('scan');
    assert.deepEqual(first.models.map(m=>m.name),['a','c']);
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
    assert.equal(start.context,limit/1024);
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
    assert.equal(studio.context,128);
    assert.equal((await b.invoke('start')).actualContext,4096);
});

test('接管已加载模型，LM Studio 切换与流式解码，只卸载本应用加载的实例',async t=>{
    const calls=[];
    const {b,opts}=await fixture(t,(url,data,json,res)=>{
        calls.push(url);
        if(url==='/api/tags') return json({models:[{name:'qwen4:fixture',size:100},{name:'cloud:cloud',size:100}]});
        if(url==='/api/show') return json({capabilities:['completion'],supported_reasoning_efforts:['low','high']});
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
            res.write('data: {"choices":[\r\n: heartbeat\r\ndata: {"delta":{"content":"test');
            assert.equal(data.stream_options.include_usage,true);
            res.end(' ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],\ndata: "usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n');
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
    assert(switched.readySince>0);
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
    checkUsagePrivacy(b.usage,'私密消息');
    assert.equal((await b.invoke('select',ol.id)).readySince,null);
    assert.deepEqual((await b.usageReport(false)).periods[2].total,
        {calls:1,reported:1,input:30,output:20,cache:70,seconds:0.5,timedTokens:20});
    const done=await b.invoke('stop');
    assert.equal(done.phase,'off');
    assert.equal(done.turns[1].content,'早安');
    assert.equal(calls.filter(p=>p==='/api/v1/models/unload').length,1);
    assert.ok(!calls.includes('/api/generate'));
    assert.equal(fs.existsSync(path.join(opts.dataDir,'Glimmer.log')),false);
});

test('LM Studio 休眠后重新核对引擎并转发到新实例，唤醒失败可重试，停止回收迟到的实例',async t=>{
    let available=true,loads=0;
    const pending=Promise.withResolvers(),sent=[],unloaded=[];
    const {b}=await fixture(t,null,(url,data,json)=>{
        if (url==='/api/v1/models') return json({models:available ? [{key:'fixture',type:'llm',loaded_instances:[]}]:[]});
        if (url==='/api/v1/models/load') {
            const id='session-'+ ++loads;
            if (loads===3) return pending.resolve(()=>json({instance_id:id}));
            return json({instance_id:id});
        }
        if (url==='/api/v1/models/unload') {
            unloaded.push(data.instance_id);
            return json({});
        }
        if (url==='/v1/chat/completions') {
            sent.push(data.model);
            return json({choices:[{message:{content:'ok'}}]});
        }
        assert.fail(url);
    });
    await b.invoke('initialize');
    await b.invoke('idleMinutes',5);
    await b.invoke('idleEnabled',true);
    await b.invoke('unifiedAccess',true);
    const state=await b.invoke('start');
    const generate=()=>fetch(state.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:'Glimmer One',messages:[{role:'user',content:'hi'}]})});
    const beforeSleep=b.s.readySince=Date.now()-65000;
    const standby=require('node:net').connect(Number(new URL(state.endpoint).port),'127.0.0.1');
    t.after(()=>standby.destroy());
    await once(standby,'connect');
    await b.sleep(b.track);
    assert.equal(b.s.sleeping,true,'空闲预连接不应阻止休眠');
    standby.destroy();
    assert.equal(b.s.readySince,null);
    assert.deepEqual(unloaded,['session-1']);
    available=false;
    assert.equal((await generate()).status,502);
    assert(b.s.sleeping && !b.s.waking);
    available=true;
    assert.equal((await (await generate()).json()).choices[0].message.content,'ok');
    assert(b.s.readySince>beforeSleep);
    assert.deepEqual(sent,['session-2']);
    assert.equal(b.s.endpoint,state.endpoint);
    await b.sleep(b.track);
    const sending=b.invoke('send','cancel');
    const complete=await pending.promise;
    const closing=b.invoke('stop');
    complete();
    await sending;
    assert.equal((await closing).phase,'off');
    assert.deepEqual(sent,['session-2']);
    assert.deepEqual(unloaded,['session-1','session-2','session-3']);
    assert.equal((await generate()).status,200);
    assert.deepEqual(sent,['session-2','session-4']);
    await b.invoke('quit');
    await assert.rejects(generate());
});

test('Ollama 本地服务加载、取消对话和停止实例',async t=>{
    const payloads=[];
    const timeouts=[];
    const original=http.ClientRequest.prototype.setTimeout;
    t.mock.method(http.ClientRequest.prototype,'setTimeout',function(ms,callback){
        if (this.path==='/api/generate' || this.path==='/api/chat') timeouts.push([this.path,ms]);
        return original.call(this,ms,callback);
    });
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
    assert.deepEqual(timeouts,[['/api/generate',240000],['/api/chat',1200000],['/api/generate',15000]]);
});

test('流式对话首字立即推送，后续只发增量，末帧完整收尾', {timeout:5000},async t=>{
    let response;
    const {b}=await fixture(t,(url,data,json,res)=>{
        if (url==='/api/tags') return json({models:[{name:'local',size:100}]});
        if (url==='/api/show') return json({});
        if (url==='/api/ps') return json({models:[{name:'local'}]});
        if (url==='/api/chat') {
            response=res;
            return res.write('{"message":{"content":"👋"}}\n{"message":{"content":"早"}}\n{"message":{"content":"安"}}\n');
        }
        res.writeHead(404).end();
    });
    await b.invoke('scan');
    await b.invoke('start');
    const states=[],deltas=[],flushed=Promise.withResolvers();
    b.notify=(event,data)=>{
        if (event==='state') states.push(data);
        if (event==='reply' && deltas.push(data)===2) flushed.resolve();
    };
    const sending=b.invoke('send','你好');
    await flushed.promise;
    const {replyId}=states[0];
    assert.deepEqual(deltas,[{replyId,offset:0,text:'👋'},{replyId,offset:2,text:'早安'}]);
    response.end('{"message":{"content":"！"},"done":true}\n');
    const completed=await sending;
    assert.deepEqual(states.map(s=>[s.generating,s.turns.at(-1).content]),[[true,''],[false,'👋早安！']]);
    assert.equal(completed.turns.at(-1).content,'👋早安！');
    const current=b.s.conversationId;
    b.histories.set(current,b.s.turns);
    b.histories.set('other',[{role:'user',content:'其他模型'}]);
    await b.invoke('clear');
    assert.deepEqual(b.snapshot().turns,[]);
    assert.equal(b.s.replyId,replyId+1);
    assert(!b.histories.has(current));
    assert.equal(b.histories.get('other')[0].content,'其他模型');
});

test('按实际回复分帧，兼容 JSON 标头的长流式多行响应以及未标注类型的多行 JSON',async t=>{
    const first='长段😀'.repeat(65536),suffix='接续'.repeat(5000);
    const {b}=await fixture(t,(url,data,json,res)=>{
        if (url==='/api/tags') return json({models:[{name:'local',size:100}]});
        if (url==='/api/show') return json({});
        if (url==='/api/ps') return json({models:[{name:'local'}]});
        if (url==='/api/chat') {
            if (data.messages.at(-1).content==='多行')
                return res.end(JSON.stringify({message:{content:'正文'},done:true},null,2));
            res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
            res.write(JSON.stringify({message:{content:first},done:false})+'\r\n');
            return res.end(JSON.stringify({message:{content:suffix},done:true}));
        }
        res.writeHead(404).end();
    });
    await b.invoke('scan');
    await b.invoke('start');
    const deltas=[];
    b.notify=(event,payload)=>{if (event==='reply') deltas.push(payload);};
    const long=await b.invoke('send','长回复');
    assert.equal(long.error,'');
    assert(long.turns.at(-1).content===first+suffix);
    assert(deltas[0].text===first);
    const pretty=await b.invoke('send','多行');
    assert.equal(pretty.error,'');
    assert.equal(pretty.turns.at(-1).content,'正文');
});

test('纯文字每个模型仅保留 100 条，满额后新回复成功可见，失败还原历史',async t=>{
    const {b}=await fixture(t,(url,data,json,res)=>{
        if (url==='/api/tags') return json({models:[{name:'local',size:100}]});
        if (url==='/api/show') return json({});
        if (url==='/api/ps') return json({models:[{name:'local'}]});
        if (url==='/api/chat') {
            assert.equal(data.messages.length,99);
            assert.equal(data.messages[0].role,'user');
            return json({message:{content:data.messages.at(-1).content==='新提问'?'新回答':''},done:true});
        }
        res.writeHead(404).end();
    });
    await b.invoke('scan');
    await b.invoke('start');
    b.s.turns=Array.from({length:100},(_,i)=>({role:i%2?'assistant':'user',content:String(i)}));
    const inFlight=b.invoke('send','新提问');
    assert.equal(b.s.turns.length,100);
    const success=await inFlight;
    assert(!success.chatRolledBack);
    assert.equal(success.turns.length,100);
    assert.deepEqual([success.turns[0].content,success.turns.at(-1).content],['2','新回答']);
    const failure=await b.invoke('send','失败');
    assert(failure.chatRolledBack);
    assert.deepEqual(failure.turns,success.turns);
});

test('内置对话保留分块正文和拒绝提示，空白分片允许完整回复补位，计量只记一次',async t=>{
    const {chatReplies}=require('./reply-events.json');
    const {b}=await fixture(t,null,(url,data,json,res)=>{
        if (url==='/api/v1/models') return json({models:[{key:'studio',type:'llm',loaded_instances:[{id:'borrowed'}]}]});
        if (url!=='/v1/chat/completions') return res.writeHead(404).end();
        const {frames}=chatReplies[Number(data.messages.at(-1).content)];
        const usage={prompt_tokens:5,completion_tokens:2};
        if (frames.length===1 && frames[0].message) return json({choices:frames,usage});
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        for (const choice of frames) res.write('data: '+JSON.stringify({choices:[choice]})+'\n\n');
        res.end('data: '+JSON.stringify({choices:[],usage})+'\n\ndata: [DONE]\n\n');
    });
    await b.invoke('scan');
    await b.invoke('start');
    let calls=0;
    for (const [index,{answer}] of chatReplies.entries()) {
        const sent=await b.invoke('send',String(index));
        if (answer) {
            assert.equal(sent.error,'');
            assert.equal(sent.turns.at(-1).content,answer);
            calls++;
        } else assert(sent.chatRolledBack);
        const row=(await b.usageReport(false)).periods[2].local;
        assert.deepEqual([row.calls,row.input,row.output],[calls,5*calls,2*calls]);
    }
});

test('对话中断保留正文，兼容无换行的末帧与 SSE 元数据，空回复和手动停止各自处理', {timeout:5000},async t=>{
    const reply=(data,res,ollama)=>{
        const prompt=data.messages.at(-1).content;
        if (prompt==='服务异常') {
            const raw=JSON.stringify({error:{message:'私密内容\n'+('文件路径'.repeat(100))}});
            return ollama ? res.end(raw) : res.writeHead(500).end(raw);
        }
        if (!ollama && prompt==='错误事件') {
            res.write('\ufeffdata: {"choices":[{"delta":{"content":"半截"}}]}\r\r');
            return res.end('event: error\r\ndata:\r\n\r\ndata: [DONE]\r\n\r\n');
        }
        const done=['重试','空','空白'].includes(prompt);
        const content=prompt==='空'?'':prompt==='空白'?' \n\t':done?'完整':'半截';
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
        const prompts=['缺结束标记','截断'];
        if (item.backend==='LM Studio') prompts.push('错误事件');
        for (const prompt of prompts) {
            const interrupted=await b.invoke('send',prompt);
            assert.equal(interrupted.turns.at(-1).content,'半截');
            assert(!interrupted.chatRolledBack);
            assert.match(interrupted.error,/回复中断/);
            assert.equal(interrupted.generating,false);
        }
        const completed=await b.invoke('send','重试');
        assert.equal(completed.error,'');
        assert.equal(completed.turns.at(-1).content,'完整');
        for (const prompt of ['空','空白']) {
            const empty=await b.invoke('send',prompt);
            assert.equal(empty.chatRolledBack,true);
            assert.match(empty.error,/未收到文本回复/);
            assert.deepEqual(empty.turns,completed.turns);
            assert.equal((await b.usageReport(false)).periods[2].local.calls,1,item.backend+' '+prompt);
        }
        const failed=await b.invoke('send','服务异常');
        assert.equal(failed.chatRolledBack,true);
        assert(!b.snapshot().chatRolledBack);
        assert.match(failed.error,/^[^\r\n]{1,25}。$/);
        assert.doesNotMatch(failed.error,/私密内容|文件路径/);
        assert.deepEqual(failed.turns,completed.turns);
        const partial=new Promise(resolve=>{
            b.notify=(event,data)=>{if (event==='reply' && data.text==='半截') resolve();};
        });
        const sending=b.invoke('send','取消');
        await partial;
        await b.invoke('cancel');
        const cancelled=await sending;
        assert.equal(cancelled.error,'');
        assert(!cancelled.chatRolledBack);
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

test('GGUF 按投影头、模型名称和维度配对，保留工具与思考，启动时重查',async t=>{
    const {b,home,opts}=await fixture(t);
    const dir=path.join(home,'Models'),name='Qwen4-35B-A3B-UD-Q4_K_XL';
    const model=name+'.gguf',sidecar='mmproj-BF16.gguf';
    const engine=file(home,'Engine/llama-server.exe',`#!/usr/bin/env node
const fs=require('node:fs'),http=require('node:http');
fs.writeFileSync(__filename+'.args',JSON.stringify(process.argv.slice(2)));
http.createServer((req,res)=>res.end(JSON.stringify(req.url==='/v1/chat/completions'
  ? {choices:[{finish_reason:'length'}]}:{default_generation_settings:{n_ctx:8192}})))
  .listen(+process.argv[process.argv.indexOf('--port')+1],'127.0.0.1');`);
    fs.chmodSync(engine,0o755);
    opts.env.PATH=path.dirname(process.execPath);
    function weight(arch,kind,dim=64) {
        const n=(v,len=8)=>{const b=Buffer.alloc(len);b.writeUInt32LE(v);return b;};
        const str=s=>Buffer.concat([n(s.length),Buffer.from(s)]);
        return Buffer.concat([Buffer.from('GGUF'),n(3,4),n(1),n(3),
            str(arch==='clip'?'clip.vision.projection_dim':arch+'.embedding_length'),n(4,4),n(dim,4),
            str('general.architecture'),n(8,4),str(arch),
            str(kind?'clip.projector_type':'tokenizer.chat_template'),n(8,4),str(kind || 'tools tool_calls enable_thinking'),
            str('weight'),n(1,4),n(1),n(0,4),n(0),Buffer.alloc(64)]);
    }
    const check=async (projector=null)=>{
        await b.invoke('scan');
        const m=b.s.models.find(m=>m.name===name);
        assert.ok(m);
        assert.ok(!b.s.models.some(m=>m.name.includes('mmproj')));
        assert.deepEqual(m.capabilities,projector?['文本','视觉','工具','思考']:['文本','工具','思考']);
        if (projector) assert.equal(m.ggufProjector,fs.realpathSync(path.join(dir,projector)));
        else assert.equal(m.ggufProjector,undefined);
    };
    const target=weight('qwen4exp'),vision=weight('clip','qwen3vl_merger');
    file(dir,model,target);
    await check();
    for (const invalid of [target,weight('clip','inkling2v'),weight('clip','qwen3vl_merger',32),vision.subarray(0,-70)]) {
        file(dir,sidecar,invalid);
        await check();
    }
    file(dir,sidecar,vision);
    await check(sidecar);
    const another=file(dir,'mmproj-F16.gguf',vision);
    await check();
    const specific=file(dir,'Qwen4-35B-A3B-mmproj-BF16.gguf',vision);
    await check(path.basename(specific));
    fs.unlinkSync(another);
    fs.unlinkSync(specific);
    const other=file(dir,'Other.gguf',target);
    await check();
    fs.unlinkSync(other);
    await check(sidecar);
    if (process.platform==='win32') return; // The fake executable uses a Unix shebang.
    const args=()=>JSON.parse(fs.readFileSync(engine+'.args','utf8'));
    const running=await b.invoke('start');
    assert.equal(running.phase,'ready',running.error);
    assert.ok(args().includes('--mmproj'));
    assert.equal(args()[args().indexOf('--mmproj')+1],fs.realpathSync(path.join(dir,sidecar)));
    fs.unlinkSync(path.join(dir,sidecar));
    await b.invoke('scan');
    assert.ok(b.s.selected.capabilities.includes('视觉'));
    await b.invoke('stop');
    const fallback=await b.invoke('start');
    assert.equal(fallback.phase,'ready',fallback.error);
    assert.ok(!args().includes('--mmproj'));
    assert.deepEqual(fallback.selected.capabilities,['文本','工具','思考']);
});

test('用真实本机子进程模拟 GGUF 服务，验证端口回退、启动中止及停止', {skip:process.platform==='win32'}, async t=>{
    const {b,home,opts}=await fixture(t);
    const engine=file(home,'Engine/Ollama/lib/ollama/llama-server.exe',`#!/usr/bin/env node
const http = require('node:http')
const port = Number(process.argv[process.argv.indexOf('--port')+1])
if (!process.argv.includes('--offline') || process.env.HF_HUB_OFFLINE !== '1') process.exit(2)
http.createServer((req,res)=>{
    const chat=req.url==='/v1/chat/completions';
    const failed=require('node:fs').existsSync(__filename+'.failed');
    res.end(JSON.stringify(chat?{choices:[{finish_reason:failed?'error':'length'}]}:{default_generation_settings:{n_ctx:8192}}));
}).listen(port,'127.0.0.1')`);
    fs.chmodSync(engine,0o755);
    opts.env.PATH=path.dirname(process.execPath);
    file(home,'Models/test.gguf',gguf());
    const client=file(home,'.config/opencode/opencode.json',JSON.stringify({providers:{
        local:{settings:{baseURL:'http://127.0.0.1:'+opts.ports.ollama+'/v1'},models:{test:{}}}
    }}));
    const clientURL=()=>JSON.parse(fs.readFileSync(client,'utf8')).providers.local.settings.baseURL;
    await b.invoke('scan');
    const starting=b.invoke('start');
    await delay(20);
    await b.invoke('stop');
    assert.equal((await starting).phase,'off');
    assert.equal(clientURL(),'http://127.0.0.1:'+opts.ports.ollama+'/v1');
    fs.writeFileSync(engine+'.failed','');
    const failed=await b.invoke('start');
    assert.equal(failed.phase,'off');
    assert.match(failed.error,/聊天/);
    assert.equal(clientURL(),'http://127.0.0.1:'+opts.ports.ollama+'/v1');
    fs.unlinkSync(engine+'.failed');
    file(home,'Models/test.gguf',gguf('llama','Llama-3.2-3B-Instruct'));
    const run=await b.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.selected.modelName,'Llama-3.2-3B-Instruct');
    assert.equal(run.selected.name,'test');
    assert(run.readySince>0 && run.readySince<=Date.now());
    assert.equal(run.actualContext,8192);
    assert.notEqual(run.endpoint,'http://127.0.0.1:'+opts.ports.ollama);
    const stopped=await b.invoke('stop');
    assert.equal(stopped.phase,'off');
    assert.equal(stopped.readySince,null);
    assert.equal(clientURL(),run.endpoint+'/v1');
    assert.equal(stopped.endpoint,run.endpoint);
    assert.equal((await fetch(run.endpoint+'/health')).status,200);
    await b.invoke('quit');
    const next=new Backend(opts);
    assert.equal((await next.invoke('initialize')).endpoint,run.endpoint);
    await next.invoke('quit');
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
        insert.run(type,b.usage.legacyBefore-1,JSON.stringify({model:{id,providerID},tokens:{input:30,output:5,cache:{read:10}},time:type==='assistant'?{firstToken:100,streamed:300}:{},content:'do not store'}));
    }
    insert.run('assistant',b.usage.legacyBefore,JSON.stringify({model:{id:'local',providerID:'ollama'},tokens:{input:100,output:20}}));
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
    checkUsagePrivacy(b.usage,'do not store');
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

test('设置重置所有模型的统计，旧查询不回填，重启后只统计新请求且保留外部数据库',async t=>{
    const {b,home,opts}=await fixture(t,(_url,_data,json)=>json({models:[{name:'one',size:100}]}));
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(file(home,'.local/share/opencode/opencode.db',''));
    t.after(()=>db.close());
    db.exec('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
    db.prepare('INSERT INTO session_message VALUES (?,?,?)').run('assistant',b.usage.legacyBefore-1,
        JSON.stringify({model:{id:'one',providerID:'ollama'},tokens:{input:10,output:5}}));
    const state=await b.invoke('initialize');
    assert.equal((await b.usageReport(true)).periods[2].total.calls,1);
    const old=b.usageReport(true);
    const reset=await b.invoke('resetUsage');
    assert(reset.usageReset);
    assert.equal(reset.selected.id,state.selected.id);
    assert.equal((await old).periods[2].total.calls,0);
    assert(!(await b.usageReport(true)).unavailable);
    b.usage.record(state.selected,'lan',null);
    await b.invoke('quit');
    const next=new Backend(opts);
    try {
        await next.invoke('initialize');
        const totals=(await next.usageReport(true)).periods[2];
        assert.deepEqual([totals.total.calls,totals.openCode.calls,totals.lan.calls],[1,0,1]);
        assert.equal(db.prepare('SELECT count(*) n FROM session_message').get().n,1);
    } finally {await next.invoke('quit');}
});

test('自动统计在模型切换和退出时取消，数据库暂时不可用时保留同模型结果并允许强制重试',async t=>{
    const {b,home}=await fixture(t,(_url,_data,json)=>json({models:[{name:'one',size:100},{name:'two',size:200}]}));
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(file(home,'.local/share/opencode/opencode.db',''));
    t.after(()=>db.close());
    db.exec('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
    db.prepare('INSERT INTO session_message VALUES (?,?,?)').run('assistant',b.usage.legacyBefore-1,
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
    // Keep the retry window within one day. Midnight intentionally invalidates the snapshot.
    t.mock.timers.enable({apis:['setTimeout','Date'],now:new Date().setHours(12,0,0,0)});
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
    engineFile(home);
    file(home,'Models/one/local.gguf',gguf());
    const app=new Backend(opts);
    t.after(()=>app.invoke('quit'));
    const read=async()=> (await app.usageReport(true)).periods[2];
    const {selected:first}=await app.invoke('scan');
    assert.equal((await read()).total.input,500);
    app.usage.record(first,'lan',values);
    file(home,'Models/two/local.gguf',gguf());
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
    checkUsagePrivacy(app.usage,'local.gguf');
});

test('运行中允许添加目录和完整刷新，不更换正在服务的模型和端口或移除目录',async t=>{
    const calls=[];
    const {b,home}=await fixture(t,(url,data,json,res)=>{
        calls.push(url);
        if (url==='/api/tags') return json({models:[{name:'live',size:100}]});
        if (url==='/api/show') return json({capabilities:['completion']});
        if (url==='/api/ps') return json({models:[{name:'live',context_length:4096}]});
        res.writeHead(404).end();
    });
    engineFile(home);
    await b.invoke('scan');
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready');
    const {selected,endpoint,actualContext}=b.s,track=b.track;
    const count=calls.length,dir=path.join(home,'manual');
    file(dir,'added.gguf',gguf());
    await b.invoke('addFolder',dir);
    await b.invoke('addFolder',dir);
    assert.equal(calls.length,count);
    file(home,'Downloads/new.gguf',gguf());
    await b.invoke('scan');
    const result=await b.invoke('removeFolder',dir);
    assert.equal(result.models.length,3);
    assert(result.models.some(m=>m.name==='added'));
    assert(result.models.some(m=>m.name==='new'));
    assert.deepEqual(result.folders,[dir]);
    assert.deepEqual(calls.slice(count),['/api/tags']);
    assert.equal(b.track,track);
    assert.equal(b.s.selected,selected);
    assert.equal(result.endpoint,endpoint);
    assert.equal(result.actualContext,actualContext);
    assert.equal(result.phase,'ready');
    assert.equal(result.scanning,false);
});

test('运行中刷新同摘要的简略服务，修正旧标签和精度并落盘，不打断生成和当前会话',async t=>{
    const item={name:'Orbit-7B-Abliterated65',size:42,digest:'e'.repeat(64)};
    let metadata={details:{quantization_level:'Q4_K_M'},tags:['mtp']};
    const calls=[];
    const {b}=await fixture(t,(url,body,json)=>{
        calls.push([url,body?.model]);
        if (url==='/api/tags' || url==='/api/ps') return json({models:[item,{name:'z',size:44}]});
        if (url==='/api/show') return json({capabilities:['completion'],model_info:{context_length:16384},...metadata});
        json({});
    });
    await b.invoke('initialize');
    await b.invoke('start');
    const track=b.track,selected=b.s.selected,local=b.local;
    assert.equal(b.s.phase,'ready');
    assert.deepEqual(selected.badges,['Ollama 服务','Q4_K_M','ABLITERATED','MTP']);
    metadata={details:{quantization_level:'Q4_K_M'}};
    await b.invoke('scan');
    assert.deepEqual(selected.badges,['Ollama 服务','Q4_K_M','ABLITERATED','MTP']);
    item.details={quantization_level:'Q4_K_M'};
    metadata={tags:[]};
    await b.invoke('scan');
    assert.deepEqual(selected.badges,['Ollama 服务','Q4_K_M','ABLITERATED']);
    assert.equal(b.s.selected,selected);
    delete item.details;
    const turns=[{role:'assistant',content:'生成中'}];
    Object.assign(b.s,{turns,generating:true,readySince:1234});
    const {endpoint,conversationId,actualContext}=b.s;
    calls.length=0;
    metadata={runner:'mlx',quantization:{mode:'mxfp8','layers.0.mlp':{mode:'nvfp4'}}};
    const result=await b.invoke('scan');
    assert.deepEqual(calls,[['/api/tags',undefined],['/api/show',item.name]]);
    assert.equal(result.phase,'ready');
    assert.equal(result.readySince,1234);
    assert.equal(result.endpoint,endpoint);
    assert.equal(result.conversationId,conversationId);
    assert.equal(result.actualContext,actualContext);
    assert.equal(b.s.turns,turns);
    assert.equal(b.local,local);
    assert.equal(b.track,track);
    assert.equal(b.s.selected,selected);
    assert.equal(b.s.models.find(m=>m.id===selected.id),selected);
    assert.deepEqual(selected.badges,['Ollama 服务','MLX','NVFP4','MXFP8','ABLITERATED']);
    const saved=()=>new (require('../Windows/preferences.cjs').Preferences)(b.path).read();
    assert.deepEqual(saved().catalog.find(m=>m.id===selected.id).badges,selected.badges);
    b.s.generating=false;
    item.details={quantization_level:'MXFP8'};
    await b.invoke('scan');
    assert.deepEqual(selected.badges,['Ollama 服务','MLX','NVFP4','MXFP8','ABLITERATED']);
    item.details={quantization_level:'Q5_K_M',format:'gguf'};
    calls.length=0;
    await b.invoke('scan');
    assert.deepEqual(calls,[['/api/tags',undefined]]);
    assert.deepEqual(selected.badges,['Ollama 服务','GGUF','Q5_K_M','ABLITERATED']);
    assert.deepEqual(saved().catalog.find(m=>m.id===selected.id).badges,selected.badges);
    await b.invoke('stop');
    delete item.details;
    metadata={quantization:{mode:'int8'}};
    const idle=await b.invoke('scan');
    assert.deepEqual(idle.selected.badges,['Ollama 服务','INT8','ABLITERATED']);
    assert.deepEqual(saved().catalog.find(m=>m.id===selected.id).badges,idle.selected.badges);
});

test('清单缺少已加载模型时只保留一个当前项，切换始终优先于迟到的刷新', {timeout:5000},async t=>{
    const start={name:'a',size:42},next={name:'b',size:45};
    const held=Promise.withResolvers();
    let listing=[start],block=false;
    const {b}=await fixture(t,(url,_,json)=>{
        if (url==='/api/tags' && block) {block=false;return held.resolve(json);}
        if (url==='/api/show') return json({capabilities:['completion']});
        json({models:listing});
    });
    await b.invoke('scan');
    await b.invoke('start');
    const selected=b.s.selected;
    listing=[next];
    for (let i=0;i<2;i++) {
        assert.deepEqual((await b.invoke('scan')).models.map(m=>m.name),['a','b']);
        assert.equal(b.s.selected,selected);
    }
    block=true;
    const refresh=b.invoke('scan');
    const release=await held.promise;
    const switched=await b.invoke('select',b.s.models[1].id);
    release({models:[start]});
    await refresh;
    assert.equal(switched.phase,'ready',switched.error);
    assert.equal(b.s.selected.name,'b');
    assert.equal(b.s.selected,b.track.item);
    assert.equal(b.s.models[1],b.s.selected);
    assert.equal(b.s.scanning,false);
});

test('运行时扫描可以被停止打断，晚到的清单不得覆盖后续刷新', {timeout:5000},async t=>{
    const held=Promise.withResolvers();
    const item={name:'local',size:42,capabilities:['completion'],max_context_length:8192};
    let block=false;
    const {b}=await fixture(t,(url,_,json)=>{
        if (url==='/api/tags' && block) {block=false;return held.resolve(json);}
        if (url==='/api/show') return json({capabilities:['completion']});
        json({models:[item]});
    });
    await b.invoke('scan');
    await b.invoke('start');
    block=true;
    const refresh=b.invoke('scan');
    const release=await held.promise;
    assert.equal((await b.invoke('stop')).scanning,false);
    const current=await b.invoke('scan');
    release({models:[{name:'stale',size:1}]});
    await refresh;
    assert.deepEqual(b.s.models,current.models);
    assert.equal(b.s.phase,'off');
});

test('窗口状态按目录版本复用，设置切换不遍历模型，元数据变化后快照隔离',async t=>{
    const {opts}=await fixture(t);
    const backend=new Backend({...opts,forIPC:true});
    t.after(()=>backend.invoke('quit'));
    const item={id:'local-a',name:'A',capabilities:['文本']};
    const response={role:'assistant',content:'first'};
    Object.assign(backend.s,{catalogReady:true,models:[item],selected:item,turns:[response],generating:true});
    const first=backend.snapshot();
    response.content+=' second';
    assert.equal(first.turns[0].content,'first');
    let visits=0;
    Object.defineProperty(backend.s.models,0,{get(){visits++;return item;},enumerable:true});
    for(let i=0;i<100;i++){
        const next=await backend.invoke('hideTrayIcon',i%2===0);
        assert.equal(next.catalogRevision,first.catalogRevision);
        assert.equal(next.models,first.models);
        assert(next.stateRevision>first.stateRevision);
    }
    assert.equal(visits,1,'only the first save serializes the new catalog');
    backend.s.models=[item];
    assert.equal(backend.snapshot().catalogRevision,first.catalogRevision);
    item.capabilities.push('视觉');
    backend.invalidateCatalog();
    const changed=backend.snapshot();
    assert(changed.catalogRevision>first.catalogRevision);
    assert.deepEqual(first.models[0].capabilities,['文本']);
    assert.deepEqual(changed.models[0].capabilities,['文本','视觉']);
    backend.s.catalogReady=false;
    assert.deepEqual(backend.snapshot().models,[]);
});

test('本机模拟 LM Studio 连续切换和休眠唤醒 100 轮，每个实例只卸载一次',async t=>{
    const sessions=new Set();
    let loads=0,unloads=0;
    const {b}=await fixture(t,null,(url,data,json)=>{
        if(url==='/api/v1/models') return json({models:['alpha','beta'].map(key=>({key,type:'llm',loaded_instances:[]}))});
        if(url==='/api/v1/models/load') {
            assert.equal(sessions.size,0);
            const id=data.model+'-'+(++loads);
            sessions.add(id);
            return json({instance_id:id});
        }
        if(url==='/api/v1/models/unload') {
            assert(sessions.delete(data.instance_id));
            unloads++;
            return json({});
        }
        assert.fail(url);
    });
    const ids=(await b.invoke('initialize')).models.filter(m=>m.backend==='LM Studio').map(m=>m.id);
    assert.equal(ids.length,2);
    await b.invoke('select',ids[0]);
    await b.invoke('idleEnabled',true);
    await b.invoke('unifiedAccess',true);
    const {endpoint}=await b.invoke('start');
    for(let i=1;i<=100;i++) {
        const old=b.track;
        const next=await b.invoke('select',ids[i%2]);
        assert.equal(next.phase,'ready',next.error);
        assert.equal(next.selected.id,ids[i%2]);
        assert(old.signal.aborted);
        assert(!old.idle,'已停止的引擎不能持有休眠计时器');
        assert.equal(next.endpoint,endpoint);
        const armed=b.track.idle;
        assert(armed);
        for(let n=0;n<10;n++) b.armIdle(b.track);
        assert.equal(b.track.idle,armed,'相同时长的活动应复用计时器');
        await b.sleep(b.track);
        assert(!b.track.idle,'已休眠的引擎应无计时器');
        assert(b.s.sleeping && !sessions.size);
        await Promise.all([b.wake(b.track),b.wake(b.track)]);
        assert(!b.s.sleeping && !b.s.waking && !b.track.wakeClients);
        assert.equal(sessions.size,1);
        assert.equal(b.s.endpoint,endpoint);
    }
    assert.equal((await b.invoke('stop')).phase,'off');
    assert.equal(loads,201);
    assert.equal(unloads,loads);
    assert.equal(sessions.size,0);
    assert(!b.track && !b.memoryTimer && !b.oneJobs.preparing);
});

test('模型目录和偏好分开保存，升级、写盘失败及损坏缓存都保留用户设置',async t=>{
    const {b,home,opts}=await fixture(t);
    engineFile(home);
    const dir=path.join(home,'manual');
    file(dir,'original.gguf',gguf());
    await b.invoke('initialize');
    await b.invoke('addFolder',dir);
    const prefs=()=>JSON.parse(fs.readFileSync(b.path));
    const readCache=()=>JSON.parse(fs.readFileSync(path.join(opts.dataDir,'model-catalog-'+prefs().catalogSlot+'.json')));
    const legacy={...prefs(),catalog:b.s.models};
    delete legacy.catalogSlot;
    fs.writeFileSync(b.path,JSON.stringify(legacy));
    const boot=()=>{
        const app=new Backend(opts);
        t.after(()=>app.invoke('quit'));
        return app;
    };
    const app=boot();
    assert(app.s.catalogReady);
    await app.invoke('initialize');
    await app.invoke('context',app.s.contextOptions[0]);
    assert.equal(prefs().catalog,undefined);
    assert.equal(readCache()[0].name,'original');
    const written=[],rename=fs.renameSync;
    let blocked=false;
    const watch=t.mock.method(fs,'renameSync',(from,to)=>{
        if (blocked && to===b.path) throw Error('busy');
        written.push(path.basename(to));
        return rename(from,to);
    });
    await app.invoke('hideTrayIcon',true);
    await app.invoke('context',app.s.contextOptions.at(-1));
    assert.deepEqual(written,['local-models.json','local-models.json']);
    file(dir,'new.gguf',gguf());
    blocked=true;
    await app.invoke('addFolder',dir);
    assert(app.savePending);
    assert.equal(readCache().length,1);
    assert.equal(boot().s.models.length,1);
    blocked=false;
    assert(app.save());
    watch.mock.restore();
    assert.equal(readCache().length,2);
    assert.equal(boot().s.models.length,2);
    fs.writeFileSync(path.join(opts.dataDir,'model-catalog-'+prefs().catalogSlot+'.json'),'{');
    const recovered=boot();
    assert(!recovered.s.catalogReady && recovered.s.hideTrayIcon);
    const state=await recovered.invoke('initialize');
    assert.equal(state.models.length,2);
    assert.deepEqual(state.folders,[dir]);
    assert.equal(readCache().length,2);
});

test('唤醒或加载中止仍保存探测到的新元数据，普通设置不再序列化模型库',async t=>{
    const {b,home,opts}=await fixture(t);
    engineFile(home);
    const dir=path.join(home,'manual');
    file(dir,'first.gguf',gguf());
    await b.invoke('addFolder',dir);
    const app=new Backend(opts);
    t.after(()=>app.invoke('quit'));
    await app.invoke('initialize');
    const item=app.s.selected;
    let reads=0;
    const name=item.name;
    Object.defineProperty(item,'name',{enumerable:true,get(){reads++;return name;}});
    assert(app.save());
    assert.equal(reads,0);
    const track={item,signal:new AbortController().signal,closeLocal:()=>{}};
    for(const limit of [8192,16384]) {
        app.prepareEngine=async()=>{
            item.maxContext=limit;
            if(limit===16384) throw Error('load cancelled');
        };
        if(limit===8192) await app.load(track);
        else await assert.rejects(app.load(track),/cancelled/);
        assert(app.save());
        const fresh=new Backend(opts);
        t.after(()=>fresh.invoke('quit'));
        assert.equal(fresh.s.models[0].maxContext,limit);
    }
});

test('首次扫描后缓存空列表，仅手动刷新重新发现，单独添加目录不查询服务',async t=>{
    let queries=0;
    const {b,home,opts}=await fixture(t,(_url,_data,json)=>{queries++;json({models:[]});});
    assert.equal((await b.invoke('initialize')).models.length,0);
    engineFile(home);
    file(home,'.cache/modelscope/hub/added-Q4_K_M.gguf',gguf());
    const restored=new Backend(opts);
    assert.equal((await restored.invoke('initialize')).models.length,0);
    const dir=path.join(home,'fixture');
    file(dir,'manual.gguf',gguf());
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

test('重复刷新共用一次扫描，扫描中添加的目录与自动发现的模型都保留',async t=>{
    let queries=0;
    const {b,home}=await fixture(t,(_,__,json)=>{queries++;json({models:[]});});
    engineFile(home);
    file(home,'Downloads/auto.gguf',gguf());
    const dir=path.join(home,'manual');
    file(dir,'local.gguf',gguf());
    await Promise.all([b.invoke('initialize'),b.invoke('scan'),b.invoke('addFolder',dir)]);
    assert.equal(queries,1);
    assert.deepEqual(b.snapshot().models.map(m=>m.name),['auto','local']);
    assert.deepEqual(JSON.parse(fs.readFileSync(b.path)).folders,[dir]);
});

test('手动刷新复查非默认原生端口，兼容接口不重复引入已排除的非对话模型',async t=>{
    const {b,opts}=await fixture(t);
    const ollama=await service(t,(url,_,json)=>json(url==='/api/tags' ?
        {models:[{name:'local',size:42,capabilities:['completion']}]}:{}));
    const studio=await service(t,(_,__,json)=>json({models:[{key:'studio',type:'llm'}]}));
    const embed=await service(t,(url,_,json)=>json(url==='/api/tags' ?
        {models:[{name:'local',size:42,capabilities:['embedding']}]}:{data:[{id:'local'}]}));
    opts.env.OLLAMA_HOST='127.0.0.1:'+ollama;
    opts.env.LM_STUDIO_PORT=String(studio);
    opts.env.GLIMMER_API_PORTS=String(embed);
    t.mock.method(require('../Windows/ports.cjs'),'listeners',async()=>['ollama:'+embed]);
    const first=await b.invoke('initialize');
    assert.deepEqual(first.models.map(m=>m.name),['local','studio']);
    assert.ok(!first.selected.scoped);
    delete opts.env.OLLAMA_HOST;
    delete opts.env.LM_STUDIO_PORT;
    const again=new Backend(opts);
    t.after(()=>again.invoke('quit'));
    await again.invoke('initialize');
    assert.deepEqual((await again.invoke('scan')).models.map(m=>m.servicePort),[ollama,studio]);
});

test('刷新等候旧模型详情时切到磁盘模型，保留选择并补齐新关联的服务详情',{timeout:5000},async t=>{
    const content=JSON.stringify({layers:[layer(42)]});
    const digest=require('node:crypto').createHash('sha256').update(content).digest('hex');
    const models=[{name:'a',size:24}];
    const waiting=Promise.withResolvers();
    const {b,home}=await fixture(t,(url,data,json)=>{
        if (url==='/api/tags') return json({models});
        if (models.length>1 && data.model==='a') return waiting.resolve(json);
        json({capabilities:['completion'],model_info:{context_length:131072}});
    });
    engineFile(home,'ollama.exe');
    blob(path.join(home,'.ollama/models'),42);
    file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/latest',content);
    const disk=(await b.invoke('initialize')).models.find(m=>m.backend==='Ollama');
    models.push({name:disk.name,size:42,digest});
    const scan=b.invoke('scan');
    const reply=await waiting.promise;
    await b.invoke('select',disk.id);
    reply({});
    const refreshed=await scan;
    assert.equal(refreshed.selected.usageID,disk.id);
    assert.equal(refreshed.contextOptions.at(-1),128);
    assert.deepEqual(refreshed.selected.capabilities,['文本']);
});

test('Ollama 切换磁盘和服务仅对已验证同一清单保留对话，不继承共享或泄露给同名模型',async t=>{
    const content=JSON.stringify({layers:[layer(42)]});
    const digest=require('node:crypto').createHash('sha256').update(content).digest('hex');
    let models=[];
    const {b,home}=await fixture(t,(url,data,json)=>{
        if (url==='/api/tags') return json({models});
        json({capabilities:['completion']});
    });
    engineFile(home,'ollama.exe');
    blob(path.join(home,'.ollama/models'),42);
    const filePath=file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/latest',content);
    const disk=await b.invoke('initialize');
    b.s.turns.push({role:'user',content:'disk'});
    await b.invoke('share',true);
    models=[{name:disk.selected.name,size:42,digest}];
    const service=await b.invoke('scan');
    assert.notEqual(service.selected.id,disk.selected.id);
    assert.equal(service.conversationId,disk.conversationId);
    assert.equal(service.turns[0]?.content,'disk');
    assert(!service.shareEnabled);
    b.s.turns.push({role:'assistant',content:'live'});
    models=[{name:disk.selected.name,size:42}];
    const unverified=await b.invoke('scan');
    assert.equal(unverified.selected.id,service.selected.id);
    assert.equal(unverified.turns.length,0);
    models=[];
    const back=await b.invoke('scan');
    assert.equal(back.turns[1]?.content,'live');
    assert(back.shareEnabled);
    fs.writeFileSync(filePath,content+'\n');
    const replacement=await b.invoke('scan');
    assert.equal(replacement.selected.id,disk.selected.id);
    assert.notEqual(replacement.conversationId,disk.conversationId);
    assert.equal(replacement.turns.length,0);
});

test('自动连接随唯一已验证的 Ollama 清单双向迁移，不按名称和大小猜测',async t=>{
    const content=JSON.stringify({layers:[layer(42)]});
    const digest=require('node:crypto').createHash('sha256').update(content).digest('hex');
    let models=[];
    const {b,home,opts}=await fixture(t,(url,data,json)=>{
        if (url==='/api/tags' || url==='/api/ps') return json({models});
        if (url==='/api/show') return json({capabilities:['completion']});
        assert.fail('不应启动或卸载外部模型');
    });
    engineFile(home,'ollama.exe');
    blob(path.join(home,'.ollama/models'),42);
    file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/latest',content);
    const disk=(await b.invoke('initialize')).selected;
    await b.invoke('autoConnect',true);
    models=[{name:disk.name,size:42,digest}];
    const live=(await b.invoke('scan')).selected;
    assert.notEqual(live.id,disk.id);
    assert.equal(JSON.parse(fs.readFileSync(b.path,'utf8')).lastId,live.id);
    await b.invoke('quit');
    const next=new Backend(opts);
    t.after(()=>next.invoke('quit'));
    await next.invoke('initialize');
    await next.track?.loading;
    assert.equal(next.s.phase,'ready',next.s.error);
    assert(next.s.borrowed);
    await next.invoke('stop');
    models=[];
    assert.equal((await next.invoke('scan')).selected.id,disk.id);
    assert.equal(next.lastId,disk.id);
    models=[{name:disk.name,size:42}];
    const unverified=await next.invoke('scan');
    assert.notEqual(unverified.selected.id,disk.id);
    assert.equal(next.lastId,disk.id);
});

test('Ollama 仅为同端口同名同大小同摘要服务复用缺少的详情，保留新值且不复用路径',async t=>{
    const content=JSON.stringify({layers:[layer(42)]});
    const model={name:'local:latest',size:42,digest:require('node:crypto').createHash('sha256').update(content).digest('hex')};
    let calls=0;
    const respond=(url,_,json)=>{
        if (url==='/api/tags') return json({models:[model]});
        calls++;
        json({capabilities:['completion','tools'],model_info:{context_length:131072},details:{quantization_level:'Q4_0'}});
    };
    let moved=false;
    const {b,home,opts}=await fixture(t,(url,body,json)=>moved ? json({models:[]}):respond(url,body,json));
    blob(path.join(home,'.ollama/models'),42);
    const manifest=file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/latest',content);
    assert.ok((await b.invoke('initialize')).selected.manifest);
    fs.unlinkSync(manifest);
    model.details={quantization_level:'Q5_0'};
    const refreshed=await b.invoke('scan');
    assert.equal(calls,1);
    assert.equal(refreshed.selected.manifest,undefined);
    assert.equal(refreshed.selected.usageID,undefined);
    assert.deepEqual(refreshed.selected.capabilities,['文本','工具']);
    assert.equal(refreshed.contextOptions.at(-1),128);
    assert.ok(refreshed.selected.badges.includes('Q5_0'));
    model.max_context_length=4096;
    model.capabilities=['completion'];
    const changed=await b.invoke('scan');
    assert.deepEqual(changed.contextOptions,[4]);
    assert.deepEqual(changed.selected.capabilities,['文本']);
    delete model.max_context_length;
    delete model.capabilities;
    moved=true;
    opts.ports.ollama=await service(t,respond);
    await b.invoke('scan');
    assert.equal(calls,2);
    for (const update of [{size:43},{name:'other'},{digest:'b'.repeat(64)},{digest:''},{}]) {
        Object.assign(model,update);
        const before=calls;
        await b.invoke('scan');
        assert.equal(calls,before+1);
    }
});

test('模型启动打断刷新后，停止再刷新不会复用被打断的扫描',{timeout:5000},async t=>{
    const models=[{name:'a',size:42}];
    const waiting=Promise.withResolvers();
    let hold=false;
    const {b}=await fixture(t,(url,_,json)=>{
        if (url==='/api/tags' || url==='/api/ps') return json({models});
        if (hold) {hold=false;return waiting.resolve(json);}
        json({capabilities:['completion']});
    });
    await b.invoke('initialize');
    hold=true;
    const stale=b.invoke('scan');
    const reply=await waiting.promise;
    assert.equal((await b.invoke('start')).phase,'ready');
    await b.invoke('stop');
    models.push({name:'b',size:50});
    const current=b.invoke('scan');
    reply({});
    await stale;
    assert.deepEqual((await current).models.map(m=>m.name),['a','b']);
});

test('Windows 索引只纳入本地目标文件和清单，不递归展开文件所在的其他资料目录',async t=>{
    const {locations}=require('../Windows/discovery.cjs');
    const {home}=await fixture(t);
    const dir=path.join(home,'private'),repo=path.join(dir,'cache/manifests');
    const target=file(dir,'x.gguf',gguf());
    const cloud=file(home,'OneDrive - Company/x.gguf',gguf());
    const {roots,files}=await locations(home,{},()=>true,()=>[target,cloud,repo,path.join(dir,'unknown')]);
    assert.deepEqual(files,[target]);
    assert(roots.includes(repo));
    assert(!roots.includes(dir));
    assert(!roots.includes(home));
});

test('首次搜索兼容 llama.cpp 指定的单个文件和模型库，单文件不扩大扫描范围',async t=>{
    const {b,home,opts}=await fixture(t);
    engineFile(home);
    const folder=path.join(home,'.store');
    opts.env.LLAMA_ARG_MODEL=file(folder,'private/selected.gguf',gguf());
    file(folder,'private/other.gguf',gguf());
    opts.env.LLAMA_ARG_MODELS_DIR=path.join(folder,'library');
    file(folder,'library/organization/dir.gguf',gguf());
    opts.env.TRANSFORMERS_CACHE=path.join(folder,'transformers');
    file(folder,'transformers/legacy.gguf',gguf());
    opts.env.XDG_CACHE_HOME=path.join(folder,'xdg');
    file(folder,'xdg/modelscope/hub/cached.gguf',gguf());
    const initial=await b.invoke('initialize');
    assert.deepEqual(initial.models.map(m=>m.name),['cached','dir','legacy','selected']);
    assert.deepEqual(initial.folders,[]);
    opts.env.LLAMA_ARG_MODEL=file(home,'OneDrive/hidden.gguf',gguf());
    assert.deepEqual((await b.invoke('scan')).models.map(m=>m.name),['cached','dir','legacy']);
});

test('旧缓存升级只重新识别一次，保留手动添加的目录和非默认服务地址',async t=>{
    const {b,home,opts}=await fixture(t);
    let calls=0;
    const port=await service(t,(_url,_,json)=>{calls++;json({data:[{id:'local'}]});});
    engineFile(home);
    const dir=path.join(home,'explicit');
    file(dir,'manual.gguf',gguf());
    await b.invoke('addFolder',dir);
    await b.invoke('addService',port);
    const legacy=JSON.parse(fs.readFileSync(b.path));
    delete legacy.catalogVersion;
    delete legacy.apiPorts;
    fs.writeFileSync(b.path,JSON.stringify(legacy));
    file(home,'Downloads/new.gguf',gguf());
    for (let n=0;n<2;n++) {
        const app=new Backend(opts);
        t.after(()=>app.invoke('quit'));
        const state=await app.invoke('initialize');
        assert.deepEqual(state.models.map(m=>m.name),['local','manual','new']);
        assert.deepEqual(state.folders,[dir]);
        assert.equal(state.models[0].servicePort,port);
        assert.equal(calls,2);
    }
});

test('用户常用目录与 LM Studio 自定下载库自动发现，去除重复、缺失分卷、非生成模型和损坏文件',async t=>{
    const {b,home,opts}=await fixture(t);
    const dir=path.join(home,'.custom','archive');
    file(home,'.lmstudio/settings.json',JSON.stringify({downloadsFolder:dir}));
    opts.env.HF_HUB_CACHE=dir;
    file(dir,'vendor/model/alpha.gguf',gguf());
    file(home,'Downloads/from-hub/beta.gguf',gguf());
    file(home,'Documents/我的模型/deep/vendor/gamma.gguf',gguf());
    file(home,'Desktop/split-00001-of-00003.gguf',gguf());
    file(home,'Desktop/split-00002-of-00003.gguf',gguf());
    file(home,'Desktop/corrupt.gguf','GGUF');
    file(home,'Desktop/image-only.gguf',gguf('clip'));
    file(home,'Desktop/embed.gguf',gguf('bert'));
    file(home,'OneDrive/Models/online.gguf',gguf());
    const unsafe=file(dir,'llama-server.exe','#!/bin/sh\nexit 1');
    fs.chmodSync(unsafe,0o755);
    const first=await b.invoke('initialize');
    assert.equal(first.models.length,0);
    assert.match(first.error,/llama-server/);
    opts.env.SCOOP=path.join(home,'.scoop');
    const engine=file(opts.env.SCOOP,'apps/llama.cpp/current/llama-server.exe','MZ');
    fs.chmodSync(engine,0o755);
    const names=s=>s.models.map(m=>m.name);
    assert.deepEqual(names(await b.invoke('scan')),['alpha','beta','gamma']);
    delete opts.env.HF_HUB_CACHE;
    file(home,'Desktop/split-00003-of-00003.gguf',gguf());
    const complete=await b.invoke('scan');
    assert.deepEqual(names(complete),['alpha','beta','gamma','split-00001-of-00003']);
    assert.equal(complete.models.at(-1).size,384);
    assert.deepEqual(complete.folders,[]);
    fs.unlinkSync(path.join(home,'Desktop/split-00002-of-00003.gguf'));
    await b.invoke('select',complete.models.at(-1).id);
    assert.match((await b.invoke('start')).error,/完整/);
    assert.deepEqual(names(await b.invoke('scan')),['alpha','beta','gamma']);
});

test('Ollama 桌面设置指向任意仓库，过滤缺少权重、缺少分层、仅支持 MLX 的清单',async t=>{
    const {b,home,opts}=await fixture(t);
    opts.env.LOCALAPPDATA=path.join(home,'AppData/Local');
    const dir=path.join(opts.env.LOCALAPPDATA,'Ollama');
    fs.mkdirSync(dir,{recursive:true});
    const repo=path.join(home,'.warehouse');
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(path.join(dir,'db.sqlite'));
    db.exec('CREATE TABLE settings(id INTEGER PRIMARY KEY,models TEXT)');
    db.prepare('INSERT INTO settings VALUES(1,?)').run(repo);
    db.close();
    engineFile(home,'ollama.exe');
    const add=(tag,manifest)=>file(repo,'manifests/registry.ollama.ai/library/test/'+tag,JSON.stringify(manifest));
    add('a',{layers:[layer(48)]});
    add('b',{layers:[layer(49)]});
    add('c',{layers:[layer(48),{digest:'sha256:'+'c'.repeat(64)}]});
    add('d',{layers:[layer(48)],runner:'mlx',format:'safetensors'});
    add('e',{layers:[layer(48)],remote_model:'cloud'});
    add('f',{layers:[{...layer(48),mediaType:'application/vnd.ollama.image.model'}],format:'gguf'});
    add('template',{layers:[{...layer(48),mediaType:'application/vnd.ollama.image.template'}]});
    add('config',{layers:[{size:48,digest:layer(48).digest,name:'config.json'}]});
    add('corrupt',{layers:[{...layer(48),mediaType:'application/vnd.ollama.image.model'}]});
    assert.deepEqual((await b.invoke('initialize')).models,[]);
    blob(repo,48);
    assert.deepEqual((await b.invoke('scan')).models.map(m=>m.name),['test:a']);
    fs.unlinkSync(path.join(dir,'db.sqlite'));
    file(dir,'config.json',JSON.stringify({settings:{Models:repo}}));
    assert.deepEqual((await b.invoke('scan')).models.map(m=>m.name),['test:a']);
    blob(repo,15);
    assert.deepEqual((await b.invoke('scan')).models,[]);
});

test('Ollama 权重文件被同大小损坏内容替换时，启动前重新核查 GGUF 文件头',async t=>{
    const {home,b}=await fixture(t);
    engineFile(home,'ollama.exe');
    const repo=path.join(home,'.ollama/models');
    const model=file(repo,'blobs/sha256-'+'b'.repeat(64),gguf());
    file(repo,'manifests/registry.ollama.ai/library/tiny/latest',JSON.stringify({
        layers:[{...layer(128),mediaType:'application/vnd.ollama.image.model'}]
    }));
    assert.equal((await b.invoke('initialize')).selected.name,'tiny:latest');
    fs.writeFileSync(model,Buffer.alloc(128));
    assert.match((await b.invoke('start')).error,/清单已变更/);
    assert.equal((await b.invoke('scan')).models.length,0);
});

test('只询问明确配置的本机兼容 API，离线目录不妨碍现有服务，重启不再次查询',async t=>{
    const {b,home,opts}=await fixture(t);
    const requests=[];
    const port=await service(t,(url,body,json)=>{
        requests.push([url,body]);
        json({data:[{id:'available'},{id:'cloud',remote_model:'another'},{id:'embed',type:'embedding'}]});
    });
    const provider=baseURL=>({options:{baseURL},models:{available:{}}});
    file(home,'.config/opencode/opencode.json',JSON.stringify({provider:{
        local:provider('http://localhost:'+port+'/v1'),
        unsafe:provider('http://127.0.0.1:'+port+'/unexpected'),
        cloud:provider('https://remote.invalid:'+port+'/v1')
    }}));
    file(home,'Models/unavailable.gguf',gguf());
    const state=await b.invoke('initialize');
    assert.deepEqual(state.models.map(m=>m.name),['available']);
    assert.equal(state.selected.servicePort,port);
    const again=new Backend(opts);
    t.after(()=>again.invoke('quit'));
    assert.equal((await again.invoke('initialize')).selected.id,state.selected.id);
    assert.deepEqual(requests,[['/v1/models',null]]);
    const dir=path.join(home,'manual');
    fs.mkdirSync(dir);
    assert.match((await again.invoke('addFolder',dir)).error,/未找到可加载/);
    assert.deepEqual(requests,[['/v1/models',null]]);
    assert.deepEqual((await again.invoke('scan')).folders,[dir]);
    assert.equal(requests.length,2);
});

test('OpenCode 改写独用地址后仍能找回原 API，只在配置仍指向本机入口时复核原服务',async t=>{
    const {b,home,opts}=await fixture(t);
    let owner='original',probes=0;
    const upstream=await service(t,(route,_,json)=>{
        if (route==='/v1/models') {
            probes++;
            return json({data:owner?[{id:'custom',owned_by:owner}]:[]});
        }
        json({choices:[{message:{content:'ok'}}]});
    });
    const config=file(home,'.config/opencode/opencode.json',JSON.stringify({provider:{
        local:{options:{baseURL:'http://127.0.0.1:'+upstream+'/v1'},models:{custom:{}}}
    }}));
    const {selected}=await b.invoke('initialize');
    assert.equal(selected.servicePort,upstream);
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert.equal(JSON.parse(fs.readFileSync(config)).provider.local.options.baseURL,ready.endpoint+'/v1');
    await b.invoke('stop');
    assert.equal((await b.invoke('scan')).selected?.id,selected.id);
    assert.deepEqual([...b.apiPorts],[]);
    await b.invoke('quit');
    const again=new Backend(opts);
    t.after(()=>again.invoke('quit'));
    await again.invoke('initialize');
    owner=null;
    assert.deepEqual((await again.invoke('scan')).models,[]);
    owner='other';
    assert.deepEqual((await again.invoke('scan')).models,[]);
    owner='original';
    assert.equal((await again.invoke('scan')).selected?.id,selected.id);
    const before=probes;
    fs.writeFileSync(config,'{}');
    assert.deepEqual((await again.invoke('scan')).models,[]);
    assert.equal(probes,before);
});

test('接入本机复核缓存的 Studio 端口，原生服务仍有权威结果时不回退，换用兼容接口时替换缓存',async t=>{
    let status=200,requests=0;
    const {b,opts}=await fixture(t,null,(route,_,json,res)=>{
        if (route==='/api/v1/models') {
            if (status===200) return json({models:[{key:'before',type:'llm'}]});
            if (status==='empty') return json({models:[]});
            if (status==='generic') return json({data:[{id:'after'}]});
            return res.writeHead(status).end();
        }
        if (route==='/v1/models') {requests++;return json({data:[{id:'after'}]});}
        json({choices:[{message:{content:'ok'}}]});
    });
    const port=opts.ports.studio;
    assert.equal((await b.invoke('initialize')).selected.name,'before');
    assert.equal((await b.invoke('addService',port)).addedService,true);
    for (status of [401,403,'empty',500]) assert.equal((await b.invoke('addService',port)).addedService,false);
    assert.equal(requests,0);
    status=404;
    const result=await b.invoke('addService',port);
    assert.equal(result.addedService,true);
    assert.deepEqual(result.models.map(m=>m.name),['after']);
    assert.equal(result.selected.backend,'本机 API');
    assert.deepEqual([...b.apiPorts],[port]);
    status=200;
    assert.equal((await b.invoke('scan')).selected.name,'before');
    status='generic';
    assert.equal((await b.invoke('addService',port)).selected.name,'after');
    assert.equal((await b.invoke('start')).phase,'ready');
});

test('读取磁盘和已选服务模型的功能，去重并保留 LM Studio 的量化和推理信息',async t=>{
    const {b,home}=await fixture(t,(route,_data,json)=>json(route==='/api/tags' ?
        {models:[{name:'a',size:125,max_context_length:4096}]} : {capabilities:['completion','tools','tools','thinking']}),
        (_url,_data,json)=>json({models:[{key:'studio',type:'llm',quantization:{name:'q4_k_m'},
            capabilities:{vision:true,trained_for_tool_use:true,reasoning:{options:['on','off']}}}]}));
    engineFile(home,'ollama.exe');
    blob(path.join(home,'Models/nested'),140);
    file(home,'Models/nested/manifests/registry.ollama.ai/library/local/latest',
        JSON.stringify({config:{digest:'sha256:'+'a'.repeat(64)},layers:[layer(140)]}));
    file(home,'Models/nested/blobs/sha256-'+'a'.repeat(64),JSON.stringify({capabilities:['completion','vision','audio']}));
    const {selected,models}=await b.invoke('initialize');
    assert.deepEqual(selected.capabilities,['文本','工具','思考']);
    assert.deepEqual(models.find(m=>m.name==='local:latest').capabilities,['文本','视觉','音频']);
    assert.deepEqual(models.find(m=>m.name==='studio').badges,['LM Studio','Q4_K_M']);
    assert.deepEqual(models.find(m=>m.name==='studio').capabilities,['文本','视觉','工具','思考']);
});

test('不同模型格式保留原始标识，技术标签按独立字段识别',async t=>{
    const keys=['qwen4-35b-a3b-mlx-4bit','QWEN-4_35b_A3B_MLX_4-bit','MyMLX-Custom-4bitPlus'];
    const {b}=await fixture(t,(_url,_data,json)=>json({models:[]}),(_url,_data,json)=>json({
        models:keys.map(key=>({key,type:'llm',max_context_length:65536}))
    }));
    const {models}=await b.invoke('initialize');
    assert.equal(new Set(models.map(m=>m.id)).size,3);
    for (const key of keys.slice(0,2)) assert.deepEqual(models.find(m=>m.name===key).badges,['LM Studio','MLX','4bit']);
    assert.deepEqual(models.find(m=>m.name===keys[2]).badges,['LM Studio']);
});

test('本地入口绑定被抢占时重新选端口，独立覆盖与多模型混用的地址不能顺延',async t=>{
    const {b,opts}=await fixture(t);
    const listen=http.Server.prototype.listen,attempts=[];
    t.mock.method(http.Server.prototype,'listen',function(options,...args){
        if (options?.host==='127.0.0.1') {
            attempts.push(options.port);
            if (attempts.length<3) {
                queueMicrotask(()=>this.emit('error',Object.assign(new Error('busy'),{code:'EADDRINUSE'})));
                return this;
            }
        }
        return listen.call(this,options,...args);
    });
    const port=opts.ports.ollama+1;
    const mixed={port,models:['name'],shared:true};
    await assert.rejects(b.ensureLocal(port,mixed),/占用/);
    assert.deepEqual(attempts,[port]);
    const relay=await b.ensureLocal(port,{...mixed,shared:false});
    assert.equal(attempts[1],port);
    assert.notEqual(relay.port,port);
    assert.equal((await fetch('http://127.0.0.1:'+relay.port+'/health')).status,200);
});

test('非默认服务端口贯穿发现、启动、缓存和服务改址，更新独用的 OpenCode 地址',async t=>{
    const {b,home,opts}=await fixture(t,(_,__,json)=>json({models:[]}),(_,__,json)=>json({models:[]}));
    const respond=(url,data,json)=>{
        if (url==='/api/tags') return json({models:[{name:'local',size:50}]});
        if (url==='/api/ps') return json({models:[{name:'local'}]});
        json({capabilities:['completion']});
    };
    const ol=await service(t,respond);
    const studio=await service(t,(_,__,json)=>json({models:[{type:'llm',key:'studio',loaded_instances:[{id:'loaded'}]}]}));
    opts.env.OLLAMA_HOST='http://localhost:'+ol;
    opts.env.LM_STUDIO_PORT=String(studio);
    const before='{"providers":{"ollama":{"models":{"local":{}}},"remote":{"settings":{"baseURL":"https://example.org/v1"}}}}';
    const config=file(home,'.config/opencode/opencode.json',before);
    const models=(await b.invoke('initialize')).models;
    assert.equal(models.find(m=>m.name==='local').servicePort,ol);
    assert.equal(models.find(m=>m.name==='studio').servicePort,studio);
    assert.equal(fs.readFileSync(config,'utf8'),before);
    await b.invoke('select',models.find(m=>m.name==='local').id);
    const started=await b.invoke('start');
    assert.equal(started.phase,'ready',started.error);
    assert.notEqual(started.endpoint,'http://127.0.0.1:'+ol);
    const after=JSON.parse(before);
    if (started.endpoint!=='http://127.0.0.1:11434') after.providers.ollama.settings={baseURL:started.endpoint+'/v1'};
    assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')),after);
    await b.invoke('stop');
    await b.invoke('select',models.find(m=>m.name==='studio').id);
    assert.equal((await b.invoke('start')).endpoint,started.endpoint);
    await b.invoke('stop');
    await b.invoke('select',models.find(m=>m.name==='local').id);
    const {catalogSlot}=JSON.parse(fs.readFileSync(b.path,'utf8'));
    const cacheFile=path.join(opts.dataDir,'model-catalog-'+catalogSlot+'.json');
    const cached=JSON.parse(fs.readFileSync(cacheFile,'utf8'));
    cached.find(m=>m.name==='local').servicePort=opts.ports.ollama;
    fs.writeFileSync(cacheFile,JSON.stringify(cached));
    await b.invoke('quit');
    const restored=new Backend(opts);
    await restored.invoke('initialize');
    const reconnect=await restored.invoke('start');
    assert.equal(reconnect.phase,'ready',reconnect.error);
    assert.equal(reconnect.endpoint,started.endpoint);
    await restored.invoke('quit');
});

test('OpenCode 仅修改独用的本机地址，保留注释、远程配置和同时发生的编辑',async t=>{
    const {home}=await fixture(t);
    const ports=require('../Windows/ports.cjs');
    const before='{// other addresses: http://127.0.0.1:11434/v1\n"provider":{"my":{"options":{"baseURL":"http://localhost:11434/v1","keep":"unchanged"},"models":{"a":{}},}, "remote":{"options":{"baseURL":"https://example.org:11434/v1"},"models":{"b":{}}}}}';
    const config=file(home,'.config/opencode/opencode.jsonc',before);
    const read=()=>ports.binding(ports.configs(home,{}),{backend:'GGUF',name:'a'});
    assert.equal(ports.configs(home,{}).length,1);
    const initial=read();
    const one={backend:'GGUF',name:'a',id:'first'};
    assert.equal(ports.binding([initial],one,[one,{...one,id:'second'}]),undefined);
    assert.equal(initial.port,11434);
    assert.equal(ports.sync(initial,11435),true);
    assert.equal(fs.readFileSync(config,'utf8'),before.replace('localhost:11434','localhost:11435'));
    assert.equal(ports.sync(initial,11436),false);
    fs.writeFileSync(config,'\uFEFF'+before);
    assert.equal(read()?.port,11434);
    assert.equal(ports.sync(read(),11435),true);
    assert.equal(fs.readFileSync(config,'utf8'),'\uFEFF'+before.replace('localhost:11434','localhost:11435'));
    const shared=before.replace('"a":{}','"a":{},"image":{"modelID":"a","type":"image"}');
    fs.writeFileSync(config,shared);
    assert.deepEqual(read().models,['a']);
    assert.equal(ports.sync(read(),11435),true);
    const multi=before.replace('"a":{}','"a":{},"b":{}');
    fs.writeFileSync(config,multi);
    assert.equal(ports.sync(read(),11436),false);
    assert.equal(fs.readFileSync(config,'utf8'),multi);
    assert.deepEqual(fs.readdirSync(path.dirname(config)),['opencode.jsonc']);
    assert.deepEqual(ports.candidates('ollama',{OLLAMA_HOST:'https://other:12345'},{ollama:11434},['studio:1235','ollama:11777'],[]),[11434,11777]);
    assert.deepEqual(ports.candidates('studio',{LM_STUDIO_HOST:'http://localhost:15100/v1/'},{studio:1234},[],[]),[15100,1234]);
    assert.equal(ports.localPort('127.0.0.1:15101/api'),15101);
    for (const address of ['http://example.org:15000/v1','http://localhost:15000/v1/chat','http://user@localhost:15000/api']) {
        assert.equal(ports.localPort(address),undefined);
    }
});

test('OpenCode 仅替换目标端口，保留转义和同端口的其他配置',async t=>{
    const {home}=await fixture(t);
    const ports=require('../Windows/ports.cjs');
    const original=String.raw`{"providers":{"a":{"settings":{"baseURL":"http:\/\/localhost:08123\/v1"},"models":{"a":{}}},"b":{"settings":{"baseURL":"http:\/\/localhost:08123\/v1"},"models":{"b":{}}}}}`;
    const fileName=file(home,'.config/opencode/opencode.jsonc',original);
    const entry=ports.binding(ports.configs(home,{}),{backend:'GGUF',name:'b'});
    assert.equal(entry.port,8123);
    assert(ports.sync(entry,12009));
    assert.equal(fs.readFileSync(fileName,'utf8'),original.replace(/:08123(?!.*:08123)/,':12009'));
});

test('端口冲突时不推断引擎身份，旧地址过多也能发现正在监听的 API',async()=>{
    const ports=require('../Windows/ports.cjs');
    const found=await ports.listeners('C:\\Windows',async()=> 'ollama 12001\ninferssd 12001\nvllm 12002\nsglang 12002\nvllm 12003');
    assert.equal(ports.apiEngine(found,12001),undefined);
    assert.equal(ports.apiEngine(found,12002),undefined);
    assert.equal(ports.apiEngine(found,12003),'vllm');
    const many=Array.from({length:12},(_,i)=>'compatible:'+(12020+i)+':vllm');
    const pick=ports.candidates('compatible',{}, {},many,[12110]);
    assert(pick.includes(12110) && pick.length===12);
    const live=ports.candidates('compatible',{}, {},['compatible:12111:vllm'],many.map(s=>+s.split(':')[1]));
    assert(live.includes(12111) && live.length===12);
    for (const kind of ['ollama','studio']) {
        const prior=many.map(s=>+s.split(':')[1]);
        const native=ports.candidates(kind,{}, {[kind]:12345},[kind+':12111',kind+':12112:cached'],prior);
        assert(native.includes(12111) && !native.includes(12112) && native.length===12);
    }
    const pinned=many.map(s=>s.replace(':vllm',':pinned'));
    assert.equal(ports.apiEngine(pinned,12020),undefined);
    assert.equal(ports.apiEngine([...pinned,...many],12020),'vllm');
    assert.deepEqual(ports.candidates('compatible',{}, {},[...pinned,'compatible:12111:vllm'],[12110]),pinned.map(s=>+s.split(':')[1]));
});

test('同轮服务发现只读取并解析一次客户端配置，下一轮和启动重新核验密钥',async t=>{
    const {b,home}=await fixture(t);
    const ports=require('../Windows/ports.cjs'),seen=new Map();
    const listener=name=>service(t,(url,_body,json,res)=>{
        seen.set(name,res.req.headers.authorization);
        json({data:[{id:name}]});
    });
    const left=await listener('left'),right=await listener('right');
    const found=[left,right].map(p=>'compatible:'+p+':inferssd');
    t.mock.method(ports,'listeners',async()=>found);
    const provider=(port,id,apiKey)=>({options:{baseURL:'http://localhost:'+port+'/v1',apiKey},models:{[id]:{}}});
    const config=secret=>JSON.stringify({provider:{a:provider(left,'left',secret),b:provider(right,'right','demo-right')}});
    const filename=file(home,'.config/opencode/opencode.json',config('demo-left'));
    const parse=JSON.parse,read=fs.readFileSync;
    let reads=0,parses=0;
    t.mock.method(fs,'readFileSync',function(path,...args){
        if (path===filename) reads++;
        return read(path,...args);
    });
    t.mock.method(JSON,'parse',function(text,...args){
        if (typeof text==='string' && text.includes('demo-right')) parses++;
        return parse(text,...args);
    });
    for (const secret of ['demo-left','new-left']) {
        fs.writeFileSync(filename,config(secret));
        reads=parses=0;
        seen.clear();
        await b.scanCatalog();
        assert.deepEqual(seen,new Map([['left','Bearer '+secret],['right','Bearer demo-right']]));
        assert.deepEqual([reads,parses],[1,1]);
        assert(!JSON.stringify(b.snapshot()).includes(secret));
    }
    fs.writeFileSync(filename,config('launch-left'));
    assert.equal(await b.serviceKey(left,found),'launch-left');
    assert.equal(await b.serviceKey(left,[]),undefined);
});

test('OpenCode 跨文件或两种结构重复定义时不选用旧地址和密钥，保留独立提供商',async t=>{
    const {home}=await fixture(t);
    const ports=require('../Windows/ports.cjs');
    const local=port=>({settings:{baseURL:'http://localhost:'+port+'/v1',apiKey:'local'},models:{['qwen-'+port]:{}}});
    const source={providers:{shared:local(12001),independent:local(12002)}};
    const other={provider:{shared:{options:{baseURL:'https://remote.invalid/v1'}}}};
    const config=file(home,'.config/opencode/opencode.json',JSON.stringify(source));
    const override=file(home,'.config/opencode/opencode.jsonc',JSON.stringify(other));
    function verify() {
        assert.deepEqual(ports.configs(home,{}).map(e=>e.key),['independent']);
        assert.equal(ports.localAPIKey(ports.configs(home,{}),12001),undefined);
        assert.equal(ports.localAPIKey(ports.configs(home,{}),12002),'local');
    }
    verify();
    fs.unlinkSync(override);
    fs.writeFileSync(config,JSON.stringify({...source,...other}));
    verify();
});

test('OpenCode 按模型级地址接入，只让 Ollama 匹配唯一的 latest 别名',async t=>{
    const {home}=await fixture(t);
    const ports=require('../Windows/ports.cjs');
    const provider={settings:{baseURL:'http://localhost:11434/v1',apiKey:'provider'},
        models:{short:{modelID:'qwen',settings:{baseURL:'http://127.0.0.1:12002/v1',apiKey:'local'}}}};
    const save=()=>file(home,'.config/opencode/opencode.json',JSON.stringify({providers:{local:provider}}));
    const config=save(),read=()=>ports.configs(home,{});
    const item={id:'one',backend:'Ollama',name:'qwen:latest'};
    assert.deepEqual(read().map(e=>e.port),[12002]);
    assert.equal(ports.localAPIKey(read(),12002),'local');
    assert.equal(ports.localAPIKey(read(),11434),undefined);
    assert.equal(ports.binding(read(),item,[item,{id:'other',name:'qwen',backend:'GGUF'}]),undefined);
    assert.equal(ports.binding(read(),{...item,backend:'GGUF'}),undefined);
    assert.equal(ports.binding(read(),{...item,name:'qwen:4b'}),undefined);
    const endpoint=ports.binding(read(),item);
    assert.equal(endpoint.port,12002);
    assert.equal(ports.sync(endpoint,12003),true);
    provider.models.short.settings.baseURL='http://127.0.0.1:12003/v1';
    assert.deepEqual(JSON.parse(fs.readFileSync(config)),{providers:{local:provider}});
    delete provider.models.short.settings.apiKey;
    provider.models.chat={modelID:'different'};
    save();
    assert.equal(ports.localAPIKey(read(),12003),undefined);
    assert.equal(ports.sync(ports.binding(read(),item),12004),false);
    provider.models.short.settings.baseURL='https://remote.invalid/v1';
    save();
    assert.equal(ports.binding(read(),item),undefined);
    const legacy={models:{short:{id:'qwen:latest',options:{baseURL:'http://localhost:12005/v1'}}}};
    fs.writeFileSync(config,JSON.stringify({provider:{local:legacy}}));
    assert.equal(ports.binding(read(),{...item,name:'qwen'}).port,12005);
    assert.equal(ports.sync(read()[0],12006),true);
    assert.equal(read()[0].port,12006);
});

test('本地服务按模型统计不同客户端，流式和普通响应均只计一次',async t=>{
    const {b}=await fixture(t,(url,body,json,res)=>{
        if (url==='/api/tags' || url==='/api/ps') return json({models:[{name:'q:latest',size:128}]});
        if (url==='/api/show') return json({capabilities:['completion']});
        assert.equal(body.model,'q:latest');
        if (url==='/api/chat') {
            res.writeHead(200,{'Content-Type':'application/x-ndjson'});
            res.write('{"done":false}\n{"done":true,"prompt_eval_c');
            return res.end('ount":12,"eval_count":4}\n');
        }
        if (url==='/v1/responses') return json({usage:{input_tokens:6,output_tokens:2}});
        if (body.bad) return res.writeHead(400).end('{"error":"bad"}');
        if (!body.stream) return json({usage:{prompt_tokens:8,completion_tokens:2}});
        assert.equal(body.stream_options.include_usage,true);
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        if (body.incomplete) return res.end();
        res.end('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":3}}}\n\ndata: [DONE]\n\n');
    },(url,body,json)=>{
        if (url==='/api/v1/models') return json({models:[{type:'llm',key:'studio',loaded_instances:[{id:'instance'}]}]});
        assert.equal(body.model,'instance');
        json({usage:{prompt_tokens:4,completion_tokens:2}});
    });
    const {models}=await b.invoke('initialize');
    const start=async name=>{
        await b.invoke('select',models.find(m=>m.name===name).id);
        const s=await b.invoke('start');
        assert.equal(s.phase,'ready',s.error);
        return s.endpoint;
    };
    const base=await start('q:latest');
    const post=(body,route='/v1/chat/completions',client='other')=>fetch(base+route,{method:'POST',
        headers:{'Content-Type':'application/json','User-Agent':client},body:JSON.stringify(body)});
    const total=async()=>(await b.usageReport(true)).periods[2].local;
    assert.equal((await (await fetch(base+'/v1/models')).json()).data[0].id,'q:latest');
    assert.equal((await post({model:'unknown'})).status,404);
    assert.equal((await post({},'/api/delete')).status,404);
    assert.equal((await post({bad:true})).status,400);
    await (await post({stream:true,incomplete:true})).text();
    assert.equal((await total()).calls,0);
    const implicit=await (await post({stream:true,model:'q'},undefined,'OpenCode')).text();
    assert.match(implicit,/\[DONE\]/);
    assert.doesNotMatch(implicit,/prompt_tokens/);
    assert.match(await (await post({stream:true,stream_options:{include_usage:true}})).text(),/prompt_tokens/);
    await (await post({stream:false})).text();
    await (await post({},'/api/chat')).text();
    await (await post({},'/v1/responses')).text();
    assert.deepEqual(await total(),{calls:5,reported:5,input:40,output:12,cache:6,timedTokens:0,seconds:0});
    await b.invoke('stop');
    assert.equal(await start('studio'),base);
    await (await post({model:'studio'})).text();
    assert.equal((await total()).input,4);
    assert.equal((await total()).calls,1);
    await b.invoke('stop');
    assert.equal((await fetch(base+'/v1/models')).status,200);
    assert.equal(b.s.phase,'off');
    await b.invoke('quit');
    await assert.rejects(fetch(base+'/v1/models'));
});

test('Ollama 同名换权重只跟随已确认的驻留摘要，旧回复不进入新会话',{timeout:10000},async t=>{
    const original={name:'Atlas:latest',size:2000,digest:'sha256:'+'a'.repeat(64),context_length:32768,
        capabilities:['completion','vision','tools'],details:{quantization_level:'Q8_0'}};
    const next={...original,digest:'b'.repeat(64),context_length:8192,capabilities:['completion'],details:{quantization_level:'Q4_K_M'}};
    const paused=Promise.withResolvers(),requests=[];
    let listed=original,resident=original;
    const {b}=await fixture(t,(route,body,json,res)=>{
        if (route==='/api/tags') return json({models:[listed]});
        if (route==='/api/show') return json(listed);
        if (route==='/api/ps') return json({models:[{...resident,context_length:4096}]});
        assert.equal(route,'/api/chat');
        requests.push(body.messages.map(m=>m.content));
        if (body.messages.at(-1).content==='old') {
            res.write('{"message":{"content":"partial"}}\n');
            return paused.resolve(()=>res.end('{"message":{"content":" reply"},"done":true}\n'));
        }
        res.end('{"message":{"content":"new answer"},"done":true}\n');
    });
    await b.invoke('initialize');
    const before=await b.invoke('start');
    assert.equal(before.phase,'ready');
    const reply=b.invoke('send','old'),release=await paused.promise;
    listed=next;
    await b.invoke('scan');
    assert.equal(b.s.selected.digest,'a'.repeat(64));
    assert.equal(b.s.conversationId,before.conversationId);
    resident=next;
    const swapped=await b.invoke('scan');
    assert.equal(swapped.selected.id,before.selected.id);
    assert.equal(swapped.endpoint,before.endpoint);
    assert.equal(swapped.selected.digest,next.digest);
    assert.notEqual(swapped.conversationId,before.conversationId);
    assert.deepEqual(swapped.turns,[]);
    assert.deepEqual(swapped.selected.capabilities,['文本']);
    assert.deepEqual(swapped.selected.badges,['Ollama 服务','Q4_K_M']);
    assert.equal(swapped.context,8);
    assert.equal(swapped.actualContext,4096);
    release();
    assert.deepEqual((await reply).turns,[]);
    await b.invoke('stop');
    resident=original;
    const blocked=await b.invoke('start');
    assert.equal(blocked.phase,'off');
    assert.match(blocked.error,/驻留模型/);
    resident=next;
    assert.equal((await b.invoke('start')).phase,'ready');
    await b.invoke('send','new');
    assert.deepEqual(requests,[['old'],['new']]);
    listed=resident=original;
    assert.deepEqual((await b.invoke('scan')).turns.map(t=>t.content),['old','partial reply']);
});

test('LM Studio 同名模型换权重后隔离旧消息，切回同一版本可继续',async t=>{
    const prompts=[];
    const row={key:'Orbit-7B',type:'llm',size_bytes:1500,loaded_instances:[],quantization:{name:'Q4_K_M'}};
    const {b}=await fixture(t,null,(route,body,json)=>{
        if (route==='/api/v1/models') return json({models:[row]});
        if (route==='/api/v1/models/load') return json({instance_id:'inst'+row.size_bytes});
        if (route==='/api/v1/models/unload') return json({});
        assert.equal(route,'/v1/chat/completions');
        prompts.push([body.model,body.messages.map(m=>m.content)]);
        json({choices:[{message:{content:'ok'}}]});
    });
    await b.invoke('initialize');
    const before=await b.invoke('start');
    assert.equal(before.phase,'ready');
    await b.invoke('send','first');
    await b.invoke('stop');
    Object.assign(row,{size_bytes:2700,quantization:{name:'Q8_0'}});
    const next=await b.invoke('scan');
    assert.equal(next.selected.id,before.selected.id);
    assert.notEqual(next.conversationId,before.conversationId);
    assert.deepEqual(next.turns,[]);
    assert.equal((await b.invoke('start')).phase,'ready');
    await b.invoke('send','second');
    assert.deepEqual(prompts,[['inst1500',['first']],['inst2700',['second']]]);
    await b.invoke('stop');
    Object.assign(row,{size_bytes:1500,quantization:{name:'Q4_K_M'}});
    const restored=await b.invoke('scan');
    assert.equal(restored.conversationId,before.conversationId);
    assert.deepEqual(restored.turns.map(t=>t.content),['first','ok']);
});

test('LM Studio 运行时刷新仅跟随原端口已连接实例，确认换权重后不卸载外部实例',async t=>{
    const row={key:'Orbit-7B',type:'llm',size_bytes:1500,loaded_instances:[{id:'running'}]};
    const {b}=await fixture(t,null,(route,body,json)=>{
        assert.equal(route,'/api/v1/models');
        json({models:[row]});
    });
    await b.invoke('initialize');
    const before=await b.invoke('start');
    assert.equal(before.phase,'ready');
    b.s.turns=[{role:'user',content:'first'}];
    row.size_bytes=2700;
    row.loaded_instances=[{id:'unrelated'}];
    const deferred=await b.invoke('scan');
    assert.equal(deferred.selected.size,1500);
    assert.equal(deferred.turns[0].content,'first');
    row.loaded_instances=[{id:'running',config:{context_length:4096}}];
    const changed=await b.invoke('scan');
    assert.equal(changed.selected.size,2700);
    assert.equal(changed.actualContext,4096);
    assert.notEqual(changed.conversationId,before.conversationId);
    assert.deepEqual(changed.turns,[]);
    await b.invoke('stop');
});

test('停止或切到别的模型后补全兼容服务的大小和摘要，稀疏清单不重置对话',async t=>{
    const {b}=await fixture(t);
    let row={id:'Orbit-7B'};
    const port=await service(t,(route,body,json)=>{
        if (route==='/v1/models') return json({data:[row,{id:'Zed-4B'}]});
        assert.equal(route,'/v1/chat/completions');
        json({choices:[{message:{content:'ok'}}]});
    });
    b.env.GLIMMER_API_PORTS=String(port);
    const {models}=await b.invoke('initialize');
    await b.invoke('start');
    const before=await b.invoke('send','old');
    await b.invoke('stop');
    row.size_bytes=1500;
    const sized=await b.invoke('scan');
    assert.equal(sized.conversationId,before.conversationId);
    assert.deepEqual(sized.turns,before.turns);
    await b.invoke('select',models.find(m=>m.name==='Zed-4B').id);
    row.digest='a'.repeat(64);
    await b.invoke('scan');
    row={id:row.id};
    await b.invoke('scan');
    const original=await b.invoke('select',before.selected.id);
    assert.equal(original.conversationId,before.conversationId);
    assert.deepEqual(original.turns,before.turns);
    row.digest='b'.repeat(64);
    const changed=await b.invoke('scan');
    assert.notEqual(changed.conversationId,before.conversationId);
    assert.deepEqual(changed.turns,[]);
    row.digest='a'.repeat(64);
    assert.deepEqual((await b.invoke('scan')).turns,before.turns);
});

test('兼容服务逐步补全大小和摘要时不重置对话，后续换权重仍隔离旧草稿键',async t=>{
    const {b}=await fixture(t);
    const row={id:'Orbit-7B'};
    const port=await service(t,(route,body,json)=>{
        if (route==='/v1/models') return json({data:[row]});
        assert.equal(route,'/v1/chat/completions');
        json({choices:[{message:{content:'ok'}}]});
    });
    b.env.GLIMMER_API_PORTS=String(port);
    await b.invoke('initialize');
    const original=await b.invoke('start');
    assert.equal(original.phase,'ready');
    b.s.turns=[{role:'user',content:'prompt'}];
    for (const field of [{size_bytes:1000},{digest:'a'.repeat(64)}]) {
        Object.assign(row,field);
        const enriched=await b.invoke('scan');
        assert.equal(enriched.conversationId,original.conversationId);
        assert.equal(enriched.turns[0].content,'prompt');
    }
    row.digest='b'.repeat(64);
    const changed=await b.invoke('scan');
    assert.notEqual(changed.conversationId,original.conversationId);
    assert.deepEqual(changed.turns,[]);
    row.digest='a'.repeat(64);
    const restored=await b.invoke('scan');
    assert.equal(restored.conversationId,original.conversationId);
    assert.equal(restored.turns[0].content,'prompt');
});

test('同一兼容端点运行时换权重，旧回复与续接仍绑定原权重，缺字段不触发换代',{timeout:8000},async t=>{
    const {b}=await fixture(t);
    const pending=Promise.withResolvers(),requests=[];
    const {routingKey}=require('../Windows/usage.cjs');
    const base={id:'Atlas-7B',owned_by:'local'};
    let row={...base,size_bytes:1000000,digest:'a'.repeat(64),context_length:32768,capabilities:['completion','vision','tools']};
    const port=await service(t,(route,body,json)=>{
        if (route==='/v1/models') return json({data:[row]});
        if (route==='/v1/chat/completions') return json({choices:[{message:{content:'ok'}}]});
        assert.equal(route,'/v1/responses');
        requests.push(body.input);
        const result={id:body.input,model:row.id,status:'completed',output_text:'ok'};
        if (body.input==='waiting') return pending.resolve(()=>json(result));
        json(result);
    });
    b.env.GLIMMER_API_PORTS=String(port);
    await b.invoke('initialize');
    await b.invoke('unifiedAccess',true);
    assert.equal((await b.invoke('start')).phase,'ready');
    const current=b.s.selected,version=routingKey(current),track=b.track;
    const post=async(input,previous_response_id)=>{
        const r=await fetch(b.s.endpoint+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model:'Glimmer One',input,previous_response_id})});
        await r.text();
        return r.status;
    };
    assert.equal(await post('first'),200);
    const originalChat=b.s.conversationId;
    b.s.turns=[{role:'user',content:'old draft context'}];
    row={...base};
    await b.invoke('scan');
    assert.equal(b.s.conversationId,originalChat);
    assert.equal(b.s.turns[0].content,'old draft context');
    assert.equal(b.s.selected,current);
    assert.equal(routingKey(current),version);
    assert.equal(b.s.actualContext,32768);
    const waiting=post('waiting','first'),release=await pending.promise;
    row={...base,size_bytes:1000000,digest:'b'.repeat(64),context_length:4096,capabilities:['completion']};
    await b.invoke('scan');
    release();
    assert.equal(await waiting,200);
    assert.equal(b.s.selected.digest,row.digest);
    assert.notEqual(b.s.conversationId,originalChat);
    assert.deepEqual(b.s.turns,[]);
    assert.equal(b.track,track);
    assert.equal(b.track.item,b.s.selected);
    assert.equal(current.digest,'a'.repeat(64));
    assert.notEqual(routingKey(b.s.selected),version);
    assert.equal(b.s.selected.id,current.id);
    assert.deepEqual(b.s.selected.capabilities,['文本']);
    assert.deepEqual([b.s.actualContext,b.track.actual,b.s.selected.serviceContext,b.s.selected.maxContext],[4096,4096,4096,4096]);
    assert.equal(await post('wrong','first'),409);
    assert.equal(await post('wrong','waiting'),409);
    assert.equal(await post('new'),200);
    assert.equal(await post('follow','new'),200);
    row={...base,size_bytes:2000000};
    await b.invoke('scan');
    assert.equal(b.s.selected.digest,undefined);
    assert.equal(b.s.selected.maxContext,null);
    assert.equal(b.s.actualContext,null);
    assert.equal(await post('wrong','new'),409);
    assert.deepEqual(requests,['first','waiting','new','follow']);
    const sized=b.s.conversationId;
    b.s.turns=[{role:'user',content:'size only'}];
    row={...base,size_bytes:3000000};
    await b.invoke('scan');
    assert.notEqual(b.s.conversationId,sized);
    assert.deepEqual(b.s.turns,[]);
    row={...base,size_bytes:1000000,digest:'a'.repeat(64)};
    await b.invoke('scan');
    assert.equal(b.s.conversationId,originalChat);
    assert.equal(b.s.turns[0].content,'old draft context');
});

test('本机兼容引擎经模型列表发现，启动预热不计量，停止后保留原服务',async t=>{
    const {opts,b}=await fixture(t);
    const upstream=await service(t,(route,body,json)=>{
        if (route==='/v1/models') return json({data:[{id:'custom',max_model_len:8192,modalities:['text','image'],capabilities:['tools','thinking']}]});
        assert.equal(route,'/v1/chat/completions');
        assert.equal(body.model,'custom');
        json({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:3,completion_tokens:2}});
    });
    await b.invoke('initialize');
    assert.equal((await b.invoke('addService',80)).models.length,0);
    const {selected}=await b.invoke('addService',upstream);
    t.mock.method(require('../Windows/ports.cjs'),'listeners',async()=>['compatible:'+upstream+':llama.cpp']);
    assert.equal((await b.invoke('scan')).models[0].id,selected.id);
    assert.equal(selected.backend,'本机 API');
    assert.deepEqual(selected.capabilities,['文本','视觉','工具','思考']);
    assert.equal(selected.maxContext,8192);
    const running=await b.invoke('start');
    assert.equal(running.phase,'ready',running.error);
    assert.equal(running.borrowed,true);
    assert.equal((await b.usageReport(true)).periods[2].total.calls,0);
    const res=await fetch(running.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:'custom',messages:[{role:'user',content:'ok'}]})});
    assert.equal((await res.json()).usage.prompt_tokens,3);
    assert.equal((await b.usageReport(true)).periods[2].total.calls,1);
    await b.invoke('stop');
    assert.equal((await fetch('http://127.0.0.1:'+upstream+'/v1/models')).status,200);
});

test('选中磁盘 Ollama 时只复用清单摘要一致的服务，复用不改选中项也不重新扫盘',async t=>{
    let online=false,model,borrowed=0;
    const {b,home,opts}=await fixture(t,(url,_body,json)=>{
        if (url==='/api/tags') return json({models:online?[model]:[]});
        if (url==='/api/show') return json({capabilities:['completion']});
        if (url==='/api/ps') {borrowed++;return json({models:[model]});}
        assert.fail('不应卸载借用的模型');
    });
    const contents=JSON.stringify({layers:[layer(37)]});
    const engine=engineFile(home,'ollama.exe');
    blob(path.join(home,'.ollama/models'),37);
    const manifest=file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/latest',contents);
    const digest=require('node:crypto').createHash('sha256').update(contents).digest('hex');
    model={name:'local:latest',size:37,digest};
    opts.env.OLLAMA_HOST='127.0.0.1:'+opts.ports.ollama;
    const disk=(await b.invoke('initialize')).selected;
    assert.equal(disk.backend,'Ollama');
    await b.invoke('context',16);
    file(home,'Models/not-rescanned.gguf',gguf());
    online=true;
    const run=await b.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.selected.id,disk.id);
    assert.equal(run.borrowed,true);
    assert.equal(run.models.length,1);
    assert.equal((await b.invoke('stop')).endpoint,run.endpoint);
    const linked=await b.invoke('scan');
    assert.equal(linked.selected.backend,'Ollama 服务');
    assert.equal(linked.context,16);
    model.digest='b'.repeat(64);
    assert.equal((await b.invoke('scan')).models.filter(m=>m.name===model.name).length,2);
    await b.invoke('select',disk.id);
    fs.unlinkSync(engine);
    assert.match((await b.invoke('start')).error,/ollama/i);
    model.digest=digest;
    fs.writeFileSync(manifest,contents+'\n');
    assert.match((await b.invoke('start')).error,/清单已变更/);
    assert.equal(borrowed,1);
});

test('已关联的 Ollama 服务离线时复用原始仓库，从 WinGet 找到可执行文件', {skip:process.platform==='win32'},async t=>{
    const contents=JSON.stringify({layers:[layer(37)]});
    const digest=require('node:crypto').createHash('sha256').update(contents).digest('hex');
    let online=true;
    const {b,home,opts}=await fixture(t,(_url,_body,json)=>json({models:online?[{name:'local:latest',size:37,digest}]:[]}));
    blob(path.join(home,'.ollama/models'),37);
    file(home,'.ollama/models/manifests/registry.ollama.ai/library/local/latest',contents);
    const engine=file(home,'Microsoft/WinGet/Links/ollama.exe',[
        '#!/usr/bin/env node',
        'const http=require("node:http")',
        'if (!process.argv.includes("serve") || process.env.OLLAMA_MODELS!=='+JSON.stringify(path.join(home,'.ollama/models'))+') process.exit(2)',
        'const port=Number(process.env.OLLAMA_HOST.split(":").at(-1))',
        'http.createServer((req,res)=>res.end(JSON.stringify({models:[{name:"local:latest"}]}))).listen(port,"127.0.0.1")'
    ].join('\n'));
    fs.chmodSync(engine,0o755);
    opts.env.PATH=path.dirname(process.execPath);
    opts.env.LOCALAPPDATA=home;
    const {selected}=await b.invoke('initialize');
    assert.equal(selected.backend,'Ollama 服务');
    online=false;
    const restored=new Backend(opts);
    t.after(()=>restored.invoke('quit'));
    await restored.invoke('initialize');
    const run=await restored.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.selected.id,selected.id);
    assert.equal(run.borrowed,false);
    assert.equal((await restored.invoke('stop')).phase,'off');
});

test('同名多个服务的标识按端口隔离，失联时拒绝自动切到另一份，保留选择和独立统计',async t=>{
    let first=true;
    const local={name:'same',size:100};
    const respond=(url,_body,json)=>json(url==='/api/show'?{capabilities:['completion']}:{models:[local]});
    const {b,opts}=await fixture(t,(url,data,json)=>first?respond(url,data,json):json({models:[]}));
    const port=await service(t,respond);
    opts.env.OLLAMA_HOST='127.0.0.1:'+port;
    const {models}=await b.invoke('initialize');
    const a=models.find(m=>m.servicePort===opts.ports.ollama),other=models.find(m=>m.servicePort===port);
    assert.equal(models.length,2);
    assert.notEqual(a.id,other.id);
    t.mock.method(b.usage,'readExternal',()=>assert.fail('同名服务不能各自导入旧账单'));
    await b.invoke('select',a.id);
    await b.usageReport(true);
    b.usage.record(a,'chat',null);
    first=false;
    assert.match((await b.invoke('start')).error,/找不到/);
    await b.invoke('select',other.id);
    assert.equal((await b.invoke('scan')).selected.id,other.id);
    assert.equal((await b.usageReport(false)).periods[2].total.calls,0);
    const restored=new Backend(opts);
    t.after(()=>restored.invoke('quit'));
    assert.equal((await restored.invoke('initialize')).selected.id,other.id);
    assert.equal((await restored.invoke('start')).phase,'ready');
    assert.equal((await restored.invoke('stop')).phase,'off');
});

test('重新接入已关闭的本机 API，缓存不会被误判为本次连接成功',async t=>{
    let online=true;
    const {b}=await fixture(t);
    const port=await service(t,(_,__,json)=>json({data:online?[{id:'local'}]:[]}));
    assert.equal((await b.invoke('addService',port)).addedService,true);
    online=false;
    const failed=await b.invoke('addService',port);
    assert.equal(failed.addedService,false);
    assert.equal(failed.models.length,1);
    assert.equal(b.snapshot().addedService,undefined);
    assert.deepEqual((await b.invoke('scan')).models,[]);
    online=true;
    assert.equal((await b.invoke('scan')).selected.servicePort,port);
});

test('补加模型仓库时复用目录中的服务，移除后解除离线回退',async t=>{
    const content=JSON.stringify({layers:[layer(70)]});
    const digest=require('node:crypto').createHash('sha256').update(content).digest('hex');
    const {b,home}=await fixture(t,(_,__,json)=>json({models:[{name:'test:latest',size:70,digest}]}));
    const folder=path.join(home,'manual');
    blob(folder,70);
    file(folder,'manifests/registry.ollama.ai/library/test/latest',content);
    const {models}=await b.invoke('initialize');
    assert.equal(models.length,1);
    const merged=await b.invoke('addFolder',folder);
    assert.equal(merged.models.length,1);
    assert.equal(merged.selected.manifest.digest,digest);
    const removed=await b.invoke('removeFolder',folder);
    assert.equal(removed.models.length,1);
    assert.equal(removed.selected.manifest,undefined);
    assert.equal(removed.selected.usageID,merged.selected.usageID);
    const moved=path.join(home,'moved');
    fs.renameSync(folder,moved);
    const linked=await b.invoke('addFolder',moved);
    assert.equal(linked.models.length,1);
    assert.equal(linked.selected.manifest.file,path.join(moved,'manifests/registry.ollama.ai/library/test/latest'));
});

test('切换前核验目标，服务离线或磁盘文件已删除时保留运行中模型',async t=>{
    let online=true,queries=0;
    const {b,home}=await fixture(t,(_,__,json)=>json({models:[{name:'current',size:30}]}),
        (route,_,json)=>{
            assert.equal(route,'/api/v1/models');
            queries++;
            json({models:online?[{key:'target',type:'llm',loaded_instances:[{id:'loaded'}]}]:[]});
        });
    engineFile(home);
    const removed=file(home,'Models/removed.gguf',gguf());
    const {models}=await b.invoke('initialize');
    const pick=name=>b.invoke('select',models.find(m=>m.name===name).id);
    await pick('current');
    const running=await b.invoke('start');
    const prior=b.track;
    fs.unlinkSync(removed);
    online=false;
    for (const target of ['removed','target']) {
        const result=await pick(target);
        assert(result.error);
        assert.equal(result.phase,'ready');
        assert.equal(result.selected.id,running.selected.id);
        assert.equal(b.track,prior);
        assert.equal((await fetch(running.endpoint+'/v1/models')).status,200);
    }
    online=true;
    queries=0;
    const next=await pick('target');
    assert.equal(next.phase,'ready',next.error);
    assert.equal(next.selected.name,'target');
    assert.equal(queries,1);
});

test('连续切换沿用原运行时间，预检失败保留计时，加载失败或手动停止后重新计时',async t=>{
    let fail=false,available=true;
    const {b}=await fixture(t,null,(url,data,json)=>{
        if (url==='/api/v1/models') return json({models:(available?['a','b','c']:['c']).map(key=>({key,type:'llm'}))});
        if (url==='/api/v1/models/load') return json(fail ? {}:{instance_id:data.model});
        if (url==='/api/v1/models/unload') return json({});
        assert.fail(url);
    });
    const {models}=await b.invoke('initialize');
    const pick=name=>b.invoke('select',models.find(m=>m.name===name).id);
    await pick('a');
    assert.equal((await b.invoke('start')).phase,'ready');
    const since=b.s.readySince=Date.now()-65000;
    const states=[];
    b.notify=(event,s)=>{if(event==='state')states.push(s);};
    const [,last]=await Promise.all([pick('b'),pick('c')]);
    assert(states.some(s=>s.phase==='loading'));
    assert(states.every(s=>s.phase!=='off' && s.readySince===since));
    assert.equal(last.selected.name,'c');
    assert.equal(last.readySince,since);
    available=false;
    const rejected=await pick('a');
    assert(rejected.error);
    assert.equal(rejected.readySince,since);
    available=true;
    assert.equal((await pick('b')).readySince,since);
    fail=true;
    const failed=await pick('a');
    assert.equal(failed.phase,'off');
    assert.equal(failed.readySince,null);
    fail=false;
    assert((await b.invoke('start')).readySince>since);
    b.s.readySince=since;
    assert.equal((await b.invoke('stop')).readySince,null);
    assert((await b.invoke('start')).readySince>since);
});

test('切换卸载或加载期间主动停止，迟到的响应不会恢复计时或启动下一模型',async t=>{
    let pause;
    const {b}=await fixture(t,null,(url,data,json)=>{
        if (url==='/api/v1/models') return json({models:['a','b'].map(key=>({key,type:'llm'}))});
        const complete=()=>json({instance_id:data.model});
        if (pause && url==='/api/v1/models/'+pause.route) return pause.resolve(complete);
        complete();
    });
    const {models}=await b.invoke('initialize');
    const pick=name=>b.invoke('select',models.find(m=>m.name===name).id);
    for (const route of ['unload','load']) {
        await pick('a');
        assert.equal((await b.invoke('start')).phase,'ready');
        const since=b.s.readySince=Date.now()-65000;
        pause={...Promise.withResolvers(),route};
        const switching=pick('b');
        const complete=await pause.promise;
        assert.equal(b.s.readySince,since);
        pause=null;
        const stopping=b.invoke('stop');
        complete();
        await Promise.all([switching,stopping]);
        assert.equal(b.s.phase,'off');
        assert.equal(b.s.readySince,null);
        assert((await b.invoke('start')).readySince>since);
        await b.invoke('stop');
    }
});

test('切换预检期间主动停止，迟到的响应不能重启模型或更换选择',async t=>{
    const entered=Promise.withResolvers();
    let pending;
    const listing={models:[{key:'target',type:'llm',loaded_instances:[{id:'loaded'}]}]};
    const {b}=await fixture(t,(_,__,json)=>json({models:[{name:'current',size:30}]}),(_,__,json)=>{
        if (b.s.phase==='ready') {pending=json;entered.resolve();}
        else json(listing);
    });
    const {models}=await b.invoke('initialize');
    const pick=name=>b.invoke('select',models.find(m=>m.name===name).id);
    await pick('current');
    assert.equal((await b.invoke('start')).phase,'ready');
    const switching=pick('target');
    await entered.promise;
    await b.invoke('stop');
    pending(listing);
    await switching;
    assert.equal(b.s.phase,'off');
    assert.equal(b.s.selected.name,'current');
});

test('切换预检不复用即将随旧模型关闭的引擎和本机入口',async t=>{
    const {b,opts}=await fixture(t,(_,__,json)=>json({models:[{name:'live',size:40}]}));
    let queries=0;
    const closedSoon=await service(t,(_,__,json)=>{queries++;json({models:[{name:'managed',size:40}]});});
    const gateway=await service(t,(_,__,json)=>{queries++;json({models:[{name:'local',size:40}]});});
    b.track={child:{},port:closedSoon,closeLocal:()=>{},clientPort:gateway};
    try {
        const found=[closedSoon,gateway,opts.ports.ollama].map(p=>'ollama:'+p);
        assert.deepEqual((await b.services('ollama',found,[])).models.map(m=>m.name),['live']);
        assert.equal(queries,0);
    } finally {b.track=null;}
});

test('Windows 仅从本机监听进程识别引擎，Python 限定显式服务入口',async()=>{
    const ports=require('../Windows/ports.cjs');
    const found=await ports.listeners('C:\\Windows',async (exe,args)=>{
        assert.match(exe,/\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
        const command=args.at(-1);
        assert.doesNotMatch(command,/else if/);
        assert.match(command,/Get-NetTCPConnection -State Listen/);
        assert.match(command,/ProcessId=\$owner/);
        // Exercise the exact allowlist embedded in the PowerShell command.
        const rules=[...command.matchAll(/\$cmd -match '([^']+)'\) \{ \$engine='([^']+)'/g)];
        const engine=line=>rules.find(([,pattern])=>new RegExp(pattern,'i').test(line))?.[2];
        assert.equal(engine('python.exe -m vllm.entrypoints.openai.api_server --model small'),'vllm');
        assert.equal(engine('"C:\\Python Tools\\python.exe" -u -m sglang.launch_server --model-path tiny'),'sglang');
        assert.equal(engine('python -I -m llama_cpp.server --model test.gguf'),'llama.cpp');
        assert.equal(engine('python "C:\\my env\\Scripts\\vllm.exe" serve tiny'),'vllm');
        assert.equal(engine('python -m vllm.entrypoints.cli.main serve tiny'),'vllm');
        assert.equal(engine('python "C:\\AI Env\\Scripts\\sglang.exe" serve --model-path tiny'),'sglang');
        assert.equal(engine('python -m "sglang.cli.main" "serve" --model-path tiny'),'sglang');
        assert.equal(engine('python.exe "-m" "serve.server" "--engine=strata"'),'strata');
        assert.equal(engine('python.exe -m serve.server --engine-bin "D:\\AI Tools\\bin\\basalt.exe" --config local.json'),'basalt');
        assert.equal(engine('python.exe -m serve.server --engine-bin=D:/bin/basalt.exe'),'basalt');
        assert.equal(engine('python -m serve.server --engine-bin "D:\\AI Tools\\Basalt-Ada\\bin\\basalt.exe"'),'basalt-ada');
        assert.equal(engine('python -m serve.server --engine-bin=C:/basalt-v0.11.0-ada.3-windows-x64/bin/basalt.exe'),'basalt-ada');
        assert.equal(engine('python -m serve.server --engine-bin D:/NotBasalt-Ada/bin/basalt.exe'),'basalt');
        assert.equal(engine('python -m serve.server --engine maya --config local.json'),'projectmaya');
        assert.equal(engine('python -u "C:\\AI Lab\\project-maya\\serve\\server.py" "--engine=maya"'),'projectmaya');
        assert.equal(engine('python D:/project-maya/serve/server.py --engine=strata'),'projectmaya');
        assert.equal(engine('python "C:\\Models and Apps\\PolyStrata\\terminal\\serve\\server.py" --engine strata'),'polystrata');
        assert.equal(engine('"C:\\AI Lab\\PolyStrata\\terminal\\.venv\\Scripts\\python.exe" -m serve.server --engine=strata'),'polystrata');
        assert.equal(engine('python -m serve.server --engine strata --config D:/PolyStrata/terminal/strata-qwen.json'),'polystrata');
        assert.equal(engine('python -m serve.server --engine strata --prompt D:/PolyStrata/terminal/strata-qwen.json'),'strata');
        assert.equal(engine('python D:/NotPolyStrata/terminal/serve/server.py --engine strata'),'strata');
        assert.equal(engine('python.exe -m serve.server --engine-bin D:/bin/notbasalt.exe'),undefined);
        assert.equal(engine('python.exe -m serve.server --prompt "--engine-bin D:/bin/basalt.exe"'),undefined);
        assert.equal(engine('python.exe -I -X utf8 "D:\\AI Tools\\strata.py" "serve" --profile tiny'),'strata');
        assert.equal(engine('python koboldcpp.py --model a.gguf'),'koboldcpp');
        assert.equal(engine('python.exe -m serve.server --engine strata --config local.json'),'strata');
        assert.equal(engine('"D:\\Strata\\python.exe" "D:\\Strata\\serve\\server.py" "--engine" "strata" "--config" "local.json"'),'strata');
        assert.equal(engine('"C:\\Python Tools\\python.exe" -u "D:\\AI Tools\\serve\\server.py" --engine=strata'),'strata');
        assert.equal(engine('python.exe .\\serve\\server.py --engine "strata" --port 8100'),'strata');
        assert.equal(engine('python.exe D:\\AI\\strata.py serve --config local.json'),'strata');
        assert.equal(engine('python "C:/AI Tools/strata.py" serve'),'strata');
        for (const invalid of ['python -m http.server','python -m llama_cpp.server.unknown','python -m proxy --desc vllm',
            'python -m vllm.entrypoints.cli.main bench serve','python -m sglang.cli.main version',
            'python "C:\\Tools\\sglang.exe" generate serve','python -m sglang.cli.main serve-other',
            'python other.py sglang.exe serve','python -m "llama_cpp.server','python -m llama_cpp.server"',
            'python -cfoo\\vllm.exe serve tiny','python -cfoo\\koboldcpp.py --model tiny','python -X utf8 -c test -m llama_cpp.server',
            'python "-cfoo\\sglang.exe" serve tiny',
            'python -m serve.server --engine mock','python -m serve.server --engine strata-other',
            'python -m serve.server --engine maya-demo','python -m serve.server --prompt --engine maya',
            'python -m serve.server --prompt --engine-bin D:/Basalt-Ada/bin/basalt.exe',
            'python -c "D:/PolyStrata/terminal/serve/server.py --engine strata"','python polystrata.py benchmark',
            'python -m serve.server --prompt "--engine strata"','python server.py --engine strata',
            'python C:\\unrelated\\server.py --engine strata','python -m unrelated.serve.server --engine strata',
            'python -c "import serve.server" --engine strata','python script.py -m serve.server --engine strata',
            'python not-strata.py serve','python strata.py inspect','python strata.py serve-other',
            'python -c "print(42)" -m sglang.launch_server','python script.py --args "-m llama_cpp.server"'])
            assert.equal(engine(invalid),undefined);
        return 'vllm 8000\r\nollama 11434\r\nstudio 1234\r\nproxy 8800\r\nvllm 8000\r\nsglang 70000\r\nstrata 8100\n'+
            'polystrata 8101\nprojectmaya 8102\nbasalt-ada 8103\ninferssd 8104';
    });
    assert.deepEqual(found,['compatible:8000:vllm','ollama:11434','studio:1234','compatible:8100:strata',
        'compatible:8101:polystrata','compatible:8102:projectmaya','compatible:8103:basalt-ada','compatible:8104:inferssd']);
    assert.equal(ports.apiEngine(found,8000),'vllm');
    assert.equal(ports.apiEngine(found,1234),undefined);
    assert.equal(ports.apiEngine(found,8100),'strata');
});

test('Windows PowerShell 不可用时按原生程序 PID 匹配回环监听，不探测普通 Python 或远端连接',async()=>{
    const ports=require('../Windows/ports.cjs');
    const found=await ports.listeners('C:\\Windows',async (exe,args)=>{
        if (exe.endsWith('powershell.exe')) return null;
        if (exe.endsWith('tasklist.exe')) return ['llama-server','koboldcpp_nocuda','LM Studio Helper','ollama','python','web-proxy','vllm',
            'llamafile','mistralrs-server','mistralrs-other','ovms','seppia','basalt','inferssd-server','inferssd','inferssd-server-alt']
            .map((name,i)=>'"'+name+'.exe","'+(i+10)+'","Console"').join('\r\n');
        assert(exe.endsWith('netstat.exe'));
        return ['  TCP    127.0.0.1:19110     0.0.0.0:0     LISTENING     10',
            '  TCP    0.0.0.0:19111     0.0.0.0:0     LISTENING     11',
            '  TCP    127.0.0.1:19112     0.0.0.0:0     LISTENING     12',
            '  TCP    127.0.0.1:19113     0.0.0.0:0     LISTENING     13',
            '  TCP    127.0.0.1:19114     0.0.0.0:0     LISTENING     14',
            '  TCP    127.0.0.1:19115     0.0.0.0:0     LISTENING     15',
            '  TCP    192.168.1.2:19116     0.0.0.0:0     LISTENING     16',
            '  TCP    127.0.0.1:19118     0.0.0.0:0     LISTENING     17',
            '  TCP    127.0.0.1:19119     0.0.0.0:0     LISTENING     18',
            '  TCP    127.0.0.1:19120     0.0.0.0:0     LISTENING     19',
            '  TCP    127.0.0.1:19121     0.0.0.0:0     LISTENING     20',
            '  TCP    127.0.0.1:19122     0.0.0.0:0     LISTENING     21',
            '  TCP    127.0.0.1:19123     0.0.0.0:0     LISTENING     22',
            '  TCP    127.0.0.1:19124     0.0.0.0:0     LISTENING     23',
            '  TCP    127.0.0.1:19125     0.0.0.0:0     LISTENING     24',
            '  TCP    127.0.0.1:19126     0.0.0.0:0     LISTENING     25',
            '  TCP    127.0.0.1:19117     127.0.0.1:1111     ESTABLISHED     10'].join('\r\n');
    });
    assert.deepEqual(found,['compatible:19110:llama.cpp','compatible:19111:koboldcpp','studio:19112','ollama:19113',
        'compatible:19118:llamafile','compatible:19119:mistralrs','compatible:19121:ovms',
        'compatible:19122:seppia','compatible:19123:basalt','compatible:19124:inferssd']);
});

test('自动发现的 API 要求引擎和原始 ID 一致，跨端口保留身份，拒绝同名歧义、失效缓存与伪装响应',async t=>{
    const ports=require('../Windows/ports.cjs');
    const {b,opts}=await fixture(t);
    let calls=0,owner='local',list=[];
    const respond=(url,body,json)=>{
        if (url==='/v1/models') return json({data:[{id:'sample',owned_by:owner},{id:'remote',remote_host:'remote'},
            {id:'embed',type:'embedding'},{id:'loop',owned_by:'glimmer'}]});
        assert.equal(url,'/v1/chat/completions');
        assert.equal(body.model,'sample');
        calls++;
        json({choices:[{message:{content:'ok'}}]});
    };
    const a=await service(t,respond),second=await service(t,respond),third=await service(t,respond);
    const id=p=>'compatible:'+p+':sglang';
    list=[id(a)];
    t.mock.method(ports,'listeners',async()=>list);
    const initial=await b.invoke('initialize');
    assert.equal(initial.models.length,1);
    assert(initial.selected.badges.includes('SGLang'));
    list=['compatible:'+a+':vllm'];
    assert.equal((await b.invoke('start')).phase,'off');
    list=[id(second),id(third)];
    assert.equal((await b.invoke('start')).phase,'off');
    list=[id(second)];
    owner='changed';
    assert.equal((await b.invoke('start')).phase,'off');
    assert.equal(calls,0);
    owner='local';
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert.equal(ready.selected.servicePort,second);
    assert.equal(ready.selected.id,initial.selected.id);
    await b.invoke('stop');
    const again=new Backend(opts);
    t.after(()=>again.invoke('quit'));
    assert.equal((await again.invoke('initialize')).selected.id,initial.selected.id);
    list=[id(second),id(third)];
    const duplicate=await again.invoke('scan');
    assert.equal(new Set(duplicate.models.map(m=>m.id)).size,2);
    assert(duplicate.models.every(m=>m.scoped));
    for (const state of [duplicate,await again.invoke('scan')]) {
        const original=state.models.find(m=>m.servicePort===second);
        assert.equal(original.usageID,initial.selected.id);
        assert(!state.models.find(m=>m.servicePort===third).usageID);
    }
    const reopened=new Backend(opts);
    t.after(()=>reopened.invoke('quit'));
    const restored=await reopened.invoke('initialize');
    assert.equal(restored.selected.servicePort,second);
    assert.equal(restored.selected.usageID,initial.selected.id);
    list=[id(third)];
    await again.invoke('select',duplicate.models.find(m=>m.servicePort===second).id);
    assert.equal((await again.invoke('start')).phase,'off');
    assert.equal(calls,1);
});

test('Ollama 端口换用兼容引擎时可接入，原生空目录和鉴权失败不被绕过',async t=>{
    let native=405,reads=0;
    const {b,opts}=await fixture(t,(route,body,json,res)=>{
        if (route==='/api/tags') return typeof native==='number'?res.writeHead(native).end():json(native);
        if (route==='/v1/models') {reads++;return json({data:[{id:'local-chat'},{id:'hidden',type:'embedding'}]});}
        assert.equal(route,'/v1/chat/completions');
        assert.equal(body.model,'local-chat');
        json({choices:[{message:{content:'ok'}}]});
    });
    const found=await b.invoke('initialize');
    assert.deepEqual(found.models.map(m=>[m.backend,m.name,m.servicePort]),[['本机 API','local-chat',opts.ports.ollama]]);
    assert.equal(reads,1);
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert.equal(ready.borrowed,true);
    await b.invoke('stop');
    opts.env.GLIMMER_API_PORTS=String(opts.ports.ollama);
    reads=0;
    for (native of [401,403,500,503,{error:'forbidden'},{models:[]},{models:[{name:'embed',size:8,capabilities:['embedding']}]}])
        assert.deepEqual((await b.invoke('scan')).models,[]);
    assert.equal(reads,0);
    native=404;
    assert.equal((await b.invoke('scan')).models[0].name,'local-chat');
    assert.equal(reads,1);
});

test('仅提供兼容接口的 Studio 端口可自动发现、刷新和启动，重复候选只查询一次',async t=>{
    const requests=[];
    const {b,opts}=await fixture(t,null,(route,body,json,res)=>{
        requests.push(route);
        if (route==='/api/v1/models') return res.writeHead(404).end();
        if (route==='/v1/models') return json({data:[{id:'chat'},{id:'embed',type:'embedding'},{id:'remote',remote_host:'cloud'}]});
        assert.equal(route,'/v1/chat/completions');
        assert.equal(body.model,'chat');
        json({choices:[{message:{content:'ok'}}]});
    });
    const result=await b.invoke('initialize');
    assert.deepEqual(result.models.map(m=>[m.backend,m.name,m.servicePort]),[['本机 API','chat',opts.ports.studio]]);
    assert.deepEqual(requests,['/api/v1/models','/v1/models']);
    opts.env.GLIMMER_API_PORTS=String(opts.ports.studio);
    requests.length=0;
    assert.equal((await b.invoke('scan')).selected.id,result.selected.id);
    assert.deepEqual(requests,['/api/v1/models','/v1/models']);
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert.equal(ready.borrowed,true);
    await b.invoke('stop');
});

test('Studio 原生空列表、嵌入模型、鉴权失败和内部错误不触发兼容接口回退',async t=>{
    let response;
    const {b,opts}=await fixture(t,null,(route,_,json,res)=>{
        assert.equal(route,'/api/v1/models');
        if (typeof response==='number') return res.writeHead(response).end();
        json(response);
    });
    for (response of [401,403,500,{error:'forbidden'}]) assert.deepEqual((await b.invoke('scan')).models,[]);
    opts.env.GLIMMER_API_PORTS=String(opts.ports.studio);
    for (response of [401,403,500,503,{error:'forbidden'},{models:[]},{models:[{type:'embedding',key:'embed'}]}])
        assert.deepEqual((await b.invoke('scan')).models,[]);
});

test('取消扫描后 Studio 迟到的不支持响应不再触发兼容请求',async t=>{
    const waiting=Promise.withResolvers();
    let calls=0;
    const {b}=await fixture(t,null,(route,_,json,res)=>{
        calls++;
        if (route==='/api/v1/models') waiting.resolve(res);
        else json({data:[{id:'late'}]});
    });
    const scan=b.invoke('initialize');
    const res=await waiting.promise;
    await b.invoke('quit');
    res.writeHead(405).end();
    await scan;
    assert.equal(calls,1);
});

test('明确禁用的能力优先于模板、通用模态和架构提示',()=>{
    const {features}=require('../Windows/model-metadata.cjs');
    assert.deepEqual(features({vision_config:{},input_modalities:['text','image'],supported_parameters:['tools'],
        capabilities:{vision:false,trained_for_tool_use:false,reasoning:false},
        chat_template:'tools tool_calls enable_thinking'}),['文本']);
    assert.deepEqual(features({language_model_only:true,capabilities:['text','vision']}),['文本']);
    assert.deepEqual(features({vision_config:{},input_modalities:['text']}),['文本']);
});

test('服务省略能力时复用缓存，明确禁用时不能恢复旧的工具和思考标签',async t=>{
    const model={name:'cached',size:42,digest:'a'.repeat(64),max_context_length:8192,capabilities:['completion','tools','thinking']};
    const {b}=await fixture(t,(route,_,json)=>json(route==='/api/tags' ? {models:[model]}:{}));
    assert.deepEqual((await b.invoke('initialize')).selected.capabilities,['文本','工具','思考']);
    delete model.capabilities;
    assert.deepEqual((await b.invoke('scan')).selected.capabilities,['文本','工具','思考']);
    model.capabilities={tools:false};
    assert.deepEqual((await b.invoke('scan')).selected.capabilities,['文本']);
    model.capabilities=['completion','thinking'];
    assert.deepEqual((await b.invoke('scan')).selected.capabilities,['文本','思考']);
    model.capabilities={reasoning:{enabled:false}};
    assert.deepEqual((await b.invoke('scan')).selected.capabilities,['文本']);
    const {entry,readMetadata}=require('../Windows/model-metadata.cjs');
    for (const backend of ['Ollama','OpenVINO']) {
        const local=readMetadata(entry(backend,'local'),{capabilities:['text','tools']});
        readMetadata(local,{capabilities:{tools:false}});
        assert.deepEqual(local.capabilities,['文本']);
    }
});

test('统一接入兼容多轮函数调用和推理请求，视觉与工具能力优先，指定模型不被改写',()=>{
    const {localTarget,alias}=require('../Windows/model-routing.cjs');
    const models=[['vision','视觉'],['tool','工具'],['reasoner','思考'],['agent','视觉','工具']]
        .map(([id,...capabilities])=>({name:id,id,backend:'Ollama',capabilities:['文本',...capabilities]}));
    const state={selected:models[0],models,recent:[],one:true,ready:true};
    const pick=(fields,route='/v1/chat/completions')=>localTarget(state,route,{model:alias,...fields})?.name;
    assert.equal(pick({functions:[{name:'read'}]}),'tool');
    assert.equal(pick({functions:[{name:'read'}],function_call:'none'}),'vision');
    assert.equal(pick({messages:[{role:'function',name:'read',content:'ok'}]}),'tool');
    assert.equal(pick({input:[{type:'function_call',name:'read'}]},'/v1/responses'),'tool');
    for (const body of [{reasoning_effort:'high'},{reasoning:{effort:'low'}},{think:true},{chat_template_kwargs:{enable_thinking:true}}])
        assert.equal(pick(body),'reasoner');
    assert.equal(pick({think:false}),'vision');
    assert.equal(pick({reasoning_effort:'none'}),'vision');
    assert.equal(pick({think:true,model:'tool'}),'tool');
    assert.equal(pick({tools:[{}],think:true}),'tool');
    const messages=[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]}];
    assert.equal(pick({messages,think:true}),'vision');
    assert.equal(pick({messages,tools:[{}],think:true}),'agent');
    // A matching active model must not require another catalog traversal.
    state.models=new Proxy(models,{get(){throw Error('unexpected full scan');}});
    assert.equal(pick({messages}),'vision');
});

test('本机 API 识别嵌套模态和工具声明，过滤纯视频与纯图片，保留能同时输出文本的服务',async t=>{
    const {b,opts}=await fixture(t);
    const p=await service(t,(url,_,json)=>json(url==='/v1/models' ? {data:[
        {id:'tools',capabilities:{input:['text','image'],output:['text','video']},supported_parameters:['tools']},
        {id:'vision',modalities:{input:['text','image'],output:['text']}},
        {id:'text',modalities:['text','image'],input_modalities:['text']},
        {id:'disabled',capabilities:{vision:false}},
        {id:'language',language_model_only:true,capabilities:{tools:true}},
        {id:'film',task:'text-to-video'}, {id:'video-worker',capabilities:['video_generation']},
        {id:'paint',capabilities:{input:['text'],output:['image']}},
        {id:'movie',modalities:{input:['text'],output:['video']}},
        {id:'draw',architecture:{output_modalities:[]},output_modalities:['image']},
        {id:'clip',output_modalities:[],modalities:{output:['video']}},
        {id:'edit',modalities:{output:[]},capabilities:{output:['image']}}
    ]}:{choices:[{}]}));
    opts.env.GLIMMER_API_PORTS=String(p);
    const {models}=await b.invoke('initialize');
    assert.deepEqual(Object.fromEntries(models.map(m=>[m.name,m.capabilities])),{
        tools:['文本','视觉','工具'],vision:['文本','视觉'],text:['文本'],disabled:['文本'],language:['文本','工具']
    });
});

test('本机 API 过滤仅生成图像、视频或向量的能力对象，保留混合输出及未声明能力的服务',async t=>{
    const {b,opts}=await fixture(t);
    const {services}=require('./model-capabilities.json');
    const data=services.map(([id,info])=>({id,...info}));
    const p=await service(t,(url,_,json)=>json(url==='/v1/models' ? {data}:{choices:[{}]}));
    opts.env.GLIMMER_API_PORTS=String(p);
    const {models}=await b.invoke('initialize');
    assert.deepEqual(models.map(m=>m.name).sort(),services.filter(row=>row[2]).map(row=>row[0]).sort());
});

test('识别 LM Studio 的实际格式和变体，过滤非对话模型，区分服务上下文和训练上限',async t=>{
    const {b,opts}=await fixture(t,null,(_url,_,json)=>json({models:[
        {type:'llm',key:'gemma-4-26b-a4b',format:'gguf',quantization:{name:'unknown'},selected_variant:'google/gemma-4-26b-a4b@q4_k_m'},
        {type:'llm',key:'qwen3.5-9b',format:'mlx',quantization:{name:'4bit'}}
    ]}));
    const p=await service(t,(url,_,json)=>json(url==='/v1/models' ? {data:[
        {id:'mistral-small-awq',meta:{n_ctx_train:131072,n_ctx:4096},input_modalities:['text','image']},
        {id:'vec',task:'text-embedding'}, {id:'rank',type:'reranking'}, {id:'asr',task:'automatic-speech-recognition'},
        {id:'BAAI/bge-m3'},{id:'Qwen/Qwen3-Embedding-8B'},{id:'nomic-embed-text-v1.5'},
        {id:'bge-reranker-v2-m3'},{id:'text-embedding-3-small'},{id:'gemma',task:'text_to_speech'},
        {id:'bad',status:'FAILED'}, {id:'voice',type:'tts'}, {id:'remote',remote_host:'host'}
    ]}:{choices:[{}]}));
    opts.env.GLIMMER_API_PORTS=String(p);
    const {models}=await b.invoke('initialize');
    assert.equal(models.length,3);
    assert.deepEqual(models.find(m=>m.name==='gemma-4-26b-a4b').badges,['LM Studio','GGUF','Q4_K_M']);
    assert.deepEqual(models.find(m=>m.name==='qwen3.5-9b').badges,['LM Studio','MLX','4bit']);
    const model=models.find(m=>m.name==='mistral-small-awq');
    assert.equal(model.maxContext,131072);
    assert.deepEqual(model.capabilities,['文本','视觉']);
    assert(model.badges.includes('AWQ'));
    await b.invoke('select',model.id);
    assert.equal((await b.invoke('start')).actualContext,4096);
    await b.invoke('stop');
});

test('识别 Basalt、Seppia 和 OpenVINO Model Server，保留按需加载项并过滤失败模型',async t=>{
    const ports=require('../Windows/ports.cjs');
    const {b}=await fixture(t);
    const listeners=[],requests=[];
    for (const [engine,model] of [
        ['basalt',{id:'qwen4',owned_by:'basalt',status:{value:'unloaded'},architecture:{input_modalities:['text','image']},meta:{n_ctx:8192}}],
        ['seppia',{id:'inkling',owned_by:'seppia',state:'ready',max_model_len:32768,input_modalities:['text']}],
        ['ovms',{id:'OpenVINO/Qwen3-8B-int4-ov',object:'model'}]
    ]) {
        const p=await service(t,(url,body,json)=>{
            if (url==='/v1/models') return json({data:[model,{id:'invalid',state:'failed'}]});
            requests.push(body.model);
            json({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:8,completion_tokens:2}});
        });
        listeners.push('compatible:'+p+':'+engine);
    }
    t.mock.method(ports,'listeners',async()=>listeners);
    const {models}=await b.invoke('initialize');
    assert.equal(models.length,3);
    assert.deepEqual(requests,[]);
    for (const [engine,label,actual] of [['basalt','Basalt',8192],['seppia','Seppia',32768],['ovms','OpenVINO',null]]) {
        const model=models.find(m=>m.apiEngine===engine);
        assert(model.badges.includes(label));
        if (engine==='ovms') assert(model.badges.includes('INT4'));
        await b.invoke('select',model.id);
        const ready=await b.invoke('start');
        assert.equal(ready.phase,'ready',ready.error);
        assert.equal(ready.actualContext,actual);
        assert(ready.borrowed);
        assert.equal(requests.at(-1),model.name);
        assert.equal((await b.usageReport(true)).periods[2].local.calls,0);
        const reply=await fetch(ready.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model:model.name,messages:[{role:'user',content:'hello'}]})});
        assert.equal(reply.status,200);
        await reply.json();
        const usage=(await b.usageReport(true)).periods[2].local;
        assert.deepEqual([usage.calls,usage.input,usage.output],[1,8,2]);
        await b.invoke('stop');
    }
});

test('按路径识别服务模型和量化标签，向引擎传回完整 ID',async t=>{
    const ports=require('../Windows/ports.cjs');
    const {b}=await fixture(t);
    const id='D:\\AI 缓存\\models--org--qwen3.5-9b-4bit\\snapshots\\abcdef';
    const calls=[];
    const p=await service(t,(url,body,json)=>{
        if (url==='/v1/models') return json({data:[{id},{id:'bge-m3',task:'text-generation'},
            {id:'C:\\models\\Kimi-K2.5-00001-of-00002.gguf'}]});
        calls.push(body.model);
        json({choices:[{}]});
    });
    t.mock.method(ports,'listeners',async()=>['compatible:'+p+':mistralrs']);
    const {models}=await b.invoke('initialize');
    assert.equal(models.length,3);
    const model=models.find(m=>m.name===id);
    assert.equal(model.modelName,'qwen3.5-9b-4bit');
    assert.deepEqual(model.badges,['本机 API','mistral.rs','4bit']);
    assert(models.some(m=>m.modelName==='Kimi-K2.5'));
    await b.invoke('select',model.id);
    assert.equal((await b.invoke('start')).phase,'ready');
    assert.deepEqual(calls,[id]);
    await b.invoke('stop');
});

test('GGUF 缓存未记录服务时，启动前核对新监听并保留磁盘身份',async t=>{
    const {b,home}=await fixture(t);
    engineFile(home);
    const source=file(home,'Models/Late.gguf',gguf());
    const found=[];
    t.mock.method(require('../Windows/ports.cjs'),'listeners',async()=>found);
    const {selected,endpoint}=await b.invoke('initialize');
    const calls=[];
    const port=await service(t,(url,body,json)=>{
        if (url==='/v1/models') return json({data:[{id:'new-alias',reasoning:{levels:['low','high'],default:'low'}}]});
        if (url==='/props') return json({model_path:source,default_generation_settings:{n_ctx:1536}});
        if (calls.length) assert.equal(body.reasoning_effort,'low');
        calls.push(body.model);
        return json({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:2,completion_tokens:1}});
    });
    found.push('compatible:'+port+':llama.cpp');
    const prompt=await fetch(endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:selected.name,messages:[{role:'user',content:'Hi'}]})});
    assert.equal(prompt.status,200,b.s.error);
    await prompt.json();
    assert.equal(b.s.selected.id,selected.id);
    assert.equal(b.s.actualContext,1536);
    assert.equal(b.s.borrowed,true);
    assert.deepEqual(b.snapshot().reasoningLevels,['low','high']);
    assert.equal(b.snapshot().reasoningEffort,'low');
    assert.deepEqual(calls,['new-alias','new-alias']);
    await b.invoke('stop');
    assert.equal((await fetch('http://127.0.0.1:'+port+'/v1/models')).status,200);
});

test('刷新仅自动接入一个路径吻合且正在运行的 GGUF 服务，保留原自动连接目标',async t=>{
    const {b,home}=await fixture(t);
    engineFile(home);
    file(home,'Models/Alpha.gguf',gguf());
    const source=file(home,'Models/Bravo.gguf',gguf());
    const found=[],calls=[];
    const listeners=t.mock.method(require('../Windows/ports.cjs'),'listeners',async()=>found);
    const {models}=await b.invoke('initialize');
    const target=models.find(m=>m.path===source),previous=models.find(m=>m!==target);
    await b.invoke('select',previous.id);
    await b.invoke('autoConnect',true);
    let state='unloaded',filePath=source;
    const listen=async(engine,id)=>{
        const port=await service(t,(url,body,json)=>{
            if (url==='/v1/models') return json({data:[{id,status:state}]});
            if (url==='/props') return json({model_path:filePath});
            calls.push(body.model);
            return json({choices:[{message:{content:'ok'}}]});
        });
        return 'compatible:'+port+':'+engine;
    };
    found.push(await listen('llamafile','alias-one'));
    assert.equal((await b.invoke('scan')).phase,'off');
    state='ready';filePath=path.join(home,'other','Bravo.gguf');
    assert.equal((await b.invoke('scan')).phase,'off');
    filePath=source;
    found.push(await listen('llama.cpp','alias-two'));
    assert.equal((await b.invoke('scan')).phase,'off');
    assert.deepEqual(calls,[]);
    found.pop();
    // A late launch-time observation must not undo a fresh explicit selection of the same file.
    const gate=Promise.withResolvers();
    listeners.mock.mockImplementationOnce(async()=>{await gate.promise;return found;});
    const stale=b.observeRunning();
    await b.invoke('select',previous.id);
    gate.resolve();
    await stale;
    assert.equal(b.s.phase,'off');
    assert.equal(b.s.selected.id,previous.id);
    const running=await b.invoke('scan');
    assert.equal(running.phase,'ready',running.error);
    assert.equal(running.selected.id,target.id);
    assert(running.borrowed);
    assert.deepEqual(calls,['alias-one']);
    assert.equal(JSON.parse(fs.readFileSync(b.path,'utf8')).lastId,previous.id);
    await b.invoke('stop');
});

test('选中 GGUF 时按完整路径复用现有 llama.cpp，沿用别名和用量，拒绝歧义',async t=>{
    const ports=require('../Windows/ports.cjs');
    const {b,home}=await fixture(t);
    engineFile(home);
    const source=file(home,'Models/one/Small.gguf',gguf());
    const calls=[];
    const listener=(id,modelPath)=>service(t,(url,body,json)=>{
        if (url==='/v1/models') return json({data:[{id}]});
        if (url==='/props') return json({model_path:modelPath,default_generation_settings:{n_ctx:1536}});
        calls.push([url,body.model]);
        json({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:5,completion_tokens:2}});
    });
    const match=await listener('running',source);
    const other=await listener('other',path.join(home,'Models/two/Small.gguf'));
    const found=[other,match];
    t.mock.method(ports,'listeners',async()=>found.map(p=>'compatible:'+p+':llama.cpp'));
    const initial=await b.invoke('initialize');
    const disk=initial.models.find(m=>m.backend==='GGUF');
    await b.invoke('select',disk.id);
    const run=await b.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.actualContext,1536);
    assert.equal(run.borrowed,true);
    assert.equal(run.selected.id,disk.id);
    assert.equal(run.selected.servicePort,undefined);
    const chat=await fetch(run.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:disk.name,messages:[{role:'user',content:'hi'}]})});
    assert.equal(chat.status,200);
    await chat.json();
    assert.equal((await b.usageReport(true)).periods[0].total.calls,1);
    await b.invoke('stop');
    assert.deepEqual(calls,Array(2).fill(['/v1/chat/completions','running']));
    assert.equal((await fetch('http://127.0.0.1:'+match+'/v1/models')).status,200);
    found.push(await listener('twin',source));
    const duplicate=await b.invoke('start');
    assert.equal(duplicate.phase,'off');
    assert.match(duplicate.error,/端口/);
    assert.equal(calls.length,2);
    await b.invoke('select',initial.models.find(m=>m.servicePort===match).id);
    const api=await b.invoke('start');
    assert.equal(api.phase,'ready',api.error);
    assert.equal(api.actualContext,1536);
    found.pop();
    const launch=t.mock.method(b,'launch',async()=>{throw Error('unexpected duplicate');});
    const diskAgain=await b.invoke('select',disk.id);
    assert.equal(launch.mock.callCount(),0);
    assert.equal(diskAgain.phase,'ready',diskAgain.error);
    assert.equal(diskAgain.selected.id,disk.id);
    assert(diskAgain.borrowed);
    assert.equal(b.track.port,match);
    await b.invoke('stop');
});
