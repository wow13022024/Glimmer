'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {locations,indexed}=require('../Windows/discovery.cjs');

test('扫描后按原始 ID、文件接管关系或服务关联恢复选择，空目录不产生选择',()=>{
    const {selectionAfterScan}=require('../Windows/service-catalog.cjs');
    const a={id:'a',name:'same',backend:'GGUF',path:'a/same.gguf'};
    const b={...a,id:'b',path:'b/same.gguf'};
    const managed={...b,id:'managed',backend:'Strata'};
    const current={selected:b,lastId:b.id,lastName:b.name,models:[a,b]};
    assert.equal(selectionAfterScan([a,b],current).next,b);
    assert.equal(selectionAfterScan([a,managed],current).next,managed);
    assert.equal(selectionAfterScan([a,managed],{...current,selected:null}).replacement,managed);
    const live={id:'live',backend:'Ollama 服务',name:'same',usageID:b.id};
    assert.equal(selectionAfterScan([a,live],current).next,live);
    assert.equal(selectionAfterScan([],current).next,undefined);
});

function fixture(t) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 搜索 '));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    return home;
}

test('旧地址过多时保留指定端口和多个正在运行的服务',()=>{
    const ports=require('../Windows/ports.cjs');
    const stale=Array.from({length:20},(_,i)=>12000+i);
    const active=[13001,13002,13003];
    for (const kind of ['compatible','ollama','studio']) {
        const live=active.map(p=>kind+':'+p+(kind==='compatible'?':vllm':''));
        const env={GLIMMER_API_PORTS:'14001',OLLAMA_HOST:'localhost:14001',LM_STUDIO_PORT:'14001'};
        const chosen=ports.candidates(kind,env,{[kind]:14002},live,stale);
        assert.equal(chosen.length,12);
        assert.equal(chosen[0],14001);
        assert(chosen.includes(stale[0]));
        for (const p of active) assert(chosen.includes(p),kind+':'+p);
    }
});

test('多个进程监听同一端口时不授予引擎身份，同进程多条监听可识别',async()=>{
    const ports=require('../Windows/ports.cjs');
    const found=await ports.listeners('C:\\Windows',async(exe,args)=>{
        if (exe.endsWith('powershell.exe')) return null;
        if (exe.endsWith('tasklist.exe')) return ['inferssd-server','inferssd-server','other']
            .map((name,i)=>'"'+name+'.exe","'+(i+10)+'","Console"').join('\n');
        return [11,12,10].flatMap((pid,i)=>[
            ' TCP 0.0.0.0:'+(13001+i)+' 0.0.0.0:0 LISTENING 10',
            ' TCP 127.0.0.1:'+(13001+i)+' 0.0.0.0:0 LISTENING '+pid
        ]).join('\n');
    });
    assert.deepEqual(found,['compatible:13003:inferssd']);
});

