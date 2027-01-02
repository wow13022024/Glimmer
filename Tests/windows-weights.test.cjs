'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Backend}=require('../Windows/backend.cjs');

test('思考能力与可调档位分别识别，刷新显式禁用后删除旧档位',()=>{
    const {readMetadata,entry,API}=require('../Windows/model-metadata.cjs');
    for (const [name,info,levels,fallback,enabled] of require('./model-capabilities.json').reasoningLevels) {
        const item=readMetadata(entry(API,name),info);
        assert.deepEqual(item.reasoningLevels,levels ?? undefined,name);
        assert.equal(item.defaultReasoningLevel,fallback ?? undefined,name);
        assert.equal(item.capabilities.includes('思考'),enabled,name);
        readMetadata(item,{supports_reasoning:false});
        assert.deepEqual(item.reasoningLevels,[],name);
        assert.equal(item.defaultReasoningLevel,undefined,name);
        assert(!item.capabilities.includes('思考'),name);
    }
});

test('唯一匹配的 Strata 服务声明优先于本地模板，不修改缓存副本',()=>{
    const {entry,ST}=require('../Windows/model-metadata.cjs');
    const {combine}=require('../Windows/service-catalog.cjs');
    const profile=entry(ST,'Orbit-7B');
    profile.reasoningLevels=['low','high'];
    const server={id:profile.name,servicePort:16601,apiEngine:'strata',owned_by:'strata',
        reasoning:{efforts:['high','xhigh'],default:'xhigh'}};
    const result=combine([profile],null,null,{models:[server]});
    assert.equal(result.length,1);
    assert.deepEqual(result[0].reasoningLevels,['high','xhigh']);
    assert.equal(result[0].defaultReasoningLevel,'xhigh');
    assert.deepEqual(profile.reasoningLevels,['low','high']);
});

function gguf(rows,bytes,alignment=32,contexts={},tags=[],title) {
    const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
    const u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b;};
    const str=s=>Buffer.concat([u64(s.length),Buffer.from(s)]);
    const header=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(rows.length),u64(2+Object.keys(contexts).length+(tags.length ? 2:0)+(title ? 1:0)),
        ...title ? [str('general.name'),u32(8),str(title)]:[],
        ...tags.length ? [str('general.file_type'),u32(4),u32(15),str('general.tags'),u32(9),u32(8),u64(tags.length),...tags.map(str)]:[],
        ...Object.entries(contexts).flatMap(([arch,n])=>[str(arch+'.context_length'),u32(4),u32(n)]),
        str('general.architecture'),u32(8),str('llama'),str('general.alignment'),u32(4),u32(alignment),
        ...rows.flatMap(([type,start,...dims],i)=>[str('w'+i),u32(dims.length),...dims.map(u64),u32(type),u64(start)])]);
    return Buffer.concat([header,Buffer.alloc(Math.ceil(header.length/alignment)*alignment-header.length+bytes)]);
}

test('GGUF 大词表前后的模板识别一致，忽略词表内伪模板并复核张量范围',async t=>{
    const {inspectGGUF,inspectOllamaWeight}=require('../Windows/gguf.cjs');
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-tokenizer-')));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const file=path.join(home,'Orbit-7B.gguf');
    const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
    const u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b;};
    const str=s=>Buffer.concat([u64(s.length),Buffer.from(s)]);
    const template=Buffer.concat([str('tokenizer.chat_template'),u32(8),str('tools tool_calls enable_thinking')]);
    const vocab=Buffer.concat([str('tokenizer.ggml.tokens'),u32(9),u32(8),u64(100000),
        Buffer.alloc(99999*18,str('0123456789')),u64(template.length),template]);
    function write(fields) {
        const header=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(1),u64(fields.length+1),
            str('general.architecture'),u32(8),str('llama'),...fields,str('w'),u32(1),u64(1),u32(0),u64(0)]);
        fs.writeFileSync(file,Buffer.concat([header,Buffer.alloc(Math.ceil(header.length/32)*32-header.length+4)]));
    }
    for (const fields of [[template,vocab],[vocab,template]]) {
        write(fields);
        const {capabilities}=await inspectGGUF(file);
        assert.deepEqual(capabilities,['文本','工具','思考']);
        const alias={capabilities:[]};
        assert(await inspectOllamaWeight(file,fs.statSync(file),alias));
        assert.deepEqual(alias.capabilities,capabilities);
        assert.deepEqual(alias.reasoningLevels,['none','on']);
    }
    fs.truncateSync(file,fs.statSync(file).size-1);
    assert.equal(await inspectGGUF(file),undefined);
    write([vocab]);
    assert(!(await inspectGGUF(file)).capabilities.includes('工具'));
});

