'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {Backend}=require('../Windows/backend.cjs');
const ports=require('../Windows/ports.cjs');

const options={skip:process.platform==='win32',timeout:15000};
const name='qwen4-35b-a3b-ud-q4_k_xl';

function file(root,rel,data) {
    const target=path.join(root,rel);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,data);
    return target;
}

// These partial weights are valid enough to fool a generic GGUF scanner.
function gguf(type) {
    const b=Buffer.alloc(type===undefined ? 128:256);
    b.write('GGUF');
    b.writeUInt32LE(3,4);
    b.writeBigUInt64LE(1n,8);
    b.writeBigUInt64LE(1n,16);
    b.writeBigUInt64LE(20n,24);
    b.write('general.architecture',32);
    b.writeUInt32LE(8,52);
    b.writeBigUInt64LE(5n,56);
    b.write('qwen4',64);
    if (type!==undefined) {
        b.writeBigUInt64LE(3n,16);
        b.writeBigUInt64LE(17n,69);
        b.write('general.file_type',77);
        b.writeUInt32LE(4,94);
        b.writeUInt32LE(type,98);
        b.writeBigUInt64LE(23n,102);
        b.write('tokenizer.chat_template',110);
        b.writeUInt32LE(8,133);
        b.writeBigUInt64LE(6n,137);
        b.write('Q8_0 !',145);
    }
    return b;
}

// This function runs in the fake python.exe process, with no access to test globals.
function server(original,marker) {
    const fs=require('node:fs'),http=require('node:http'),path=require('node:path'),assert=require('node:assert/strict');
    const value=(args,key)=>args[args.indexOf(key)+1];
    const tmp=value(process.argv,'--config');
    assert.notEqual(fs.realpathSync(tmp),fs.realpathSync(original));
    const cfg=JSON.parse(fs.readFileSync(tmp,'utf8'));
    const saved=JSON.parse(fs.readFileSync(original,'utf8'));
    assert.equal(cfg.model_name,saved.model_name);
    assert.equal(cfg.log,undefined);
    assert.equal(process.env.STRATA_CONTROL_DIR,cfg.cwd);
    assert.equal(process.env.STRATA_COMPONENTS_DIR,path.dirname(path.dirname(cfg.cwd)));
    assert.match(process.env.STRATA_API_KEY,/^[a-f0-9]{64}$/);
    assert.equal(process.env.STRATA_NO_ACQUIRE,'1');
    assert.equal(Number(value(cfg.args,'--max-context')),8192);
    const resident=Number(value(cfg.args,'--kv-resident'));
    assert(resident>0 && resident<=8192);
    assert(process.argv.includes('--offline'));
    assert.equal(value(process.argv,'--host'),'127.0.0.1');
    assert.equal(value(process.argv,'--owner-fd'),'0');
    const port=Number(process.argv.includes('--port') ? value(process.argv,'--port'):cfg.port);
    let status=process.env.TEST_LAZY ? 'loading':'loaded';
    const app=http.createServer(async(req,res)=>{
        assert.equal(req.headers.authorization,'Bearer '+process.env.STRATA_API_KEY);
        res.setHeader('Content-Type','application/json');
        if (req.url==='/v1/models') {
            res.end(JSON.stringify({data:[{owned_by:'strata',id:cfg.model_name,context_length:8192,status:{value:status}}]}));
            if (status==='loading') status='unloaded';
            return;
        }
        if (req.url!=='/v1/chat/completions') return res.writeHead(404).end();
        let body='';
        for await (const part of req) body+=part;
        assert.equal(JSON.parse(body).model,cfg.model_name);
        if (status==='unloaded') {
            assert.equal(JSON.parse(body).max_tokens,1);
            status='loaded';
            fs.writeFileSync(marker+'.loaded','ok');
        }
        if (JSON.parse(body).stream) {
            res.setHeader('Content-Type','text/event-stream');
            return res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"timings":{"prompt_n":8,"predicted_n":3,"predicted_ms":100}}\n\n'+
                'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":3}}\n\ndata: [DONE]\n\n');
        }
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'ok'}}],
            usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11,prompt_tokens_details:{cached_tokens:2}}}));
    });
    process.stdin.on('end',()=>{
        fs.writeFileSync(marker,tmp);
        app.closeAllConnections();
        app.close();
    });
    process.stdin.resume();
    app.listen(port,'127.0.0.1');
}