test('父目录扫描只替换能遍历到的模型，移除重叠目录按剩余搜索范围保留选择',async t=>{
    const {Backend}=require('../Windows/backend.cjs');
    const home=fixture(t),dir=path.join(home,'自选仓库'),child=path.join(dir,'.cache','hub'),visible=path.join(dir,'普通');
    const b=new Backend({home,env:{},dataDir:path.join(home,'prefs'),resourcesDir:home});
    b.listenWhileIdle=async()=>{};
    const write=(folder,name,data)=>{
        fs.mkdirSync(folder,{recursive:true});
        fs.writeFileSync(path.join(folder,name),data,{mode:0o755});
    };
    write(path.join(home,'Engine'),'llama-server.exe','MZ');
    const gguf=Buffer.alloc(128);
    gguf.write('GGUF');gguf.writeUInt32LE(3,4);
    for(const [offset,value] of [[8,1],[16,1],[24,20],[52,8],[56,5]]) gguf.writeUInt32LE(value,offset);
    gguf.write('general.architecture',32);gguf.write('llama',64);
    write(child,'z.gguf',gguf);
    write(visible,'a.gguf',gguf);
    const hidden=(await b.invoke('addFolder',child)).selected;
    assert.equal(hidden.name,'z');
    const added=await b.invoke('addFolder',dir);
    assert.deepEqual(added.models.map(m=>m.name),['a','z']);
    assert.equal(added.selected.id,hidden.id);
    await b.invoke('addFolder',visible);
    const kept=await b.invoke('removeFolder',dir);
    assert.equal(kept.selected.id,hidden.id);
    assert.equal(kept.models.length,2);
    await b.invoke('addFolder',dir);
    assert.equal((await b.invoke('removeFolder',visible)).models.length,2);
    const removed=await b.invoke('removeFolder',child);
    assert.deepEqual(removed.models.map(m=>m.name),['a']);
    assert(fs.existsSync(path.join(child,'z.gguf')));
    await b.invoke('removeFolder',dir);
    // Ollama identifies a model by its repository, but a user can add just its manifests.
    write(path.join(home,'Engine'),'ollama.exe','MZ');
    const repo=path.join(home,'repo'),manifests=path.join(repo,'manifests'),digest='a'.repeat(64);
    write(path.join(repo,'blobs'),'sha256-'+digest,gguf);
    write(path.join(manifests,'registry.ollama.ai/library/test'),'latest',JSON.stringify({
        layers:[{mediaType:'application/vnd.ollama.image.model',size:gguf.length,digest:'sha256:'+digest}]
    }));
    const model=(await b.invoke('addFolder',manifests)).selected;
    assert.equal(model.name,'test:latest');
    assert.equal((await b.invoke('addFolder',repo)).models.length,1);
    assert.equal((await b.invoke('removeFolder',repo)).selected.id,model.id);
    assert.equal((await b.invoke('removeFolder',manifests)).models.length,0);
    await b.invoke('quit');
});

test('引擎名不是模型，真实模型保留服务 ID，已验证的本地权重不按名称删除',()=>{
    const {combine}=require('../Windows/service-catalog.cjs');
    const {rules}=require('../Windows/model-metadata.cjs');
    const names=['Llama','Mistral','Qwen4-35B-MLX','mlx-community/Qwen4','OpenVINO/Qwen3-int4','Strata-Qwen4','default',
        'llama-server-Qwen4','Qwen4-cuda12','koboldcpp/Atlas-7B','LLAMA-3.2'];
    const rows=[
        ...rules.engineIdentifiers.map(id=>({id,object:'model'})),
        ...['llama-server-cuda12.exe','llama-server-avx2.exe','koboldcpp-windows-cuda.exe',
            'org/llama-server_CUDA12.4:latest','koboldcpp-1.84.1-vulkan.exe'].map(id=>({id,object:'model'})),
        ...rules.engineTasks.map(type=>({type,id:'fake-'+type})),
        {id:'C:\\bin\\llama-server.EXE'},{id:'org/MLX_LM.Server.py'},{id:'  LM Studio.app  '},{id:'Ollama:latest'},
        {id:'other-service',task:'  Backend '},{id:'qwen4',owned_by:'polystrata',display_name:'PolyStrata'},
        {id:'Strata',display_name:'Qwen4'},{id:'llama.cpp',display_name:'default',is_loaded:true},
        {id:'vLLM',display_name:'Qwen4-35B',size:'8'},{id:'vLLM',display_name:'MLX',size:128},
        {id:'Basalt-Ada',display_name:'Qwen4-35B',is_ready:true},
        {id:'mistral.rs',display_name:'Mistral Small',size_bytes:42,digest:'sha256:'+'A'.repeat(64)},
        ...names.map(id=>({id}))
    ];
    const models=combine([],null,null,{models:rows.map(m=>({...m,servicePort:15432}))});
    assert.deepEqual(models.map(m=>m.name).sort(),[...names,'qwen4','Basalt-Ada','mistral.rs'].sort());
    assert.equal(models.find(m=>m.name==='Basalt-Ada').modelName,'Qwen4-35B');
    assert.equal(models.find(m=>m.name==='mistral.rs').modelName,'Mistral Small');
    assert.equal(models.find(m=>m.name==='mistral.rs').size,42);
    assert.equal(models.find(m=>m.name==='mistral.rs').digest,'a'.repeat(64));
    assert.equal(models.find(m=>m.name==='qwen4').modelName,undefined);
    assert.deepEqual(combine([],{models:[{name:'Ollama',size:400},{name:'worker',size:400,type:'engine'}]},
        {models:[{key:'LM Studio',type:'llm'},{key:'MLX',type:'llm',size_bytes:400},
            {key:'vectors',type:'llm',task:'embedding'},{key:'video-worker',type:'llm',output_modalities:['video']},
            {key:'broken',type:'llm',state:{value:' FAILED '}},
            {key:'runtime',type:'llm',task:'runtime'}]}).map(m=>m.name).sort(),['MLX','Ollama']);
});

