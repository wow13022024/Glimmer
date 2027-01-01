'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {Backend}=require('../Windows/backend.cjs');
const ports=require('../Windows/ports.cjs');

// Launch an isolated CLI process with the real arguments produced by Glimmer.
// The script fixtures use POSIX shebangs in place of native GPU executables.
const options={skip:process.platform==='win32',timeout:18000};
function engine(){
    const [exe,...args]=process.argv.slice(1);
    const fs=require('node:fs'),http=require('node:http'),assert=require('node:assert/strict');
    const arg=flag=>args.includes(flag) ? args[args.indexOf(flag)+1]:null;
    const ov=exe.endsWith('ovms.exe'),seppia=exe.endsWith('seppia.exe'),mistral=exe.endsWith('mistralrs.exe');
    const mode=process.env.TEST_MODE;
    if (mistral) {
        assert.equal(process.env.HF_HUB_OFFLINE,'1');
        assert.equal(process.env.HF_HUB_DISABLE_TELEMETRY,'1');
        assert(!process.env.HF_TOKEN && !process.env.HTTPS_PROXY);
        if (args.includes('--help')) {
            assert.deepEqual(args,['serve','--help']);
            console.log('-m, --model-id <MODEL_ID> --format --host -p, --port --max-model-len --max-seqs --no-ui',
                mode==='old'?'--token-source-file':'--token-source');
            return;
        }
        assert.equal(arg('--token-source'),'none');
        assert.equal(arg('--format'),'plain');
        assert.equal(arg('--max-seqs'),'1');
        assert(args.includes('--no-ui'));
    }
    const port=Number(arg(ov?'--rest_port':mistral?'-p':'--port'));
    const model=ov?arg('--model_path'):seppia?args[1]:arg(mistral?'-m':'--model');
    const id=mistral ? (mode==='default'?'default':model):arg(ov?'--model_name':seppia?'--model-id':'--alias');
    assert.equal(arg(ov?'--rest_bind_address':'--host'),'127.0.0.1');
    assert(fs.existsSync(model));
    assert(id && port>1023);
    if (ov) assert.equal(arg('--port'),'0');
    else assert.equal(args[0],'serve');
    const auth=arg('--api-key-file');
    const key=auth && fs.readFileSync(auth,'utf8').trim();
    const ctx=ov?40960:Number(arg(seppia?'--ctx':mistral?'--max-model-len':'--max-context'));
    const record=process.env.TEST_MARK;
    let calls=0,checks=0;
    function save(){fs.writeFileSync(record,JSON.stringify({pid:process.pid,port,ctx,id,auth,calls,checks}));}
    if (mode==='pending') {save();setInterval(()=>{},1000);return;}
    http.createServer(async(req,res)=>{
        if (key) assert.equal(req.headers.authorization,'Bearer '+key);
        const json=obj=>res.end(JSON.stringify(obj));
        if (req.url==='/v1/models') {
            checks++;save();
            if (mode==='unauthorized') return res.writeHead(401).end();
            const state=mode==='failed'?'failed':checks===1?'loading':'ready';
            if (mistral) {
                const data=[{id:'default',root:'default',object:'model',owned_by:'local',max_model_len:ctx}];
                if (id!=='default') data.push({id:mode==='wrong'?'wrong':id,object:'model',owned_by:'local',
                    status:checks===1?'reloading':'loaded',max_model_len:ctx});
                return json({data});
            }
            return json({data:[{id:mode==='wrong'?'wrong':id,object:'model',state,max_model_len:ctx,
                input_modalities:['text','image']}]});
        }
        assert.equal(req.url,'/v1/chat/completions');
        let raw='';
        for await (const c of req) raw+=c;
        const input=JSON.parse(raw);
        assert.equal(input.model,id);
        assert(checks>=2 || id==='default');
        calls++;save();
        if (calls===1) assert.equal(input.max_tokens,1);
        if (mode==='stub') return json({choices:[]});
        const usage={prompt_tokens:9,completion_tokens:2,total_tokens:11};
        if (input.stream) {
            res.setHeader('Content-Type','text/event-stream');
            res.end('data: '+JSON.stringify({model:id,choices:[{delta:{content:'你好'},finish_reason:'stop'}],usage})+'\n\ndata: [DONE]\n\n');
        } else json({model:id,choices:[{message:{content:'好'}}],usage});
    }).listen(port,'127.0.0.1');
}
function basaltFile(modelName='Qwen4-35B-A3B'){
    const page=2*1024*1024,buf=Buffer.alloc(3*page+1);
    buf.write('BASALTMF');buf.writeUInt32LE(2,8);buf.writeUInt32LE(3,12);
    buf.writeBigUInt64LE(BigInt(buf.length),16);
    const meta=JSON.stringify({name:modelName,gguf_kv:{'general.architecture':'qwen4','qwen4.context_length':40960}});
    for (const [i,name] of ['meta','tokenizer/vocab.json','gguf'].entries()) {
        const row=64+i*128;
        buf.write(name,row);
        buf.writeBigUInt64LE(BigInt((i+1)*page),row+64);
        buf.writeBigUInt64LE(BigInt(i?1:meta.length),row+72);
    }
    buf.write(meta,page);
    return buf;
}
function gguf(){
    const b=Buffer.alloc(128);
    b.write('GGUF');b.writeUInt32LE(3,4);b.writeBigUInt64LE(1n,8);b.writeBigUInt64LE(1n,16);
    b.writeBigUInt64LE(20n,24);b.write('general.architecture',32);b.writeUInt32LE(8,52);
    b.writeBigUInt64LE(5n,56);b.write('qwen4',64);
    return b;
}
async function fixture(t,withAda=false){
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 本地引擎 '));
    const write=(rel,bytes)=>{
        const file=path.join(home,rel);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,bytes);
        return file;
    };
    const mock=name=>{
        const file=write('Programs/'+name,'#!'+process.execPath+'\n('+engine.toString()+')();\n');
        fs.chmodSync(file,0o755);
        return file;
    };
    const env={USERPROFILE:home,HOME:home,TEST_MARK:path.join(home,'marker'),
        BASALT_EXE:mock('Basalt/bin/basalt.exe'),OVMS_EXE:mock('OVMS/ovms.exe'),SEPPIA_EXE:mock('Seppia/seppia.exe')};
    if (withAda) {
        env.BASALT_ADA_EXE=mock('Basalt-Ada/bin/basalt.exe');
        write('Programs/Basalt-Ada/serve/server.py','# server');
    }
    write('Programs/Basalt/serve/server.py','# server');
    write('Models/Basalt/Qwen4-35B-A3B-NVFP4.basalt',basaltFile());
    write('Models/Seppia/Qwen4-35B-A3B-UD-IQ4_XS.gguf',gguf());
    const ir='Models/OpenVINO/Qwen3-8B-int4-ov/';
    write(ir+'config.json',JSON.stringify({model_type:'qwen3',max_position_embeddings:40960,architectures:['Qwen3ForCausalLM']}));
    for(const part of ['openvino_model','openvino_tokenizer','openvino_detokenizer']){
        write(ir+part+'.xml','<net name="x" version="11"><layers></layers></net>');
        write(ir+part+'.bin','weights');
    }
    const empty=http.createServer((_req,res)=>res.writeHead(404).end());
    empty.listen(0,'127.0.0.1');await once(empty,'listening');
    const port=empty.address().port;
    t.mock.method(ports,'listeners',async()=>[]);
    // Give the subprocess its own port range, independent of concurrent Strata tests.
    const probe=http.createServer();
    probe.listen(0,'127.0.0.1');await once(probe,'listening');
    const internal=probe.address().port;
    await new Promise(resolve=>probe.close(resolve));
    const opts={dataDir:path.join(home,'prefs'),home,resourcesDir:home,env,ports:{ollama:port,studio:port,internal}};
    const b=new Backend(opts);
    t.after(async()=>{
        await b.invoke('quit');
        empty.closeAllConnections();empty.close();
        fs.rmSync(home,{recursive:true,force:true});
    });
    const {models}=await b.invoke('initialize');
    assert.equal(b.s.error,'');
    assert(!fs.existsSync(env.TEST_MARK),'扫描时不可试启动');
    assert.deepEqual(models.map(m=>m.backend).sort(),['Basalt',...withAda?['Basalt-Ada']:[],'OpenVINO','Seppia']);
    return {home,b,models,env,opts,marker:()=>JSON.parse(fs.readFileSync(env.TEST_MARK))};
}
async function mistralFixture(t) {
    const state=await fixture(t);
    const {home,env,b}=state;
    Object.assign(env,{HF_TOKEN:'test-only',HF_HUB_OFFLINE:'0',HTTPS_PROXY:'http://127.0.0.1:1'});
    const exe=path.join(home,'.cargo','bin','mistralrs.exe');
    fs.mkdirSync(path.dirname(exe),{recursive:true});
    fs.writeFileSync(exe,'#!'+process.execPath+'\n('+engine.toString()+')();\n',{mode:0o755});
    const name='Mistral-7B-Instruct-v0.3';
    const dir=path.join(home,'.cache','huggingface','hub','models--mistralai--'+name,'snapshots','abc123');
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({model_type:'mistral',
        architectures:['MistralForCausalLM'],max_position_embeddings:32768}));
    fs.writeFileSync(path.join(dir,'tokenizer.json'),'{}');
    fs.writeFileSync(path.join(dir,'tokenizer_config.json'),'{"chat_template":"{{messages}}"}');
    const header=Buffer.from(JSON.stringify({'model.embed_tokens.weight':{dtype:'BF16',shape:[1,2],data_offsets:[0,4]}}));
    const data=Buffer.alloc(12+header.length);
    data.writeBigUInt64LE(BigInt(header.length));
    header.copy(data,8);
    fs.writeFileSync(path.join(dir,'model.safetensors'),data);
    const scanned=await b.invoke('scan');
    const item=scanned.models.find(m=>m.backend==='mistral.rs');
    assert.equal(item?.name,name,scanned.error);
    assert.deepEqual(item.badges,['mistral.rs','SAFETENSORS']);
    assert(!fs.existsSync(env.TEST_MARK));
    return {...state,item,dir:path.dirname(item.path)};
}
test('mistral.rs 在独立端口离线启动，校验实际 ID，预热免费并统计客户端和对话请求',options,async t=>{
    const {b,env,dir,item,marker,opts}=await mistralFixture(t);
    await b.invoke('select',item.id);
    await b.invoke('context',8);
    env.TEST_MODE='wrong';
    const wrong=await b.invoke('start');
    assert.equal(wrong.phase,'off');
    assert.match(wrong.error,/不符/);
    assert.throws(()=>process.kill(marker().pid,0),{code:'ESRCH'});
    delete env.TEST_MODE;
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert(!ready.borrowed);
    const {pid,port,id,ctx,auth}=marker();
    assert.equal(id,dir);
    assert.equal(ctx,8192);
    assert.equal(auth,null);
    assert.notEqual(port,Number(new URL(ready.endpoint).port));
    assert.equal((await b.usageReport(true)).periods[2].local.calls,0);
    const response=await fetch(ready.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:item.name,messages:[{role:'user',content:'test'}]})});
    const body=await response.json();
    assert.equal(body.model,item.name);
    assert.equal(body.usage.total_tokens,11);
    assert.equal((await b.invoke('send','hi')).turns.at(-1)?.content,'你好');
    const totals=(await b.usageReport(true)).periods[2].local;
    assert.deepEqual([totals.calls,totals.input,totals.output],[2,18,4]);
    assert.equal((await b.invoke('stop')).phase,'off');
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    await assert.rejects(fetch('http://127.0.0.1:'+port+'/v1/models'));
    env.TEST_MODE='default';
    assert.equal((await b.invoke('start')).phase,'ready');
    assert.equal(marker().id,'default');
    await b.invoke('quit');
    const reopened=new Backend(opts);
    t.after(()=>reopened.invoke('quit'));
    assert(reopened.snapshot().catalogReady);
    assert.equal((await reopened.invoke('initialize')).selected.id,item.id);
});
test('mistral.rs 旧版命令或已损坏的目录不能中断现有模型',options,async t=>{
    const {b,env,dir,item,models,marker}=await mistralFixture(t);
    await b.invoke('select',models.find(m=>m.backend==='Seppia').id);
    const live=await b.invoke('start');
    assert.equal(live.phase,'ready',live.error);
    const pid=marker().pid;
    env.TEST_MODE='old';
    const old=await b.invoke('select',item.id);
    assert.equal(old.selected.id,live.selected.id);
    assert.match(old.error,/更新 mistral.rs/);
    delete env.TEST_MODE;
    fs.rmSync(path.join(dir,'tokenizer.json'));
    const broken=await b.invoke('select',item.id);
    assert.equal(broken.selected.id,live.selected.id);
    assert.equal(broken.phase,'ready');
    assert.equal(marker().pid,pid);
    assert.equal((await b.invoke('send','hi')).turns.at(-1)?.content,'你好');
});
async function externalMistral(t) {
    const {b,env,dir,item}=await mistralFixture(t);
    const state={status:'loaded',calls:[],ops:[],owned:false};
    const server=http.createServer(async(req,res)=>{
        if (req.url==='/v1/models') {
            const data=[{id:'default',root:'default',owned_by:'local'},{id:dir,status:state.status,max_model_len:16384}];
            if (state.extra) data.push({id:'other',status:'loaded'});
            return res.end(JSON.stringify({data}));
        }
        let body='';
        for await (const part of req) body+=part;
        if (req.url.startsWith('/v1/models/')) {
            assert.equal(req.method,'POST');
            assert.deepEqual(JSON.parse(body),{model_id:dir});
            const op=req.url.slice('/v1/models/'.length);
            state.ops.push(op);
            if (op==='status') return res.end(JSON.stringify({model_id:state.wrong?'other':dir,status:state.status}));
            assert.equal(op,'unload');
            if (state.busy) return res.writeHead(409).end();
            if (state.denied) return res.writeHead(403).end();
            if (!state.stale && !state.wrongAck) state.status='unloaded';
            return res.end(JSON.stringify({model_id:state.wrongAck?'other':dir,status:'unloaded'}));
        }
        assert.equal(req.url,'/v1/chat/completions');
        state.calls.push(JSON.parse(body).model);
        res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
    }).listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const port=server.address().port;
    ports.listeners.mock.mockImplementation(async()=>['compatible:'+port+':mistralrs']);
    t.mock.method(ports,'acquireControl',async(p,engine)=>state.owned && p===port && engine==='mistralrs'?{port,engine}:undefined);
    t.mock.method(ports,'verifyControl',async handle=>!state.replaced && handle?.port===port);
    t.mock.method(ports,'releaseControl',async()=>assert.fail('不得结束外部进程'));
    return {b,env,dir,item,state,port};
}
test('mistral.rs 按目录复用外部进程，无进程归属或状态不符时仅断开',options,async t=>{
    const {b,env,dir,item,state,port}=await externalMistral(t);
    const live=await b.invoke('scan');
    assert.equal(live.phase,'ready',live.error);
    assert.equal(live.selected.id,item.id);
    assert(live.borrowed && !fs.existsSync(env.TEST_MARK));
    assert.equal(live.actualContext,16384);
    assert.deepEqual(state.calls,[dir]);
    assert(!live.models.some(m=>m.servicePort===port));
    await b.invoke('stop');
    assert.deepEqual(state.ops,[]);
    state.owned=state.wrong=true;
    assert((await b.invoke('scan')).borrowed);
    await b.invoke('stop');
    assert.deepEqual(state.ops,['status']);
    state.wrong=false;
    state.denied=true;
    assert((await b.invoke('scan')).controlled);
    const denied=await b.invoke('stop');
    assert.equal(denied.phase,'off');
    assert.match(denied.error,/已断开/);
    assert.equal(state.status,'loaded');
    assert.equal((await fetch('http://127.0.0.1:'+port+'/v1/models')).status,200);
});
test('mistral.rs 主动停止只卸载确认过的目录，核对返回 ID 及卸载后状态',options,async t=>{
    const {b,state,port}=await externalMistral(t);
    state.owned=true;
    const live=await b.invoke('scan');
    assert(live.controlled && !live.borrowed);
    for (const key of ['busy','wrongAck','stale']) {
        state[key]=true;
        const refused=await b.invoke('stop');
        assert.equal(refused.phase,'ready');
        assert.match(refused.error,key==='busy'?/正在使用/:/未确认引擎卸载/);
        state[key]=false;
    }
    const off=await b.invoke('stop');
    assert.equal(off.phase,'off',off.error);
    assert.deepEqual(state.ops.slice(-3),['status','unload','status']);
    assert.equal(state.status,'unloaded');
    assert.equal((await b.invoke('scan')).phase,'off');
    assert.equal(state.calls.length,1);
    assert.equal((await fetch('http://127.0.0.1:'+port+'/v1/models')).status,200);
});
test('mistral.rs 进程更换、目录身份失效、变为多模型以及退出时均保留外部模型',options,async t=>{
    const {b,state}=await externalMistral(t);
    state.owned=true;
    for (const key of ['replaced','wrong','extra']) {
        assert((await b.invoke('scan')).controlled);
        state[key]=true;
        assert.equal((await b.invoke('stop')).phase,'off');
        state[key]=false;
    }
    assert((await b.invoke('scan')).controlled);
    await b.invoke('quit');
    assert(!state.ops.includes('unload'));
    assert.equal(state.status,'loaded');
});
test('封装权重误将引擎写入标题时以文件名展示，启动别名不变',options,async t=>{
    const {home,b,opts}=await fixture(t);
    const dir=path.join(home,'extra');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,'Qwen4-35B-A3B.basalt'),basaltFile('Basalt'));
    const item=(await b.invoke('addFolder',dir)).models.find(m=>m.name==='Basalt');
    assert.equal(item.modelName,'Qwen4-35B-A3B');
    const cached=new Backend(opts);
    try {assert.equal(cached.s.models.find(m=>m.id===item.id)?.modelName,item.modelName);}
    finally {await cached.invoke('quit');}
});
test('通用目录优先使用配置中的展示名，保留 OpenVINO 启动 ID 与缓存',options,async t=>{
    const {home,b,models,opts}=await fixture(t);
    const dir=path.join(home,'extra','weights');
    fs.cpSync(path.dirname(models.find(m=>m.backend==='OpenVINO').path),dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({model_type:'qwen3',_name_or_path:'org/qwen3-8b-int4'}));
    fs.writeFileSync(path.join(dir,'chat_template.jinja'),'{{ tools }} {{ tool_calls }} {{ enable_thinking }}');
    const added=await b.invoke('addFolder',dir);
    const item=added.models.find(m=>m.name==='weights');
    assert.deepEqual(item.capabilities,['文本','工具','思考']);
    assert.equal(item.modelName,'qwen3-8b-int4');
    assert.deepEqual(item.badges,['OpenVINO','INT4']);
    const folder=path.join(home,'extra','LM Studio');
    fs.cpSync(dir,folder,{recursive:true});
    const alias=(await b.invoke('addFolder',folder)).models.find(m=>m.name==='LM-Studio');
    assert.equal(alias.modelName,'qwen3-8b-int4');
    const cached=new Backend(opts);
    try {assert.equal(cached.s.models.find(m=>m.id===item.id)?.modelName,item.modelName);}
    finally {await cached.invoke('quit');}
});
test('大量新格式候选不挤占 GGUF 和其他引擎的扫描名额',options,async t=>{
    const {home,b}=await fixture(t);
    const root=path.join(home,'Models'),fsp=fs.promises,direct=require('../Windows/engines.cjs');
    const {opendir,realpath}=fsp,{inspect}=direct;
    const checked={basalt:0,seppia:0,json:0};
    // Simulate a large library before the real GGUF and IR fixtures, without creating thousands of files.
    t.mock.method(fsp,'opendir',async dir=>{
        const items=await opendir(dir);
        if (dir!==root) return items;
        return (async function*(){
            for (let i=0;i<1024;i++) for (const ext of ['basalt','seppia'])
                yield {name:'discard-'+i+'.'+ext,isDirectory:()=>false,isFile:()=>true};
            yield* items;
        })();
    });
    const fake=file=>path.basename(file).startsWith('discard-');
    t.mock.method(fsp,'realpath',async file=>fake(file)?file:realpath(file));
    t.mock.method(direct,'inspect',async (file,...args)=>{
        if (fake(file) || path.basename(file)==='config.json') {
            checked[path.extname(file).slice(1)]++;
            return;
        }
        return inspect(file,...args);
    });
    const {models}=await b.invoke('addFolder',root);
    assert.deepEqual(models.map(m=>m.backend).sort(),['OpenVINO','Seppia']);
    assert.deepEqual(checked,{basalt:256,seppia:256,json:0});
    const folders=path.join(home,'snapshots');
    for (const name of ['unrelated','model.safetensors','model.safetensors.index.json']) {
        const dir=path.join(folders,name+'-dir');
        fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(path.join(dir,'config.json'),'{}');
        fs.writeFileSync(path.join(dir,name),'');
    }
    await b.invoke('addFolder',folders);
    assert.equal(checked.json,2);
});
test('Basalt-Ada 按完整路径复用服务和别名，保留其他目录、手动端口并拒绝歧义',options,async t=>{
    const {b,models,home,env}=await fixture(t,true);
    const disk=models.find(m=>m.backend==='Basalt-Ada');
    const calls=[],listeners=[];
    const serve=async(id,file)=>{
        const server=http.createServer(async(req,res)=>{
            const json=data=>res.end(JSON.stringify(data));
            if (req.url==='/v1/models') return json({data:[{id}]});
            if (req.url==='/props') return json({model_path:file,model_alias:id,default_generation_settings:{n_ctx:16384}});
            assert.equal(req.url,'/v1/chat/completions');
            let body='';
            for await (const part of req) body+=part;
            calls.push(JSON.parse(body).model);
            json({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:8,completion_tokens:3}});
        }).listen(0,'127.0.0.1');
        await once(server,'listening');
        t.after(()=>{server.closeAllConnections();server.close();});
        const port=server.address().port;
        listeners.push('compatible:'+port+':basalt-ada');
        return port;
    };
    // Select before either listener comes up. Picking a live entry now connects it immediately.
    await b.invoke('select',disk.id);
    ports.listeners.mock.mockImplementation(async()=>listeners);
    const match=await serve('active',disk.path);
    const other=await serve(disk.name,path.join(home,'elsewhere',path.basename(disk.path)));
    const scanned=await b.invoke('scan');
    const apiPorts=state=>state.models.filter(m=>m.servicePort).map(m=>m.servicePort);
    assert.deepEqual(apiPorts(scanned),[other]);
    const ready=await b.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert(ready.borrowed && !fs.existsSync(env.TEST_MARK));
    assert.equal(ready.actualContext,16384);
    assert.equal(ready.selected.id,disk.id);
    assert.equal(ready.selected.servicePort,undefined);
    const response=await fetch(ready.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:disk.name,messages:[{role:'user',content:'test'}]})});
    assert.equal((await response.json()).choices[0].message.content,'ok');
    assert.deepEqual(calls,['active','active']);
    assert.equal((await b.usageReport(true)).periods[2].local.calls,1);
    await b.invoke('stop');
    assert.equal((await fetch('http://127.0.0.1:'+match+'/v1/models')).status,200);
    await serve('twin',disk.path);
    assert.equal(apiPorts(await b.invoke('scan')).length,3);
    assert.match((await b.invoke('start')).error,/端口/);
    assert.equal(calls.length,2);
    listeners.pop();
    assert((await b.invoke('addService',match)).addedService);
    assert(apiPorts(await b.invoke('scan')).includes(match));
});
test('磁盘模型可独立启动、预热、聊天、计量、停止、恢复目录缓存',options,async t=>{
    const {b,models,marker,opts}=await fixture(t,true);
    for (const model of models) {
        await b.invoke('select',model.id);
        await b.invoke('context',8);
        const ready=await b.invoke('start');
        assert.equal(ready.phase,'ready',model.backend+' '+ready.error);
        assert.equal(ready.borrowed,false);
        assert(ready.readySince);
        // The fixture advertises vision for every backend. The managed OVMS
        // text graph must still expose only text, including after startup.
        assert.equal(ready.selected.capabilities.includes('视觉'),model.backend!=='OpenVINO',model.backend);
        if (model.backend==='OpenVINO') {
            const catalog=await (await fetch(ready.endpoint+'/v1/models')).json();
            const row=catalog.data.find(m=>m.id===model.name);
            assert.deepEqual(row.input_modalities,['text']);
            assert.equal(row.capabilities.chat_vision,false);
        }
        const {pid,port,ctx,auth}=marker();
        assert.notEqual(Number(new URL(ready.endpoint).port),port);
        assert.equal(ctx,model.backend==='OpenVINO'?40960:8192);
        assert.equal(ready.actualContext,ctx);
        assert.equal((await b.usageReport(true)).periods[2].local.calls,0);
        const reply=await fetch(ready.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model:model.name,messages:[{role:'user',content:'你好'}]})});
        assert.equal((await reply.json()).usage.total_tokens,11);
        const done=await b.invoke('send','hi');
        assert.equal(done.turns.at(-1)?.content,'你好');
        const totals=(await b.usageReport(true)).periods[2].local;
        assert.deepEqual([totals.calls,totals.input,totals.output],[2,18,4]);
        assert.equal(marker().calls,3);
        const off=await b.invoke('stop');
        assert.equal(off.phase,'off');
        assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
        if (auth) assert.equal(fs.existsSync(auth),false);
        assert.equal((await fetch(ready.endpoint+'/v1/models')).status,200);
        await assert.rejects(fetch('http://127.0.0.1:'+port+'/v1/models'));
    }
    await b.invoke('quit');
    const reopened=new Backend(opts);
    t.after(()=>reopened.invoke('quit'));
    assert(reopened.snapshot().catalogReady);
    const cached=await reopened.invoke('initialize');
    assert.deepEqual(cached.models.map(m=>m.id),models.map(m=>m.id));
    assert.equal((await reopened.usageReport(true)).periods[2].local.calls,2);
});
test('取消、服务模型不一致及切换前文件损坏时不泄漏进程或断开当前模型',options,async t=>{
    const {b,models,env,marker}=await fixture(t);
    const select=backend=>b.invoke('select',models.find(m=>m.backend===backend).id);
    await select('Basalt');
    env.TEST_MODE='pending';
    const starting=b.invoke('start');
    for(let i=0;i<100 && !fs.existsSync(env.TEST_MARK);i++) await delay(20);
    const {pid,auth}=marker();
    await b.invoke('stop');await starting;
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    if (auth) assert(!fs.existsSync(auth));
    for (const mode of ['wrong','failed','unauthorized','stub']) {
        env.TEST_MODE=mode;
        const result=await b.invoke('start');
        assert.equal(result.phase,'off');
        assert(result.error);
        assert.throws(()=>process.kill(marker().pid,0),{code:'ESRCH'});
        assert.equal(marker().calls,mode==='stub'?1:0);
        if (mode==='unauthorized') assert.match(result.error,/身份验证/);
        assert.equal((await b.usageReport(true)).periods[2].local.calls,0);
    }
    delete env.TEST_MODE;
    await select('Seppia');
    const live=await b.invoke('start');
    assert.equal(live.phase,'ready',live.error);
    fs.rmSync(models.find(m=>m.backend==='OpenVINO').path);
    const rejected=await select('OpenVINO');
    assert.equal(rejected.phase,'ready');
    assert.equal(rejected.selected.id,live.selected.id);
    assert.equal((await fetch(live.endpoint+'/v1/models')).status,200);
});