function engine(root,shape,component,entrypoint='strata.exe') {
    const install=path.join(root,'components','shapes',shape,'engine','0.1.85-windows-x86_64-hip-rdna3');
    file(install,'engine-component.json',JSON.stringify({id:'strata-'+component,entrypoint}));
    return file(install,entrypoint,'MZ');
}
function native(page=4096) {
    const b=Buffer.alloc(page+64);
    b.write('STRATA\x00\x01');
    const table=page===4096 ? 16:32;
    for (let i=0;i<6;i++) b.writeUInt32LE(i,table+64*i+48);
    b.writeBigUInt64LE(BigInt(page),table);
    b.writeBigUInt64LE(64n,table+8);
    return b;
}

async function fixture(t,moveData=false) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 组件 '));
    const local=path.join(home,'AppData/Local'),root=path.join(local,'Strata');
    const cwd=path.join(root,'components/control/0.1.85');
    const pack=path.join(root,'Strata-data/packs',name);
    const tokenizer=path.join(pack,'tokenizer');
    engine(root,'q4_lite','q4-lite');
    file(pack,'native_experts.txt','experts');
    for (const token of ['vocab.json','token_type.json','merges.txt']) file(tokenizer,token,'{}');
    const prepared=path.join(root,'Strata-data/models/qwen4-35b-a3b/prepared/UD-Q4_K_XL');
    const trunk=file(prepared,'trunk40.gguf',gguf());
    const profile=file(prepared,'expert-profile-40x256.bin','profile');
    const shard=file(root,'Strata-data/models/UD-Q4_K_XL_dl/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf',gguf());
    const cfg={exe:'component:strata-q4-lite',args:['--pack',pack,'--native',trunk,'--native-dense-gguf',trunk,
        '--ple-gguf',shard,'--expert-profile',profile,'--expert-cache','auto','--prefill','4096','--vram-reserve-mib','512',
        '--kv','int8','--spec','2','--max-context','131072','--kv-resident','16384'],model_name:name,
        arch:'qwen4exp_q4_lite',port:8080,tokenizer,cwd,log:path.join(root,'logs/strata.log')};
    const data=moveData ? path.join(home,'移动后的数据'):root;
    const original=file(data,'install/strata-'+name+'.json',JSON.stringify(cfg));
    const marker=path.join(home,'stdin-closed');
    file(cwd,'serve/server.py','# placeholder');
    for (const folder of ['components/control/0.1.85','terminal'])
        file(root,folder+'/speed-projection.gguf',gguf());
    fs.chmodSync(file(cwd,'python/python.exe','#!/usr/bin/env node\n('+server.toString()+')('+
        JSON.stringify(original)+','+JSON.stringify(marker)+');'),0o755);
    fs.chmodSync(file(home,'Engine/llama-server.exe','MZ'),0o755);
    const listeners=[];
    t.mock.method(ports,'listeners',async()=>listeners);
    const blank=http.createServer((_,res)=>res.writeHead(404).end());
    blank.listen(0,'127.0.0.1');
    await once(blank,'listening');
    const port=blank.address().port;
    const env={LOCALAPPDATA:local,USERPROFILE:home,PATH:path.dirname(process.execPath),TEMP:home,TMP:home};
    if (moveData) env.STRATA_DATA_DIR=data;
    const opts={home,env,dataDir:path.join(home,'prefs'),resourcesDir:home,ports:{ollama:port,studio:port,internal:0}};
    const app=new Backend(opts);
    t.after(async()=>{
        await app.invoke('quit');
        blank.closeAllConnections();
        blank.close();
        fs.rmSync(home,{recursive:true,force:true});
    });
    return {app,root,cfg,original,marker,profile,opts,listeners,trunk};
}

