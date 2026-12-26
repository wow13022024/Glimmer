'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash,randomBytes}=require('node:crypto');
const {validLimit,contextLimit}=require('./model-metadata.cjs');
const {localPath}=require('./discovery.cjs');

const local=file=>localPath(file) && !/(?:^|[\\/])(?:OneDrive(?: - [^\\/]+)?|iCloudDrive|Dropbox|Google Drive|\$Recycle\.Bin)(?:[\\/]|$)/i.test(file);
const store=/(?:^|[\\/])(?:models|模型|weights|prepared|snapshots|blobs)(?:[\\/]|$)/i;
const MiB=1024*1024;
async function bytes(file,count,offset=0) {
    const handle=await fs.open(file,'r');
    try {
        const buffer=Buffer.alloc(count);
        const {bytesRead}=await handle.read(buffer,0,count,offset);
        return buffer.subarray(0,bytesRead);
    } finally {await handle.close();}
}
async function size(file) {
    if (!local(file) || !local(await fs.realpath(file))) return 0;
    const stat=await fs.stat(file);
    return stat.isFile()?stat.size:0;
}
async function json(file,limit=MiB) {
    const n=await size(file);
    if (!n || n>limit) throw new Error('invalid metadata size');
    const data=JSON.parse((await bytes(file,n)).toString().replace(/^\uFEFF/,''));
    if (!data || typeof data!=='object' || Array.isArray(data)) throw new Error('invalid metadata');
    return data;
}
async function optionalJSON(file,limit) {
    const exists=await fs.lstat(file).catch(e=>{if (e.code!=='ENOENT') throw e;});
    return exists?json(file,limit):undefined;
}

// Only trust explicitly installed tools. Discovery of model libraries must never
// turn a program, shortcut or Python module found alongside weights into a runtime.
async function runtime(home,env,bin,folders) {
    const key=bin.toUpperCase(),name=bin+'.exe';
    const roots=[path.join(home,'.'+bin)];
    for (const base of [env.ProgramFiles,env.ProgramW6432,path.join(env.LOCALAPPDATA || path.join(home,'AppData','Local'),'Programs')])
        if (local(base)) for (const folder of folders) roots.push(path.join(base,folder));
    const paths=(env.PATH || env.Path || '').split(path.delimiter).map(s=>s.trim().replace(/^"|"$/g,''));
    const candidates=[env[key+'_EXE']],preferred=env[key+'_HOME'];
    if (local(preferred)) candidates.push(path.join(preferred,name),path.join(preferred,'bin',name));
    candidates.push(...paths.filter(local).map(dir=>path.join(dir,name)));
    for (const root of roots.filter(local)) candidates.push(path.join(root,name),path.join(root,'bin',name));
    for (const file of new Set(candidates)) {
        if (!local(file) || path.basename(file).toLowerCase()!==name || store.test(file)) continue;
        try {
            const exe=await fs.realpath(file);
            if (!local(exe) || store.test(exe) || path.basename(exe).toLowerCase()!==name || !(await size(exe))) continue;
            if (process.platform==='win32' && (await bytes(exe,2)).toString()!=='MZ') continue;
            const dir=path.dirname(exe),cwd=path.basename(dir).toLowerCase()==='bin'?path.dirname(dir):dir;
            if (bin==='basalt') {
                const server=path.join(cwd,'serve','server.py');
                if (!await size(server) || path.relative(server,await fs.realpath(server))) continue;
            }
            return {exe,cwd};
        } catch {}
    }
}

async function discover(home,env) {
    const [Basalt,Seppia,OpenVINO]=await Promise.all([runtime(home,env,'basalt',['Basalt']),
        runtime(home,env,'seppia',['Seppia']),runtime(home,env,'ovms',['ovms','OpenVINO Model Server'])]);
    return {Basalt,Seppia,OpenVINO};
}