test('混合量化支持语言层两种嵌套顺序，排除视觉与草稿层',()=>{
    const {entry,readMetadata}=require('../Windows/model-metadata.cjs');
    for (const prefix of ['language_model.model','model.language_model']) {
        const meta={mode:'mxfp8',bits:8,[prefix+'.layers.0.mlp.down_proj']:{mode:'nvfp4',bits:4},
            'vision_model.model.layers.0.q_proj':{mode:'fp16'},'draft.language_model.layers.0.q_proj':{mode:'int8'}};
        assert.deepEqual(readMetadata(entry('LM Studio','Orbit-7B'),{quantization:meta}).layerPrecisions,['MXFP8','NVFP4']);
    }
});

test('GGUF 核对每卷数据范围，保留乱序、量化、自定义对齐及新编码',async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-weights-'));
    const b=new Backend({home,env:{},dataDir:path.join(home,'prefs'),resourcesDir:home});
    t.after(async()=>{await b.invoke('quit');fs.rmSync(home,{recursive:true,force:true});});
    fs.mkdirSync(path.join(home,'Engine'));
    fs.writeFileSync(path.join(home,'Engine','llama-server.exe'),'MZ',{mode:0o755});
    const folder=path.join(home,'models');
    fs.mkdirSync(folder);
    const put=(name,data)=>fs.writeFileSync(path.join(folder,name+'.gguf'),data);
    const mixed=gguf([[2,64,32],[0,0,4,4]],82,64);
    const plain=gguf([[0,0,128]],512);
    put('mixed',mixed);
    put('short',mixed.subarray(0,-1));
    put('plain',plain);
    put('truncated',plain.subarray(0,-1));
    put('custom',gguf([[77,0,128]],8));
    put('outside',gguf([[77,32,128]],8));
    put('overflow',gguf([[0,0,2n**62n,8]],4));
    put('split-00001-of-00002',plain);
    put('split-00002-of-00002',mixed);
    const scan=async()=>(await b.invoke('addFolder',folder)).models.map(m=>m.name).sort();
    assert.deepEqual(await scan(),['custom','mixed','plain','split-00001-of-00002']);
    const other=Buffer.from(mixed);
    other.write('qwen3',other.indexOf('llama'));
    put('split-00002-of-00002',other);
    assert.deepEqual(await scan(),['custom','mixed','plain'],'分卷架构不同');
    put('split-00002-of-00002',mixed.subarray(0,-1));
    assert.deepEqual(await scan(),['custom','mixed','plain']);
    put('late',gguf([[0,0,1]],4,32,{llama:98000,vision:2048}));
    put('unrelated',gguf([[0,0,1]],4,32,{vision:2048}));
    put('archive',gguf([[0,0,1]],4,32,{},[],'Qwen3 Embedding 4B'));
    put('chat',gguf([[0,0,1]],4,32,{},[],'Qwen3 4B Instruct'));
    const {models}=await b.invoke('addFolder',folder);
    assert(!models.some(m=>m.name==='archive'));
    assert.equal(models.find(m=>m.name==='chat').modelName,'Qwen3 4B Instruct');
    assert.equal(models.find(m=>m.name==='late').maxContext,98000);
    assert(!models.find(m=>m.name==='unrelated').maxContext);
});

