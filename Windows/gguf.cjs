'use strict';

const fsp=require('node:fs/promises');
const path=require('node:path');
const strata=require('./strata.cjs');
const {localPath}=require('./discovery.cjs');
const {GG,OL,readMetadata,detectTags,rules:{ggufTypes},entry,cleanName,isEngineName,key,validLimit}=require('./model-metadata.cjs');

// Only inspect a bounded GGUF header. Skip strings and arrays, including tokenizer data.
async function ggufHeader(file,limit=1024*1024,metadataOnly=false) {
    const fd=await fsp.open(file,'r');
    try {
        const stat=await fd.stat();
        if (!stat.isFile() || stat.size<24) return;
        const buf=Buffer.allocUnsafe(Math.min(limit,stat.size));
        const {bytesRead}=await fd.read(buf,0,buf.length,0);
        if (bytesRead<24 || buf.toString('utf8',0,4)!=='GGUF' || ![2,3].includes(buf.readUInt32LE(4))) return;
        const tensors=Number(buf.readBigUInt64LE(8)), fields=Number(buf.readBigUInt64LE(16));
        if ((!tensors && !metadataOnly) || !fields || 24+tensors*24+fields*13>stat.size) return;
        // Only a metadata-only first volume needs its split markers beyond the normal header budget.
        if (!tensors && stat.size>bytesRead) {
            if (stat.size>32*1024*1024) return;
            const all=Buffer.allocUnsafe(stat.size);
            buf.copy(all,0,0,bytesRead);
            const rest=await fd.read(all,bytesRead,stat.size-bytesRead,bytesRead);
            return bytesRead+rest.bytesRead===stat.size ? all:undefined;
        }
        return buf.subarray(0,bytesRead);
    } finally {await fd.close();}
}
const extraHeaderBytes=64*1024;
// ggml_type -> [elements, bytes] per block, including quantization scales and zero points.
const ggmlBlocks={
    0:[1,4],1:[1,2],2:[32,18],3:[32,20],6:[32,22],7:[32,24],8:[32,34],9:[32,36],
    10:[256,84],11:[256,110],12:[256,144],13:[256,176],14:[256,210],15:[256,292],
    24:[1,1],25:[1,2],26:[1,4],27:[1,8],28:[1,8],30:[1,2]
};
function readGGUF(buf,size,m,part=0,parts=1) {
    let offset=4, alignment=32,arch,splitNo,splitCount;
    const earlyContexts=new Map();
    const u32=()=>{const n=buf.readUInt32LE(offset);offset+=4;return n;};
    const u64=()=>{const n=Number(buf.readBigUInt64LE(offset));offset+=8;return n;};
    const str=()=>{const n=u64();if(n>buf.length-offset)throw new RangeError();offset+=n;return buf.toString('utf8',offset-n,offset);};
    const widths=[1,1,2,2,4,4,4,1,0,0,8,8,8];
    try {
        if (![2,3].includes(u32())) return false;
        const tensors=u64(),count=u64();
        for (let i=0;i<count;i++) {
            const key=str();
            let type=u32(), length=1;
            if (key==='split.no' || key==='split.count') {
                if (![0,1,2,3,4,5,10,11].includes(type)) return false;
                const value=widths[type]===8 ? Number(buf.readBigUInt64LE(offset)):buf.readUIntLE(offset,widths[type]);
                offset+=widths[type];
                // Merged GGUF files can retain a zero split.count.
                if (key==='split.no' ? splitNo!==undefined || value!==part : splitCount!==undefined || (value || 1)!==parts) return false;
                if (key==='split.no') splitNo=value;
                else splitCount=value;
                continue;
            }
            if (key==='general.alignment' && type===4) {
                alignment=u32();
                if (!alignment) return false;
                continue;
            }
            if (key==='general.file_type' && type===4) {
                m.ggufQuant=ggufTypes[u32()];
                continue;
            }
            if (key==='general.type' && type===8) {
                if (['adapter','imatrix'].includes(str())) return false;
                continue;
            }
            if (key==='general.architecture' && type===8) {
                if (arch!==undefined) return false;
                arch=str();
                if (part && m.ggufArch && m.ggufArch!==arch) return false;
                if (!arch || /^(?:clip|bert|nomic-bert(?:-moe)?|modernbert|jina-bert|roberta|t5encoder|wavtokenizer-dec)$/i.test(arch)) return false;
                if (!part) Object.defineProperty(m,'ggufArch',{value:arch,configurable:true});
                const limit=earlyContexts.get(arch+'.context_length');
                if (limit) m.maxContext=limit;
                continue;
            }
            if (key==='general.name' && type===8 && m.backend===GG) {
                // Keep the launch alias and usage ID stable when the file has a different name.
                const title=str().trim();
                const size=/(?:^|[\s_:-])\d+(?:\.\d+)?[bm](?=$|[\s_:-])/i;
                if (title.length<=256 && cleanName(title) && !isEngineName(title) && !/[\p{Cc}\p{Bidi_Control}\uFFFD]/u.test(title) &&
                    !/^(?:trunk\d*|model|unknown|gguf)$/i.test(title) && (!size.test(m.name) || size.test(title)))
                    m.modelName=title;
                continue;
            }
            if (/^[^.]+\.context_length$/.test(key) && (!arch || key===arch+'.context_length') && [4,5,10,11].includes(type)) {
                const n=type<10 ? u32():u64();
                if (validLimit(n)) {
                    if (arch) m.maxContext=n;
                    else earlyContexts.set(key,n);
                }
                continue;
            }
            if (key==='tokenizer.chat_template' && type===8) {
                const template=str();
                if (!m.capabilities.length) readMetadata(m,{chat_template:template});
                continue;
            }
            if (type===9) {type=u32();length=u64();}
            if (type===8) {
                const tags=part===0 && key==='general.tags' ? []:null;
                for (let j=0;j<length;j++) {
                    const n=u64();
                    if (tags && j<64 && n<=32 && offset+n<=buf.length) tags.push(buf.toString('utf8',offset,offset+n));
                    offset+=n;
                }
                if (tags?.length) detectTags(m,{tags});
            } else if (widths[type]) offset+=widths[type]*length;
            else return false;
            if (offset>buf.length) throw new RangeError();
        }
        // Only the first shard contains the full model metadata.
        if (!arch && !(part>0 && splitNo===part && splitCount===parts)) return false;
        if (!tensors) return parts>1 && part===0 && splitNo===0 && splitCount===parts;
        // Relative to this shard's aligned data section. Gaps and out-of-order tensors are valid.
        let end=0;
        for (let i=0;i<tensors;i++) {
            const nameSize=u64();
            offset+=nameSize;
            const rank=u32();
            let elements=1;
            for (let j=0;j<rank;j++) {
                elements*=u64();
                if (!Number.isSafeInteger(elements)) return false;
            }
            const block=ggmlBlocks[u32()], start=u64();
            // Unknown encodings still need an in-file start, but their block size is engine-specific.
            const length=block && elements%block[0]===0 ? elements/block[0]*block[1]:Math.min(elements,1);
            end=Math.max(end,start+length);
            if (end>size) return false;
        }
        return end<=size-Math.ceil(offset/alignment)*alignment;
    } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        return buf.readBigUInt64LE(8)!==0n && size>buf.length && buf.length===(part ? extraHeaderBytes:1024*1024);
    }
}