// Basalt and Seppia share the v2/v3 pack layout. Read the 64 KiB table, the
// small metadata section and sibling headers, never the actual tensor data.
async function pack(file,backend,active) {
    const first=await bytes(file,65536);
    const magic=backend==='Basalt'?'BASALTMF':'SEPPIAMF';
    const version=first.readUInt32LE(8),count=first.readUInt32LE(12),last=first[25],tableEnd=64+128*count;
    const id=first.subarray(32,64);
    if (first.length!==65536 || ![2,3].includes(version) || !count || last>=99 || tableEnd+last*40>65536 ||
        (last && (version!==3 || !/-01\.(basalt|seppia)$/i.test(file) || !id.some(Boolean)))) return;

    const parts=[],sizes=[];
    for (let i=0;i<=last;i++) {
        if (!active()) return;
        const part=i?file.replace(/01(?=\.(?:basalt|seppia)$)/i,String(i+1).padStart(2,'0')):file;
        const n=await size(part),h=i?await bytes(part,64):first;
        const pos=tableEnd+(i-1)*40;
        if (n<65536 || h.toString('utf8',0,8)!==magic || h.readUInt32LE(8)!==version || h[24]!==i || h[25]!==last ||
            h.readBigUInt64LE(16)!==BigInt(n) || !h.subarray(32,64).equals(id) ||
            (i && (first.readBigUInt64LE(pos)!==BigInt(n) || !first.subarray(pos+8,pos+40).equals(id)))) return;
        parts.push(part);
        sizes.push(n);
    }
    const sections=new Map(),hash=createHash('sha256');
    for (let pos=64;pos<tableEnd;pos+=128) {
        const row=first.subarray(pos,pos+128),part=row[112];
        const name=row.toString('utf8',0,64).replace(/\0+$/,''),offset=Number(row.readBigUInt64LE(64)),length=Number(row.readBigUInt64LE(72));
        if (!name || name.includes('\0') || sections.has(name) || part>last || !offset || offset%(2*MiB) || offset+length>sizes[part]) return;
        hash.update(name+'\0').update(row.subarray(112,113)).update(row.subarray(64,112));
        sections.set(name,{file:parts[part],offset,length});
    }
    if (id.some(Boolean) && !hash.digest().equals(id)) return;
    const section=sections.get('meta') || sections.get('config.json');
    const gguf=sections.get('gguf');
    if (backend==='Basalt') {
        if (!sections.get('tokenizer/vocab.json')?.length || !sections.has('meta') || !(gguf?.length || sections.get('dense')?.length)) return;
    } else if (!gguf || gguf.length<24 || (await bytes(gguf.file,4,gguf.offset)).toString()!=='GGUF') return;
    if (section && (!section.length || section.length>32*MiB)) return;
    const meta=section?JSON.parse((await bytes(section.file,section.length,section.offset)).toString()):{};
    if (!meta || typeof meta!=='object' || Array.isArray(meta)) return;
    const base=last?path.parse(file).name.slice(0,-3):path.parse(file).name;
    const name=typeof meta.name==='string' && meta.name.length<=512 && meta.name.trim() ? meta.name:base;
    if (backend==='Seppia' && !seppiaModel([name,base])) return;
    return {name,size:sizes.reduce((a,b)=>a+b),config:meta.gguf_kv || meta,
        quant:base.match(/(?:NVFP4|MXFP4|BF16|FP16|FP8|(?:UD[-_])?I?Q[1-8](?:_[A-Z0-9]+){0,2})/i)?.[0].toUpperCase()};
}

