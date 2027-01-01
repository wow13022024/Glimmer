'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {execFile}=require('node:child_process');
const {createHash,randomBytes}=require('node:crypto');
const {validLimit,contextLimit,features,runtimeCapabilities,chatTemplate,reasoningLevels,defaultReasoningLevel,rules,nameQuant,configuredQuant,detectTags,isEngineName,supportsChat}=require('./model-metadata.cjs');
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

// Both distributions ship bin/basalt.exe. Release folders include the Ada tag after the version.
const adaFolder=/^\.?basalt(?:-v?\d+(?:\.\d+)*)?[-_ ]ada(?:[-_. ][\w.-]+)?$/i;
const basalt=backend=>backend==='Basalt' || backend==='Basalt-Ada';
async function adaInstall(cwd) {
    if (adaFolder.test(path.basename(cwd))) return true;
    const readme=path.join(cwd,'README.md');
    try {
        return (await fs.lstat(readme)).isFile() &&
            /^\*\*Basalt-Ada\*\* is the NVIDIA Ada Lovelace/im.test((await bytes(readme,1024)).toString());
    } catch {return false;}
}

// Only trust explicitly installed tools. Discovery of model libraries must never
// turn a program, shortcut or Python module found alongside weights into a runtime.
async function runtime(home,env,bin,folders,backend=folders[0]) {
    const name=bin+'.exe',found={};
    const roots=[path.join(home,'.'+bin)];
    if (bin==='basalt') roots.push(path.join(home,'.basalt-ada'));
    for (const base of new Set([env.ProgramFiles,env.ProgramW6432,path.join(env.LOCALAPPDATA || path.join(home,'AppData','Local'),'Programs')])) {
        if (!local(base) || store.test(base)) continue;
        for (const folder of folders) roots.push(path.join(base,folder));
        if (bin==='basalt') for (const folder of (await fs.readdir(base).catch(()=>[])).filter(n=>adaFolder.test(n)).slice(0,16))
            roots.push(path.join(base,folder));
    }
    const paths=(env.PATH || env.Path || '').split(path.delimiter).map(s=>s.trim().replace(/^"|"$/g,''));
    function configured(key) {
        const files=[env[key+'_EXE']],preferred=env[key+'_HOME'];
        if (local(preferred)) files.push(path.join(preferred,name),path.join(preferred,'bin',name));
        return files;
    }
    const ada=bin==='basalt'?configured('BASALT_ADA'):[];
    const candidates=[...ada,...configured(bin.toUpperCase())];
    if (bin==='mistralrs') {
        candidates.unshift(env.GLIMMER_MISTRALRS,env.MISTRALRS_BIN);
        for (const root of [env.CARGO_HOME,path.join(home,'.cargo'),path.join(home,'.local')])
            if (local(root)) candidates.push(path.join(root,'bin',name));
        if (local(env.LOCALAPPDATA)) roots.push(path.join(env.LOCALAPPDATA,'mistralrs'));
    }
    candidates.push(...paths.filter(local).map(dir=>path.join(dir,name)));
    for (const root of roots.filter(local)) candidates.push(path.join(root,name),path.join(root,'bin',name));
    for (const file of new Set(candidates)) {
        if (!local(file) || path.basename(file).toLowerCase()!==name || store.test(file)) continue;
        try {
            const exe=await fs.realpath(file);
            if (!local(exe) || store.test(exe) || path.basename(exe).toLowerCase()!==name || !(await size(exe))) continue;
            if (process.platform==='win32' && (await bytes(exe,2)).toString()!=='MZ') continue;
            const dir=path.dirname(exe),cwd=path.basename(dir).toLowerCase()==='bin'?path.dirname(dir):dir;
            if (bin==='mistralrs' && (/(?:^|[\\/])(?:Downloads|下载)(?:[\\/]|$)/i.test(exe) ||
                await fs.lstat(path.join(dir,'config.json')).catch(()=>null) ||
                cwd!==dir && await fs.lstat(path.join(cwd,'config.json')).catch(()=>null))) continue;
            if (bin!=='basalt') return {[backend]:{exe,cwd}};
            const server=path.join(cwd,'serve','server.py');
            if (!await size(server) || path.relative(server,await fs.realpath(server))) continue;
            if (found['Basalt-Ada'] && !path.relative(found['Basalt-Ada'].exe,exe)) continue;
            const variant=ada.includes(file) || await adaInstall(cwd)?'Basalt-Ada':'Basalt';
            found[variant] ??= {exe,cwd};
            if (found.Basalt && found['Basalt-Ada']) break;
        } catch {}
    }
    return found;
}

