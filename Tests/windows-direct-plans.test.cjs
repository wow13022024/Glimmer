'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {discover,inspect,prepare}=require('../Windows/engines.cjs');
const {API,readMetadata}=require('../Windows/model-metadata.cjs');
const {modelInfo}=require('../Windows/model-routing.cjs');

async function fixture(t) {
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 引擎 ')));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const write=(leaf,bytes)=>{
        const file=path.join(home,leaf);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,bytes);
        return file;
    };
    const env={ProgramFiles:path.join(home,'Programs')};
    for (const name of ['Basalt/bin/basalt.exe','Seppia/seppia.exe','ovms/ovms.exe']) write('Programs/'+name,'MZ');
    write('Programs/Basalt/serve/server.py','# server');
    const engines=await discover(home,env);
    const launch=async plan=>{
        const track={port:32011,ctx:32768,signal:new AbortController().signal};
        const env={Seppia_LISTEN:'0.0.0.0:3000',SEPPIA_API_KEY:'a',BASALT_ADA_HOME:home,BASALT_CONFIG:'custom.json',
            PYTHONPATH:home,HF_TOKEN:'secret',Path:[path.join(home,'Models'),path.join(home,'Programs')].join(path.delimiter)};
        t.after(()=>{if (track.sessionDir) fs.rmSync(track.sessionDir,{recursive:true,force:true});});
        const args=await prepare(track,plan,env);
        assert(!env.Seppia_LISTEN && !env.SEPPIA_API_KEY && !env.BASALT_ADA_HOME && !env.BASALT_CONFIG && !env.PYTHONPATH && !env.HF_TOKEN);
        assert.equal(env.HF_HUB_OFFLINE,'1');
        const arg=flag=>args.includes(flag)?args[args.indexOf(flag)+1]:null;
        if (plan.backend==='mistral.rs') {
            assert.equal(arg('--host'),'127.0.0.1');
            assert.equal(arg('-p'),'32011');
            assert.equal(arg('--token-source'),'none');
            assert(!track.sessionDir && !track.upstreamKey);
        } else if (plan.backend!=='OpenVINO') {
            assert.equal(arg('--host'),'127.0.0.1');
            assert.equal(arg('--port'),'32011');
            assert.equal(fs.readFileSync(arg('--api-key-file'),'utf8').trim(),track.upstreamKey);
            assert(!args.join(' ').includes(track.upstreamKey));
        }
        return {args,arg,track,env};
    };
    return {home,env,engines,write,launch,read:file=>inspect(file,engines)};
}

test('从安装目录、专用变量及 PATH 寻找程序，排除模型目录和缺失服务模块的 Basalt',async t=>{
    const {home,env,engines,write}=await fixture(t);
    assert.equal(engines.Basalt.cwd,path.join(env.ProgramFiles,'Basalt'));
    assert.equal(engines.OpenVINO.exe,path.join(env.ProgramFiles,'ovms','ovms.exe'));
    const rogue=write('Models/Seppia/seppia.exe','MZ');
    fs.rmSync(path.join(engines.Basalt.cwd,'serve','server.py'));
    assert(!(await discover(home,env)).Basalt);
    const found=await discover(home,{Path:'"'+engines.Seppia.cwd+'"',OVMS_EXE:engines.OpenVINO.exe});
    assert.deepEqual(found.Seppia,engines.Seppia);
    assert.deepEqual(found.OpenVINO,engines.OpenVINO);
    assert(!(await discover(home,{SEPPIA_EXE:rogue})).Seppia);
    assert(!(await discover(home,{Path:path.dirname(rogue)})).Seppia);
    assert(!(await discover(home,{SEPPIA_EXE:engines.OpenVINO.exe})).Seppia);
});

