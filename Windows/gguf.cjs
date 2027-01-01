'use strict';

const fsp=require('node:fs/promises');
const path=require('node:path');
const strata=require('./strata.cjs');
const {localPath}=require('./discovery.cjs');
const {GG,OL,readMetadata,reasoningLevels,defaultReasoningLevel,detectTags,rules:{ggufTypes,ggufVisionProjectors,capabilityOrder},entry,cleanName,isEngineName,isNonChatName,key,validLimit,exactQuant}=require('./model-metadata.cjs');

const firstHeaderBytes=1024*1024,extraHeaderBytes=64*1024,maxMetadataBytes=32*1024*1024;
// Only grow the first volume for an unfinished metadata field. Tensor data and
// lightweight profile/sidecar checks keep their original read budgets.
async function ggufHeader(file,limit=firstHeaderBytes,metadataOnly=false,inspect) {
    const fd=await fsp.open(file,'r');
    try {
        const stat=await fd.stat();
        if (!stat.isFile() || stat.size<24) return;
        let buf=Buffer.allocUnsafe(Math.min(limit,stat.size));
        const {bytesRead}=await fd.read(buf,0,buf.length,0);
        if (bytesRead<24 || buf.toString('utf8',0,4)!=='GGUF' || ![2,3].includes(buf.readUInt32LE(4))) return;
        const tensors=Number(buf.readBigUInt64LE(8)), fields=Number(buf.readBigUInt64LE(16));
        if ((!tensors && !metadataOnly) || !fields || 24+tensors*24+fields*13>stat.size) return;
        if (!tensors && stat.size>maxMetadataBytes) return;
        buf=buf.subarray(0,bytesRead);
        for (;;) {
            // A metadata-only first volume must include the split markers.
            if (tensors || buf.length===stat.size) {
                if (!inspect) return buf;
                const ok=inspect(buf,stat.size);
                if (ok!==undefined) return ok ? buf:undefined;
            }
            const size=Math.min(stat.size,maxMetadataBytes,tensors ? buf.length*2:stat.size);
            if (size<=buf.length) return;
            const next=Buffer.allocUnsafe(size);
            buf.copy(next);
            const rest=await fd.read(next,buf.length,size-buf.length,buf.length);
            if (buf.length+rest.bytesRead!==size) return;
            buf=next;
        }
    } finally {await fd.close();}
}
// ggml_type -> [elements, bytes] per block, including quantization scales and zero points.
const ggmlBlocks={
    0:[1,4],1:[1,2],2:[32,18],3:[32,20],6:[32,22],7:[32,24],8:[32,34],9:[32,36],
    10:[256,84],11:[256,110],12:[256,144],13:[256,176],14:[256,210],15:[256,292],
    24:[1,1],25:[1,2],26:[1,4],27:[1,8],28:[1,8],30:[1,2]
};
function readGGUF(buf,size,m,part=0,parts=1,projectorFor,offsets) {
    let offset=4, alignment=32,arch,splitNo,splitCount,projectorType,projection;
    const earlyLimits=new Map();
    const u32=()=>{const n=buf.readUInt32LE(offset);offset+=4;return n;};
    const u64=()=>{const n=Number(buf.readBigUInt64LE(offset));offset+=8;return n;};
    const str=()=>{const n=u64();if(n>buf.length-offset)throw new RangeError();offset+=n;return buf.toString('utf8',offset-n,offset);};
    const widths=[1,1,2,2,4,4,4,1,0,0,8,8,8];
    let metadata=true;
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
            if (projectorFor) {
                if (key==='clip.projector_type' || key==='clip.vision.projector_type') {
                    if (type!==8) return false;
                    const value=str();
                    if (projectorType!==undefined && value!==projectorType) return false;
                    projectorType=value;
                    continue;
                }
                if (key==='clip.has_vision_encoder') {
                    if (type!==7 || buf[offset++]!==1) return false;
                    continue;
                }
                if (key==='clip.vision.projection_dim') {
                    if (![4,5].includes(type) || projection!==undefined || !validLimit(projection=u32())) return false;
                    continue;
                }
            }
            if (key==='general.architecture' && type===8) {
                if (arch!==undefined) return false;
                arch=str();
                if (part && m.ggufArch && m.ggufArch!==arch) return false;
                if (!arch || (arch.toLowerCase()==='clip')!==!!projectorFor ||
                    /^(?:bert|nomic-bert(?:-moe)?|modernbert|jina-bert|roberta|t5encoder|wavtokenizer-dec)$/i.test(arch)) return false;
                if (!part) Object.defineProperty(m,'ggufArch',{value:arch,configurable:true});
                const limit=earlyLimits.get(arch+'.context_length');
                if (limit) m.maxContext=limit;
                const dim=earlyLimits.get(arch+'.embedding_length');
                if (dim) m.ggufEmbedding=dim;
                continue;
            }
            if (key==='general.name' && type===8 && !part && (m.backend===GG || m.backend===OL)) {
                const title=str().trim();
                if (!title || title.length>256) continue;
                // Generic filenames and Ollama blob hashes can hide a dedicated embedding or reranking model.
                if (isNonChatName(title)) return false;
                if (m.backend!==GG) continue;
                // Keep the launch alias and usage ID stable when the file has a different name.
                const size=/(?:^|[\s_:-])\d+(?:\.\d+)?[bm](?=$|[\s_:-])/i;
                if (cleanName(title) && !isEngineName(title) && !/[\p{Cc}\p{Bidi_Control}\uFFFD]/u.test(title) &&
                    !/^(?:trunk\d*|model|unknown|gguf)$/i.test(title) && (!size.test(m.name) || size.test(title)))
                    m.modelName=title;
                continue;
            }
            if (/^[^.]+\.(?:context|embedding)_length$/.test(key) && (!arch || key.startsWith(arch+'.')) && [4,5,10,11].includes(type)) {
                const n=type<10 ? u32():u64();
                if (validLimit(n)) {
                    if (!arch) earlyLimits.set(key,n);
                    else if (key.endsWith('.embedding_length')) m.ggufEmbedding=n;
                    else m.maxContext=n;
                }
                continue;
            }
            if (key==='tokenizer.chat_template' && type===8) {
                const template=str();
                if (!m.capabilities.length) readMetadata(m,{chat_template:template});
                else if (!m.reasoningLevels) {
                    const info={chat_template:template};
                    m.reasoningLevels=reasoningLevels(info);
                    if (m.reasoningLevels) m.defaultReasoningLevel=defaultReasoningLevel(info,m.reasoningLevels);
                }
                continue;
            }
            if (type===9) {type=u32();length=u64();}
            if (type===8) {
                if (length>(size-offset)/8) return false;
                const tags=part===0 && key==='general.tags' ? []:null;
                // Offsets belong to this one append-only read. Resume long token lists
                // without decoding their strings or walking already checked lengths.
                const start=offset,save=offsets && !tags && length>=4096 && offsets.size<64;
                const cursor=save && offsets.get(start);
                if (cursor) offset=cursor.offset;
                let j=cursor?.index ?? 0;
                for (;j<length;j++) {
                    if (offset+8>buf.length) break;
                    const n=u64();
                    if (n>size-offset) return false;
                    if (tags && j<64 && n<=32 && offset+n<=buf.length) tags.push(buf.toString('utf8',offset,offset+n));
                    offset+=n;
                }
                if (save) offsets.set(start,{index:j,offset});
                if (j<length) throw new RangeError();
                if (tags?.length) detectTags(m,{tags});
            } else if (widths[type]) offset+=widths[type]*length;
            else return false;
            if (offset>size) return false;
            if (offset>buf.length) throw new RangeError();
        }
        metadata=false;
        if (projectorFor && (!projectorType || ggufVisionProjectors[projectorFor.ggufArch]!==projectorType ||
            (projection && projectorFor.ggufEmbedding && projection!==projectorFor.ggufEmbedding))) return false;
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
        if (projectorFor || buf.readBigUInt64LE(8)===0n || size<=buf.length) return false;
        if (offsets && metadata && buf.length<maxMetadataBytes) return undefined;
        return buf.length>=(part ? extraHeaderBytes:firstHeaderBytes);
    }
}

