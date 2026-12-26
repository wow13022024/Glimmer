'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {execFileSync}=require('node:child_process');
const {Backend}=require('../Windows/backend.cjs');
const ports=require('../Windows/ports.cjs');

// The real .exe delegates to a bundled Python launcher. Here an isolated process
// checks its CLI contract and emulates the native server on the assigned port.
function launcher() {
    const fs=require('node:fs'),http=require('node:http'),path=require('node:path'),assert=require('node:assert/strict');
    const args=process.argv.slice(2),env=process.env;
    const file=env.TEST_GGUF,id=path.basename(file);
    const port=args[args.indexOf('--port')+1];
    assert.deepEqual(args,['serve','-m',file,'--host','127.0.0.1','--port',port,'--context','8192','--draft-model','off']);
    assert.equal(env.HF_HUB_OFFLINE,'1');
    assert.equal(env.LLAMA_OFFLINE,'1');
    assert.equal(env.LLAMA_ARG_ALIAS,id);
    assert(env.LLAMA_API_KEY && fs.existsSync(file));
    assert.equal(env.INFERSSD_RESOURCES,env.TEST_RESOURCES);
    fs.writeFileSync(env.TEST_MARK,env.INFERSSD_HOME);
    http.createServer(async(req,res)=>{
        const json=data=>res.end(JSON.stringify(data));
        if (req.url==='/v1/models') return json({data:[{id,owned_by:'llamacpp',meta:{n_ctx_train:8192}}]});
        assert.equal(req.headers.authorization,'Bearer '+env.LLAMA_API_KEY);
        if (req.url==='/props') return json({model_path:file,default_generation_settings:{n_ctx:8192}});
        assert.equal(req.url,'/v1/chat/completions');
        let raw='';
        for await (const chunk of req) raw+=chunk;
        const input=JSON.parse(raw);
        assert.equal(input.model,id);
        const usage={prompt_tokens:7,completion_tokens:2,total_tokens:9};
        if (!input.stream) return json({choices:[{message:{content:'OK'}}],usage});
        res.setHeader('Content-Type','text/event-stream');
        res.end('data: '+JSON.stringify({choices:[{delta:{content:'你好'},finish_reason:'stop'}],usage})+'\n\ndata: [DONE]\n\n');
    }).listen(Number(port),'127.0.0.1');
}