test('mistral.rs 仅使用已安装的新版命令，优先显式指定位置和 Cargo',async t=>{
    const {home,write}=await fixture(t);
    const found=async env=>(await discover(home,env))['mistral.rs']?.exe;
    const legacy=write('bin/mistralrs-server.exe','MZ');
    const unsafe=write('Models/tools/mistralrs.exe','MZ');
    assert(!await found({GLIMMER_MISTRALRS:unsafe,Path:path.dirname(legacy)}));
    assert(!await found({GLIMMER_MISTRALRS:write('Downloads/mistralrs.exe','MZ')}));
    write('archive/config.json','{}');
    assert(!await found({GLIMMER_MISTRALRS:write('archive/bin/mistralrs.exe','MZ')}));
    const regular=write('bin/mistralrs.exe','MZ');
    const env={Path:path.dirname(regular)};
    assert.equal(await found(env),regular);
    const cargo=write('.cargo/bin/mistralrs.exe','MZ');
    assert.equal(await found(env),cargo);
    const configured=write('custom/bin/mistralrs.exe','MZ');
    assert.equal(await found({CARGO_HOME:path.join(home,'custom')}),configured);
    assert.equal(await found({...env,GLIMMER_MISTRALRS:configured}),configured);
});

function pack(write,seppia=false) {
    const page=2*1024*1024,hash=createHash('sha256');
    const first=Buffer.alloc(2*page+1),second=Buffer.alloc(page+24);
    const data=Buffer.from(JSON.stringify({name:'Qwen4-35B-A3B',gguf_kv:{'general.architecture':'qwen4','qwen4.context_length':16384}}));
    for (const [i,buf] of [first,second].entries()) {
        buf.write(seppia?'SEPPIAMF':'BASALTMF');
        buf.writeUInt32LE(3,8);
        buf.writeUInt32LE(i?1:3,12);
        buf.writeBigUInt64LE(BigInt(buf.length),16);
        buf[24]=i;buf[25]=1;
    }
    for (const [i,name] of ['meta','tokenizer/vocab.json','gguf'].entries()) {
        const pos=64+i*128;
        first.write(name,pos);
        first.writeBigUInt64LE(BigInt(i===1?2*page:page),pos+64);
        first.writeBigUInt64LE(BigInt([data.length,1,24][i]),pos+72);
        first[pos+112]=Number(i===2);
        hash.update(name+'\0').update(Buffer.from([first[pos+112]])).update(first.subarray(pos+64,pos+112));
    }
    const id=hash.digest();
    id.copy(first,32);id.copy(second,32);
    first.copy(second,64,320,448);
    first.writeBigUInt64LE(BigInt(second.length),448);
    id.copy(first,456);
    data.copy(first,page);second.write('GGUF',page);
    const base='Models/Qwen4-35B-A3B-NVFP4-',ext=seppia?'.seppia':'.basalt';
    return [write(base+'01'+ext,first),write(base+'02'+ext,second)];
}

test('检查 v3 分片的顺序、归属、长度及上下文，忽略不完整的包',async t=>{
    const {write,launch,read}=await fixture(t);
    for (const seppia of [false,true]) {
        const [first,second]=pack(write,seppia);
        const plan=await read(first);
        assert.equal(plan.backend,seppia?'Seppia':'Basalt');
        assert.equal(plan.quant,'NVFP4');
        assert.equal(plan.size,fs.statSync(first).size+fs.statSync(second).size);
        const {arg}=await launch(plan);
        assert.equal(arg(seppia?'--model-id':'--alias'),'Qwen4-35B-A3B');
        assert.equal(arg(seppia?'--ctx':'--max-context'),'16384');
        assert(!await read(second));
        const raw=fs.readFileSync(second);
        raw[32]^=1;
        fs.writeFileSync(second,raw);
        assert(!await read(first));
        fs.rmSync(second);
        assert(!await read(first));
    }
    assert(!await read(write('Models/bad.basalt','BASALTMF')));
});