async function verifyWeight(file,size,model,active,part=0,parts=1) {
    const offsets=part===0 ? new Map():null;
    return !!await ggufHeader(file,part ? extraHeaderBytes:firstHeaderBytes,!part && parts>1,(buf,bytes)=>{
        if (bytes!==size || active && !active()) return false;
        return readGGUF(buf,size,model,part,parts,undefined,offsets);
    });
}

// Tags can share weights but not identity or config. Only discovery supplies a cache;
// launch verification always reopens the file and never mutates the catalog entry.
async function inspectOllamaWeight(file,stat,item,headers) {
    const stamp=[stat.dev,stat.ino,stat.size,stat.ctimeMs,stat.mtimeMs].join(':');
    let meta=headers?.get(file);
    if (meta?.stamp!==stamp) {
        meta={stamp,backend:OL,name:'',capabilities:[]};
        if (!await verifyWeight(file,stat.size,meta).catch(()=>false)) return false;
        if (headers && headers.size<256 && (meta.ggufArch?.length ?? 0)<=256) headers.set(file,meta);
    }
    if (item) {
        if (!item.capabilities.length) item.capabilities=meta.capabilities.slice();
        if (!item.reasoningLevels) {
            item.reasoningLevels=meta.reasoningLevels;
            item.defaultReasoningLevel=meta.defaultReasoningLevel;
        }
        if (meta.maxContext) item.maxContext=meta.maxContext;
        item.format ||= 'GGUF';
        if (meta.detectedTags) item.detectedTags=meta.detectedTags;
        if (meta.ggufQuant) item.ggufQuant=meta.ggufQuant;
        if (meta.ggufArch) Object.defineProperty(item,'ggufArch',{value:meta.ggufArch,configurable:true});
    }
    return true;
}

