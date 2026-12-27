'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const forks=require('../Windows/forks.cjs');
const {ggufHeader}=require('../Windows/gguf.cjs');
const {key}=require('../Windows/model-metadata.cjs');

function file(root,rel,data='MZ') {
    const f=path.join(root,rel);
    fs.mkdirSync(path.dirname(f),{recursive:true});
    fs.writeFileSync(f,data);
    return f;
}
function gguf() {
    const b=Buffer.alloc(128);
    b.write('GGUF');b.writeUInt32LE(3,4);b.writeBigUInt64LE(1n,8);b.writeBigUInt64LE(1n,16);
    return b;
}
function fixture(t,poly=false) {
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 本地模型 ')));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const cwd=path.join(home,poly?'PolyStrata/terminal':'project-maya');
    file(cwd,'serve/server.py');
    file(cwd,poly?'python/python.exe':'.venv/Scripts/python.exe');
    const pack=path.join(home,'Models/模型',poly?'pack':'maya-mm3');
    const tokenizer=path.join(pack,'tokenizer');
    for (const f of ['vocab.json','token_type.json','merges.txt','chat_template.jinja']) file(tokenizer,f);
    const weight=file(path.dirname(pack),'model.gguf',gguf());
    const exe=file(cwd,poly?'engine-poly/strata-poly.exe':'build/maya-mm3.exe');
    const args=poly?['--model',weight,'--no-draft']:['--pack',pack,'--vision','off'];
    const cfg={cwd,exe,tokenizer,model_name:poly?'Qwen3.6-35B-UD-Q3_K_M':'minimax-m3.1-flash',
        args:[...args,'--max-context','32768'],port:8080,host:'0.0.0.0',before_load:'hook',env:{PATH:'bad'},
        mcp_servers:{},lib_dirs:[home],api_key:'secret',mixed_exe:'bad'};
    const original=file(cwd,poly?'strata-demo.json':'maya-mm3.json',JSON.stringify(cfg));
    const scan=()=>forks.catalog(home,{},ggufHeader);
    const track={port:11666,ctx:8192};
    t.after(()=>{if (track.sessionDir) fs.rmSync(track.sessionDir,{recursive:true,force:true});});
    return {home,cwd,pack,cfg,original,weight,scan,track};
}

for (const poly of [true,false]) test((poly?'PolyStrata':'Project Maya')+' 仅复用同端口且一致的本机服务密钥',async t=>{
    const {home,cwd,cfg,original}=fixture(t,poly);
    const backend=poly?'PolyStrata':'ProjectMaya',prefix=poly?'strata-':'maya-';
    const key=(port=8080,env={})=>forks.configuredKey(backend,port,home,env);
    const envName=poly?'POLYSTRATA_HOME':'PROJECT_MAYA_HOME';
    assert.equal(await key(),cfg.api_key);
    assert.equal(await key(8081),undefined);
    assert.equal(await forks.configuredKey(poly?'ProjectMaya':'PolyStrata',8080,home,{}),undefined);
    file(cwd,prefix+'test.shared-settings.json',JSON.stringify({...cfg,api_key:'unused'}));
    const extra=file(cwd,prefix+'second.json',JSON.stringify({...cfg,host:'192.0.2.1',api_key:'other'}));
    assert.equal(await key(),cfg.api_key);
    fs.writeFileSync(extra,JSON.stringify({...cfg,api_key:'other'}));
    assert.equal(await key(),undefined);
    fs.writeFileSync(extra,JSON.stringify({...cfg,api_key:undefined}));
    assert.equal(await key(),undefined);
    fs.writeFileSync(extra,JSON.stringify({...cfg,port:8082,api_key:'other'}));
    fs.writeFileSync(original,JSON.stringify({api_key:' first,second'}));
    assert.equal(await key(),'first');
    fs.writeFileSync(original,JSON.stringify({port:8080,api_key:['a,b','c']}));
    assert.equal(await key(),'a,b');
    fs.writeFileSync(original,JSON.stringify({port:8080,api_key:'bad\r\nheader'}));
    assert.equal(await key(),undefined);
    if (poly) {
        fs.writeFileSync(original,JSON.stringify({api_key:'none'}));
        assert.equal(await key(),undefined);
    }
    const moved=path.join(home,'Models','fork');
    fs.mkdirSync(path.dirname(moved),{recursive:true});
    fs.renameSync(poly?path.dirname(cwd):cwd,moved);
    assert.equal(await key(8082,{[envName]:moved}),undefined);
});