async function discover(home,env) {
    return Object.assign({},...await Promise.all([runtime(home,env,'basalt',['Basalt','Basalt-Ada']),
        runtime(home,env,'mistralrs',['mistralrs','mistral.rs'],'mistral.rs'),
        runtime(home,env,'seppia',['Seppia']),runtime(home,env,'ovms',['ovms','OpenVINO Model Server'],'OpenVINO')]));
}

// Basalt and Seppia share the v2/v3 pack layout. Read the 64 KiB table, the
// small metadata section and sibling headers, never the actual tensor data.
async function pack(file,backend,active) {
    const first=await bytes(file,65536);
    const magic=basalt(backend)?'BASALTMF':'SEPPIAMF';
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
    if (basalt(backend)) {
        if (!sections.get('tokenizer/vocab.json')?.length || !sections.has('meta') || !(gguf?.length || sections.get('dense')?.length)) return;
    } else if (!gguf || gguf.length<24 || (await bytes(gguf.file,4,gguf.offset)).toString()!=='GGUF') return;
    if (section && (!section.length || section.length>32*MiB)) return;
    const meta=section?JSON.parse((await bytes(section.file,section.length,section.offset)).toString()):{};
    if (!meta || typeof meta!=='object' || Array.isArray(meta)) return;
    const base=last?path.parse(file).name.slice(0,-3):path.parse(file).name;
    const name=typeof meta.name==='string' && meta.name.length<=512 && meta.name.trim() ? meta.name:base;
    if (backend==='Seppia' && !seppiaModel([name,base])) return;
    return {name,size:sizes.reduce((a,b)=>a+b),config:meta.gguf_kv || meta,quant:nameQuant(base)};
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

// Shared validation for a model shard and a complete image checkpoint. Only read the header.
const tensorWidths=new Map(Object.entries({
    BOOL:1,U8:1,I8:1,F8_E4M3:1,F8_E5M2:1,F8_E8M0:1,U16:2,I16:2,F16:2,BF16:2,
    U32:4,I32:4,F32:4,U64:8,I64:8,F64:8,C64:8
}));
async function tensorHeader(file,budget=16*MiB,plain=false) {
    const n=await size(file);
    if (n<12) return;
    const header=Number((await bytes(file,8)).readBigUInt64LE());
    if (!header || header>16*MiB || header>budget || header+8>=n) return;
    const tensors=JSON.parse((await bytes(file,header,8)).toString());
    if (!tensors || typeof tensors!=='object' || Array.isArray(tensors)) return;
    const names=[],ranges=[];
    for (const [key,tensor] of Object.entries(tensors)) {
        if (key==='__metadata__') continue;
        if (!Array.isArray(tensor?.data_offsets) || tensor.data_offsets.length!==2 ||
            typeof tensor.dtype!=='string' || !tensor.dtype || !Array.isArray(tensor.shape) ||
            !tensor.shape.every(d=>Number.isSafeInteger(d) && d>=0)) return;
        const [a,b]=tensor.data_offsets;
        if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a<0 || b<a || (a===b)!==tensor.shape.includes(0)) return;
        if (plain && (a===b || !['BF16','F16','F32'].includes(tensor.dtype) ||
            /(?:^|\.)(?:qweight|qzeros|scales|weight_scale|weight_scale_inv|g_idx)(?:\.|$)/.test(key))) return;
        if (a!==b) {
            const width=tensorWidths.get(tensor.dtype);
            if (width) {
                let length=b-a;
                for (const d of tensor.shape) {
                    if (length%d) return;
                    length/=d;
                }
                if (length!==width) return;
            }
            ranges.push([a,b]);
        }
        names.push(key);
    }
    let end=0;
    for (const [start,stop] of ranges.sort((a,b)=>a[0]-b[0])) {
        if (start!==end) return;
        end=stop;
    }
    if (header+8+end!==n || !names.length) return;
    return {names,header,size:n};
}