function folderName(dir) {
    const parent=path.dirname(dir),repo=path.basename(path.dirname(parent));
    return path.basename(parent)==='snapshots' && repo.startsWith('models--') ? repo.split('--').at(-1):path.basename(dir);
}
const auxiliary=/(?:^|[-_. /])(?:dflash2?|draft(?:er)?|dspark|mmproj|adapter|assistant|mlx|embedding|reranker|mtp)(?:$|[-_. /])/i;
function seppiaModel(names) {
    // Keep unsupported LLMs on their normal GGUF runtimes.
    return !names.some(s=>auxiliary.test(s)) && names.some(s=>
        /(?:^|[^a-z0-9])(?:qwen[-_. ]?(?:4|3[._-]6)[-_. ]+35b[-_. ]+a3b|nemochonk[-_. ]+nano[-_. ]+95b[-_. ]+a7b|muse[-_. ]+glimmer[-_. ]+1[._-]5[-_. ]+30b|(?:inkling|caveling)[-_. ]+2[-_. ]+mini)(?=$|[^a-z0-9])/i.test(s));
}

async function safetensors(dir,config,active) {
    const name=folderName(dir);
    const arch=[config.model_type,config.text_config?.model_type,config.architectures?.[0]].join(' ');
    if (!seppiaModel([name,config._name_or_path,config.name_or_path]) ||
        !/qwen4|qwen3[._]?[56]_?moe|nemochonk|inkling|muse|glimmer/i.test(arch) ||
        config.quantization?.group_size || !await size(path.join(dir,'tokenizer.json'))) return;
    const index=await optionalJSON(path.join(dir,'model.safetensors.index.json'),16*MiB);
    const map=index?.weight_map;
    if (index && (!map || typeof map!=='object' || Array.isArray(map))) return;
    const files=map ? [...new Set(Object.values(map))]:['model.safetensors'];
    if (!files.length || files.length>512) return;
    let total=0,budget=64*MiB,indexed=0;
    for (const leaf of files) {
        if (!active() || typeof leaf!=='string' || !/^[\w.-]+\.safetensors$/i.test(leaf)) return;
        const file=path.join(dir,leaf),n=await size(file);
        if (n<12) return;
        const header=Number((await bytes(file,8)).readBigUInt64LE());
        if (!header || header>16*MiB || header>budget || header+8>=n) return;
        budget-=header;
        const tensors=JSON.parse((await bytes(file,header,8)).toString());
        let end=0;
        for (const [key,tensor] of Object.entries(tensors)) {
            if (key==='__metadata__') continue;
            if (map?.[key]===leaf) indexed++;
            const [a,b]=tensor.data_offsets;
            if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a<0 || b<a) return;
            end=Math.max(end,b);
        }
        if (header+8+end!==n) return;
        total+=n;
    }
    if (map && indexed!==Object.keys(map).length) return;
    return {name,size:total,config,capabilities:config.vision_config?['文本','视觉']:['文本']};
}

async function openvino(dir,config,active) {
    if (config && (!config.model_type || config.is_encoder_decoder || config.architectures?.some(a=>/Embedding|Classification|MaskedLM|Rerank/i.test(a)))) return;
    let total=0;
    for (const part of ['openvino_model','openvino_tokenizer','openvino_detokenizer']) {
        if (!active()) return;
        const xml=path.join(dir,part+'.xml'),bin=path.join(dir,part+'.bin');
        const n=await size(bin);
        if (!n || !await size(xml) || !/<net[\s>]/.test((await bytes(xml,4096)).toString()) ||
            (await bytes(bin,64)).toString().startsWith('version https://git-lfs.github.com/')) return;
        total+=n;
    }
    return {name:folderName(dir),size:total,config};
}