test('Basalt-Ada 和 Basalt 可分别加载同一分片包，重验时不切换引擎或使用已有配置',async t=>{
    const {home,env,write,launch}=await fixture(t);
    const dir='Programs/basalt-v0.11.0-ada.3-windows-x64/';
    const exe=write(dir+'bin/basalt.exe','MZ');
    write(dir+'serve/server.py','# server');
    write(dir+'basalt_config.json','{"server":{"host":"0.0.0.0","port":80}}');
    const engines=await discover(home,env);
    assert.equal(engines['Basalt-Ada'].exe,exe);
    assert.notEqual(engines.Basalt.exe,exe);
    const [file,other]=pack(write);
    const read=installed=>inspect(file,installed,null,()=>true,'Basalt-Ada');
    const plan=await read(engines);
    assert.equal(plan.backend,'Basalt-Ada');
    assert.equal(plan.exe,exe);
    assert.equal(plan.quant,'NVFP4');
    assert.equal((await inspect(file,engines)).backend,'Basalt');
    assert(!await read({Basalt:engines.Basalt}));
    const {arg,args,env:child}=await launch(plan);
    assert.equal(child.Path,env.ProgramFiles);
    assert.equal(args[0],'serve');
    assert.equal(arg('--model'),file);
    assert.equal(arg('--alias'),'Qwen4-35B-A3B');
    assert.equal(arg('--max-context'),'16384');
    assert(!args.includes('--config'));
    fs.rmSync(other);
    assert(!await read(engines));
});

test('只在可信安装目录识别 Basalt-Ada，兼容指定路径和重命名的官方包',async t=>{
    const {home,write}=await fixture(t);
    const exe=write('Custom/bin/basalt.exe','MZ');
    const Path=path.dirname(exe),root=path.dirname(Path);
    assert(!(await discover(home,{BASALT_ADA_EXE:exe}))['Basalt-Ada']);
    write('Custom/serve/server.py','# server');
    for (const env of [{BASALT_ADA_EXE:exe,Path},{BASALT_ADA_HOME:root,BASALT_EXE:exe}]) {
        const found=await discover(home,env);
        assert(!found.Basalt);
        assert.equal(found['Basalt-Ada'].exe,exe);
    }
    write('Custom/README.md','**Basalt-Ada** is the NVIDIA Ada Lovelace fork of Basalt.');
    const renamed=await discover(home,{Path});
    assert(!renamed.Basalt);
    assert.equal(renamed['Basalt-Ada'].exe,exe);
    const rogue=write('Models/Basalt-Ada/bin/basalt.exe','MZ');
    write('Models/Basalt-Ada/serve/server.py','# server');
    const found=await discover(home,{BASALT_ADA_EXE:rogue,Path:path.dirname(rogue)});
    assert(!found.Basalt && !found['Basalt-Ada']);
});

test('仅把受支持的已验证 GGUF 交给 Seppia',async t=>{
    const {write,engines,launch}=await fixture(t);
    const read=async(name,active)=>{
        const file=write('Models/'+name+'.gguf','GGUF');
        return inspect(file,engines,{name,path:file,size:4,capabilities:['文本']},active);
    };
    for (const name of ['Qwen4-35B-A3B-UD-IQ4_XS','Qwen3.6-35B-A3B-Q4_K_M','NemoChonk-Nano-95B-A7B',
        'Muse-Glimmer-1.5-30B','Inkling-2-Mini']) assert.equal((await read(name)).name,name);
    assert(!await read('Qwen3-8B'));
    assert(!await read('Qwen4-35B-A3B-DFlash2'));
    assert(!await read('Qwen4-35B-A3B',()=>false));
    assert(!await inspect(write('Models/Qwen4-35B-A3B.gguf','GGUF'),engines));
    const plan=await read('Qwen4-35B-A3B-00001-of-00002');
    const {arg,args}=await launch(plan);
    assert.equal(args[1],plan.file);
    assert.equal(arg('--model-id'),'Qwen4-35B-A3B');
    assert.equal(arg('--cors-origin'),'off');
});

function tensor(name,dtype='F32') {
    const meta=Buffer.from(JSON.stringify({[name]:{data_offsets:[0,4],dtype,shape:[dtype==='F32'?1:dtype==='U8'?4:2]}}));
    const raw=Buffer.alloc(12+meta.length);raw.writeBigUInt64LE(BigInt(meta.length));meta.copy(raw,8);
    return raw;
}