for (const poly of [true,false]) test((poly?'PolyStrata':'Project Maya')+' 用主权重补足精度，保留原始 ID 和启动参数',async t=>{
    const {cwd,cfg,weight,original,scan}=fixture(t,poly);
    const main=Buffer.alloc(192);
    gguf().copy(main);
    main.writeBigUInt64LE(2n,16);
    main.writeBigUInt64LE(20n,24);main.write('general.architecture',32);
    main.writeUInt32LE(8,52);main.writeBigUInt64LE(5n,56);main.write('llama',64);
    main.writeBigUInt64LE(17n,69);main.write('general.file_type',77);
    main.writeUInt32LE(4,94);main.writeUInt32LE(17,98);
    fs.writeFileSync(weight,main);
    if (!poly) cfg.exe=file(cwd,'build/maya.exe');
    cfg.args=[poly?'--model':'--gguf',weight,'--max-context','8192'];
    cfg.model_name='qwen3.6-35b';
    for (const [quant,expected] of [['unknown','Q5_K_M'],['ud-q4-k-xl','UD-Q4_K_XL']]) {
        fs.writeFileSync(original,JSON.stringify({...cfg,installer:{quant}}));
        const plan=(await scan()).get(key(weight));
        assert.equal(plan.name,cfg.model_name);
        assert.equal(plan.quant,expected);
        assert.deepEqual(plan.config.args,cfg.args);
        assert.equal(plan.config.installer,undefined);
    }
    const draft=file(cwd,'assist/draft.gguf',gguf());
    for(const [extra,expected] of [[['--mtp','2'],['mtp']],[['--mtp','off'],undefined],[['--dflash',draft],['dflash']],[['--dflash',draft,'--no-draft'],undefined],[['--draft-model',draft],undefined]]) {
        fs.writeFileSync(original,JSON.stringify({...cfg,args:[...cfg.args,...extra]}));
        const plan=(await scan()).get(key(weight));
        assert(plan);
        assert.deepEqual(plan.detectedTags,expected);
    }
});

for (const poly of [true,false]) test((poly?'PolyStrata':'Project Maya')+' 使用独立配置、密钥与退出管道',async t=>{
    const {home,pack,cfg,weight,scan,original,track}=fixture(t,poly);
    const profile=file(pack,'expert-profile.txt','cached');
    cfg.args.push('--expert-profile',profile);
    fs.writeFileSync(original,JSON.stringify(cfg));
    if (!poly) {
        file(pack,'mm3.txt','model_dir '+path.dirname(pack));
        file(pack,'tensors.txt','file 0 model.gguf\nt weight Q8 0 64 64 8\n');
    }
    const plan=(await scan()).get(key(weight));
    assert.equal(plan?.name,cfg.model_name);
    assert.equal(plan.backend,poly?'PolyStrata':'ProjectMaya');
    const env={PYTHONPATH:home,MAYA_PULL_COMMAND:'bad',STRATA_API_KEY:'bad'};
    const args=await forks.prepare(track,plan,env);
    assert.equal(args[args.indexOf('--engine')+1],poly?'strata':'maya');
    assert.equal(args[args.indexOf('--host')+1],'127.0.0.1');
    assert(args.includes(poly?'--owner-fd':'--parent-pipe'));
    assert.equal(args.includes('--offline'),poly);
    assert.equal(env[poly?'STRATA_API_KEY':'MAYA_API_KEY'],track.upstreamKey);
    assert.match(track.upstreamKey,/^[a-f0-9]{64}$/);
    assert.equal(env.PYTHONPATH,undefined);
    assert.equal(env.MAYA_PULL_COMMAND,undefined);
    const saved=JSON.parse(fs.readFileSync(args[args.indexOf('--config')+1]));
    assert.deepEqual(Object.keys(saved).sort(),['args','cwd','exe','model_name','port','tokenizer']);
    assert.equal(saved.port,track.port);
    assert.equal(saved.args[saved.args.indexOf('--max-context')+1],'8192');
    assert.equal(path.dirname(saved.args.at(-1)),track.sessionDir);
    assert.equal(fs.readFileSync(profile,'utf8'),'cached');
    assert.deepEqual(JSON.parse(fs.readFileSync(original)),cfg);
    fs.truncateSync(weight,80);
    if (poly) fs.unlinkSync(weight);
    assert(![...(await scan()).values()].some(Boolean));
});