test('Strata 只为独立有效的视觉组件开放图像输入，投影缺失时保留文本模型',options,async t=>{
    const {root,cfg,original,opts,trunk}=await fixture(t);
    const {catalog}=require('../Windows/strata.cjs');
    const {ggufHeader}=require('../Windows/gguf.cjs');
    const exe=file(root,'components/reader/strata-vision.exe','MZ');
    const mm=file(root,'Strata-data/models/mmproj-Qwen4.gguf',gguf());
    const plan=async mmproj=>{
        fs.writeFileSync(original,JSON.stringify({...cfg,vision:{exe,model:trunk,mmproj},args:[...cfg.args,'--vision']}));
        return [...(await catalog(opts.home,opts.env,ggufHeader)).values()].find(Boolean);
    };
    const visual=await plan(mm);
    assert(visual.vision && visual.config.args.includes('--vision'));
    assert.equal(visual.config.vision.mmproj,fs.realpathSync(mm));
    assert.equal((await plan(trunk)).vision,false);
    fs.writeFileSync(mm,'partial');
    const text=await plan(mm);
    assert(!text.vision && !text.config.args.includes('--vision'));
    fs.unlinkSync(mm);
    assert.equal((await plan(mm)).vision,false);
});

test('Strata 在原名无量化信息时读取安装记录、预处理目录或主权重，忽略附属权重和 KV 精度',options,async t=>{
    const {cfg,original,opts,trunk}=await fixture(t);
    const {catalog}=require('../Windows/strata.cjs');
    const {ggufHeader}=require('../Windows/gguf.cjs');
    const name='qwen4-35b-a3b';
    const read=async(primary,installer)=>{
        fs.writeFileSync(original,JSON.stringify({...cfg,model_name:name,installer,args:cfg.args.map(x=>x===trunk?primary:x)}));
        const reads=[];
        const plans=await catalog(opts.home,opts.env,(file,limit)=>{
            reads.push([path.basename(file),limit]);
            return ggufHeader(file,limit);
        });
        const plan=[...plans.values()].find(Boolean);
        assert.equal(plan.name,name);
        assert.equal(plan.config.installer,undefined);
        assert.equal(reads.length,2);
        assert.equal(reads.find(([leaf])=>leaf!=='trunk40.gguf')[1],24);
        return plan.quant;
    };
    assert.equal(await read(trunk),'UD-Q4_K_XL');
    assert.equal(await read(trunk,{quant:'iq3-xxs'}),'IQ3_XXS');
    const plain=file(path.dirname(path.dirname(trunk)),'default/trunk40.gguf',gguf(15));
    fs.writeFileSync(cfg.args[cfg.args.indexOf('--ple-gguf')+1],gguf(7));
    assert.equal(await read(plain,{quant:'unknown'}),'Q4_K_M');
    fs.writeFileSync(plain,gguf());
    assert.equal(await read(plain),undefined);
    for (const [args,tags] of [[[],undefined],[['--mtp','2'],['mtp']],[['--mtp','0'],undefined],[['--mtp','--draft-tokens','0'],undefined]]) {
        fs.writeFileSync(original,JSON.stringify({...cfg,args:[...cfg.args,...args]}));
        const plans=await catalog(opts.home,opts.env,ggufHeader);
        assert.deepEqual([...plans.values()].find(Boolean)?.detectedTags,tags);
    }
});

test('首次搜索和添加目录只列出完整 Strata 模型，启动按所选上下文计量并保留原配置',options,async t=>{
    const {app,root,cfg,original,marker}=await fixture(t);
    const check=state=>{
        assert.deepEqual(state.models.map(m=>[m.backend,m.name]),[['Strata',name]],state.error);
        assert(state.selected.badges.includes('UD-Q4_K_XL'));
        assert.equal(state.contextOptions.at(-1),128);
    };
    check(await app.invoke('initialize'));
    check(await app.invoke('addFolder',root));
    check(await app.invoke('scan'));
    await app.invoke('context',8);
    const run=await app.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.actualContext,8192);
    assert.equal(run.borrowed,false);
    assert.equal(fs.readFileSync(original,'utf8'),JSON.stringify(cfg));
    const reply=await fetch(run.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:name,messages:[{role:'user',content:'Hi'}],stream:false})});
    assert.equal(reply.status,200);
    assert.equal((await reply.json()).choices[0].message.content,'ok');
    const {local}=(await app.usageReport(true)).periods[2];
    assert.deepEqual([local.calls,local.reported,local.input,local.output,local.cache],[1,1,6,3,2]);
    const chat=await app.invoke('send','Hi');
    assert.equal(chat.turns.at(-1).content,'ok',chat.error);
    const both=(await app.usageReport(true)).periods[2].local;
    assert.deepEqual([both.calls,both.input,both.output,both.cache,both.timedTokens,both.seconds],[2,14,6,2,3,0.1]);
    assert.equal((await app.invoke('stop')).phase,'off');
    assert(!fs.existsSync(fs.readFileSync(marker,'utf8')),'应在引擎退出后清理临时配置');
    assert.equal(fs.readFileSync(original,'utf8'),JSON.stringify(cfg));
});