test('解析 Hugging Face 快照中的 Safetensors，拒绝越界索引、缺片和截断文件',async t=>{
    const {read,write,launch}=await fixture(t);
    const dir='hub/models--Qwen--Qwen3.6-35B-A3B/snapshots/abcd/';
    const file=write(dir+'config.json',JSON.stringify({model_type:'qwen3_5_moe',text_config:{max_position_embeddings:40960}}));
    write(dir+'tokenizer.json','{}');
    const index=second=>write(dir+'model.safetensors.index.json',JSON.stringify({weight_map:{a:'model-01.safetensors',b:second}}));
    write(dir+'model-01.safetensors',tensor('a'));
    index('model-02.safetensors');
    assert(!await read(file));
    const second=write(dir+'model-02.safetensors',tensor('b'));
    const plan=await read(file);
    assert.equal(plan.name,'Qwen3.6-35B-A3B');
    const hint=write('model/config.json','{"model_type":"qwen4","_name_or_path":"team/qwen4-35b-a3b"}');
    write('model/tokenizer.json','{}');
    write('model/model.safetensors',tensor('a'));
    const generic=await read(hint);
    assert.equal(generic.modelName,'qwen4-35b-a3b');
    assert.equal((await launch(generic)).arg('--model-id'),'model');
    write('model/config.json','{"model_type":"qwen4","_name_or_path":"team/qwen4-35b-a3b","task":"rerank"}');
    assert(!await read(hint));
    write('model/config.json','{"model_type":"qwen4","name_or_path":"/tmp/private/qwen4-35b-a3b"}');
    assert.equal((await read(hint)).modelName,undefined);
    assert.equal(plan.maxContext,40960);
    assert.equal((await launch(plan)).args[1],path.dirname(file));
    write(dir+'config.json','{"model_type":"qwen3_5_moe","max_position_embeddings":65536,"text_config":{"max_seq_len":16384}}');
    assert.equal((await launch(await read(file))).arg('--ctx'),'16384');
    write(dir+'config.json','{"model_type":"bert"}');
    assert(!await read(file));
    write(dir+'config.json','{"model_type":"qwen3_5_moe"}');
    fs.truncateSync(second,fs.statSync(second).size-1);
    assert(!await read(file));
    write(dir+'../other.safetensors',tensor('b'));
    index('../other.safetensors');
    assert(!await read(file));
});

test('独立工具模板保留内嵌主模板的思考档位，独立主模板优先',async t=>{
    const {read,write}=await fixture(t);
    const dir='Models/Qwen4-35B-A3B/';
    const file=write(dir+'config.json','{"model_type":"qwen4"}');
    write(dir+'tokenizer.json','{}');
    write(dir+'model.safetensors',tensor('a'));
    write(dir+'chat_templates/tool_use.jinja','{{ tools }} {{ tool_calls }}');
    const main="{% if reasoning_effort in ['low','high'] %}{{ messages }}{% endif %}";
    for (const chat_template of [main,[{name:'default',template:main},{name:'tool_use',template:'{{ enable_thinking }}'}]]) {
        write(dir+'tokenizer_config.json',JSON.stringify({chat_template}));
        const plan=await read(file);
        assert.deepEqual(plan.capabilities,['文本','工具','思考']);
        assert.deepEqual(plan.reasoningLevels,['low','high']);
    }
    write(dir+'tokenizer_config.json',JSON.stringify({chat_template:{default:'{{ messages }}',tool_use:'{{ enable_thinking }}'}}));
    assert.deepEqual((await read(file)).capabilities,['文本','工具']);
    write(dir+'tokenizer_config.json',JSON.stringify({chat_template:main}));
    write(dir+'chat_template.jinja','{{ messages }}');
    assert.deepEqual((await read(file)).capabilities,['文本','工具']);
});