test('兼容服务纯目录识别不需要连接真实引擎',()=>{
    const {combine}=require('../Windows/service-catalog.cjs');
    const {services}=require('./model-capabilities.json');
    const models=services.map(([id,info])=>({id,servicePort:14791,...info}));
    assert.deepEqual(combine([],null,null,{models}).map(m=>m.name).sort(),
        services.filter(row=>row[2]).map(row=>row[0]).sort());
});

test('三种服务使用同一份准入样本，Agent 只收到有效的原始模型 ID',()=>{
    const {combine,ollamaCompletion}=require('../Windows/service-catalog.cjs');
    const {localCatalog,alias}=require('../Windows/model-routing.cjs');
    const {catalogAdmission}=require('./model-capabilities.json');
    const expected=catalogAdmission.filter(row=>row[2]).map(row=>row[0]).sort();
    for (const [i,field] of ['name','key','id'].entries()) {
        const args=[null,null,null];
        args[i]={models:catalogAdmission.map(([id,info])=>({[field]:id,size:512,size_bytes:512,servicePort:14217,type:'llm',...info}))};
        const models=combine([],...args);
        assert.deepEqual(models.map(m=>m.name).sort(),expected,field);
        const rows=localCatalog({models,selected:models[0],one:true,ready:true,recent:[]},false,undefined,{agent:true});
        assert.deepEqual(rows.map(row=>row.id).sort(),[alias,...expected].sort(),field);
    }
    assert(ollamaCompletion({},false));
    assert(!ollamaCompletion({capabilities:['embedding']},false));
});

test('恢复旧目录时立即移除辅助权重和纯语音记录，保留多模态对话及手动端口',t=>{
    const {Backend}=require('../Windows/backend.cjs');
    const {entry,API}=require('../Windows/model-metadata.cjs');
    const {apiID}=require('../Windows/service-catalog.cjs');
    const home=fixture(t);
    function cached(name,port,capabilities=[]) {
        const m={...entry(API,name),servicePort:port,capabilities};
        m.id=apiID(m);
        return m;
    }
    const bad=cached('mmproj-BF16.gguf',14911,['文本']);
    const main=cached('Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf',14912);
    const hybrid=cached('Qwen3-TTS-Chat',14912,['文本','音频']);
    const tagged=cached('mmproj-F16.gguf:latest',14911,['文本']);
    const disk=entry('Ollama','Qwen4-DFlash2-draft-Q8_0.gguf:Q8_0',home,512);
    const custom=cached('mmproj-F16.gguf@my-chat',14912,['文本']);
    const catalog=[bad,tagged,disk,cached('Qwen3-TTS-12Hz-1.7B-Base',14911),main,hybrid,custom];
    fs.writeFileSync(path.join(home,'local-models.json'),JSON.stringify({catalog,catalogVersion:12,lastId:bad.id}));
    const app=new Backend({home,env:{},dataDir:home,resourcesDir:home});
    t.after(()=>app.invoke('quit'));
    assert.deepEqual(app.s.models.map(m=>m.name),[main.name,hybrid.name,custom.name]);
    assert.deepEqual([...app.apiPorts],[14911,14912]);
    assert.equal(app.s.catalogReady,false);
});

test('别名和基础模型仅在同一端口解析，模型继承可用的同名记录',()=>{
    const {combine}=require('../Windows/service-catalog.cjs');
    const models=combine([],null,null,{models:[
        {id:'vec',task:'embedding',servicePort:14212},{id:'same',root:'vec',servicePort:14212},
        {id:'via',alias_of:'vec',servicePort:14213},{id:'same',root:'vec',servicePort:14213},
        {id:'vec',task:'embedding',servicePort:14214},{id:'vec',type:'llm',servicePort:14214},
        {id:'adapter',root:'vec',servicePort:14214}]});
    assert.deepEqual(models.map(m=>m.name).sort(),['adapter','same','vec','via']);
    assert.equal(models.find(m=>m.name==='same').servicePort,14213);
});