test('Strata 首次扫描、启动与旧缓存重开使用相同的量化和特性，保留实际选择',options,async t=>{
    const {app,opts,cfg,original,trunk}=await fixture(t);
    const slug='qwen4-35b-a3b-abliterated-ud-q4-k-xl';
    fs.writeFileSync(original,JSON.stringify({...cfg,model_name:slug}));
    file(opts.home,'Models/alpha.gguf',gguf());
    const initial=await app.invoke('initialize');
    const {id,quant}=initial.models.find(m=>m.name===slug);
    assert.equal(quant,'UD-Q4_K_XL');
    const check=({selected})=>{
        assert.equal(selected.id,id);
        assert.equal(selected.name,slug);
        assert.equal(selected.path,trunk);
        assert.deepEqual(selected.badges,['Strata','UD-Q4_K_XL','ABLITERATED']);
        assert.deepEqual(selected.capabilities,['文本']);
    };
    check(await app.invoke('select',id));
    await app.invoke('context',8);
    const run=await app.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    check(run);
    await app.invoke('stop');
    const {catalog,catalogSlot}=app.preferences.read();
    const item=catalog.find(m=>m.id===id);
    item.badges=['Strata','UD-Q4'];
    fs.unlinkSync(original); // A rescan could no longer find this profile.
    for (const old of [undefined,'UD-Q4']) {
        item.quant=old;
        fs.writeFileSync(app.preferences.catalogFile(catalogSlot),JSON.stringify(catalog));
        const reopen=new Backend(opts);
        try {
            const restored=await reopen.invoke('initialize');
            check(restored);
            assert.equal(restored.context,8);
        } finally {await reopen.invoke('quit');}
    }
});

test('Strata 延迟加载先等服务可用再预热 预热不计入用量',options,async t=>{
    const {app,opts,marker}=await fixture(t);
    opts.env.TEST_LAZY='1';
    await app.invoke('initialize');
    await app.invoke('context',8);
    const run=await app.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.borrowed,false);
    assert(fs.existsSync(marker+'.loaded'));
    assert.equal((await app.usageReport(true)).periods[2].total.calls,0);
    assert.equal((await app.invoke('stop')).phase,'off');
    assert(fs.existsSync(marker));
});

test('Strata 缺失配套文件或配置被替换后拒绝启动，不执行自定义程序',options,async t=>{
    const {app,root,cfg,original,profile}=await fixture(t);
    assert.equal((await app.invoke('initialize')).selected?.backend,'Strata');
    fs.unlinkSync(profile);
    assert.equal((await app.invoke('start')).phase,'off');
    const missing=await app.invoke('addFolder',root);
    assert.deepEqual(missing.models,[]);
    assert.match(missing.error,/Strata/);
    fs.writeFileSync(profile,'profile');
    assert.equal((await app.invoke('scan')).selected?.backend,'Strata');
    const flag=path.join(root,'unexpected-execution');
    const exe=file(root,'custom.exe','#!/usr/bin/env node\nrequire("node:fs").writeFileSync('+JSON.stringify(flag)+',"")');
    fs.chmodSync(exe,0o755);
    fs.writeFileSync(original,JSON.stringify({...cfg,exe}));
    assert.equal((await app.invoke('start')).phase,'off');
    assert.deepEqual((await app.invoke('scan')).models,[]);
    assert.equal(fs.existsSync(flag),false);
});