async function mistralTemplate(dir,config) {
    const vision=config.architectures[0]==='Mistral3ForConditionalGeneration';
    if (config.architectures.length!==1 || config.is_encoder_decoder || config.vision_config && !vision ||
        [config,config.text_config,config.vision_config].some(c=>c && (c.auto_map || c.quantization ||
            c.quantization_config || c.compression_config || c.load_in_4bit || c.load_in_8bit))) return;
    if (vision) {
        if (![config.text_config,config.vision_config].every(c=>c && typeof c==='object' && !Array.isArray(c))) return;
        const processor=await json(path.join(dir,'preprocessor_config.json'));
        if (!Object.keys(processor).length || processor.auto_map) return;
    }
    const tokenizer=await json(path.join(dir,'tokenizer_config.json'),4*MiB);
    if (tokenizer.auto_map) return;
    return await templateFile(dir) || (typeof tokenizer.chat_template==='string' ? tokenizer.chat_template.trim():undefined);
}

async function templateFile(dir,name='chat_template.jinja') {
    const file=path.join(dir,name),n=await size(file).catch(()=>0);
    if (n>0 && n<=4*MiB) return (await bytes(file,n)).toString().trim();
}

async function safetensors(dir,config,active,mistral) {
    const name=folderName(dir);
    const arch=[config.model_type,config.text_config?.model_type,config.architectures?.[0]].join(' ');
    let capabilities;
    if (mistral) {
        if (auxiliary.test(name)) return;
        const template=await mistralTemplate(dir,config);
        if (!template) return;
        config={...config,chat_template:template};
        capabilities=features(config);
    } else if (!seppiaModel([name,config._name_or_path,config.name_or_path]) ||
        !/qwen4|qwen3[._]?[56]_?moe|nemochonk|inkling|muse|glimmer/i.test(arch) ||
        config.quantization?.group_size) return;

    if (!await size(path.join(dir,'tokenizer.json'))) return;
    const index=await optionalJSON(path.join(dir,'model.safetensors.index.json'),16*MiB);
    const map=index?.weight_map;
    if (index && (!map || typeof map!=='object' || Array.isArray(map))) return;
    const files=map ? [...new Set(Object.values(map))]:['model.safetensors'];
    if (!files.length || files.length>512) return;
    let total=0,budget=64*MiB,indexed=0,visionTower=false;
    // Check the already validated headers. Text-only exports can retain the original vision configuration.
    const visionKey=/(?:^|\.)(?:visual|vision|vision_model|vision_tower|vision_encoder|vision_transformer|image_encoder|image_tower|vision_backbone|vpm|vit|img_encoder|image_model)(?:\.|$)/;
    for (const leaf of files) {
        if (!active() || typeof leaf!=='string' || !/^[\w.-]+\.safetensors$/i.test(leaf)) return;
        const shard=await tensorHeader(path.join(dir,leaf),budget,mistral);
        if (!shard) return;
        budget-=shard.header;
        if (!visionTower && (config.vision_config || config.thinker_config?.vision_config))
            visionTower=shard.names.some(name=>visionKey.test(name));
        if (map) for (const key of shard.names) {
            if (map[key]===leaf) indexed++;
            else if (mistral) return;
        }
        total+=shard.size;
    }
    if (map && indexed!==Object.keys(map).length) return;
    if (visionTower && !mistral) {
        const processor=await optionalJSON(path.join(dir,'preprocessor_config.json')).catch(()=>null) ??
            await optionalJSON(path.join(dir,'processor_config.json')).catch(()=>null);
        visionTower=!!processor && Object.keys(processor).length>0;
    }
    return {name,size:total,config,capabilities,visionTower};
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
    // This IR layout contains only the text graph, tokenizer and detokenizer.
    return {name:folderName(dir),size:total,config};
}