test('相同名称的无效、嵌入或远程记录不遮挡后续本机对话模型',async t=>{
    const {combine,listServices}=require('../Windows/service-catalog.cjs');
    const {once}=require('node:events');
    const lists={
        '/api/tags':{models:[
            {name:'same',size:10,remote_host:'remote'},
            {model:'same',size:20,capabilities:['completion']}]},
        '/api/v1/models':{models:[
            {key:'same',type:'embedding'},{key:'same',type:'llm',size_bytes:30}]},
        '/v1/models':{error:false,data:[
            {id:{toString:null}},{id:'other',state:{value:' FAILED '}},{id:'same',type:'engine'},{id:'same',state:{value:'loaded'}}]}
    };
    const service=require('node:http').createServer((req,res)=>res.end(JSON.stringify(lists[req.url])));
    service.listen(0,'127.0.0.1');
    await once(service,'listening');
    t.after(()=>service.close());
    const port=service.address().port;
    const probe=kind=>listServices(kind,[port],undefined,port,()=>undefined,()=>undefined);
    const [ollama,studio,api]=await Promise.all(['ollama','studio','compatible'].map(probe));
    assert.deepEqual(combine([],ollama).map(m=>m.size),[20]);
    assert.deepEqual(combine([],null,studio).map(m=>m.size),[30]);
    assert.deepEqual(combine([],null,null,api).map(m=>m.name),['same']);
    assert.equal(api.models.find(m=>m.id==='same').state.value,'loaded');
    lists['/v1/models'].data=[{id:'vllm'},{id:'vllm',is_loaded:true,display_name:'Qwen4'},{id:'llama-server'}];
    const engines=await probe('compatible');
    assert.equal(engines.models.length,2);
    assert.equal(engines.ambiguous.size,1);
    assert.deepEqual(combine([],null,null,engines).map(m=>m.modelName),['Qwen4']);
    lists['/v1/models'].data=[null,{id:'same'}];
    const incomplete=await probe('compatible');
    assert.equal(incomplete.models.length,2); // No proof of exclusive ownership.
    assert.deepEqual(combine([],null,null,incomplete).map(m=>m.name),['same']);
    for (const error of [true,0,'failed',{message:'invalid'}]) {
        lists['/v1/models'].error=error;
        assert.equal((await probe('compatible')).models.length,0);
    }
});