test('拒绝模型目录中的程序、启动参数注入和安装目录外的联接',async t=>{
    const {home,cwd,weight,scan,original,cfg}=fixture(t,true);
    assert((await scan()).get(key(weight)));
    const other=file(home,'Models/engine-poly/strata-poly.exe');
    for (const change of [{exe:other},{args:[...cfg.args,'--host','0.0.0.0']},{args:[...cfg.args,'--exec',other]}]) {
        fs.writeFileSync(original,JSON.stringify({...cfg,...change}));
        assert.equal(await forks.profile(weight,home,{},ggufHeader,cfg.model_name,'PolyStrata'),undefined);
    }
    fs.writeFileSync(original,JSON.stringify(cfg));
    fs.renameSync(path.dirname(cfg.exe),path.join(cwd,'old'));
    fs.symlinkSync(path.dirname(other),path.dirname(cfg.exe),'junction');
    assert(![...(await scan()).values()].some(Boolean));
});

test('Maya GLM 检查索引指向的每一个分片并限制手动添加范围',async t=>{
    const {home,cwd,pack,cfg,original}=fixture(t);
    cfg.exe=file(cwd,'build/maya.exe');
    cfg.args=['--glm-pack',pack,'--max-context','65536','--expert-cache','auto','--kv-streaming','on'];
    fs.writeFileSync(original,JSON.stringify(cfg));
    file(pack,'index.txt');file(pack,'dense.bin');
    file(pack,'native_experts.txt','# strata native experts v3 (absolute offsets in glm-00001-of-00002.gguf, or in the named shards)');
    const first=file(path.dirname(pack),'glm-00001-of-00002.gguf',gguf());
    const scan=target=>forks.catalog(home,{},ggufHeader,()=>true,target);
    assert(!(await scan()).get(key(first)));
    const second=file(path.dirname(pack),'glm-00002-of-00002.gguf',gguf());
    const plans=await scan();
    assert.equal(plans.get(key(first)).maxContext,65536);
    assert.equal(plans.get(key(second)),null);
    assert.equal((await scan(()=>false)).size,0);
});

test('PolyStrata 本地编译的 Hy4 同时检查主权重、Engram 和视觉分片',async t=>{
    const {home,cwd,scan,cfg,original}=fixture(t,true);
    const buf=Buffer.alloc(4096+64);
    buf.write('STRATA\x00\x01');
    buf.writeBigUInt64LE(4096n,16);
    buf.writeBigUInt64LE(64n,24);
    for (let i=0;i<6;i++) buf.writeUInt32LE(i,16+i*64+48);
    const [main,engram,vision]=['hy4','engram','vision'].map(part=>file(home,'Models/'+part+'.strata',buf));
    cfg.exe=file(cwd,'engine-hy4/strata-hy4.exe');
    cfg.args=['--native',main,'--engram',engram,'--vision',vision,'--max-context','8192','--session-reuse','1'];
    fs.writeFileSync(original,JSON.stringify(cfg));
    const plans=await scan();
    assert.equal(plans.get(key(main))?.vision,true);
    assert.equal(plans.get(key(engram)),null);
    fs.truncateSync(vision,4096);
    assert(!(await scan()).get(key(main)));
});