test('mistral.rs 核对架构、模板、视觉处理器、原始浮点权重和分片完整性',async t=>{
    const {home,env,write,launch}=await fixture(t);
    write('.cargo/bin/mistralrs.exe','MZ');
    const engines=await discover(home,env);
    const dir='hub/models--mistralai--Mixtral-8x7B-Instruct-v0.1/snapshots/fedcba/';
    const config=info=>write(dir+'config.json',JSON.stringify(info));
    const mixtral={architectures:['MixtralForCausalLM'],model_type:'mixtral',max_position_embeddings:32768};
    const file=config(mixtral), read=()=>inspect(file,engines);
    const tokenizer=write(dir+'tokenizer.json','{}');
    const first=write(dir+'model-00001-of-00002.safetensors',tensor('a','BF16'));
    write(dir+'model.safetensors.index.json',JSON.stringify({weight_map:{
        a:path.basename(first),b:'model-00002-of-00002.safetensors'}}));
    assert(!await read());
    const last=write(dir+'model-00002-of-00002.safetensors',tensor('b','F16'));
    write(dir+'tokenizer_config.json','{}');
    assert(!await read(),'缺少对话模板');
    write(dir+'tokenizer_config.json',JSON.stringify({chat_template:'{{ messages }} {{ enable_thinking }}'}));
    const template=write(dir+'chat_template.jinja','{{ messages }} {{ tools }} {{ tool_calls }}');
    const plan=await read();
    assert.equal(plan.backend,'mistral.rs');
    assert.equal(plan.name,'Mixtral-8x7B-Instruct-v0.1');
    assert.equal(plan.maxContext,32768);
    assert.deepEqual(plan.capabilities,['文本','工具']);
    const {arg}=await launch(plan);
    assert.equal(arg('-m'),path.dirname(file));
    assert.equal(arg('--max-model-len'),'32768');
    assert.equal(plan.size,fs.statSync(first).size+fs.statSync(last).size);
    assert(!await inspect(file,engines,null,()=>false));
    assert(!await inspect(file,engines,null,()=>true,'Seppia'));
    assert(!await inspect(file,{Seppia:engines.Seppia}));
    fs.rmSync(template);
    write(dir+'tokenizer_config.json',JSON.stringify({chat_template:'{{ messages }}'}));
    for (const patch of [{architectures:['MistralForSequenceClassification']},{architectures:['Qwen2ForCausalLM']},
        {auto_map:{AutoModel:'custom.model'}},{quantization_config:{quant_method:'awq'}},{quantization:{bits:4}}]) {
        config({...mixtral,...patch});
        assert(!await read());
    }
    const vision={architectures:['Mistral3ForConditionalGeneration'],model_type:'mistral3',
        text_config:{max_position_embeddings:131072},vision_config:{model_type:'pixtral'}};
    config(vision);
    assert(!await read(),'缺少视觉处理器');
    write(dir+'preprocessor_config.json','{}');
    assert(!await read(),'视觉处理器为空');
    write(dir+'preprocessor_config.json','{"image_processor_type":"PixtralImageProcessor"}');
    assert.deepEqual((await read()).capabilities,['文本'],'文本分片不应标为视觉模型');
    const tower='model.vision_tower.patch.weight';
    const index=key=>write(dir+'model.safetensors.index.json',JSON.stringify({weight_map:{
        a:path.basename(first),[key]:path.basename(last)}}));
    index(tower);
    fs.writeFileSync(last,tensor(tower,'F16'));
    assert.deepEqual((await read()).capabilities,['文本','视觉']);
    assert.equal((await read()).maxContext,131072);
    config({...vision,language_model_only:true});
    assert.deepEqual((await read()).capabilities,['文本']);
    config({...vision,text_config:{quantization_config:{bits:4}}});
    assert(!await read());
    config({...vision,vision_config:[]});
    assert(!await read());
    config(mixtral);
    index('b');
    fs.writeFileSync(last,tensor('b','U8'));
    assert(!await read(),'没有声明量化配置的整数权重');
    fs.writeFileSync(last,tensor('b'));
    assert(await read());
    fs.truncateSync(last,fs.statSync(last).size-1);
    assert(!await read());
    fs.rmSync(last);
    assert(!await read());
    fs.writeFileSync(last,tensor('b'));
    fs.rmSync(tokenizer);
    assert(!await read());
});

