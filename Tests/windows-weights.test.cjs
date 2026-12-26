'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Backend}=require('../Windows/backend.cjs');

function gguf(rows,bytes,alignment=32,contexts={}) {
    const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
    const u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b;};
    const str=s=>Buffer.concat([u64(s.length),Buffer.from(s)]);
    const header=Buffer.concat([Buffer.from('GGUF'),u32(3),u64(rows.length),u64(2+Object.keys(contexts).length),
        ...Object.entries(contexts).flatMap(([arch,n])=>[str(arch+'.context_length'),u32(4),u32(n)]),
        str('general.architecture'),u32(8),str('llama'),str('general.alignment'),u32(4),u32(alignment),
        ...rows.flatMap(([type,start,...dims],i)=>[str('w'+i),u32(dims.length),...dims.map(u64),u32(type),u64(start)])]);
    return Buffer.concat([header,Buffer.alloc(Math.ceil(header.length/alignment)*alignment-header.length+bytes)]);
}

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
    const {models}=await b.invoke('addFolder',folder);
    assert.equal(models.find(m=>m.name==='late').maxContext,98000);
    assert(!models.find(m=>m.name==='unrelated').maxContext);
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