test('旧版 trunk40 根据同一权重恢复实际模型和上下文，无需每次重扫',options,async t=>{
    const {opts,trunk,profile}=await fixture(t);
    const old={id:'GGUF|'+trunk+'|trunk40',name:'trunk40',path:trunk,backend:'GGUF',badges:['GGUF'],capabilities:[]};
    file(opts.home,'Models/alpha.gguf',gguf());
    file(opts.dataDir,'local-models.json',JSON.stringify({catalogVersion:2,catalog:[old],lastId:old.id,
        lastName:old.name,contexts:[[old.id,64]]}));
    const app=new Backend(opts);
    t.after(()=>app.invoke('quit'));
    assert.deepEqual(app.snapshot().models,[]);
    const state=await app.invoke('initialize');
    assert.deepEqual(state.models.map(m=>m.name),['alpha',name]);
    assert.equal(state.selected.name,name);
    assert.equal(state.context,64);
    fs.unlinkSync(profile);
    const reopen=new Backend(opts);
    t.after(()=>reopen.invoke('quit'));
    assert.equal((await reopen.invoke('initialize')).selected.name,name);
    assert.match((await reopen.invoke('start')).error,/Strata/);
    assert.deepEqual((await reopen.invoke('scan')).models.map(m=>m.name),['alpha']);
});