test('只将完整的 OpenVINO IR 交给本机 OVMS，以内存图启动，不执行目录中的部署配置',async t=>{
    const {read,write,launch}=await fixture(t);
    const dir='Models/Qwen3-8B-int4-ov/';
    const file=write(dir+'openvino_model.xml','<net name="model"/>');
    const graph=write(dir+'graph.pbtxt','ignored');
    for (const part of ['model','tokenizer','detokenizer']) {
        if (part!=='model') write(dir+'openvino_'+part+'.xml','<net name="tokenizer"/>');
        assert(!await read(file));
        write(dir+'openvino_'+part+'.bin','local');
    }
    const minimal=await read(file);
    assert.equal(minimal.backend,'OpenVINO');
    assert.equal(minimal.maxContext,undefined);
    const vectors=path.join(path.dirname(path.dirname(file)),'embeddinggemma-300m');
    fs.cpSync(path.dirname(file),vectors,{recursive:true});
    const other=path.join(vectors,'openvino_model.xml');
    assert(!await read(other));
    fs.writeFileSync(path.join(vectors,'config.json'),'{"model_type":"gemma3_text","capabilities":["embedding","completion"]}');
    assert.equal((await read(other)).name,'embeddinggemma-300m');
    for (const raw of ['','invalid','null','[]','{}','{"model_type":"qwen3","architectures":["Qwen3ForSequenceClassification"]}']) {
        write(dir+'config.json',raw);
        assert(!await read(file));
    }
    write(dir+'config.json',JSON.stringify({model_type:'qwen3',max_position_embeddings:65536,
        thinker_config:{vision_config:{},audio_config:{},video_config:{}}}));
    write(dir+'tokenizer_config.json','{"chat_template":"{{ messages }}"}');
    write(dir+'chat_template.jinja','{{ messages }} {{ enable_thinking }}');
    write(dir+'chat_templates/tool_use.jinja','{{ tools }} {{ tool_calls }}');
    const plan=await read(file);
    assert.deepEqual(plan.capabilities,['文本','工具','思考']);
    assert.deepEqual(plan.reasoningLevels,['none','on']);
    assert.equal(plan.maxContext,65536);
    const {arg,args}=await launch(plan);
    assert.equal(arg('--model_path'),path.dirname(file));
    assert.equal(arg('--task'),'text_generation');
    const restored=readMetadata({...plan,capabilities:[...plan.capabilities,'视觉','audio','VIDEO-INPUT']});
    assert.deepEqual(restored.capabilities,plan.capabilities);
    const reported={capabilities:['text','tools','thinking','vision','audio','video']};
    const live=readMetadata(restored,reported);
    assert.deepEqual(live.capabilities,plan.capabilities);
    assert.deepEqual(modelInfo('Glimmer One',[live],true).input_modalities,['text']);
    const external=readMetadata({backend:API,name:plan.name,apiEngine:'ovms'},reported);
    assert.deepEqual(modelInfo('Glimmer One',[external],true).input_modalities,['text','image','audio','video']);
    assert.equal(arg('--rest_port'),'32011');
    assert.equal(arg('--rest_bind_address'),'127.0.0.1');
    assert.equal(arg('--port'),'0');
    assert(!args.some(a=>['--pull','--source_model','--config_path',graph].includes(a)));
    assert.equal(fs.readFileSync(graph,'utf8'),'ignored');
    write(dir+'openvino_tokenizer.bin','version https://git-lfs.github.com/spec/v1');
    assert(!await read(file));
});

test('超大或伪造的元数据在读入权重前被拒绝',async t=>{
    const {write,read}=await fixture(t);
    const dir='Models/Qwen4-35B-A3B/';
    const config='{"model_type":"qwen4"}';
    const file=write(dir+'config.json',config);
    write(dir+'tokenizer.json','{}');
    const header=Buffer.alloc(8);
    header.writeBigUInt64LE(2n**62n);
    write(dir+'model.safetensors',Buffer.concat([header,Buffer.alloc(32)]));
    assert(!await read(file));
    const [first]=pack(write);
    const buf=fs.readFileSync(first);
    buf.writeBigUInt64LE(2n**62n,64+72);
    fs.writeFileSync(first,buf);
    assert(!await read(first));
    for (const part of ['model','tokenizer','detokenizer']) {
        write(dir+'openvino_'+part+'.xml','<net name="x"/>');
        write(dir+'openvino_'+part+'.bin','data');
    }
    const xml=path.join(path.dirname(file),'openvino_model.xml');
    assert(await read(xml));
    write(dir+'config.json',config.padEnd(1024*1024+1));
    assert(!await read(xml));
});