// Tags can share weights but not identity or config. Only discovery supplies a cache;
// launch verification always reopens the file and never mutates the catalog entry.
async function inspectOllamaWeight(file,stat,item,headers) {
    const stamp=[stat.dev,stat.ino,stat.size,stat.ctimeMs,stat.mtimeMs].join(':');
    let meta=headers?.get(file);
    if (meta?.stamp!==stamp) {
        const header=await ggufHeader(file).catch(()=>null);
        meta={stamp,backend:OL,name:'',capabilities:[]};
        if (!header || !readGGUF(header,stat.size,meta)) return false;
        if (headers && headers.size<256 && (meta.ggufArch?.length ?? 0)<=256) headers.set(file,meta);
    }
    if (item) {
        if (!item.capabilities.length) item.capabilities=meta.capabilities.slice();
        if (meta.maxContext) item.maxContext=meta.maxContext;
        item.format ||= 'GGUF';
        if (meta.detectedTags) item.detectedTags=meta.detectedTags;
        if (meta.ggufQuant) item.ggufQuant=meta.ggufQuant;
        if (meta.ggufArch) Object.defineProperty(item,'ggufArch',{value:meta.ggufArch,configurable:true});
    }
    return true;
}

const ggufTitle=file=>path.win32.basename(file).replace(/(?:-\d{5}-of-\d{5})?\.gguf$/i,'');
const nonChatName=/^(?:text[-_]embedding|nomic[-_]embed[-_]text|bge[-_](?:m3|reranker|large|small|base)|qwen3[-_](?:embedding|reranker)|jina[-_](?:embeddings|reranker)|all[-_]minilm|mxbai[-_]embed)(?:$|[-_.: ])/i;
const auxiliary=/mmproj|dflash2-draft|(?:^|[-_. ])(?:projection|projector|imatrix|mtp|lora-adapter)(?:[-_. ](?:bf16|f16|fp16|q\d\w*))?(?:-\d{5}-of-\d{5})?\.gguf$/i;
async function inspectGGUF(file,active=()=>true) {
    const name=path.basename(file);
    if (!cleanName(name.slice(0,-5)) || nonChatName.test(name) || auxiliary.test(name) || strata.prepared.test(file)) return;
    const split=name.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
    const count=split ? Number(split[2]):1;
    if (!count || count>512 || (split && split[1]!=='00001')) return;
    const model=entry(GG,name.slice(0,-5),file);
    if (split) model.modelName=ggufTitle(name);
    const shards=new Set();
    for (let n=1;n<=count;n++) {
        if (!active()) return;
        const part=n===1 ? file:file.replace(/-00001-of-(?=\d{5}\.gguf$)/i,'-'+String(n).padStart(5,'0')+'-of-');
        const real=await fsp.realpath(part);
        if (!localPath(real) || strata.prepared.test(real) || nonChatName.test(path.basename(real)) ||
            auxiliary.test(path.basename(real)) || shards.has(key(real))) return;
        shards.add(key(real));
        const stat=await fsp.stat(real);
        if (!stat.isFile()) return;
        const header=await ggufHeader(real,n===1 ? undefined:extraHeaderBytes,n===1 && count>1);
        if (!header || !readGGUF(header,stat.size,n===1 ? model:{capabilities:[],ggufArch:model.ggufArch},n-1,count)) return;
        model.size+=stat.size;
    }
    return readMetadata(model);
}

module.exports={ggufHeader,readGGUF,inspectGGUF,inspectOllamaWeight,ggufTitle,nonChatName,auxiliary};