const ggufTitle=file=>path.win32.basename(file).replace(/(?:-\d{5}-of-\d{5})?\.gguf$/i,'');
// Only llama.cpp consumes these sidecars. Other engines receive the original GGUF capabilities.
async function pairVision(model,active,folders=new Map()) {
    if (!Object.hasOwn(ggufVisionProjectors,model.ggufArch)) return;
    const folder=path.dirname(model.path),roots=[folder],base=ggufTitle(model.path).toLowerCase();
    if (exactQuant(path.basename(folder))) roots.push(path.dirname(folder));
    for (const root of roots) {
        if (!active()) return;
        let files=folders.get(root);
        if (!files) {
            files=(await fsp.readdir(root).catch(()=>[])).filter(f=>!f.startsWith('.') && /\.gguf$/i.test(f));
            if (folders.size<64 && files.length<=4096) folders.set(root,files);
        }
        const candidates=files.filter(f=>/mmproj/i.test(f));
        if (!candidates.length) continue;
        if (candidates.length>16) return;
        const mixed=files.some(f=>!auxiliary.test(f) && ggufTitle(f).toLowerCase()!==base);
        const named=new Set(),generic=new Set();
        for (const name of candidates) {
            if (!active()) return;
            const hint=ggufTitle(name).toLowerCase().replace(/(?:^|[._ -])mmproj(?=$|[._ -])/g,'-')
                .replace(/[._ -](?:bf16|fp?16|fp?32|q[458]_[01])$/,'').replace(/^[._ -]+|[._ -]+$/g,'');
            if (hint ? !(base===hint || base.startsWith(hint+'-') || base.startsWith(hint+'_')) : mixed) continue;
            const file=await fsp.realpath(path.join(root,name)).catch(()=>null);
            if (!localPath(file)) continue;
            const stat=await fsp.stat(file).catch(()=>null);
            if (!stat?.isFile()) continue;
            const header=await ggufHeader(file).catch(()=>null);
            if (header && readGGUF(header,stat.size,{capabilities:[]},0,1,model)) (hint ? named:generic).add(file);
        }
        const matches=named.size ? named:generic;
        if (matches.size===1) {
            model.ggufProjector=matches.values().next().value;
            const flags=new Set(['文本','视觉',...model.capabilities]);
            model.capabilities=capabilityOrder.filter(k=>flags.has(k));
        }
        return;
    }
}
const auxiliary=/mmproj|dflash2-draft|(?:^|[-_. ])(?:projection|projector|imatrix|mtp|lora-adapter)(?:[-_. ](?:bf16|f16|fp16|q\d\w*))?(?:-\d{5}-of-\d{5})?\.gguf$/i;
function ggufParts(file) {
    const split=path.basename(file).match(/-(\d{5})-of-(\d{5})\.gguf$/i);
    if (!split) return [file];
    const count=Number(split[2]);
    if (!count || count>512 || split[1]!=='00001') return [];
    return Array.from({length:count},(_,i)=>file.replace(/-00001-of-(?=\d{5}\.gguf$)/i,'-'+String(i+1).padStart(5,'0')+'-of-'));
}
async function inspectGGUF(file,active=()=>true) {
    const name=path.basename(file);
    if (!cleanName(name.slice(0,-5)) || isNonChatName(name) || auxiliary.test(name) || strata.prepared.test(file)) return;
    const parts=ggufParts(file),count=parts.length;
    if (!count) return;
    const model=entry(GG,name.slice(0,-5),file);
    if (count>1 || /-00001-of-00001\.gguf$/i.test(name)) model.modelName=ggufTitle(name);
    const shards=new Set();
    for (let n=1;n<=count;n++) {
        if (!active()) return;
        const real=await fsp.realpath(parts[n-1]);
        if (!localPath(real) || strata.prepared.test(real) || isNonChatName(real) ||
            auxiliary.test(path.basename(real)) || shards.has(key(real))) return;
        shards.add(key(real));
        const stat=await fsp.stat(real);
        if (!stat.isFile()) return;
        const metadata=n===1 ? model:{capabilities:[],ggufArch:model.ggufArch};
        if (!await verifyWeight(real,stat.size,metadata,active,n-1,count)) return;
        model.size+=stat.size;
    }
    return readMetadata(model);
}

module.exports={ggufParts,ggufHeader,readGGUF,inspectGGUF,inspectOllamaWeight,ggufTitle,auxiliary,pairVision};