// A stand-in for the private Python child verifies the actual backend, including
// its authenticated readiness request, the proxy's model ID, and EOF ownership.
function child() {
    const fs=require('node:fs'),http=require('node:http'),assert=require('node:assert/strict');
    const arg=flag=>process.argv[process.argv.indexOf(flag)+1];
    const cfg=JSON.parse(fs.readFileSync(arg('--config'),'utf8'));
    const key=arg('--engine')==='maya'?process.env.MAYA_API_KEY:process.env.STRATA_API_KEY;
    const server=http.createServer(async(req,res)=>{
        assert.equal(req.headers.authorization,'Bearer '+key);
        res.setHeader('Content-Type','application/json');
        if (req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:cfg.model_name,
            status:{value:'loaded'},context_length:8192}]}));
        assert.equal(req.url,'/v1/chat/completions');
        let raw='';
        for await (const part of req) raw+=part;
        assert.equal(JSON.parse(raw).model,cfg.model_name);
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'ok'}}],
            usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11,prompt_tokens_details:{cached_tokens:2}},
            timings:{predicted_n:3,predicted_ms:125}}));
    });
    process.stdin.on('end',()=>{
        fs.writeFileSync('stdin-closed',arg('--config'));
        server.closeAllConnections();
        server.close();
    });
    process.stdin.resume();
    server.listen(cfg.port,'127.0.0.1');
}

for (const poly of [true,false]) test((poly?'PolyStrata':'Project Maya')+' 从扫描到聊天并只关闭本次启动的子进程',
    {skip:process.platform==='win32',timeout:15000},async t=>{
        const {Backend}=require('../Windows/backend.cjs');
        const ports=require('../Windows/ports.cjs');
        const {home,cwd,cfg,pack}=fixture(t,poly);
        if (!poly) {
            file(pack,'mm3.txt','model_dir '+path.dirname(pack));
            file(pack,'tensors.txt','file 0 model.gguf\nt weight Q8 0 64 64 8\n');
        }
        fs.chmodSync(file(cwd,poly?'python/python.exe':'.venv/Scripts/python.exe',
            '#!/usr/bin/env node\n('+child.toString()+')();'),0o755);
        t.mock.method(ports,'listeners',async()=>[]);
        const env={PATH:path.dirname(process.execPath),USERPROFILE:home,TEMP:home,TMP:home};
        const app=new Backend({home,env,dataDir:path.join(home,'prefs'),resourcesDir:home,
            ports:{ollama:34632,studio:34633,internal:34634}});
        t.after(()=>app.invoke('quit'));
        const state=await app.invoke('initialize');
        assert.deepEqual(state.models.map(m=>m.backend),[poly?'PolyStrata':'ProjectMaya']);
        await app.invoke('context',8);
        const run=await app.invoke('start');
        assert.equal(run.phase,'ready',run.error);
        assert.equal(run.borrowed,false);
        assert.equal(run.actualContext,8192);
        const response=await fetch(run.endpoint+'/v1/chat/completions',{method:'POST',
            headers:{'Content-Type':'application/json'},body:JSON.stringify({model:cfg.model_name,
                messages:[{role:'user',content:'Hi'}],stream:false})});
        assert.equal((await response.json()).choices[0].message.content,'ok');
        const usage=(await app.usageReport(true)).periods[2].local;
        assert.deepEqual([usage.calls,usage.input,usage.output,usage.cache,usage.timedTokens,usage.seconds],[1,6,3,2,3,0.125]);
        assert.equal((await app.invoke('stop')).phase,'off');
        assert(!fs.existsSync(fs.readFileSync(path.join(cwd,'stdin-closed'),'utf8')));
    });

test('两个引擎可分别复用同一 GGUF，启动仍按引擎和原始模型名匹配',async t=>{
    const {home,cfg,scan,weight}=fixture(t,true);
    const cwd=path.join(home,'project-maya');
    file(cwd,'serve/server.py');
    file(cwd,'.venv/Scripts/python.exe');
    const exe=file(cwd,'build/maya-ik2.exe');
    file(cwd,'maya-shared.json',JSON.stringify({...cfg,exe,cwd,args:['--model',weight,'--max-context','8192']}));
    const plans=[...(await scan()).values()].filter(Boolean);
    assert.deepEqual(plans.map(p=>p.backend),['PolyStrata','ProjectMaya']);
    for (const plan of plans) {
        const fresh=await forks.profile(weight,home,{},ggufHeader,cfg.model_name,plan.backend);
        assert.equal(fresh.config.exe,plan.config.exe);
        assert.equal(await forks.profile(weight,home,{},ggufHeader,'other',plan.backend),undefined);
    }
});