async function inspect(file,engines,gguf,active=()=>true,requested) {
    if (!local(file) || !active()) return;
    const dir=path.dirname(file),leaf=path.basename(file).toLowerCase();
    const variant=requested==='Basalt-Ada' || !engines.Basalt?'Basalt-Ada':'Basalt';
    try {
        // json() already verifies the resolved path, type and byte limit.
        if (leaf!=='config.json' && !await size(file)) return;
        const configFile=leaf==='config.json' ? await json(file):null;
        const mistral=Array.isArray(configFile?.architectures) && rules.mistralrsArchitectures?.includes(configFile.architectures[0]);
        const backend=leaf.endsWith('.basalt')?variant:leaf==='openvino_model.xml'?'OpenVINO':mistral?'mistral.rs':'Seppia';
        const engine=engines[backend];
        if (!engine || (requested && requested!==backend)) return;
        const realDir=await fs.realpath(dir);
        if ([engine.cwd,path.dirname(engine.exe)].some(folder=>!path.relative(folder,realDir))) return;
        if (mistral && engine.exe.startsWith(realDir+path.sep)) return;
        let data;
        if (/\.(?:basalt|seppia)$/.test(leaf)) data=await pack(file,backend,active);
        else if (leaf==='openvino_model.xml') data=await openvino(dir,await optionalJSON(path.join(dir,'config.json')),active);
        else if (configFile) data=await safetensors(dir,configFile,active,mistral);
        else if (leaf.endsWith('.gguf') && gguf?.size && gguf.path===file) {
            const name=path.parse(file).name.replace(/-\d{5}-of-\d{5}$/i,'');
            if (seppiaModel([name,gguf.modelName])) data={name,size:gguf.size,capabilities:gguf.capabilities,reasoningLevels:gguf.reasoningLevels,defaultReasoningLevel:gguf.defaultReasoningLevel,
                maxContext:gguf.maxContext,quant:gguf.quant || gguf.ggufQuant};
        }
        if (!active() || !data) return;
        const {config={},name,visionTower,...meta}=data;
        const alias=name.trim().replace(/[^\p{L}\p{N}_.-]+/gu,'-').replace(/^[_.-]+|[_.-]+$/g,'');
        if (!alias || alias.length>255) return;
        // A generic folder can hide a model ID. Never use the training path as a launch alias.
        if (['config.json','openvino_model.xml'].includes(leaf) &&
            (isEngineName(alias) || /^(?:models?|weights|checkpoint|export|[a-f0-9]{32,64})$/i.test(alias))) {
            for (const value of [config._name_or_path,config.name_or_path]) {
                const repo=typeof value==='string' && value.match(/^(?:[a-z0-9][a-z0-9_.-]{0,95}\/)?([a-z0-9][a-z0-9_.-]{0,191})$/i)?.[1];
                if (repo && /[a-z]/i.test(repo) && /\d/.test(repo) && !isEngineName(repo) && !/^[a-f0-9]{32,64}$/i.test(repo)) {
                    meta.modelName=repo;
                    break;
                }
            }
        }
        if ((configFile || leaf==='openvino_model.xml') && !supportsChat(config,meta.modelName ?? name)) return;
        const maxContext=validLimit(data.maxContext) ? data.maxContext:contextLimit(config) ?? undefined;
        detectTags(meta,config);
        if (!meta.quant) meta.quant=configuredQuant(config) || undefined;
        let details=config;
        if (!mistral && (configFile || leaf==='openvino_model.xml')) {
            const tokenizer=await optionalJSON(path.join(dir,'tokenizer_config.json'),4*MiB).catch(()=>null);
            const standalone=await templateFile(dir).catch(()=>null);
            const tools=await templateFile(dir,'chat_templates/tool_use.jinja').catch(()=>null);
            const main=standalone || chatTemplate(tokenizer?.chat_template,!tools) || chatTemplate(config.chat_template,!tools);
            details={type:'llm',...config,chat_template:[main,tools].filter(Boolean).join('\n') || undefined};
            meta.capabilities=runtimeCapabilities(backend,features(details));
        }
        if (meta.reasoningLevels===undefined) {
            meta.reasoningLevels=reasoningLevels(details);
            if (meta.reasoningLevels) meta.defaultReasoningLevel=defaultReasoningLevel(details,meta.reasoningLevels);
        }
        if (visionTower===false && meta.capabilities) meta.capabilities=meta.capabilities.filter(label=>label!=='视觉');
        return {backend,file,...engine,name:alias,capabilities:['文本'],...meta,maxContext};
    } catch {return;}
}