test('同次扫描只读取一次 Ollama 共享权重头，保留各标签的身份、能力和大小验证',async t=>{
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-alias-')));
    const b=new Backend({home,env:{},dataDir:path.join(home,'prefs'),resourcesDir:home});
    b.listenWhileIdle=async()=>{};
    t.after(async()=>{await b.invoke('quit');fs.rmSync(home,{recursive:true,force:true});});
    const write=(leaf,data)=>{
        const file=path.join(home,leaf);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,data,{mode:0o755});
        return file;
    };
    write('Engine/ollama.exe','MZ');
    const weight=gguf([[0,0,1]],4,32,{llama:8192},['uncensored','user/Q8_0','trial NVFP4'],'Qwen3-Instruct'),digest='a'.repeat(64);
    const blob=write('repo/blobs/sha256-'+digest,weight);
    const tag='repo/manifests/registry.ollama.ai/library/test/';
    const alias={layers:[{mediaType:'application/vnd.ollama.image.model',size:weight.length,digest:'sha256:'+digest}]};
    write(tag+'latest',JSON.stringify(alias));
    const info=JSON.stringify({capabilities:['completion','vision']});
    write('repo/blobs/sha256-'+'b'.repeat(64),info);
    alias.config={digest:'sha256:'+'b'.repeat(64),size:info.length};
    write('repo/manifests/registry.ollama.ai/library/mmproj-F16.gguf/latest',JSON.stringify(alias));
    for (let i=0;i<8;i++) write(tag+'vision'+i,JSON.stringify(alias));
    alias.layers[0].size++;
    write(tag+'bad-size',JSON.stringify(alias));
    const open=fs.promises.open;
    let reads=0;
    t.mock.method(fs.promises,'open',(file,...args)=>{
        if (file===blob) reads++;
        return open(file,...args);
    });
    const scan=async()=>(await b.invoke('addFolder',path.join(home,'repo'))).models;
    const aliases=await scan();
    assert.equal(aliases.length,9);
    assert.equal(new Set(aliases.map(m=>m.id)).size,9);
    for (const m of aliases) {
        assert.equal(m.maxContext,8192);
        assert.deepEqual(m.badges,['Ollama','GGUF','Q4_K_M','ABLITERATED']);
        assert.equal(m.capabilities.includes('视觉'),m.name!=='test:latest');
    }
    assert.equal(reads,1);
    weight.write('Qwen3-Reranker',weight.indexOf('Qwen3-Instruct'));
    fs.writeFileSync(blob,weight);
    assert.equal((await scan()).length,0);
    fs.writeFileSync(blob,Buffer.alloc(weight.length));
    assert.equal((await scan()).length,0);
});

test('Safetensors 按偏移校验分卷，支持乱序，拒绝重叠、空洞和声明长度不符',async t=>{
    const {tensorHeader}=require('../Windows/engines.cjs');
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-tensor-'));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const file=path.join(home,'fixture.safetensors');
    const read=async (a,b,dtype='U8',shape=[b-a])=>{
        const raw=Buffer.from(JSON.stringify({b:{data_offsets:[4,8],dtype:'F32',shape:[1]},
            a:{data_offsets:[a,b],dtype,shape}}));
        const header=Buffer.alloc(8);
        header.writeBigUInt64LE(BigInt(raw.length));
        fs.writeFileSync(file,Buffer.concat([header,raw,Buffer.alloc(8)]));
        return tensorHeader(file);
    };
    assert.ok(await read(0,4));
    assert.ok(await read(0,4,'F32',[]));
    assert.equal(await read(0,5),undefined);
    assert.equal(await read(1,4),undefined);
    assert.equal(await read(0,4,'F32'),undefined);
    assert.equal(await read(0,4,'U8',[1,0]),undefined);
});
