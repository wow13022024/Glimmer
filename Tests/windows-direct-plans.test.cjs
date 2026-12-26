'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {discover,inspect,prepare}=require('../Windows/engines.cjs');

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
        const env={Seppia_LISTEN:'0.0.0.0:3000',SEPPIA_API_KEY:'a',PYTHONPATH:home,HF_TOKEN:'secret',Path:'system'};
        t.after(()=>{if (track.sessionDir) fs.rmSync(track.sessionDir,{recursive:true,force:true});});
        const args=await prepare(track,plan,env);
        assert(!env.Seppia_LISTEN && !env.SEPPIA_API_KEY && !env.PYTHONPATH && !env.HF_TOKEN);
        assert.equal(env.HF_HUB_OFFLINE,'1');
        const arg=flag=>args.includes(flag)?args[args.indexOf(flag)+1]:null;
        if (plan.backend!=='OpenVINO') {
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

test('解析 Hugging Face 快照中的 Safetensors，拒绝越界索引、缺片和截断文件',async t=>{
    const {read,write,launch}=await fixture(t);
    const dir='hub/models--Qwen--Qwen3.6-35B-A3B/snapshots/abcd/';
    const file=write(dir+'config.json',JSON.stringify({model_type:'qwen3_5_moe',text_config:{max_position_embeddings:40960}}));
    write(dir+'tokenizer.json','{}');
    const index=second=>write(dir+'model.safetensors.index.json',JSON.stringify({weight_map:{a:'model-01.safetensors',b:second}}));
    const tensor=name=>{
        const meta=Buffer.from(JSON.stringify({[name]:{data_offsets:[0,4],dtype:'F32',shape:[1]}}));
        const raw=Buffer.alloc(12+meta.length);raw.writeBigUInt64LE(BigInt(meta.length));meta.copy(raw,8);
        return raw;
    };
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
    for (const raw of ['','invalid','null','[]','{}','{"model_type":"qwen3","architectures":["Qwen3ForSequenceClassification"]}']) {
        write(dir+'config.json',raw);
        assert(!await read(file));
    }
    write(dir+'config.json','{"model_type":"qwen3","max_position_embeddings":65536}');
    const plan=await read(file);
    assert.equal(plan.maxContext,65536);
    const {arg,args}=await launch(plan);
    assert.equal(arg('--model_path'),path.dirname(file));
    assert.equal(arg('--task'),'text_generation');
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