function offline(env) {
    for (const key of Object.keys(env)) {
        if (/^(?:BASALT_|SEPPIA_|OVMS_|MISTRALRS_|PYTHON(?:PATH|HOME|STARTUP)$|HF_TOKEN$|HUGGING_FACE_HUB_TOKEN$)|_PROXY$/i.test(key)) delete env[key];
    }
    Object.assign(env,{NO_PROXY:'*',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1'});
}

// Probe only on launch, while a previously selected model is still available.
async function supportsMistral(plan,source,signal) {
    const env={...source};
    offline(env);
    const options={env,cwd:plan.cwd,signal,windowsHide:true,timeout:4000,maxBuffer:256*1024};
    return new Promise(resolve=>execFile(plan.exe,['serve','--help'],options,(error,stdout)=>{
        if (error) return resolve(false);
        const flags=new Set(stdout.split(/[\s,=]+/));
        resolve(['--model-id','--format','--host','--port','--max-model-len','--max-seqs','--no-ui','--token-source']
            .every(flag=>flags.has(flag)));
    }));
}

async function prepare(track,plan,env) {
    track.signal?.throwIfAborted();
    const {file,name,backend}=plan,dir=path.dirname(file),port=String(track.port),host='127.0.0.1';
    offline(env);
    if (basalt(backend)) {
        // With no bundled .venv, basalt.exe searches PATH for Python.
        for (const key of Object.keys(env).filter(k=>/^path$/i.test(k))) {
            const paths=env[key].split(path.delimiter).map(p=>p.trim().replace(/^"|"$/g,''));
            const safe=await Promise.all(paths.map(async p=>{
                if (!local(p) || store.test(p)) return;
                const real=await fs.realpath(p).catch(()=>null);
                if (local(real) && !store.test(real) && path.relative(dir,real)) return p;
            }));
            env[key]=safe.filter(Boolean).join(path.delimiter);
        }
    }
    const ctx=String(Math.min(track.ctx,plan.maxContext || track.ctx));
    if (backend==='mistral.rs') {
        return ['serve','-m',dir,'--format','plain','--host',host,'-p',port,
            '--max-model-len',ctx,'--max-seqs','1','--no-ui','--token-source','none'];
    }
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
    if (basalt(backend)) return ['serve','--model',file,'--alias',name,'--max-context',ctx,...shared];
    return ['serve',path.basename(file).toLowerCase()==='config.json'?dir:file,'--model-id',name,'--ctx',ctx,...shared,
        '--cors-origin','off','--admin-api-key-file',auth,'--log-level','OFF'];
}

module.exports={discover,inspect,prepare,supportsMistral,validLimit,contextLimit,tensorHeader,json,local,store};