async function inspect(file,engines,gguf,active=()=>true) {
    if (!local(file) || !active()) return;
    const dir=path.dirname(file),leaf=path.basename(file).toLowerCase();
    const backend=leaf.endsWith('.basalt')?'Basalt':leaf==='openvino_model.xml'?'OpenVINO':'Seppia';
    const engine=engines[backend];
    if (!engine) return;
    try {
        if (!await size(file)) return;
        const realDir=await fs.realpath(dir);
        if ([engine.cwd,path.dirname(engine.exe)].some(folder=>!path.relative(folder,realDir))) return;
        let data;
        if (/\.(?:basalt|seppia)$/.test(leaf)) data=await pack(file,backend,active);
        else if (leaf==='openvino_model.xml') data=await openvino(dir,await optionalJSON(path.join(dir,'config.json')),active);
        else if (leaf==='config.json') data=await safetensors(dir,await json(file),active);
        else if (leaf.endsWith('.gguf') && gguf?.size && gguf.path===file) {
            const name=path.parse(file).name.replace(/-\d{5}-of-\d{5}$/i,'');
            if (seppiaModel([name,gguf.modelName])) data={name,size:gguf.size,capabilities:gguf.capabilities,
                maxContext:gguf.maxContext,quant:gguf.quant || gguf.ggufQuant};
        }
        if (!active() || !data) return;
        const {config={},name,...meta}=data;
        const alias=name.trim().replace(/[^\p{L}\p{N}_.-]+/gu,'-').replace(/^[_.-]+|[_.-]+$/g,'');
        if (!alias || alias.length>255) return;
        // A generic folder can hide a model ID. Never use the training path as a launch alias.
        if (['config.json','openvino_model.xml'].includes(leaf) && /^(?:models?|weights|checkpoint|export|openvino|[a-f0-9]{32,64})$/i.test(alias)) {
            for (const value of [config._name_or_path,config.name_or_path]) {
                const repo=typeof value==='string' && value.match(/^(?:[a-z0-9][a-z0-9_.-]{0,95}\/)?([a-z0-9][a-z0-9_.-]{0,191})$/i)?.[1];
                if (repo && /[a-z]/i.test(repo) && /\d/.test(repo) && !/^[a-f0-9]{32,64}$/i.test(repo)) {
                    meta.modelName=repo;
                    break;
                }
            }
        }
        const maxContext=validLimit(data.maxContext) ? data.maxContext:contextLimit(config) ?? undefined;
        return {backend,file,...engine,name:alias,capabilities:['文本'],...meta,maxContext};
    } catch {return;}
}

async function prepare(track,plan,env) {
    track.signal?.throwIfAborted();
    const {file,name,backend}=plan,dir=path.dirname(file),port=String(track.port),host='127.0.0.1';
    for (const key of Object.keys(env)) {
        if (/^(?:BASALT_|SEPPIA_|OVMS_|PYTHON(?:PATH|HOME|STARTUP)$|HF_TOKEN$|HUGGING_FACE_HUB_TOKEN$)/i.test(key)) delete env[key];
    }
    env.HF_HUB_OFFLINE='1';
    env.TRANSFORMERS_OFFLINE='1';
    if (backend==='OpenVINO') {
        // --task builds the graph in memory. Do not consume an arbitrary graph.pbtxt
        // or config.json as an OVMS deployment, or pass --source_model / --pull.
        const key=Object.keys(env).find(k=>/^path$/i.test(k)) || 'PATH';
        env[key]=[path.dirname(plan.exe),path.join(plan.cwd,'lib'),env[key]].filter(Boolean).join(path.delimiter);
        return ['--model_name',name,'--model_path',dir,'--task','text_generation',
            '--rest_port',port,'--rest_bind_address',host,'--port','0','--grpc_bind_address',host];
    }
    const session=track.sessionDir=await fs.mkdtemp(path.join(os.tmpdir(),'Glimmer-'));
    const auth=path.join(session,'key');
    track.upstreamKey=randomBytes(32).toString('hex');
    await fs.writeFile(auth,track.upstreamKey,{flag:'wx',mode:0o600,signal:track.signal});
    const shared=['--host',host,'--port',port,'--api-key-file',auth];
    const ctx=String(Math.min(track.ctx,plan.maxContext || track.ctx));
    if (backend==='Basalt') return ['serve','--model',file,'--alias',name,'--max-context',ctx,...shared];
    return ['serve',path.basename(file).toLowerCase()==='config.json'?dir:file,'--model-id',name,'--ctx',ctx,...shared,
        '--cors-origin','off','--admin-api-key-file',auth,'--log-level','OFF'];
}

module.exports={discover,inspect,prepare,validLimit,contextLimit};