test('PolyStrata 改名目录只核对服务入口、解释器或紧随的模型配置',async()=>{
    const ports=require('../Windows/ports.cjs');
    await ports.listeners('C:\\Windows',async (_,args)=>{
        const script=args.at(-1);
        const rules=[...script.matchAll(/\$cmd -match '([^']+\(\?<control>[^']+)'/g)].map(m=>new RegExp(m[1],'i'));
        const candidate=line=>rules.map(r=>r.exec(line)?.groups.control).find(Boolean)?.replace(/^"/,'');
        assert.equal(candidate('python "D:\\AI Tools\\改名\\terminal\\serve\\server.py" --engine strata'),'D:\\AI Tools\\改名\\terminal');
        assert.equal(candidate('"C:/My AI/terminal/.venv/Scripts/python.exe" -m serve.server --engine=strata'),'C:/My AI/terminal');
        assert.equal(candidate('python -m serve.server --engine strata --config D:/tools/terminal/strata-qwen.json'),'D:/tools/terminal');
        assert.equal(candidate('python -m serve.server --engine strata --prompt D:/tools/terminal/strata-qwen.json'),undefined);
        assert.equal(candidate('python -m serve.server --engine strata --config local.json --config D:/tools/terminal/strata-qwen.json'),undefined);
        assert.equal(candidate('python "\\\\remote\\tools\\terminal\\serve\\server.py" --engine strata'),undefined);
        assert.equal(candidate('python -c "D:/tools/terminal/serve/server.py --engine strata"'),undefined);
        assert.match(script,/\$env:POLYSTRATA_HOME/);
        assert.match(script,/File\]::Exists\(.*polystrata\.py/);
        return '';
    });
});

test('PowerShell 不可用时只读取本地挂载的盘符，不轮询盘符或展开挂载目录',async()=>{
    const calls=[];
    const drives=await indexed('C:\\Windows',async(file,args)=>{
        calls.push(path.win32.basename(file));
        if (calls.length===1) return '';
        assert.deepEqual(args,[]);
        return '    C:\\\r\n   D:\\\r\n   C:\\mounted\\\r\n   \\\\server\\share\r\nA:\\other\r\n';
    });
    assert.deepEqual(calls,['powershell.exe','mountvol.exe']);
    assert.deepEqual(drives,['C:\\','D:\\']);
    assert.deepEqual(await indexed('C:\\Windows',async()=>'\uFEFFC:\\\r\nC:\\下载\\x.gguf\r\n'),['C:\\','C:\\下载\\x.gguf']);
    assert.deepEqual(await indexed('\\\\server\\share',()=>assert.fail()),[]);
});

test('无索引时识别 Ollama 清单和常见自定义模型库，保留有限搜索范围',async t=>{
    const home=fixture(t);
    const dirs=['manifests','manifests-v2','OllamaModels','LM Studio Data','Downloads/.ollama/models','Documents/旧库/manifests'];
    for (const dir of [...dirs,'Downloads/普通目录','Desktop/OneDrive/models','Documents/其他/深层/Models'])
        fs.mkdirSync(path.join(home,dir),{recursive:true});
    const {roots}=await locations(home,{},()=>true,()=>[]);
    for (const dir of dirs) assert(roots.includes(path.join(home,dir)),dir);
    for (const dir of ['','Downloads/.ollama','Downloads/普通目录','Desktop/OneDrive/models','Documents/其他/深层/Models'])
        assert(!roots.includes(path.join(home,dir)),dir);
});

test('无需 Windows 索引即可找到 Strata 默认库和自定义数据目录',async t=>{
    const home=fixture(t);
    const root=path.join(home,'AppData/Local/Strata');
    fs.mkdirSync(root,{recursive:true});
    fs.writeFileSync(path.join(root,'app-settings.json'),'\uFEFF'+JSON.stringify({data_dir:'%USERPROFILE%/自定义数据'}));
    const {roots}=await locations(home,{},()=>true,()=>[]);
    assert(roots.includes(path.join(root,'Strata-data/models')));
    assert(roots.includes(path.join(home,'自定义数据/models')));
    assert(!roots.includes(root));
});

test('Windows 索引和常用目录匹配引擎特征以及待校验的图片权重',async t=>{
    const home=fixture(t);
    const at=name=>path.join(home,name);
    const hits=['a/model.safetensors','a/model.safetensors.index.json','b/OPENVINO_MODEL.XML','c/Qwen.BASALT','c/Local.seppia',
        'd/config.json','e/notes.xml','f/arbitrary.safetensors','g/model_index.json','OneDrive/cloud.basalt'];
    await indexed('C:\\Windows',async(_file,args)=>{
        const query=args.at(-1);
        for (const marker of ['.basalt','.seppia','openvino_model.xml','model_index.json','.safetensors','model.safetensors','model.safetensors.index.json'])
            assert(query.includes("'"+marker+"'"),marker);
        assert(!query.includes("'config.json'"));
        return 'C:\\\r\n';
    });
    fs.mkdirSync(at('Downloads/本地权重'),{recursive:true});
    fs.writeFileSync(at('Downloads/本地权重/model.safetensors'),'');
    const {roots,files}=await locations(home,{},()=>true,()=>hits.map(at));
    assert.deepEqual(files.sort(),['a/model.safetensors','a/config.json','b/OPENVINO_MODEL.XML','c/Qwen.BASALT','c/Local.seppia',
        'f/arbitrary.safetensors','g/model_index.json','Downloads/本地权重/model.safetensors','Downloads/本地权重/config.json'].map(at).sort());
    for (const dir of ['a','b','c','Downloads/本地权重']) assert(!roots.includes(at(dir)));
});

test('已安装引擎的模型库、配置文件和单个模型路径，独立于 Windows 索引且不展开父目录',async t=>{
    const home=fixture(t);
    const at=name=>path.join(home,name);
    const env={SEPPIA_MODELS:'%USERPROFILE%/本机库',SEPPIA_MODEL_PATH:'%USERPROFILE%/私有/指定模型',
        SEPPIA_MODELS_PRESET:at('saved/models.ini'),OVMS_MODEL_REPOSITORY_PATH:at('IR')};
    const engines={Basalt:{cwd:at('program/b')},Seppia:{cwd:at('program/s')},OpenVINO:{cwd:at('program/o')}};
    for (const folder of ['program/b','saved','IR']) fs.mkdirSync(at(folder),{recursive:true});
    fs.writeFileSync(at('program/b/basalt_config.json'),'\uFEFF{ // model pack\n"models":'+JSON.stringify([
        {model:'../../outside/甲.basalt'},{model:'https://host/x.basalt'},{model:'\\\\server\\models\\n.basalt'},
        {model:at('OneDrive/cloud.basalt')},{model:'tool.exe'},{model:null},null])+'}');
    fs.writeFileSync(env.SEPPIA_MODELS_PRESET,'\uFEFF[one]\r\nmodel = '+at('私有/乙.gguf')+'\r\nple = '+at('私有/ple.gguf')+
        '\r\n[two]\r\nmodel = '+at('私有/丙')+'\r\n[three]\r\nmodel = \\\\server\\data\\bad.gguf\r\n');
    fs.writeFileSync(at('IR/config.json'),JSON.stringify({
        mediapipe_config_list:[{name:'vision',base_path:'../outside/视觉模型'},{base_path:'s3://remote/forbidden'}],
        model_config_list:[{config:{base_path:at('outside/语言模型')}}]
    }));
    const {roots,files}=await locations(home,env,()=>true,()=>[],engines);
    for (const dir of ['本机库','IR','program/b/models','program/s/models','program/o/models']) assert(roots.includes(at(dir)),dir);
    for (const dir of ['program/b','program/s','program/o','outside','私有']) assert(!roots.includes(at(dir)),dir);
    assert.deepEqual(files.sort(),['outside/甲.basalt','私有/乙.gguf','私有/指定模型/config.json','私有/丙/config.json',
        'outside/视觉模型/openvino_model.xml','outside/语言模型/openvino_model.xml'].map(at).sort());
});

test('Seppia 默认目录与 off 设置，损坏、过大或已取消的引擎配置不扩大扫描',async t=>{
    const home=fixture(t);
    const at=name=>path.join(home,name);
    const cwd=at('installed');
    fs.mkdirSync(cwd);
    fs.writeFileSync(at('installed/basalt_config.json'),'not json');
    const preset=at('installed/huge.ini');
    fs.writeFileSync(preset,'[model]\nmodel = '+at('outside/model.gguf')+'\n;'+ 'x'.repeat(1024*1024));
    const defaults=await locations(home,{},()=>true,()=>[]);
    for (const dir of ['.seppia/models','.cache/seppia/models']) assert(defaults.roots.includes(at(dir)),dir);
    const env={SEPPIA_MODELS:'off',SEPPIA_MODELS_PRESET:preset,OVMS_MODEL_REPOSITORY_PATH:path.parse(home).root};
    const {roots,files}=await locations(home,env,()=>true,()=>[],{Basalt:{cwd}});
    assert(!roots.some(r=>r.includes('seppia') || r===path.parse(home).root));
    assert.deepEqual(files,[]);
    const cancelled=await locations(home,env,()=>false,()=>assert.fail('已取消的扫描不能调用 Windows Search'));
    assert.deepEqual(cancelled,{roots:[],files:[]});
});

test('盘根目录内的仓库只返回清单目录，不把整盘和权重目录加入递归搜索',async t=>{
    const home=fixture(t),drive=path.parse(home).root;
    const io=require('node:fs/promises');
    const opened=[];
    t.mock.method(io,'opendir',async dir=>{
        opened.push(dir);
        if (dir!==drive) return [];
        return ['manifests','manifests-v2','blobs'].map(name=>({
            name,isSymbolicLink:()=>false,isDirectory:()=>true,isFile:()=>false
        }));
    });
    const {roots}=await locations(home,{OLLAMA_MODELS:drive},()=>true,()=>[drive]);
    assert(!roots.includes(drive));
    assert(!opened.includes(path.join(drive,'blobs')));
    for (const dir of ['manifests','manifests-v2']) assert(roots.includes(path.join(drive,dir)));
});

test('Windows 用户目录占位符、引号及带 BOM 的设置仍可发现模型，不接入云盘或网络路径',async t=>{
    const home=fixture(t);
    const info=path.join(home,'.lmstudio');
    fs.mkdirSync(info);
    fs.writeFileSync(path.join(info,'settings.json'),'\uFEFF'+JSON.stringify({downloadsFolder:'%userprofile%/离线库'}));
    const {roots,files}=await locations(home,{
        OLLAMA_MODELS:'  "%USERPROFILE%/自定义 仓库" ',LLAMA_ARG_MODEL:'"~/单文件/甲.gguf"',GLIMMER_IMAGE_MODELS:'~/绘图/图库',
        MODELSCOPE_CACHE:'%USERPROFILE%/OneDrive/库',HF_HOME:'\\\\server\\share'
    },()=>true,()=>[]);
    assert(roots.includes(path.join(home,'离线库')));
    assert(roots.includes(path.join(home,'自定义 仓库')));
    assert(roots.includes(path.join(home,'绘图/图库')));
    assert.deepEqual(files,[path.join(home,'单文件/甲.gguf')]);
    assert(!roots.some(dir=>dir.includes('OneDrive') || dir.includes('server')));
});

test('精简环境也读取 LM Studio、Ollama 与 Jan 模型库，跳过重复的磁盘根目录',async t=>{
    const home=fixture(t),at=name=>path.join(home,name);
    const local=at('AppData/Local'),roaming=at('AppData/Roaming');
    fs.mkdirSync(path.join(local,'Ollama'),{recursive:true});
    fs.mkdirSync(path.join(roaming,'LM Studio'),{recursive:true});
    fs.writeFileSync(path.join(local,'Ollama/config.json'),JSON.stringify({settings:{Models:'%LOCALAPPDATA%/定制库'}}));
    fs.writeFileSync(path.join(roaming,'LM Studio/settings.json'),JSON.stringify({downloadsFolder:'%APPDATA%/大模型'}));
    const drive=path.parse(home).root,io=require('node:fs/promises'),opened=[];
    t.mock.method(io,'opendir',async dir=>{opened.push(dir);return [];});
    const {roots}=await locations(home,{},()=>true,()=>[drive,drive]);
    for (const dir of [path.join(local,'定制库'),path.join(roaming,'大模型'),at('.jan/models')]) assert(roots.includes(dir),dir);
    assert.equal(opened.filter(d=>d===drive).length,1);
});

test('同次扫描复用解释器探测，模型目录排除不影响其他模型，下次扫描重新检查',
    {skip:process.platform==='win32'?'该隔离脚本使用 Unix 解释器入口':false},async t=>{
    const home=fixture(t),images=require('../Windows/images.cjs'),cache=new Map();
    const env={PIPX_HOME:path.join(home,'自定义工具')},bad=path.join(env.PIPX_HOME,'venvs/diffusers');
    const other=path.join(home,'other'),exe=path.join(bad,'Scripts/python.exe');
    fs.mkdirSync(other);
    fs.mkdirSync(path.dirname(exe),{recursive:true});
    fs.writeFileSync(exe,'#!/bin/sh\necho hit >> "$0.log"\n',{mode:0o700});
    const find=(folder,scan=cache)=>images.runtime(home,env,'Diffusers',undefined,{path:folder,scan});
    assert.equal(await find(bad),undefined);
    for(let i=0;i<12;i++) assert.equal((await find(other))?.exe,exe);
    assert.equal(await find(bad),undefined);
    assert.equal(fs.readFileSync(exe+'.log','utf8'),'hit\n');
    assert.equal((await find(other,new Map()))?.exe,exe);
    assert.equal(fs.readFileSync(exe+'.log','utf8'),'hit\nhit\n');
});
