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
    const ov=exe.endsWith('ovms.exe'),seppia=exe.endsWith('seppia.exe');
    const port=Number(arg(ov?'--rest_port':'--port'));
    const id=arg(ov?'--model_name':seppia?'--model-id':'--alias');
    const model=ov?arg('--model_path'):seppia?args[1]:arg('--model');
    assert.equal(arg(ov?'--rest_bind_address':'--host'),'127.0.0.1');
    assert(fs.existsSync(model));
    assert(id && port>1023);
    if (ov) assert.equal(arg('--port'),'0');
    else assert.equal(args[0],'serve');
    const auth=arg('--api-key-file');
    const key=auth && fs.readFileSync(auth,'utf8').trim();
    const ctx=ov?40960:Number(arg(seppia?'--ctx':'--max-context'));
    const mode=process.env.TEST_MODE;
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
            return json({data:[{id:mode==='wrong'?'wrong':id,object:'model',state,max_model_len:ctx,
                input_modalities:['text','image']}]});
        }
        assert.equal(req.url,'/v1/chat/completions');
        let raw='';
        for await (const c of req) raw+=c;
        const input=JSON.parse(raw);
        assert.equal(input.model,id);
        assert(checks>=2);
        calls++;save();
        if (calls===1) assert.equal(input.max_tokens,1);
        if (mode==='stub') return json({choices:[]});
        const usage={prompt_tokens:9,completion_tokens:2,total_tokens:11};
        if (input.stream) {
            res.setHeader('Content-Type','text/event-stream');
            res.end('data: '+JSON.stringify({choices:[{delta:{content:'你好'},finish_reason:'stop'}],usage})+'\n\ndata: [DONE]\n\n');
        } else json({choices:[{message:{content:'好'}}],usage});
    }).listen(port,'127.0.0.1');
}
function basaltFile(){
    const page=2*1024*1024,buf=Buffer.alloc(3*page+1);
    buf.write('BASALTMF');buf.writeUInt32LE(2,8);buf.writeUInt32LE(3,12);
    buf.writeBigUInt64LE(BigInt(buf.length),16);
    const meta=JSON.stringify({name:'Qwen4-35B-A3B',gguf_kv:{'general.architecture':'qwen4','qwen4.context_length':40960}});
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
async function fixture(t){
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
    assert.deepEqual(models.map(m=>m.backend).sort(),['Basalt','OpenVINO','Seppia']);
    return {home,b,models,env,opts,marker:()=>JSON.parse(fs.readFileSync(env.TEST_MARK))};
}
test('通用目录优先使用配置中的展示名，保留 OpenVINO 启动 ID 与缓存',options,async t=>{
    const {home,b,models,opts}=await fixture(t);
    const dir=path.join(home,'extra','weights');
    fs.cpSync(path.dirname(models.find(m=>m.backend==='OpenVINO').path),dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({model_type:'qwen3',_name_or_path:'org/qwen3-8b-int4'}));
    const added=await b.invoke('addFolder',dir);
    const item=added.models.find(m=>m.name==='weights');
    assert.equal(item.modelName,'qwen3-8b-int4');
    assert.deepEqual(item.badges,['OpenVINO','INT4']);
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
test('磁盘模型可独立启动、预热、聊天、计量、停止、恢复目录缓存',options,async t=>{
    const {b,models,marker,opts}=await fixture(t);
    for (const model of models) {
        await b.invoke('select',model.id);
        await b.invoke('context',8);
        const ready=await b.invoke('start');
        assert.equal(ready.phase,'ready',model.backend+' '+ready.error);
        assert.equal(ready.borrowed,false);
        assert(ready.readySince && ready.selected.capabilities.includes('视觉'));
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
        await assert.rejects(fetch(ready.endpoint+'/v1/models'));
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