test('同名 Strata 服务只列一次，排除别名和图像输出，断开后服务仍可用',options,async t=>{
    const {app,listeners,marker,root,cfg,trunk}=await fixture(t);
    const server=http.createServer((req,res)=>{
        res.setHeader('Content-Type','application/json');
        if (req.url==='/v1/models') return res.end(JSON.stringify({data:[
            {id:name,context_length:16384},{id:'trunk40',alias_of:name},
            {id:'image',architecture:{output_modalities:['image']}}]}));
        res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const port=server.address().port;
    listeners.push('compatible:'+port+':strata');
    const state=await app.invoke('initialize');
    assert.deepEqual(state.models.map(m=>m.name),[name]);
    const run=await app.invoke('start');
    assert.equal(run.phase,'ready',run.error);
    assert.equal(run.borrowed,true);
    assert.equal(run.actualContext,16384);
    assert.equal((await app.invoke('stop')).phase,'off');
    assert(!fs.existsSync(marker));
    assert.equal((await fetch('http://127.0.0.1:'+port+'/v1/models')).status,200);
    const other=file(root,'second/prepared/UD-Q4_K_XL/trunk40.gguf',gguf());
    file(root,'install/strata-second.json',JSON.stringify({...cfg,args:cfg.args.map(x=>x===trunk ? other:x)}));
    const copies=await app.invoke('scan');
    assert.equal(copies.models.filter(m=>m.backend==='Strata').length,2);
    assert.equal(copies.models.filter(m=>m.servicePort===port).length,1);
    assert.equal(copies.selected.backend,'Strata');
    assert.match((await app.invoke('start')).error,/同名/);
    listeners.length=0;
    const manual=await app.invoke('addService',port);
    assert.deepEqual(manual.models.filter(m=>m.servicePort===port).map(m=>m.name),[name]);
});

test('Strata 按已登记的配置关联多个盘上的独立权重，识别新控制目录、模型分片与上下文参数',options,async t=>{
    const {app,root,opts,cfg}=await fixture(t);
    const lib=path.join(opts.home,'自定义位置'),install=path.join(lib,'旧安装');
    const weight=file(lib,'主模型.strata',native());
    const engram=file(lib,'Engram.strata',native(16384));
    const vision=file(lib,'Vision.strata',native());
    const ctx='hy4-flash-sq-64';
    const hy4={...cfg,model_name:ctx,exe:'component:strata-hy4',arch:'hy4flash',args:[
        '--native',weight,'--engram',engram,'--vision',vision,'--max-context=65536']};
    const exe=engine(root,'hy4','hy4','strata-hy4.exe');
    file(root,'app-settings.json',JSON.stringify({installs:[install,install,path.join(root,'install')]}));
    file(install,'strata-a.json',JSON.stringify(hy4));
    file(install,'strata-b.json',JSON.stringify(hy4));
    const ling=file(lib,'Ling.strata',native(16384));
    engine(root,'ling32','ling32','strata-ling32.exe');
    file(install,'strata-c.json',JSON.stringify({...cfg,model_name:'ling-3.2-air',exe:'component:strata-ling32',
        arch:'ling32',args:['--model',ling,'--ctx','32768']}));
    const upgraded=path.join(root,'components/control/0.2.34');
    fs.renameSync(cfg.cwd,upgraded);
    file(root,'components/control/active.json',JSON.stringify({folder:'0.2.34'}));
    const models=(await app.invoke('initialize')).models;
    assert.deepEqual(models.map(m=>m.name).sort(),[ctx,'ling-3.2-air',name]);
    const item=models.find(m=>m.name===ctx);
    assert.equal(item.maxContext,65536);
    assert(item.badges.includes('SQ-64'));
    assert(item.capabilities.includes('视觉'));
    const strata=require('../Windows/strata.cjs');
    const plan=await strata.profile(ling,opts.home,opts.env,()=>assert.fail(),'ling-3.2-air');
    assert.equal(plan.cwd,upgraded);
    const track={ctx:8192,port:9102};
    t.after(()=>fs.rmSync(track.sessionDir,{recursive:true,force:true}));
    await strata.prepare(track,plan,{});
    const saved=JSON.parse(fs.readFileSync(path.join(track.sessionDir,'model.json')));
    assert.deepEqual(saved.args,['--model',ling,'--ctx','8192']);
    fs.truncateSync(engram,4096);
    assert(!(await app.invoke('scan')).models.some(m=>m.name===ctx));
    fs.writeFileSync(engram,native());
    fs.unlinkSync(exe);
    assert(!(await app.invoke('scan')).models.some(m=>m.name===ctx));
    fs.unlinkSync(path.join(cfg.tokenizer,'merges.txt'));
    assert.deepEqual((await app.invoke('scan')).models,[]);
});

test('Strata 搬移数据目录后仍使用标准组件，显式指定组件时扫描与启动路径一致',options,async t=>{
    const {app,root,opts}=await fixture(t,true);
    assert.equal((await app.invoke('initialize')).selected?.name,name);
    await app.invoke('context',8);
    const initial=await app.invoke('start');
    assert.equal(initial.phase,'ready',initial.error);
    await app.invoke('stop');
    const custom=opts.env.STRATA_COMPONENTS_DIR=path.join(opts.home,'单独的组件');
    assert.deepEqual((await app.invoke('scan')).models,[]);
    fs.renameSync(path.join(root,'components'),custom);
    file(custom,'control/active.json',JSON.stringify({folder:'0.1.85'}));
    assert.equal((await app.invoke('scan')).selected?.name,name);
    assert.equal((await app.invoke('start')).phase,'ready');
    await app.invoke('stop');
});

test('Control 更新后重新匹配内置专家配置，保留自定义路径与原始文件',options,async t=>{
    const {app,root,cfg,original,profile}=await fixture(t);
    const old=path.join(root,'components/control/0.1.2');
    const bundled=file(cfg.cwd,'data/expert-profile.bin','profile');
    const saved={...cfg,cwd:old,args:cfg.args.map(arg=>arg===profile ? path.join(old,'data/expert-profile.bin'):arg)};
    fs.writeFileSync(original,JSON.stringify(saved));
    file(root,'components/control/active.json',JSON.stringify({folder:'0.1.2'}));
    assert.equal((await app.invoke('initialize')).selected?.name,name);
    await app.invoke('context',8);
    assert.equal((await app.invoke('start')).phase,'ready');
    const launched=JSON.parse(fs.readFileSync(path.join(app.track.sessionDir,'model.json')));
    assert(launched.args.includes(bundled));
    await app.invoke('stop');
    assert.deepEqual(JSON.parse(fs.readFileSync(original)),saved);
    saved.args=cfg.args.map(arg=>arg===profile ? path.join(root,'custom/data/expert-profile.bin'):arg);
    fs.writeFileSync(original,JSON.stringify(saved));
    assert.deepEqual((await app.invoke('scan')).models,[]);
});

test('Terminal 无法建立 current 联接时使用同目录受限版本指针',options,async t=>{
    const {app,root,opts,cfg}=await fixture(t);
    const version=path.join(root,'terminal/0.2.42');
    const outside=path.join(opts.home,'Models/0.2.42');
    const pointer=file(root,'terminal/current/current.txt','\uFEFF'+version+'\r\n');
    fs.renameSync(cfg.cwd,version);
    assert.equal((await app.invoke('initialize')).selected?.name,name);
    fs.mkdirSync(path.dirname(outside),{recursive:true});
    fs.renameSync(version,outside);
    fs.writeFileSync(pointer,outside);
    assert.deepEqual((await app.invoke('scan')).models,[]);
});

test('按设置中的数据目录和独立 Control 匹配中文配置，检查 HY4 视觉分片',options,async t=>{
    const {app,root,opts,cfg,original}=await fixture(t);
    const data=path.join(opts.home,'已迁移的数据');
    file(root,'app-settings.json',JSON.stringify({data_dir:data}));
    const control=opts.env.STRATA_CONTROL_DIR=path.join(opts.home,'运行组件','control');
    fs.mkdirSync(path.dirname(control),{recursive:true});
    fs.renameSync(cfg.cwd,control);
    fs.unlinkSync(original);
    const first=file(data,'models/Hy4-00001-of-00002.gguf',gguf());
    file(data,'models/Hy4-00002-of-00002.gguf',gguf());
    const vision=file(data,'models/mmproj-Hy4.gguf',gguf());
    const component=path.join(root,'components/engine/main');
    file(component,'engine-component.json',JSON.stringify({id:'strata-engine',entrypoint:'strata.exe'}));
    file(component,'strata.exe','MZ');
    const profile={...cfg,model_name:'hy4-flash-iq2_ch',arch:'hy4-flash',exe:'component:strata-engine',
        args:['--native',first,'--pack',cfg.args[1],'--context','32768','--vision-shard',vision]};
    file(data,'install/strata-主力 模型.json',JSON.stringify(profile));
    const current=(await app.invoke('initialize')).models.filter(m=>m.backend==='Strata');
    assert.deepEqual(current.map(m=>m.name),[profile.model_name]);
    assert(current[0].capabilities.includes('视觉'));
    fs.unlinkSync(vision);
    assert(!(await app.invoke('scan')).models.some(m=>m.name===profile.model_name));
});

test('Qwen4 原生三档只需配套 PLE，GGUF 预处理版本仍须有专家文件',options,async t=>{
    const {app,root,cfg,profile}=await fixture(t);
    const ple=file(root,'Strata-data/models/Qwen4-35B-A3B-PLE-Q4.gguf',gguf());
    const tiers=['balanced','compact','ultra'];
    for (const tier of tiers) {
        const weight=file(root,'Strata-data/models/'+tier+'.strata',native(16384));
        file(root,'install/strata-'+tier+'.json',JSON.stringify({...cfg,model_name:'qwen4-35b-a3b-'+tier,
            args:['--model',weight,'--ple-gguf',ple,'--max-ctx','32768','--device','0']}));
    }
    assert.equal((await app.invoke('initialize')).models.length,4);
    fs.unlinkSync(profile);
    const models=(await app.invoke('scan')).models;
    assert.deepEqual(models.map(m=>m.name).sort(),tiers.map(tier=>'qwen4-35b-a3b-'+tier));
    fs.unlinkSync(ple);
    assert.deepEqual((await app.invoke('scan')).models,[]);
});

test('同一路径的冲突配置不误选，完整多卷 GGUF 及其伴随文件不会重复按独立模型列出',options,async t=>{
    const {app,root,opts,cfg}=await fixture(t);
    const weight=file(opts.home,'Models/G-00001-of-00002.gguf',gguf());
    const second=file(opts.home,'Models/G-00002-of-00002.gguf',gguf());
    const config={...cfg,exe:'component:strata-inkling',model_name:'inkling-2-mini-q4_k_m',arch:'inkling2_loop',
        args:['--native',weight,'--max-context','16384']};
    engine(root,'inkling2','inkling','strata-inkling.exe');
    file(root,'install/strata-first.json',JSON.stringify(config));
    const models=(await app.invoke('initialize')).models;
    assert.deepEqual(models.map(m=>m.name).sort(),[config.model_name,name]);
    assert(models.every(m=>m.backend==='Strata'));
    for (const variant of ['b','c']) file(root,'install/strata-'+variant+'.json',JSON.stringify({...config,model_name:variant}));
    assert.deepEqual((await app.invoke('scan')).models.map(m=>m.name),[name]);
    fs.unlinkSync(second);
    assert.deepEqual((await app.invoke('scan')).models.map(m=>m.name),[name]);
});