for (const source of [false,true]) test('InferSSD '+(source?'源码':'预编译')+'版自动发现、鉴权预热、聊天计量、停止清理及重新校验',{skip:process.platform==='win32',timeout:15000},async t=>{
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer InferSSD ')));
    const root=path.join(home,'AppData','Local','inferssd');
    const file=path.join(root,'models','Tiny-Q4_K_M.gguf');
    const exe=path.join(root,'current',source?'venv/Scripts':'bin','inferssd.exe');
    const marker=path.join(home,'session');
    const env={HOME:home,USERPROFILE:home,TEST_GGUF:file,TEST_MARK:marker,INFERSSD_RESOURCES:file};
    let app;
    t.after(async()=>{
        await app?.invoke('quit');
        fs.rmSync(home,{recursive:true,force:true});
    });
    fs.mkdirSync(path.dirname(exe),{recursive:true});
    fs.mkdirSync(path.dirname(file),{recursive:true});
    if (source) {
        const binary=path.join(root,'current','inferssd-server.exe');
        fs.writeFileSync(binary,'MZ');
        fs.writeFileSync(path.join(path.dirname(exe),'python.exe'),'MZ');
        fs.writeFileSync(path.join(root,'current','venv','pyvenv.cfg'),'home = python');
        env.TEST_RESOURCES=path.join(root,'current','engine-resources.json');
        fs.writeFileSync(env.TEST_RESOURCES,JSON.stringify({schema:'inferssd-engine 1',binary}));
    }
    fs.writeFileSync(exe,'#!'+process.execPath+'\n('+launcher.toString()+')();\n',{mode:0o755});
    execFileSync('python3',[path.join(__dirname,'tiny.py'),file]);
    const free=async()=>{
        const probe=http.createServer().listen(0,'127.0.0.1');
        await once(probe,'listening');
        const port=probe.address().port;
        await new Promise(resolve=>probe.close(resolve));
        return port;
    };
    t.mock.method(ports,'listeners',async()=>[]);
    const [ollama,internal]=await Promise.all([free(),free()]);
    const opts={home,env,resourcesDir:home,dataDir:path.join(home,'prefs'),ports:{ollama,studio:ollama,internal}};
    app=new Backend(opts);
    t.mock.method(app,'services',async()=>({models:[],fallback:[],native:[]}));
    const {models,error}=await app.invoke('initialize');
    assert.equal(error,'');
    assert.deepEqual(models.map(m=>m.backend),['InferSSD']);
    const model=models[0];
    assert.deepEqual(model.badges,['InferSSD','GGUF','Q4_K_M']);
    assert(!fs.existsSync(marker));
    await app.invoke('select',model.id);
    await app.invoke('context',8);
    const ready=await app.invoke('start');
    assert.equal(ready.phase,'ready',ready.error);
    assert.equal(ready.actualContext,8192);
    const session=fs.readFileSync(marker,'utf8');
    assert.notEqual(session,root);
    assert(fs.existsSync(session));
    const calls=async()=>(await app.usageReport(true)).periods[2].local;
    assert.equal((await calls()).calls,0);
    const chat=await app.invoke('send','测试');
    assert.equal(chat.turns.at(-1).content,'你好');
    const response=await fetch(ready.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:model.name,messages:[{role:'user',content:'测试'}]})});
    assert.equal((await response.json()).usage.total_tokens,9);
    const totals=await calls();
    assert.deepEqual([totals.calls,totals.input,totals.output],[2,14,4]);
    assert.equal((await app.invoke('stop')).phase,'off');
    assert(!fs.existsSync(session));
    fs.rmSync(marker);
    await app.invoke('quit');
    app=new Backend(opts);
    assert(app.snapshot().catalogReady);
    const cached=await app.invoke('initialize');
    assert.equal(cached.selected.modelName,'Glimmer fixture');
    assert.equal(cached.selected.id,model.id);
    const server=http.createServer(async(req,res)=>{
        const json=data=>res.end(JSON.stringify(data));
        if (req.url==='/v1/models') return json({data:[{id:'served'}]});
        if (req.url==='/props') return json({model_path:file,default_generation_settings:{n_ctx:4096}});
        assert.equal(req.url,'/v1/chat/completions');
        let body='';
        for await (const part of req) body+=part;
        assert.equal(JSON.parse(body).model,'served');
        json({choices:[{message:{content:'ok'}}]});
    }).listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const port=server.address().port;
    ports.listeners.mock.mockImplementation(async()=>['compatible:'+port+':inferssd']);
    // A previously selected listener must no longer force a duplicate card after the GGUF is found.
    app.lastId='本机 API|inferssd::|served';
    app.lastName='served';
    const scan=await app.invoke('scan');
    assert.deepEqual(scan.models.map(m=>m.id),[model.id]);
    assert.equal(scan.selected.id,model.id);
    assert.equal(app.lastId,model.id);
    assert.equal(scan.phase,'ready');
    const borrowed=await app.invoke('start');
    assert(borrowed.borrowed && !fs.existsSync(marker),borrowed.error);
    assert.equal(borrowed.actualContext,4096);
    await app.invoke('stop');
    assert.equal((await fetch('http://127.0.0.1:'+port+'/v1/models')).status,200);
    assert.equal((await calls()).calls,2);
    fs.truncateSync(file,24);
    const failed=await app.invoke('start');
    assert(failed.error && failed.phase==='off' && !fs.existsSync(marker));
});
