'use strict';

// All service requests are made from the main process to fixed loopback addresses.
// Model paths and command lines never come directly from the renderer.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const {randomBytes,createHash} = require('node:crypto');
const {spawn,execFile} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const portsAPI=require('./ports.cjs');
const {Activation,waitForExit}=require('./lifecycle.cjs');
const strata=require('./strata.cjs');
const {OL,LIVE,LM,GG,API,ST,apiLabels,managed,readMetadata,entry,cleanName,key,validLimit,contextLimit,rules:{ggufTypes}}=require('./model-metadata.cjs');
const {ggufHeader,readGGUF,inspectGGUF,ggufTitle,nonChatName,auxiliary}=require('./gguf.cjs');
const images=require('./images.cjs');
const direct=require('./engines.cjs');
const {locations,localPath}=require('./discovery.cjs');
const {LANShare,openLocal,RequestError,NoticeError,generationIdleMs,alias,network,sharePort,multilineJSON}=require('./lan.cjs');
const {UsageBook,ReplyUsage}=require('./usage.cjs');
const HOST = '127.0.0.1';
const catalogVersion=5;
const forks=require('./forks.cjs');
const infer=require('./inferssd.cjs');
const profileEngines=new Map([[ST,strata],['PolyStrata',forks],['ProjectMaya',forks]]);
const profileAPI=kind=>profileEngines.has(apiLabels.get(kind));
const idleOptions=[5,15,30,60];
const llamaAPI=engine=>engine==='llama.cpp' || engine==='llamafile';
const fileEngines=new Set(['InferSSD','Basalt-Ada','mistral.rs']);
const saveError = '未能保存模型偏好，请检查应用数据目录权限。';
const interruptedReply = '模型回复中断，请重试。';
const authError='本机引擎拒绝接入 请选本地模型启动';
const authVariables=new Map([['polystrata','STRATA_API_KEY'],['projectmaya','MAYA_API_KEY'],
    ['basalt-ada','BASALT_ADA_API_KEY'],['inferssd','LLAMA_API_KEY']]);
const validServiceKey=value=>typeof value==='string' && /^[!-~]{1,4096}$/.test(value);
const serviceStatus=m=>String(m.status?.value ?? m.status ?? m.state ?? '').toLowerCase();
function loadedService(m) {
    return localChat(m) && !m.alias_of && m.is_loaded!==false && m.is_ready!==false &&
        ['','loaded','ready','running','active','serving'].includes(serviceStatus(m));
}
function mistralModels(items) {
    // /v1/models lists a virtual "default" before the real ID, without an alias_of field.
    if (!Array.isArray(items)) return [];
    const models=items.filter(m=>m && !m.alias_of);
    const named=models.filter(m=>m.id!=='default');
    return named.length ? named:models;
}
async function mistralOperation(port,id,signal,operation='status') {
    const result=await request(port,'/v1/models/'+operation,{model_id:id},{signal,timeout:operation==='status'?4000:15000});
    return !result.error && result.model_id===id ? result.status:undefined;
}
async function mistralControl({port,signal,item},{instance,observed}) {
    const listing=await request(port,'/v1/models',null,{signal,timeout:2000});
    const rows=mistralModels(listing.data);
    if (rows.length!==1 || rows[0].id!==instance || !localPath(instance) ||
        key(path.join(instance,'config.json'))!==key(path.normalize(item.path)))
        throw new NoticeError('运行模型已变化 请刷新模型列表');
    if (observed && !loadedService(rows[0])) throw new NoticeError('模型已停止运行');
    if (serviceStatus(rows[0])!=='loaded' || !(await fsp.stat(item.path).catch(()=>null))?.isFile()) return;
    const handle=await portsAPI.acquireControl(port,'mistralrs');
    if (!handle) return;
    const status=await mistralOperation(port,instance,signal).catch(()=>null);
    if (observed && (status==='unloaded' || status==='reloading')) throw new NoticeError('模型已停止运行');
    if (status==='loaded') return handle;
}
function memoryPressure() {
    // On Windows libuv reports ullAvailPhys, including immediately reusable standby pages.
    try {
        const total=os.totalmem(),available=os.freemem();
        if (Number.isSafeInteger(total) && Number.isSafeInteger(available) && available>0 && available<=total) {
            const limit=Math.min(total*0.03,512*2**20);
            if (available<=limit) return 'low';
            if (available>=limit*2) return 'normal';
        }
    } catch {}
    return '';
}
const modelOrder = new Intl.Collator('zh-CN',{numeric:true});
// Only display our own short messages, never file paths or raw service errors.
const errorText = e => {
    if (e instanceof NoticeError) return e.message;
    if (e?.code === 'ECONNREFUSED') return '无法连接本机服务，请启动引擎后刷新。';
    if (e?.code === 'ENOENT') return '找不到本机引擎或模型，请检查路径后刷新。';
    if (e?.code === 'EADDRINUSE') return '本地端口被占用，请释放后重试。';
    if (e?.code === 'EACCES' || e?.code === 'EPERM') return '无法访问本机资源，请检查权限后重试。';
    return '操作未完成，请检查模型和本机引擎后重试。';
};

// Keep the SKU (including X3D, HX, v4, etc.) in both the picker and its tooltip.
function processorModel() {
    return (os.cpus()[0]?.model || '')
        .replace(/\((?:R|TM)\)|[®™]/gi,'')
        .replace(/^\s*\d+(?:st|nd|rd|th)\s+Gen(?:eration)?\s+/i,'')
        .replace(/\s+(?:@|\d+(?:\.\d+)?\s*[GM]Hz\b|\d+[- ]+Cores?\b|(?:with|w\/)\s+Radeon\b|Stepping\s+\d+).*/i,'')
        .replace(/\s+-\s+Qualcomm\s+Oryon.*/i,'')
        .replace(/\bCPU\b/gi,'').replace(/\s+Processor\s*$/i,'')
        .replace(/\s+/g,' ').trim();
}

async function readObject(file,manifest=false) {
    try {
        const stat = await fsp.stat(file);
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return null;
        const raw=await fsp.readFile(file);
        const data=JSON.parse(raw.toString('utf8'));
        return manifest ? {data,digest:createHash('sha256').update(raw).digest('hex')}:data;
    } catch {return null;}
}

function contextOptions(limit) {
    // Preferences are in K, including a fractional K for an exact non-round maximum.
    const max=(limit ?? 65536)/1024, sizes=[];
    for (let k=8; k<max; k*=2) sizes.push(k);
    return [...sizes,max];
}

function ollamaWeights(layers) {
    return layers.find(l=>l?.mediaType==='application/vnd.ollama.image.model') ||
        layers.find(l=>/\.gguf$/i.test(l?.name) && !auxiliary.test(l.name));
}

function directModel(plan,gguf) {
    const m=entry(plan.backend,plan.name,plan.file,plan.size);
    if (plan.modelName) m.modelName=plan.modelName;
    m.maxContext=plan.maxContext;
    m.quant=plan.quant;
    m.capabilities=plan.capabilities?.length ? plan.capabilities:['文本'];
    if (plan.backend==='mistral.rs') m.format='SAFETENSORS';
    if (gguf) {
        m.format='GGUF';
        m.ggufQuant=gguf.ggufQuant;
        m.modelName=gguf.modelName;
    }
    return readMetadata(m);
}

async function diskModels(roots, active, home, env, indexed, incomplete, installed) {
    const entries = new Map(), visited = new Set(), seenFiles = new Set();
    // A manual addition should not validate weights in every other Strata library.
    const folder=!indexed && await fsp.realpath(roots[0]).catch(()=>null);
    const target=indexed ? undefined:file=>folder && file.startsWith(key(folder)+path.sep);
    const plans=await strata.catalog(home,env,ggufHeader,active,target);
    const profiles=await forks.catalog(home,env,ggufHeader,active,target);
    for (const plan of profiles.values()) if (plan && cleanName(plan.name)) {
        const m=entry(plan.backend,plan.name,plan.file,plan.size);
        m.maxContext=plan.maxContext;
        m.quant=plan.quant;
        entries.set(m.id,readMetadata(m,{type:'llm',vision_config:plan.vision}));
    }
    let remaining=100000;
    const imageRuntimes=new Map();
    const safetensors=installed.Seppia || installed['mistral.rs'];
    const headers={weights:2048,image:256,Basalt:256,Seppia:256,OpenVINO:256,safetensors:256};
    function candidate(name) {
        if (images.candidate(name)) return 'image';
        if (/\.(?:gguf|strata)$/i.test(name)) return 'weights';
        if ((installed.Basalt || installed['Basalt-Ada']) && /\.basalt$/i.test(name)) return 'Basalt';
        if (installed.Seppia && /\.seppia$/i.test(name)) return 'Seppia';
        if (safetensors && /^config\.json$/i.test(name)) return 'safetensors';
        if (installed.OpenVINO && /^openvino_model\.xml$/i.test(name)) return 'OpenVINO';
    }
    async function add(file) {
        const leaf=path.basename(file),kind=candidate(leaf);
        if (!active() || !headers[kind]) return;
        const real=await fsp.realpath(file).catch(()=>null);
        if (!localPath(real)) return;
        // Two HF snapshots can link to the same config blob but different weights.
        const identity=key(/\.(?:json|xml)$/i.test(leaf) ? file:real);
        if (seenFiles.has(identity)) return;
        const plan=plans.get(key(real));
        if (!plan && profiles.has(key(real))) return;
        if (!plan && /-((?!00001)\d{5})-of-\d{5}\.gguf$/i.test(file)) return;
        headers[kind]--;
        let m;
        if (kind==='image') {
            m=await images.inspect(file,active);
            if (!m || !active()) return;
            if (!imageRuntimes.has(m.backend))
                imageRuntimes.set(m.backend,await images.runtime(home,env,m.backend));
            if (!imageRuntimes.get(m.backend)) return incomplete(m.backend);
        } else if (plan) {
            m=entry(ST,plan.name,file,plan.size);
            m.maxContext=plan.maxContext;
            m.quant=plan.quant;
            readMetadata(m,{type:'llm',vision_config:plan.vision});
        } else if (plan===null || strata.prepared.test(real) || /\.strata$/i.test(file)) {
            return incomplete();
        } else {
            if (/\.gguf$/i.test(leaf)) {
                m=await inspectGGUF(file,active).catch(()=>null);
                if (!m) return;
            }
            const engines=kind==='Basalt' ? ['Basalt','Basalt-Ada'].filter(k=>installed[k]):
                m ? ['Seppia','InferSSD'].filter(k=>installed[k]):[kind];
            for (const backend of engines) {
                const engine=backend==='InferSSD'?infer:direct;
                const plan=await engine.inspect(file,installed,m,active,kind==='safetensors' ? undefined:backend);
                if (!plan || !cleanName(plan.name)) continue;
                const variant=directModel(plan,m);
                seenFiles.add(identity);
                entries.set(variant.id,variant);
            }
        }
        if (m) {seenFiles.add(identity);entries.set(m.id,m);}
    }
    async function walk(dir, depth, manifests) {
        if (depth>10 || !active() || visited.size>=4096 || remaining<=0) return;
        const real=await fsp.realpath(dir).catch(()=>null);
        if (!localPath(real) || real===path.parse(real).root) return;
        const visitKey = key(real);
        if (visited.has(visitKey)) return;
        visited.add(visitKey);
        if (dir===manifests) {
            const blobs=await fsp.stat(path.join(path.dirname(dir),'blobs')).catch(()=>null);
            if (!blobs?.isDirectory()) return;
        }
        const children=await fsp.opendir(dir).catch(()=>null);
        if (!children) return;
        for await (const child of children) {
            if (!active() || --remaining<0) return;
            const file = path.join(dir, child.name);
            if (child.isDirectory()) {
                if (child.name.startsWith('.') || ['blobs','venv','node_modules'].includes(child.name)) continue;
                const base = /^manifests(-v2)?$/i.test(child.name) ? file : manifests;
                await walk(file, depth+1, base).catch(()=>{});
                continue;
            }
            if (!manifests) {
                // Match the indexer: only probe a config next to weights or a shard index.
                if (safetensors && /^model\.safetensors(?:\.index\.json)?$/i.test(child.name))
                    await add(path.join(dir,'config.json'));
                else if (!/^config\.json$/i.test(child.name) && candidate(child.name)) await add(file);
                continue;
            }
            if (!child.isFile()) continue;
            const parts = path.relative(manifests, file).split(path.sep);
            if (parts.length < 4) continue;
            const repo = path.dirname(manifests);
            const tag = parts.pop();
            if (['registry.ollama.ai','registry.ollama.com','ollama.com'].includes(parts[0])) {
                parts.shift();
                if (parts[0] === 'library') parts.shift();
            }
            const name = parts.join('/') + ':' + tag;
            if (!cleanName(name)) continue;
            const parsed=await readObject(file,true);
            const manifest=parsed?.data;
            if (!Array.isArray(manifest?.layers) || !manifest.layers.length || manifest.layers.length>20000 || /^mlx$/i.test(manifest.runner) ||
                manifest.remote_host || manifest.remote_model) continue;
            const blob=layer=>typeof layer?.digest==='string' && /^sha256:[0-9a-f]{64}$/i.test(layer.digest) ?
                path.join(repo, 'blobs', layer.digest.replace(':','-')) : null;
            const config=blob(manifest.config);
            const info=config ? await readObject(config):null;
            if ((config && !info) || /^mlx$/i.test(info?.runner) || info?.remote_host || info?.remote_model ||
                (Array.isArray(info?.capabilities) && info.capabilities.length && !info.capabilities.includes('completion'))) continue;
            // /api/tags includes the configuration blob in the total size.
            const bytes = manifest.layers.reduce((s,l)=>s+(Number(l?.size)||0), Number(manifest.config?.size)||0);
            const m = entry(OL, name, repo, bytes);
            m.manifest={file,digest:parsed.digest};
            const main=blob(manifest.layers.find(l=>l?.name==='config.json'));
            const primary=main && await readObject(main);
            if (primary) readMetadata(m,primary);
            if (info) readMetadata(m,info);
            m.maxContext=contextLimit(primary) ?? contextLimit(info);
            if (/^gguf$/i.test(info?.model_format || manifest.format) && !ollamaWeights(manifest.layers)) continue;
            if (!entries.has(m.id) && await localRepository(m,parsed,()=>active() && --remaining>=0)) entries.set(m.id,readMetadata(m));
        }
    }
    // A full search includes weights registered outside indexed libraries. An
    // explicit folder search must not pull in models from unrelated folders.
    if (indexed) for (const plan of plans.values()) if (plan) await add(plan.file);
    for (const p of roots) {
        if (!localPath(p)) continue;
        const root = path.resolve(p);
        const base=/^manifests(?:-v2)?$/i.test(path.basename(root)) ? root:null;
        if (root !== path.parse(root).root) await walk(root,0,base).catch(()=>{});
        if (!active()) return [];
    }
    for (const file of indexed || []) {
        if (!active()) return [];
        await add(file);
    }
    return [...entries.values()];
}

function digestOf(item) {
    return typeof item.digest==='string' ? item.digest.toLowerCase().replace(/^sha256:/,''):undefined;
}

function conversationId(item) {
    const digest=item?.manifest?.digest;
    // Usage may also be linked by size. Sharing a private conversation requires the exact manifest.
    const disk=item?.backend===OL ? item.id:item?.backend===LIVE && item.digest===digest && item.usageID;
    if (!disk || !/^[0-9a-f]{64}$/.test(digest)) return item?.id;
    return createHash('sha256').update(disk+'\0'+digest).digest('hex');
}

// Only the exact manifest can authorize reusing another process or falling back to disk.
async function localRepository(item,manifest,active=()=>true) {
    const {file,digest}=item.manifest || {};
    if (!localPath(file) || !digest) return;
    const pos=file.search(/[\\/]manifests(?:-v2)?[\\/]/i);
    if (pos<0) return;
    const root=path.parse(file).root;
    const repo=pos<root.length ? root:file.slice(0,pos);
    if (entry(OL,item.name,repo).id!==(item.usageID || item.id)) return;
    const parsed=manifest || await readObject(file,true);
    if (parsed?.digest!==digest || /^mlx$/i.test(parsed.data?.runner) ||
        !Array.isArray(parsed.data?.layers) || !parsed.data.layers.length || parsed.data.layers.length>20000) return;
    // A template, projector or tokenizer alone cannot be loaded. Recheck cached entries at launch.
    const weights=ollamaWeights(parsed.data.layers);
    if (!weights && !parsed.data.layers.some(l=>l?.mediaType==='application/vnd.ollama.image.tensor' || /\.safetensors$/i.test(l?.name))) return;
    const parts=parsed.data.config ? [parsed.data.config,...parsed.data.layers]:parsed.data.layers;
    for (const part of parts) {
        if (!active() || typeof part?.digest!=='string' || !/^sha256:[0-9a-f]{64}$/i.test(part.digest)) return;
        const blob=path.join(repo,'blobs',part.digest.replace(':','-'));
        const stat=await fsp.stat(blob).catch(()=>null);
        if (!stat?.isFile() || !stat.size || (part.size!=null && stat.size!==part.size)) return;
        if (part===weights) {
            const header=await ggufHeader(blob).catch(()=>null);
            if (!header || !readGGUF(header,stat.size,manifest ? item:{...item})) return;
        }
    }
    return repo;
}

function localChat(item) {
    const output=item?.architecture?.output_modalities ?? item?.output_modalities;
    if (Array.isArray(output) && output.length && !output.some(o=>typeof o==='string' && o.toLowerCase()==='text')) return false;
    const excluded=/^(?:(?:text[-_])?embeddings?|feature[-_]extraction|decision|rerank(?:er|ing)?|tts|asr|speech[-_]to[-_]text|automatic[-_]speech[-_]recognition|text[-_]to[-_](?:speech|image)|image[-_]generation|transcription)$/i;
    if (excluded.test(item?.type) || excluded.test(item?.task) ||
        (Array.isArray(item?.capabilities) && item.capabilities.length && item.capabilities.every(c=>excluded.test(c))) ||
        /^(?:failed|error)$/i.test(item?.status?.value ?? item?.status ?? item?.state)) return false;
    if ((profileAPI(item?.apiEngine) || profileAPI(item?.owned_by)) && item.alias_of) return false;
    if (typeof item?.id==='string' && nonChatName.test(path.win32.basename(item.id))) {
        const hints=[item.type,item.task].concat(Array.isArray(item.capabilities) ? item.capabilities:[]);
        if (!hints.some(v=>typeof v==='string' && /^(?:llm|chat|completion|chat[-_]completion|text[-_]generation)$/i.test(v))) return false;
    }
    return item && cleanName(item.id) && item.id.length<=512 && !item.remote_host && !item.remote_model &&
        item.owned_by!=='glimmer' && (!item.object || item.object==='model');
}
function apiOwner(item) {
    const owner=item.owned_by;
    if (typeof owner!=='string' || !owner) return '';
    return /^[\w.-]{1,64}$/.test(owner) ? owner:'#'+createHash('sha256').update(owner).digest('hex');
}
function apiID(item) {
    // Manual endpoints remain pinned. A named engine can move only when its
    // model ID and owner are unambiguous across the active instances.
    const source=item.apiEngine ? [item.apiEngine,item.owner,item.scoped?item.servicePort:''].join(':'):item.servicePort;
    return [API,source,item.name].join('|');
}
function combine(files, api, studio, compatible, previous=[]) {
    const models = new Map(files.map(m=>[m.id, m]));
    // Compatibility listings can omit the native endpoint's remote and embedding flags.
    const nativePorts=new Set([...(api?.models || []),...(studio?.models || [])].map(m=>m.servicePort));
    const ollama=(api?.models || []).filter(m=>cleanName(m.name) && !m.remote_host && !m.remote_model && m.size>0 &&
        (!Array.isArray(m.capabilities) || !m.capabilities.length || m.capabilities.includes('completion')));
    const lm=(studio?.models || []).filter(m=>m.type==='llm' && cleanName(m.key) && !m.remote_host && !m.remote_model);
    const scoped=new Set(previous.filter(m=>m.scoped).map(m=>m.id));
    const olByName=Map.groupBy(ollama,m=>m.name);
    const lmByName=Map.groupBy(lm,m=>m.key);
    function setService(m,item,multiple) {
        m.servicePort=item.servicePort;
        // Preserve a port-scoped identity if another server with the same name disappears.
        const scopedID=[m.backend,item.servicePort,m.name].join('|');
        if (multiple || scoped.has(scopedID)) {
            m.scoped=true;
            m.id=scopedID;
        }
    }
    for (const item of ollama) {
        const m = entry(LIVE, item.name, '', item.size);
        setService(m,item,olByName.get(m.name).length>1);
        m.digest=digestOf(item);
        m.maxContext=contextLimit(item);
        models.set(m.id,readMetadata(m,item));
    }
    // Also match a manually added folder against already discovered local services.
    const disk=Map.groupBy(files.filter(m=>m.backend===OL),m=>m.name);
    const live=Map.groupBy([...models.values()].filter(m=>m.backend===LIVE),m=>m.name);
    for (const [name,services] of live) {
        const copies=disk.get(name);
        if (!copies) continue;
        for (const m of services) {
            const matches=copies.filter(d=>d.size===m.size && (!m.digest || d.manifest?.digest===m.digest));
            if (matches.length!==1 || services.filter(s=>s.size===m.size &&
                    (!s.digest || matches[0].manifest?.digest===s.digest)).length!==1) continue;
            const [copy]=matches;
            // A detached repository can be relinked only by an exact digest, never by size alone.
            if (m.usageID && m.usageID!==copy.id && (m.manifest || !m.digest)) continue;
            models.delete(copy.id);
            m.usageID=copy.id;
            if (m.digest) m.manifest=copy.manifest;
            if (!m.capabilities.length) m.capabilities=copy.capabilities;
            m.quant ||= copy.quant;
            m.ggufQuant ||= copy.ggufQuant;
            m.dflash ||= copy.dflash;
            m.maxContext=copy.maxContext ?? m.maxContext;
            readMetadata(m);
        }
    }
    // /api/tags may omit details already fetched by /api/show. Never reuse disk links or identities.
    for (const cached of previous) {
        if (cached.backend!==LIVE || !cached.digest) continue;
        const m=live.get(cached.name)?.find(item=>item.servicePort===cached.servicePort &&
            item.size===cached.size && item.digest===cached.digest);
        if (!m) continue;
        if (!m.maxContext && validLimit(cached.maxContext)) m.maxContext=cached.maxContext;
        if (!m.capabilities.length) m.capabilities=cached.capabilities;
        if (!m.quant && cached.quant) m.quant=cached.quant;
        if (!m.ggufQuant && cached.ggufQuant) m.ggufQuant=cached.ggufQuant;
        if (m.dflash==null && cached.dflash===true) m.dflash=true;
        readMetadata(m);
    }
    for (const item of lm) {
        const m = entry(LM, item.key, '', item.size_bytes);
        setService(m,item,lmByName.get(m.name).length>1);
        m.maxContext=contextLimit(item);
        models.set(m.id,readMetadata(m,item));
    }
    const apis=(compatible?.models || []).filter(item=>localChat(item) && !nativePorts.has(item.servicePort));
    const installed=files.filter(m=>profileEngines.has(m.backend));
    const profileKey=m=>m.apiEngine+'|'+m.id;
    const strataPorts=Map.groupBy(apis.filter(item=>profileAPI(item.apiEngine)),profileKey);
    const bySource=Map.groupBy(apis,item=>[item.apiEngine,apiOwner(item),item.id].join('|'));
    for (const records of bySource.values()) for (const item of records) {
        if (profileAPI(item.apiEngine) && strataPorts.get(profileKey(item))?.length===1 &&
            installed.filter(m=>m.backend===apiLabels.get(item.apiEngine) && m.name===item.id).length===1) continue;
        const m=entry(API,item.id);
        if (path.win32.isAbsolute(item.id) || /\.gguf$/i.test(item.id)) {
            const parts=item.id.split(/[\\/]+/).filter(Boolean);
            const snapshot=parts.at(-2)==='snapshots' && parts.at(-3)?.startsWith('models--');
            m.modelName=(snapshot && parts.at(-3).split('--').at(-1)) || ggufTitle(item.id) || undefined;
        }
        m.servicePort=item.servicePort;
        m.owner=apiOwner(item);
        if (item.apiEngine) {
            m.apiEngine=item.apiEngine;
            m.scoped=records.length>1 || scoped.has(apiID({...m,scoped:true}));
        }
        m.id=apiID(m);
        m.maxContext=contextLimit(item);
        models.set(m.id,readMetadata(m,item));
    }
    return [...models.values()].sort((a,b)=>modelOrder.compare(a.modelName || a.name,b.modelName || b.name) || a.backend.localeCompare(b.backend));
}

// Each request owns a fresh socket. Never follow redirects, proxy, or trust model-provided hosts.
function request(port, route, body, {signal, timeout=240000, stream, upstreamKey}={}) {
    return new Promise((resolve,reject)=>{
        const headers=body ? {'Content-Type':'application/json'} : {};
        if (upstreamKey) headers.Authorization='Bearer '+upstreamKey;
        const req = http.request({host:HOST, family:4, port, path:route, agent:false, signal,
            method: body ? 'POST':'GET', headers
        }, async res=>{
            try {
                const ok = res.statusCode === 200;
                let buffer='',document;
                res.setEncoding('utf8');
                for await (const part of res) {
                    buffer += part;
                    if (buffer.length > 16*1024*1024) throw new NoticeError('本机服务返回内容过大。');
                    // Inspect the first complete line only. Engines can label NDJSON as JSON
                    // or ignore stream:true and send a pretty-printed object without a MIME type.
                    if (ok && stream && !document && part.includes('\n')) {
                        document??=multilineJSON(buffer);
                        if (document!==false) continue;
                        const lines = buffer.split('\n'); buffer = lines.pop();
                        for (const line of lines) if (stream(line)) return resolve();
                    }
                }
                if (ok && stream) {
                    if (buffer.trim() && stream(buffer)) return resolve();
                    if (stream.finished) return resolve();
                    throw new NoticeError(interruptedReply);
                }
                let parsed;
                try {parsed = JSON.parse(buffer);} catch {}
                if (!ok || !parsed) throw Object.assign(new NoticeError([401,403].includes(res.statusCode) ? authError:
                    '本机服务未正常响应，请检查模型与引擎。'),{statusCode:res.statusCode});
                resolve(parsed);
            } catch (e) {reject(e);}
        });
        req.setTimeout(timeout,()=>req.destroy(new NoticeError('本机模型响应超时。')));
        req.on('error',reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}

async function freePort(start,preferred,locked,excluding) {
    const reserved=port=>excluding instanceof Set ? excluding.has(port):port===excluding;
    if (locked && reserved(preferred)) throw new NoticeError('本地端口 '+preferred+' 被占用 请释放后重试');
    const candidates=new Set([preferred,...Array.from({length:91},(_,i)=>start+i)]);
    for (const port of candidates) {
        if (reserved(port) || !portsAPI.valid(port)) continue;
        const available = await new Promise(resolve=>{
            const server=net.createServer();
            server.once('error',()=>resolve(false));
            server.listen(port,HOST,()=>server.close(()=>resolve(true)));
        });
        if (available) return port;
        if (locked) throw new NoticeError('本地端口 '+port+' 被占用，请释放后重试。');
    }
    throw new NoticeError('没有可用的本地端口。');
}

function findEngine(backend, resources, env) {
    const exe=backend===GG ? 'llama-server.exe':'ollama.exe';
    const packaged=[path.join(resources,'Engine'),path.join(resources,'Engine',backend===GG?'llama.cpp':'Ollama')];
    if (backend===GG) {
        packaged.push(path.join(resources,'Engine','Ollama','lib','ollama'));
        if (env.LOCALAPPDATA) packaged.push(path.join(env.LOCALAPPDATA,'Programs','Ollama','lib','ollama'));
        if (env.ProgramFiles) packaged.push(path.join(env.ProgramFiles,'Ollama','lib','ollama'));
    }
    const dirs=backend===GG ? packaged : [];
    const product=backend===GG ? 'llama.cpp':'Ollama';
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA,'Programs',product));
    if (env.ProgramFiles) dirs.push(path.join(env.ProgramFiles,product));
    const scoop=env.SCOOP || (env.USERPROFILE && path.join(env.USERPROFILE,'scoop'));
    if (scoop) dirs.push(path.join(scoop,'apps',product,'current'));
    for (const folder of (env.PATH || env.Path || '').split(path.delimiter)) {
        dirs.push(folder.replace(/^"|"$/g,''));
    }
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA,'Microsoft','WinGet','Links'));
    if (backend===OL) dirs.push(...packaged);
    for (const dir of dirs) {
        if (!localPath(dir)) continue;
        const full=path.join(dir,exe);
        try {
            const stat=fs.statSync(full);
            if (!stat.isFile() || stat.size<2) continue;
            fs.accessSync(full,fs.constants.X_OK);
            if (process.platform==='win32') {
                const fd=fs.openSync(full,'r'),signature=Buffer.alloc(2);
                try {fs.readSync(fd,signature);} finally {fs.closeSync(fd);}
                if (signature.toString()!=='MZ') continue;
            }
            return full;
        } catch {}
    }
    if (backend===GG) throw new NoticeError('未找到 llama-server.exe，请检查 llama.cpp。');
    throw new NoticeError('未找到 Ollama，请安装或启动后刷新。');
}

class Backend {
    constructor({dataDir, safeStorage, loginItem, resourcesDir=process.resourcesPath||__dirname, notify=()=>{},
        home=os.homedir(), env=process.env, ports={ollama:11434,studio:1234}}) {
        this.path=path.join(dataDir,'local-models.json');
        this.keyPath=path.join(dataDir,'share-key.bin');
        this.oneKeyPath=path.join(dataDir,'one-share-key.bin');
        this.safeStorage=safeStorage;
        this.loginItem=loginItem;
        this.resources=resourcesDir;
        this.notify=notify;
        this.usage=new UsageBook(dataDir,home,env,notify);
        this.home=home;
        this.env=env;
        this.ports=ports;
        let saved;
        try {saved=JSON.parse(fs.readFileSync(this.path,'utf8'));} catch {}
        // Older preferences used zero for off and a positive duration for on.
        const hasIdleMinutes=idleOptions.includes(saved?.idleMinutes);
        this.imageSettings=new Map(Array.isArray(saved?.imageSettings) ? saved.imageSettings.filter(Array.isArray):[]);
        this.contexts=new Map(Array.isArray(saved?.contexts) ? saved.contexts.filter(Array.isArray) : []);
        this.sharedModels=new Set(Array.isArray(saved?.sharedModels) ? saved.sharedModels.filter(id=>typeof id==='string') : []);
        // Read historical OpenCode totals only up to the first version with direct metering.
        this.usage.legacyBefore=Number.isSafeInteger(saved?.legacyBefore)?saved.legacyBefore:Date.now();
        this.enginePort=portsAPI.valid(saved?.enginePort)?saved.enginePort:null;
        this.sharePort=saved?.sharePort;
        this.hasShareKey=saved?.hasShareKey===true;
        this.oneSharePort=saved?.oneSharePort===this.sharePort ? undefined:saved?.oneSharePort;
        this.hasOneShareKey=saved?.hasOneShareKey===true;
        this.networkError=this.oneNetworkError='';
        this.lastId=saved?.lastId;
        this.lastName=saved?.lastName;
        this.recent=Array.isArray(saved?.recentModels) ? saved.recentModels.filter(id=>typeof id==='string').slice(0,12):[];
        this.connectOnInit=saved?.autoConnect===true && this.lastId;
        this.histories=new Map();
        this.albums=new Map();
        try {images.History.cleanSessions(dataDir);} catch {} // Retry inaccessible remnants on next launch.
        this.revision=0;
        const catalog=Array.isArray(saved?.catalog) && saved.catalog.every(m=>m && cleanName(m.name) &&
            (m.modelName===undefined || ([GG,API,'Seppia','OpenVINO','InferSSD','mistral.rs'].includes(m.backend) && cleanName(m.modelName) && m.modelName.length<=512)) &&
            (m.ggufQuant===undefined || ggufTypes.includes(m.ggufQuant)) &&
            [LIVE,OL,GG,...profileEngines.keys(),LM,API,...managed,...images.backends].includes(m.backend) && (m.backend!==API || portsAPI.valid(m.servicePort)) &&
            ([GG,OL,...profileEngines.keys(),...managed,...images.backends].includes(m.backend) ? localPath(m.path):m.path==='') &&
            (!m.scoped || ([LIVE,LM,API].includes(m.backend) && portsAPI.valid(m.servicePort))) &&
            (!m.apiEngine || (m.backend===API && apiLabels.has(m.apiEngine))) &&
            m.id===(m.backend===API ? apiID(m):[m.backend,m.scoped ? m.servicePort:key(m.path),m.name].join('|')) &&
            Array.isArray(m.badges) && Array.isArray(m.capabilities))
            ? saved.catalog.map(m=>readMetadata(m)):null;
        // Keep explicitly added ports even when a manual refresh finds their service offline.
        const portsSaved=Array.isArray(saved?.apiPorts) ? saved.apiPorts :
            (catalog || []).filter(m=>m.backend===API && !m.apiEngine).map(m=>m.servicePort);
        this.apiPorts=new Set(portsSaved.filter(portsAPI.valid).slice(-12));
        this.apiRoutes=Array.isArray(saved?.apiRoutes) ? saved.apiRoutes.filter(r=>portsAPI.valid(r?.upstream) &&
            portsAPI.valid(r.proxy) && r.upstream!==r.proxy && typeof r.owner==='string').slice(-12):[];
        // The former unifiedAccess setting only allowed loopback. Preserve its port, never infer LAN consent.
        const oneEnabled=saved?.glimmerOneEnabled===true;
        const oldPort=saved?.glimmerOneEnabled===undefined && saved?.unifiedAccess===true ? saved.unifiedPort:saved?.pendingOnePort;
        this.pendingOnePort=!oneEnabled && portsAPI.valid(oldPort) ? oldPort:undefined;
        this.s={
            catalogReady:catalog!==null && saved?.catalogVersion===catalogVersion,models:catalog || [], selected:null, context:32, actualContext:null, phase:'off', readySince:null, scanning:false, generating:false, apiGenerating:false,
            borrowed:false, folders:Array.isArray(saved?.folders) ? saved.folders.filter(localPath):[],
            endpoint:'http://'+HOST+':'+ports.ollama, error:'', turns:[], replyId:0,
            launchAtLogin:false, autoConnect:saved?.autoConnect===true, hideTrayIcon:saved?.hideTrayIcon===true,
            hideTaskbarIcon:saved?.hideTaskbarIcon===true && saved.hideTrayIcon!==true,
            idleEnabled:hasIdleMinutes && (saved.idleEnabled===undefined || saved.idleEnabled===true),
            idleMinutes:hasIdleMinutes ? saved.idleMinutes:15,sleeping:false,waking:false,
            unifiedAccess:oneEnabled,
            unifiedPort:oneEnabled && portsAPI.valid(saved.unifiedPort) ? saved.unifiedPort:null,
            oneShareEnabled:oneEnabled && saved.oneShareEnabled===true,
            oneSharing:false,oneShareBusy:false,oneShareDevices:0,oneShareURL:'',oneShareModel:'',oneShareError:'',oneShareKeyError:'',
            autoCheckUpdates:saved?.autoCheckUpdates!==false,
            shareEnabled:false, sharing:false, shareBusy:false, shareDevices:0, shareURL:'', shareModel:'', shareError:'', shareKeyError:'',
            hardware:processorModel(), memoryPressure:''
        };
        try {this.s.memoryGB=Math.round(os.totalmem()/2**30);} catch {}
        if (this.s.unifiedPort) this.s.endpoint='http://'+HOST+':'+this.s.unifiedPort;
        try {this.s.launchAtLogin=this.loginItem?.()===true;} catch {}
    }
    syncLoginItem(enabled) {
        if (this.closed) return;
        const error='未能更改开机自启 请检查 Windows 启动应用设置';
        try {
            const actual=this.loginItem?.(enabled)===true;
            if (enabled!==undefined && actual!==enabled) this.push({launchAtLogin:actual,error});
            else if (actual!==this.s.launchAtLogin || enabled!==undefined)
                this.push({launchAtLogin:actual,error:this.s.error===error?'':this.s.error});
        } catch {if (enabled!==undefined) this.push({error});}
    }
    snapshot() {
        // Keep the old catalogue for relinking preferences, never present stale entries during migration.
        const state=structuredClone(this.s.catalogReady ? this.s:{...this.s,models:[]});
        if (this.track?.control) state.controlled=true;
        return state;
    }
    updateBusy() {
        return this.s.generating || this.s.shareBusy || this.s.oneShareBusy || this.s.waking || !!this.track?.parking || !['off','ready'].includes(this.s.phase) ||
            !!(this.activating || this.local?.pending() || this.lan?.jobs.size || this.track?.closeLocal?.busy?.());
    }
    updateNeedsConfirmation(hasDraft) {
        return hasDraft!==false || this.chatDraft===true || this.s.phase!=='off' || this.s.sharing || this.s.oneSharing || this.s.turns.length>0 ||
            [...this.albums.values()].some(album=>album.items.length>0) ||
            [...this.histories].some(([id,turns])=>id!==this.s.conversationId && turns.length>0);
    }
    async usageReport(refresh) {
        const {selected,models}=this.s;
        const matches=models.filter(m=>m.name===selected?.name);
        const ollama=matches.filter(m=>m.backend===OL || m.backend===LIVE);
        const external=(selected?.backend===LIVE && !selected.scoped) || (selected?.backend===OL && ollama.length===1);
        const data=external && !this.closed ? await this.usage.readExternal(selected.name,refresh):null;
        return this.usage.snapshot(selected,matches.length===1,data);
    }
    shareKey(one=false) {
        return (one ? this.s.oneSharing:this.s.sharing) && this.lan ? this.lan.key() : '';
    }
    shareInfo() {
        let ip;
        try {ip=network()?.address;} catch {}
        const url=port=>ip ? 'http://'+ip+':'+port+'/v1':'';
        const localPort=this.s.unifiedAccess && this.s.unifiedPort;
        return {
            localURL:(localPort ? 'http://'+HOST+':'+localPort:this.s.endpoint)+'/v1',
            shareURL:this.s.shareURL || url(sharePort(this.sharePort,this.oneSharePort,false)),
            oneShareURL:this.s.oneShareURL || url(sharePort(this.oneSharePort,this.sharePort,true)),
            shareModel:this.s.selected?.name || ''
        };
    }
    shareKeyForCopy(one) {
        if (one!==this.s.unifiedAccess) return '';
        try {
            const token=this.shareKey(one) || this.#storedKey(one);
            if (one ? this.s.oneShareKeyError:this.s.shareKeyError)
                this.pushShare(one,{shareKeyError:'',shareError:one ? this.oneNetworkError:this.networkError});
            return token;
        } catch (e) {
            this.pushShare(one,{shareKeyError:e.message,shareError:e.message});
            return '';
        }
    }
    #storedKey(one,reset=false) {
        const keyPath=one ? this.oneKeyPath:this.keyPath;
        const known=one ? 'hasOneShareKey':'hasShareKey';
        // Electron protects this separate blob with the Windows user's DPAPI.
        // Do not send storage exception details through IPC.
        const storage=this.safeStorage;
        let available=false;
        try {available=storage?.isEncryptionAvailable();} catch {}
        if (!available) throw new Error('Windows 安全存储不可用，请稍后重试。');
        let token;
        if (!reset) {
            let encrypted;
            try {encrypted=fs.readFileSync(keyPath);}
            catch (e) {
                if (e.code!=='ENOENT' || this[known])
                    throw new Error('密钥读取失败，请检查权限或手动重置密钥。');
            }
            if (encrypted) {
                try {token=storage.decryptString(encrypted);} catch {}
                if (typeof token!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || encrypted.includes(token) ||
                    Buffer.from(token,'base64url').toString('base64url')!==token)
                    throw new Error('密钥解密失败，请使用原账户或重置密钥。');
            }
        }
        if (!token) {
            let tmp;
            try {
                token=randomBytes(32).toString('base64url');
                const encrypted=storage.encryptString(token);
                if (!Buffer.isBuffer(encrypted) || encrypted.includes(token) || storage.decryptString(encrypted)!==token)
                    throw new Error();
                fs.mkdirSync(path.dirname(keyPath),{recursive:true});
                tmp=keyPath+'.'+randomBytes(8).toString('hex')+'.tmp';
                fs.writeFileSync(tmp,encrypted,{flag:'wx',mode:0o600,flush:true});
                fs.renameSync(tmp,keyPath);
            } catch (e) {
                if (tmp && e?.code!=='EEXIST') try {fs.unlinkSync(tmp);} catch {}
                throw new Error('密钥保存失败，请检查安全存储和目录权限。');
            }
        }
        // A missing blob after first use must not silently replace a known key.
        if (!this[known]) {this[known]=true;this.save();}
        return token;
    }
    syncDevices(notify=false) {
        const local=this.s.phase==='ready' && !!(this.s.generating || this.track?.localActive);
        const count=this.lan ? this.lan.deviceCount(local):Number(local);
        const field=this.s.unifiedAccess ? 'oneShareDevices':'shareDevices';
        if (this.s[field]===count) return;
        this.s[field]=count;
        if (notify) this.notify(field,count);
    }
    // Keep the existing renderer state shape for ordinary, per-model sharing.
    pushShare(one,patch) {
        if (!one) return this.push(patch);
        for (const [field,value] of Object.entries(patch))
            this.s['one'+field[0].toUpperCase()+field.slice(1)]=value;
        this.push();
    }
    resetShareKey(one=false) {
        if (one!==this.s.unifiedAccess) return;
        let token;
        try {token=this.#storedKey(one,true);}
        catch (e) {return this.pushShare(one,{shareKeyError:e.message,shareError:e.message});}
        this.lan?.rotateKey(token);
        this.pushShare(one,{shareKeyError:'',shareError:one ? this.oneNetworkError:this.networkError});
        if (one && !this.lan) return this.openShare();
    }
    closeShare(one,shareError='') {
        const share=this.lan;
        this.lan=null;
        share?.close();
        if (one) this.oneNetworkError=shareError;
        else this.networkError=shareError;
        this.pushShare(one,{sharing:false,shareBusy:false,shareDevices:0,shareURL:'',shareModel:'',shareError,shareKeyError:''});
    }
    rememberSharing(id,enabled) {
        if (!id) return;
        if (enabled) this.sharedModels.add(id);
        else this.sharedModels.delete(id);
    }
    // A local request can borrow single-model mode. Preserve One's own port and
    // sharing choice while the individual model may have no separate LAN grant.
    setMode(one,automatic=false,target=this.s.selected) {
        const s=this.s;
        const id=s.selected?.id,previousPort=s.unifiedPort,pending=this.pendingOnePort,restore=this.restoreOne;
        const previousShare=s.shareEnabled,enabled=one ? (automatic && restore ? restore.shared:previousShare):s.oneShareEnabled;
        this.pendingOnePort=undefined;
        this.restoreOne=automatic && !one ? {port:this.local.port,shared:enabled}:undefined;
        s.unifiedAccess=one;
        s.oneShareEnabled=one && enabled;
        const port=automatic ? this.local?.port ?? restore?.port:s.phase==='ready' ? this.track.clientPort:pending;
        s.unifiedPort=one ? port ?? null:null;
        if (!one) {
            s.shareEnabled=enabled && (!automatic || this.sharedModels.has(target.id));
            if (!automatic) this.rememberSharing(id,enabled);
        }
        if (!this.save() && !(automatic && restore && one)) {
            if (!one && !automatic) this.rememberSharing(id,previousShare);
            s.unifiedAccess=!one;
            s.shareEnabled=previousShare;
            s.oneShareEnabled=!one && enabled;
            s.unifiedPort=previousPort;
            this.pendingOnePort=pending;
            this.restoreOne=restore;
            this.push();
            return false;
        }
        if (!automatic) {
            this.preflight?.abort();
            if (this.track?.next?.request) this.track.next=null;
            this.local?.disconnect();
            if (this.track) this.track.localActive=false;
        } else if (this.track) this.track.one=one;
        this.closeShare(!one);
        return true;
    }
    share(enabled,one=false) {
        const id=this.s.selected?.id;
        if (one!==this.s.unifiedAccess || (!one && !id) || typeof enabled!=='boolean' || this.closed) return;
        const pref=one ? 'oneShareEnabled':'shareEnabled';
        if (enabled && this.s[pref]) return this.openShare();
        if (!one) this.rememberSharing(id,enabled);
        if (this.restoreOne && !enabled) this.restoreOne.shared=false;
        this.s[pref]=enabled;
        if (!this.save()) {
            if (!one) this.sharedModels.delete(id);
            this.s[pref]=false;
            return this.closeShare(one,enabled ? saveError :'共享已停止但设置未保存，下次启动可能恢复共享。');
        }
        if (!enabled) return this.closeShare(one);
        if (one) this.oneNetworkError='';
        else this.networkError='';
        if (!this.s.selected || !['ready','off'].includes(this.s.phase)) return this.pushShare(one,{shareError:'',shareKeyError:''});
        return this.openShare();
    }
    async openShare() {
        const one=this.s.unifiedAccess,track=this.track,item=this.s.selected;
        const enabled=one ? this.s.oneShareEnabled:this.s.shareEnabled;
        if (this.lan && this.lan.item!==item) {
            if (enabled && this.lan.item.id===item?.id) this.lan.item=item;
            else this.closeShare(one);
        }
        if (!enabled || this.lan || this.closed || !item || !['ready','off'].includes(this.s.phase)) return;
        if (one) this.oneNetworkError='';
        else this.networkError='';
        let secret;
        try {secret=this.#storedKey(one);}
        catch (e) {return this.pushShare(one,{shareError:e.message,shareKeyError:e.message});}
        const model=one ? alias:item.name;
        // Older clients copied the LM Studio instance ID. Never expose a file's engine alias.
        const legacyID=!one && item.backend===LM ? track?.instance:undefined;
        const share=this.lan=new LANShare({model,legacyID,secret,item,
            snapshot:one ? ()=>this.routingSnapshot():undefined,
            activate:(signal,target)=>this.activateRequest(target,signal,true,share,one),
            imageSize:target=>images.savedOptions(this.imageSettings.get(target.id)).size,
            onUsage:(count,target)=>this.usage.record(target,'lan',count),
            onDevices:()=>{if (this.lan===share) this.syncDevices(true);},
            onLost:()=>{
                if (this.lan===share) this.closeShare(one,'网络变化导致共享暂停，请检查网络后重新开启。');
            }
        });
        this.pushShare(one,{shareBusy:true,shareError:'',shareKeyError:''});
        try {
            const port=one ? 'oneSharePort':'sharePort';
            const other=one ? this.sharePort:this.oneSharePort;
            const preview=sharePort(this[port],other,one);
            const reserved=sharePort(other,this[port],!one);
            const shareURL=await share.open(this[port],reserved,one);
            if (this.lan!==share) return;
            const bound=Number(new URL(shareURL).port);
            if (this[port]!==bound) {this[port]=bound;this.save();}
            const shareError=bound===preview ? '' : (one ? 'Glimmer One 端口':'共享端口')+'已变更 请重新复制地址';
            this.pushShare(one,{sharing:true,shareBusy:false,shareURL,shareModel:model,shareError});
        } catch (e) {
            if (this.lan===share) this.closeShare(one,e instanceof NoticeError ? e.message : '无法开启局域网共享，请检查网络连接。');
        }
    }
    watchMemory() {
        const {phase,sleeping,waking}=this.s;
        if (this.closed || !this.track || !['starting','loading','ready'].includes(phase) || (sleeping && !waking)) {
            clearInterval(this.memoryTimer);
            this.memoryTimer=null;
            this.s.memoryPressure='';
            return;
        }
        if (this.memoryTimer) return;
        // Require two consecutive samples both for a new warning and for rearming it.
        let previous=memoryPressure();
        this.memoryTimer=setInterval(()=>{
            const current=memoryPressure();
            const pressure=current===previous ? current:'';
            previous=current;
            if (this.s.memoryPressure===pressure) return;
            this.s.memoryPressure=pressure;
            this.notify('memoryPressure',pressure);
        },3000).unref();
    }
    push(patch={}) {
        Object.assign(this.s, patch);
        if ('phase' in patch || 'waking' in patch || 'sleeping' in patch) this.watchMemory();
        this.syncDevices();
        this.notify('state',this.snapshot());
    }
    save() {
        const prefs={catalogVersion,catalog:this.s.catalogReady ? this.s.models:undefined,lastId:this.lastId,lastName:this.lastName,recentModels:this.recent,
            autoCheckUpdates:this.s.autoCheckUpdates,
            idleEnabled:this.s.idleEnabled,idleMinutes:this.s.idleMinutes,
            glimmerOneEnabled:this.s.unifiedAccess || !!this.restoreOne,unifiedPort:this.restoreOne?.port ?? this.s.unifiedPort,pendingOnePort:this.pendingOnePort,
            oneShareEnabled:this.restoreOne?.shared ?? this.s.oneShareEnabled,oneSharePort:this.oneSharePort,hasOneShareKey:this.hasOneShareKey,
            hideTrayIcon:this.s.hideTrayIcon,hideTaskbarIcon:this.s.hideTaskbarIcon,
            autoConnect:this.s.autoConnect,contexts:[...this.contexts],imageSettings:[...this.imageSettings],folders:this.s.folders,
            apiPorts:[...this.apiPorts],apiRoutes:this.apiRoutes,legacyBefore:this.usage.legacyBefore,enginePort:this.enginePort,sharePort:this.sharePort,sharedModels:[...this.sharedModels],hasShareKey:this.hasShareKey};
        try {
            fs.mkdirSync(path.dirname(this.path),{recursive:true});
            fs.writeFileSync(this.path+'.tmp',JSON.stringify(prefs),{mode:0o600});
            fs.renameSync(this.path+'.tmp',this.path);
            if (this.s.error===saveError) this.s.error='';
            this.savePending=false;
            return true;
        } catch {this.savePending=true;this.s.error=saveError;return false;}
    }
    clientFor(item) {
        const entries=portsAPI.configs(this.home,this.env);
        if (!this.s.unifiedAccess) return portsAPI.binding(entries,item,this.s.models);
        // Keep dedicated provider addresses independent of automatic model requests.
        const clients=entries.filter(e=>e.models.length===1 && e.models[0]===alias);
        if (clients.length===1) return clients[0];
    }
    portFor(item,client) {
        if (this.local) return this.local.port;
        if (this.s.unifiedPort) return this.s.unifiedPort;
        if (item?.scoped && !this.s.unifiedAccess) return this.enginePort || this.ports.ollama;
        if (client && client.port===item?.servicePort) return this.enginePort || this.ports.ollama;
        return client?.port || this.enginePort || (item?.backend===OL && portsAPI.localPort(this.env.OLLAMA_HOST)) || this.ports.ollama;
    }
    servicePort(item) {
        return portsAPI.valid(item.servicePort)?item.servicePort:(item.backend===LM?this.ports.studio:this.ports.ollama);
    }
    // Only use credentials for a verified local listener, never an advertised owner or model ID.
    async serviceKey(port,found) {
        found ??= await portsAPI.listeners();
        const engine=portsAPI.apiEngine(found,port);
        const variable=authVariables.get(engine);
        if (!variable) return;
        const other=found.some(row=>row.endsWith(':'+engine) && Number(row.split(':')[1])!==port);
        let raw=other ? undefined:this.env[variable]?.split(',')[0];
        if (!raw && (engine==='polystrata' || engine==='projectmaya'))
            raw=await forks.configuredKey(apiLabels.get(engine),port,this.home,this.env);
        if (!raw) raw=portsAPI.localAPIKey(this.home,this.env,port,this.apiRoutes,engine);
        const value=typeof raw==='string' && raw.trim();
        if (validServiceKey(value) && !/^(?:none|null|off)$/i.test(value)) return value;
    }
    async serviceProps(port,signal,found) {
        return request(port,'/props',null,{signal,timeout:1500,upstreamKey:await this.serviceKey(port,found)});
    }
    async services(kind,found,entries,signal,singlePort,...skipPorts) {
        const studio=kind==='studio', compatible=kind==='compatible';
        const configured=entries.filter(e=>compatible ? !e.kind && e.models.length && e.base && !/\/api\/?$/i.test(e.base) :
            e.kind===kind).map(e=>e.port);
        const candidates=singlePort ? [singlePort]:portsAPI.candidates(kind,this.env,this.ports,found,configured);
        // Never rediscover the launcher itself as another model service, even when no model is loaded.
        const ports=candidates.filter(port=>port!==this.local?.port && !skipPorts.includes(port) &&
            !(this.track?.child && port===this.track.port) &&
            !(this.track?.closeLocal && port===this.track.clientPort));
        const fallback=[],native=[],denied=[];
        const groups=await Promise.all(ports.map(async port=>{
            const upstreamKey=compatible ? await this.serviceKey(port,found):undefined;
            const listing=await request(port,compatible?'/v1/models':studio?'/api/v1/models':'/api/tags',null,{timeout:1500,signal,upstreamKey}).catch(error=>{
                if (compatible && [401,403].includes(error.statusCode)) denied.push(port);
                if (!compatible && [404,405,501].includes(error.statusCode)) fallback.push('compatible:'+port);
                if (studio && [401,403].includes(error.statusCode)) native.push(port);
            });
            if (listing?.error) return [];
            const items=compatible?listing?.data:listing?.models;
            // Some compatible servers return a generic 200 response on unknown paths.
            // Only an explicit port check may try /v1/models in that case.
            if (!compatible && singlePort && listing && !Object.hasOwn(listing,'models')) fallback.push('compatible:'+port);
            if (!Array.isArray(items)) return [];
            // An empty Studio catalogue is authoritative, including when the port was also added by hand.
            if (studio) native.push(port);
            const apiEngine=compatible && !this.apiPorts.has(port) ? portsAPI.apiEngine(found,port):undefined;
            if (apiEngine==='mistralrs') return mistralModels(items).map(m=>({...m,servicePort:port,apiEngine}));
            // A manually connected server may omit its owner. Prefer its real ID over advertised aliases.
            const ids=compatible && new Set(items.filter(m=>!m?.alias_of && localChat(m)).map(m=>m.id));
            return items.filter(m=>m && typeof m==='object' && !(ids && m.alias_of && ids.has(m.alias_of)))
                .map(m=>({...m,servicePort:port,apiEngine}));
        }));
        const byName=new Map();
        for (const model of groups.flat()) {
            const key=model.servicePort+'|'+(compatible?model.id:studio?model.key:model.name);
            if (!byName.has(key)) byName.set(key,model);
        }
        return {models:[...byName.values()],fallback,native,denied};
    }
    async serviceDetails(item) {
        if (item?.backend!==LIVE || (item.maxContext && item.capabilities.length)) return;
        const show=await request(this.servicePort(item),'/api/show',{model:item.name},{timeout:1500}).catch(()=>null);
        if (show) {
            readMetadata(item,show);
            item.maxContext=contextLimit(show.model_info) ?? item.maxContext;
        }
    }
    restoreContext(item) {
        const s=this.s;
        s.imageSettings=null;
        if (images.enabled(item)) {
            s.imageSettings=images.savedOptions(this.imageSettings.get(item.id));
            return;
        }
        const options=s.contextOptions=contextOptions(item?.maxContext);
        const saved=this.contexts.get(item?.usageID || item?.id) ?? this.contexts.get(item?.id);
        s.context=options.includes(saved) ? saved:options.at(-1);
    }
    remember(item,persist=true) {
        this.lastId=item?.id;
        this.lastName=item?.name;
        if (persist) this.save();
    }
    apply(item,persist=true,request=false) {
        const s=this.s;
        if (item && s.unifiedAccess && this.lan?.snapshot) this.lan.item=item;
        else if (this.lan && this.lan.item.id!==item?.id) this.closeShare(s.unifiedAccess);
        this.usage.cancelQueries();
        if (s.selected && !this.album && s.turns.length) this.histories.set(s.conversationId,s.turns);
        if (this.album && !this.album.items.length && !this.album.pending.size && !fs.existsSync(this.album.dir))
            this.albums.delete(s.selected.id);
        s.selected=item || null;
        s.conversationId=conversationId(item);
        // A client switching engines cannot turn on sharing or grant a new model LAN access.
        s.shareEnabled=this.sharedModels.has(item?.id) && (s.unifiedAccess || !request || s.shareEnabled);
        this.networkError=this.oneNetworkError='';
        s.shareError=s.oneShareError='';
        s.shareKeyError=s.oneShareKeyError='';
        this.album=null;
        if (images.enabled(item)) {
            this.album=this.albums.get(item.id) || new images.History(path.dirname(this.path),item.id);
            this.albums.set(item.id,this.album);
        }
        s.turns=this.album?.turns() || this.histories.get(s.conversationId) || [];
        this.histories.delete(s.conversationId);
        // Old releases saved images on disk. Keep explicit cleanup available without reopening them.
        s.imageHistory=!!this.album && !s.turns.length && this.album.hasFiles();
        s.actualContext=null;
        s.error='';
        this.restoreContext(item);
        s.endpoint='http://'+HOST+':'+this.portFor(item,this.clientFor(item));
        // A scan can select a fallback for display. Never promote it to an
        // automatic launch target until the user chooses or starts it.
        if (!request && item && (persist || !s.autoConnect)) this.remember(item,persist);
    }
    async scan(folder,remove=false,apiPort) {
        const full=!folder && !apiPort;
        while (this.pendingScan) {
            if (full && this.pendingScan.full) return this.pendingScan.result;
            await this.pendingScan.result;
        }
        const adding=folder && !remove && !apiPort && this.s.phase==='ready' && !this.s.generating;
        if (this.closed || (this.s.phase!=='off' && !adding)) return;
        const pending=this.pendingScan={full,result:this.scanCatalog(folder,remove,apiPort).then(async changed=>{
            if (changed) await this.listenWhileIdle();
            return changed;
        })};
        try {return await pending.result;}
        finally {if (this.pendingScan===pending) this.pendingScan=null;}
    }
    async scanCatalog(folder,remove,apiPort) {
        const running=this.s.phase==='ready';
        const ticket=++this.revision;
        const active=()=>ticket===this.revision;
        this.push({scanning:true,error:''});
        try {
            let models,notice='',folders=this.s.folders;
            let missingStrata=false;
            const installed=apiPort || remove ? {}:await direct.discover(this.home,this.env);
            if (!apiPort && !remove) installed.InferSSD=await infer.discover(this.home,this.env);
            if (!active()) return;
            const disk=(roots,files)=>diskModels(roots,active,this.home,this.env,files,backend=>{
                if (!backend) missingStrata=true;
                else notice=backend==='SD.cpp'?'图片模型需要 Python 和 sd-cli':'图片模型需要可用的 Diffusers 环境';
            },installed);
            if (apiPort) {
                // A previous native service may have given its port to a new API.
                // Never use the compatibility route to bypass native filtering or authentication.
                const prior=this.s.models.filter(m=>m.servicePort===apiPort && (m.backend===LM || m.backend===LIVE));
                if (prior.length) {
                    const studio=prior[0].backend===LM;
                    const native=await this.services(studio?'studio':'ollama',[],[],undefined,apiPort);
                    if (!active()) return false;
                    if (!native.fallback.length) {
                        const live=studio?combine([],null,native):combine([],native);
                        return live.length===prior.length && live.every(m=>prior.some(p=>
                            p.backend===m.backend && p.name===m.name && p.size===m.size && p.digest===m.digest));
                    }
                }
                const listing=await this.services('compatible',await portsAPI.listeners(),[],undefined,apiPort);
                for (const item of listing.models) delete item.apiEngine;
                const added=combine([],null,null,listing);
                if (!active() || !added.length) return false;
                models=combine([...this.s.models.filter(m=>m.servicePort!==apiPort),...added]);
                this.apiPorts.add(apiPort);
                if (this.apiPorts.size>12) this.apiPorts.delete(this.apiPorts.values().next().value);
            } else if (folder) {
                if (remove) folders=folders.filter(p=>key(p)!==key(folder));
                else if (!folders.some(p=>key(p)===key(folder))) folders=[...folders,folder];
                const within=(file,dir)=>key(file)===key(dir) || key(file).startsWith(key(dir)+path.sep);
                const removed=file=>remove && file && within(file,folder) && !folders.some(dir=>within(file,dir));
                const retained=this.s.models.filter(m=>!m.path || (remove ? !removed(m.path):!within(m.path,folder)));
                for (const m of retained) {
                    if (m.backend===LIVE && removed(m.manifest?.file)) delete m.manifest;
                }
                const added=remove ? []:await disk([folder]);
                if (!remove && !added.length && !notice && !missingStrata) notice='目录中未找到可加载的模型。';
                // combine may link an Ollama service to a manifest. Keep live identities untouched.
                models=combine([...(running ? retained.map(m=>({...m})):retained),...added]);
            } else {
                const entries=portsAPI.configs(this.home,this.env);
                const routes=[];
                const sources=entries.map(entry=>{
                    const route=portsAPI.originalAPI(this.apiRoutes,entry);
                    if (!route) return entry;
                    routes.push(route);
                    return {...entry,port:route.upstream};
                });
                const found=portsAPI.listeners();
                const cached=[...this.apiPorts].map(port=>'compatible:'+port);
                const native=new Set();
                for (const m of this.s.models) {
                    if ((m.backend===LIVE || m.backend===LM) && portsAPI.valid(m.servicePort))
                        native.add((m.backend===LIVE?'ollama:':'studio:')+m.servicePort);
                }
                const studio=found.then(list=>this.services('studio',[...list,...native],entries));
                const [files,ollama,studioModels,apis]=await Promise.all([
                    locations(this.home,this.env,active,undefined,installed).then(({roots,files})=>disk([...this.s.folders,...roots,infer.models(this.home,this.env)],files)),
                    found.then(list=>this.services('ollama',[...list,...native],entries)),
                    studio,
                    Promise.all([found,studio]).then(([list,result])=>active() &&
                        this.services('compatible',[...cached,...list,...result.fallback],sources,undefined,undefined,...result.native))
                ]);
                if (!active()) return;
                models=combine(files,ollama,studioModels,apis,this.s.models);
                const aliases=await this.fileAliases(models,apis.models,await found);
                if (!active()) return;
                const replacement=aliases.get(this.lastId);
                if (replacement) {
                    if (this.connectOnInit===this.lastId) this.connectOnInit=replacement.id;
                    this.lastId=replacement.id;
                    this.lastName=replacement.name;
                }
                models=models.filter(m=>!aliases.has(m.id));
                if (routes.length) models=models.filter(m=>m.backend!==API || m.apiEngine || this.apiPorts.has(m.servicePort) ||
                    !routes.some(r=>r.upstream===m.servicePort) ||
                    routes.some(r=>r.upstream===m.servicePort && r.name===m.name && r.owner===m.owner));
            }
            if (!active()) return;
            // Service models can still run without a separately installed local executable.
            const engines=new Map();
            const alternativeFiles=new Set(models.filter(m=>m.backend==='Seppia' || m.backend==='InferSSD').map(m=>key(m.path)));
            models=models.filter(m=>{
                if (m.backend!==GG && m.backend!==OL) return true;
                if (!engines.has(m.backend)) {
                    try {engines.set(m.backend,findEngine(m.backend,this.resources,this.env));}
                    catch (error) {engines.set(m.backend,error);}
                }
                const engine=engines.get(m.backend);
                if (!(engine instanceof Error)) return !!engine;
                if (m.backend!==GG || !alternativeFiles.has(key(m.path))) notice=errorText(engine);
                return false;
            });
            if (missingStrata && !models.some(m=>m.backend===ST || m.apiEngine==='strata'))
                notice='请检查 Strata 运行环境和模型配套文件';
            if (running) {
                const known=new Set(this.s.models.map(m=>m.id));
                this.s.models=this.s.models.concat(models.filter(m=>!known.has(m.id)));
                this.s.folders=folders;
                if (notice) this.s.error=notice;
                this.save();
                return true;
            }
            // A scan can merge a disk entry into a live Ollama service, or split it back out.
            // Only the same manifest, repository and digest can carry a saved startup choice.
            const saved=this.s.autoConnect && this.s.models.find(m=>m.id===this.lastId);
            if (saved && !saved.scoped && [OL,LIVE].includes(saved.backend) && localPath(saved.manifest?.file) &&
                !models.some(m=>m.id===saved.id)) {
                const identity=conversationId(saved);
                const matches=models.filter(m=>!m.scoped && m.backend===(saved.backend===OL ? LIVE:OL) &&
                    localPath(m.manifest?.file) && key(m.manifest.file)===key(saved.manifest.file) && conversationId(m)===identity);
                if (matches.length===1) {
                    if (this.connectOnInit===saved.id) this.connectOnInit=matches[0].id;
                    this.remember(matches[0],false);
                }
            }
            let next,prior;
            do {
                prior=this.s.selected;
                const linked=prior && models.find(m=>prior.id===m.usageID || prior.usageID===m.id ||
                    (prior.servicePort && prior.servicePort===m.servicePort && prior.name===m.name && prior.backend===m.backend));
                const last=prior || this.s.models.find(m=>m.id===this.lastId);
                const replaced=last?.backend===GG && models.find(m=>profileEngines.has(m.backend) && key(m.path)===key(last.path));
                if (replaced && this.contexts.has(last.id) && !this.contexts.has(replaced.id))
                    this.contexts.set(replaced.id,this.contexts.get(last.id));
                next=models.find(m=>m.id===this.lastId) || replaced || linked || models.find(m=>m.name===this.lastName) ||
                    models.find(m=>m.name==='qwen4:35b-a3b-dflash2-nvfp4') || models[0];
                if (!folder) await this.serviceDetails(next);
                if (!active()) return;
            } while (prior!==this.s.selected);
            this.s.folders=folders;
            this.s.models=models;
            this.s.catalogReady=true;
            if (this.s.selected?.id!==next?.id || this.s.conversationId!==conversationId(next)) this.apply(next,false);
            else if (next) {
                this.s.selected=next;this.restoreContext(next);
                this.s.endpoint='http://'+HOST+':'+this.portFor(next,this.clientFor(next));
            }
            if (notice) this.s.error=notice;
            this.save();
            return true;
        } finally {if (active()) this.push({scanning:false});}
    }
    async launch(track,plan) {
        const {item,signal,exe,ctx}=track;
        if (!this.local && !track.closeLocal) {
            const pinned=!!this.s.unifiedPort || track.client?.models.length>1;
            track.clientPort=await freePort(this.ports.ollama,track.clientPort,pinned);
        }
        const internal=this.ports.internal || 11525;
        track.port=await freePort(internal,internal,false,track.clientPort);
        signal.throwIfAborted();
        const env={};
        for (const [name,value] of Object.entries(this.env))
            if (!/^(OLLAMA_|LLAMA_ARG_)|_PROXY$/i.test(name)) env[name]=value;
        Object.assign(env,{NO_PROXY:'*',HF_HUB_OFFLINE:'1',LLAMA_ARG_CORS_ORIGINS:'localhost'});
        const image=images.enabled(item);
        let args;
        if (image) {
            env.GLIMMER_IMAGE_OWNER_PIPE='1';
            env.GLIMMER_IMAGE_KEY=track.upstreamKey=randomBytes(32).toString('hex');
            env.GLIMMER_IMAGE_WORK_ROOT=this.album.workRoot();
            args=['-I',images.script,'--port',String(track.port),'--model',item.path,'--id',item.name,'--kind',plan.kind];
            if (plan.engine) args.push('--engine',plan.engine);
        } else if (profileEngines.has(item.backend) || managed.has(item.backend)) {
            const engine=profileEngines.get(item.backend) || (item.backend==='InferSSD' ? infer:direct);
            args=await engine.prepare(track,plan,env);
            signal.throwIfAborted();
        } else if (item.backend===OL || item.backend===LIVE) {
            Object.assign(env,{OLLAMA_MODELS:track.repo || item.path,OLLAMA_HOST:HOST+':'+track.port,OLLAMA_NO_CLOUD:'1',
                OLLAMA_NOPRUNE:'1',OLLAMA_KEEP_ALIVE:'-1',OLLAMA_CONTEXT_LENGTH:String(ctx),
                OLLAMA_NUM_PARALLEL:'1',OLLAMA_MAX_LOADED_MODELS:'1'});
            args=['serve'];
        } else {
            args=['--host',HOST,'--port',String(track.port),'--offline','-m',item.path,'--alias',item.name,
                '-c',String(ctx),'-np','1'];
        }
        const child=spawn(exe,args,{env,cwd:plan.cwd || path.dirname(exe),windowsHide:true,
            stdio:image || profileEngines.has(item.backend) ? ['pipe','ignore','ignore']:'ignore',shell:false});
        child.stdin?.on('error',()=>{}); // An early process exit may close the ownership pipe first.
        track.child=child;
        track.closed=new Promise(resolve=>{
            const ended=(code)=>{
                resolve();
                if (this.track===track && track.child===child && !track.unloading && !signal.aborted) {
                    this.s.error=(code>>>0)===0xc0000135 ?
                        '缺少运行依赖，请检查 Visual C++ x64 运行库。' : profileEngines.has(item.backend) ?
                        item.backend+' 启动失败 请检查组件和可用内存' :
                        '推理引擎已退出，请检查模型格式和可用内存。';
                    void this.stop(null,true);
                }
            };
            child.once('exit',ended);
            child.once('error',ended);
        });
        this.push({endpoint:'http://'+HOST+':'+track.clientPort});
        const until=Date.now()+(['InferSSD','mistral.rs'].includes(item.backend)?420000:240000);
        while (Date.now()<until) {
            await delay(image ? 100:300,null,{signal});
            const ok=await request(track.port,[OL,LIVE].includes(item.backend)?'/api/version':'/v1/models',null,
                {signal,timeout:1600,upstreamKey:track.upstreamKey}).catch(error=>{
                    if ((managed.has(item.backend) || profileEngines.has(item.backend)) && [401,403].includes(error.statusCode))
                        throw new NoticeError('引擎身份验证失败 请检查运行组件');
                    return null;
                });
            if (!ok || child.exitCode!==null || !child.pid) continue;
            if (image) {
                if (!Array.isArray(ok.data) || !ok.data.some(model=>model?.id===item.name))
                    throw new NoticeError('图片引擎返回的模型与所选模型不符');
            } else if (managed.has(item.backend)) {
                if (!Array.isArray(ok.data) || !ok.data.length) continue;
                if (item.backend==='mistral.rs') {
                    // serve -m uses the directory as its ID. Keep this private to the upstream connection.
                    const listed=mistralModels(ok.data);
                    const id=listed[0]?.id,dir=path.dirname(item.path);
                    if (listed.length!==1 || !cleanName(id) || (id!=='default' && id!==item.name &&
                        id!==path.basename(dir) && !(localPath(id) && !path.relative(dir,id))))
                        throw new NoticeError('引擎返回的模型与所选模型不符');
                    track.instance=id;
                }
                const model=ok.data.find(m=>m?.id===(track.instance || item.name) && !m.alias_of);
                if (!model) throw new NoticeError('引擎返回的模型与所选模型不符');
                if (!localChat(model)) throw new NoticeError('模型加载失败 请检查模型格式和可用内存');
                if (/^(loading|reloading|starting|initializing)$/i.test(model.status?.value ?? model.status ?? model.state)) continue;
                readMetadata(item,model);
                track.actual=[model.context_length,model.meta?.n_ctx,model.max_model_len].find(validLimit) ||
                    (item.backend==='OpenVINO' ? null:ctx);
            } else if (profileEngines.has(item.backend)) {
                if (!Array.isArray(ok.data) || !ok.data.length) continue;
                const model=ok.data.find(m=>m?.id===item.name && !m.alias_of);
                if (!model) throw new NoticeError('引擎返回的模型与所选模型不符');
                if (!localChat(model)) throw new NoticeError('模型加载失败 请检查模型配套文件');
                const status=String(model.status?.value ?? model.status ?? model.state).toLowerCase();
                if (['loading','starting','initializing'].includes(status)) continue;
                // A lazy server lists the model before its weights have been loaded.
                track.lazy=status==='unloaded';
                readMetadata(item,model);
                track.actual=[model.context_length,model.meta?.n_ctx].find(validLimit) || Math.min(ctx,plan.maxContext);
            }
            return;
        }
        throw new NoticeError('本机推理引擎启动超时。');
    }
    // Both the catalogue and a subsequent launch must be able to prove the file identity.
    async fileService(models,signal,found) {
        if (models.length!==1 || !localChat(models[0]) || models[0].alias_of) return;
        const [meta]=models,port=meta.servicePort;
        if (meta.apiEngine==='mistralrs') {
            if (!localPath(meta.id)) return;
            return {port,instance:meta.id,meta,file:key(path.join(meta.id,'config.json'))};
        }
        const props=await this.serviceProps(port,signal,found).catch(()=>null);
        if (meta.apiEngine==='basalt-ada' && props?.model_alias && props.model_alias!==meta.id) return;
        const source=props?.model_path ?? meta.id;
        if (!localPath(source)) return;
        return {port,instance:meta.id,meta,file:key(path.normalize(source)),context:props?.default_generation_settings?.n_ctx};
    }
    async fileAliases(models,listing,found) {
        const disk=models.filter(m=>fileEngines.has(m.backend));
        if (!disk.length) return new Map();
        const byPort=Map.groupBy(listing,m=>m.servicePort);
        const matches=new Map();
        await Promise.all(models.filter(m=>m.apiEngine && disk.some(d=>d.backend===apiLabels.get(m.apiEngine))).map(async m=>{
            const service=await this.fileService(byPort.get(m.servicePort),undefined,found);
            if (!service) return;
            const copies=disk.filter(d=>d.backend===apiLabels.get(m.apiEngine) && key(path.normalize(d.path))===service.file);
            if (copies.length!==1) return;
            const [item]=copies;
            matches.set(item,matches.has(item)?null:m);
        }));
        // An explicitly pinned endpoint or a separate sharing grant must not be transferred to a file.
        const aliases=new Map();
        for (const [item,service] of matches) {
            if (service && !this.sharedModels.has(service.id) && !this.apiPorts.has(service.servicePort))
                aliases.set(service.id,item);
        }
        return aliases;
    }
    async runningFile(item,signal) {
        const matchesEngine=item.backend===GG ? llamaAPI:kind=>apiLabels.get(kind)===item.backend;
        // A server can start after the catalog was cached. Verify its current file before launching a second copy.
        const found=await portsAPI.listeners();
        signal.throwIfAborted();
        const ports=portsAPI.candidates('compatible',{},this.ports,found,[],Infinity)
            .filter(p=>matchesEngine(portsAPI.apiEngine(found,p)) && !this.apiPorts.has(p) &&
                (p!==this.track?.port || this.track.borrowed));
        if (ports.length>12) throw new NoticeError('本机服务较多 请按端口选择模型');
        const hits=await Promise.all(ports.map(async port=>{
            const {models}=await this.services('compatible',found,[],signal,port);
            const service=await this.fileService(models,signal,found);
            if (service?.file===key(path.normalize(item.path))) return service;
        }));
        signal.throwIfAborted();
        const matches=hits.filter(Boolean);
        if (matches.length>1) throw new NoticeError('多个服务正在使用同一模型 请选择对应端口');
        return matches[0];
    }
    async resolveEngine(item,signal) {
        if (images.enabled(item)) {
            const file=item.backend==='Diffusers' ? path.join(item.path,'model_index.json'):item.path;
            const fresh=await images.inspect(file,()=>!signal.aborted);
            signal.throwIfAborted();
            if (!fresh || fresh.id!==item.id || fresh.size!==item.size || fresh.imageMode!==item.imageMode)
                throw new NoticeError('图片模型文件已变更 请刷新模型列表');
            const plan=await images.runtime(this.home,this.env,item.backend,signal);
            if (!plan) throw new NoticeError(item.backend==='Diffusers'?'未找到可用的 Diffusers 环境':'未找到 Python 或 sd-cli');
            return {...plan,fresh};
        }
        if (managed.has(item.backend)) {
            // Resolve afresh before switching. The catalog never provides a command or executable.
            const installed=item.backend==='InferSSD' ? {InferSSD:await infer.discover(this.home,this.env)}:
                await direct.discover(this.home,this.env);
            signal.throwIfAborted();
            if (!installed[item.backend]) throw new NoticeError('未找到 '+item.backend+' 引擎 请检查安装位置');
            const active=()=>!signal.aborted;
            const gguf=/\.gguf$/i.test(item.path) ? await inspectGGUF(item.path,active).catch(()=>null):null;
            const engine=item.backend==='InferSSD'?infer:direct;
            const plan=await engine.inspect(item.path,installed,gguf,active,item.backend);
            signal.throwIfAborted();
            if (plan?.backend!==item.backend || plan.name!==item.name || plan.size!==item.size)
                throw new NoticeError('模型文件已变更 请刷新模型列表');
            const fresh=directModel(plan,gguf);
            if (fileEngines.has(item.backend)) {
                const activeService=await this.runningFile(item,signal);
                if (activeService) return {...activeService,fresh};
            }
            if (item.backend==='mistral.rs' && !await direct.supportsMistral(plan,this.env,signal)) {
                signal.throwIfAborted();
                throw new NoticeError('请更新 mistral.rs 命令行引擎');
            }
            return {...plan,fresh};
        }
        if (profileEngines.has(item.backend)) {
            const plan=await profileEngines.get(item.backend).profile(item.path,this.home,this.env,ggufHeader,item.name,item.backend).catch(()=>null);
            if (!plan || plan.name!==item.name) throw new NoticeError(item.backend+' 配置或配套文件已变更 请刷新模型列表');
            // Reuse only an unambiguous Strata listener serving the same model.
            const found=await portsAPI.listeners();
            signal.throwIfAborted();
            const ports=portsAPI.candidates('compatible',{},this.ports,found,[])
                .filter(p=>apiLabels.get(portsAPI.apiEngine(found,p))===item.backend && !this.apiPorts.has(p) && p!==this.track?.port);
            const lists=await Promise.all(ports.map(p=>this.services('compatible',found,[],signal,p)));
            const matches=lists.flatMap(list=>list.models.filter(m=>m.id===item.name && localChat(m)));
            if (matches.length>1 || (matches.length && this.s.models.filter(m=>m.backend===item.backend && m.name===item.name).length>1))
                throw new NoticeError('多个同名 '+item.backend+' 模型 请选择对应端口');
            if (matches.length===1) return {port:matches[0].servicePort,meta:matches[0]};
            if (ports.includes(plan.port) && !lists[ports.indexOf(plan.port)].models.length &&
                (item.backend===ST || !lists[ports.indexOf(plan.port)].denied.includes(plan.port)))
                throw new NoticeError('无法确认 '+item.backend+' 服务 请检查访问权限');
            return plan;
        }
        if (item.backend===GG) {
            const fresh=await inspectGGUF(item.path,()=>!signal.aborted).catch(()=>null);
            if (!fresh) throw new NoticeError('找不到完整的 GGUF 文件，请刷新模型列表。');
            const existing=await this.runningFile(item,signal);
            if (existing) return {...existing,fresh};
            return {exe:findEngine(GG,this.resources,this.env),fresh};
        }
        const port=this.servicePort(item);
        if (item.backend===API) {
            const found=await portsAPI.listeners();
            signal.throwIfAborted();
            const matches=m=>m.id===item.name && localChat(m) && (item.owner===undefined || apiOwner(m)===item.owner);
            const service=async (meta,listing)=>{
                const port=meta.servicePort;
                if (llamaAPI(item.apiEngine) && listing.models.length===1 &&
                    ![meta.context_length,meta.meta?.n_ctx,meta.max_model_len].some(validLimit)) {
                    const props=await this.serviceProps(port,signal,found).catch(()=>null);
                    signal.throwIfAborted();
                    return {port,meta,context:props?.default_generation_settings?.n_ctx};
                }
                return {port,meta};
            };
            if (!item.apiEngine || portsAPI.apiEngine(found,port)===item.apiEngine) {
                const listing=await this.services('compatible',found,[],signal,port);
                const meta=listing.models.find(matches);
                if (meta) return service(meta,listing);
            }
            if (item.apiEngine && !item.scoped) {
                const candidates=portsAPI.candidates('compatible',{},this.ports,found,[])
                    .filter(p=>p!==port && portsAPI.apiEngine(found,p)===item.apiEngine);
                const lists=await Promise.all(candidates.map(p=>this.services('compatible',found,[],signal,p)));
                const options=lists.flatMap(list=>list.models.filter(matches).map(meta=>({meta,list})));
                if (options.length===1) return service(options[0].meta,options[0].list);
            }
            throw new NoticeError('未找到此模型，请检查本机 API 服务并刷新。');
        }
        const disk=item.backend===OL, studio=item.backend===LM;
        const kind=studio?'studio':'ollama';
        const matches=m=>{
            if (m.remote_host || m.remote_model) return false;
            if (studio) return m.key===item.name && m.type==='llm' && (!item.size || item.size===m.size_bytes);
            if (m.name!==item.name || m.size!==item.size) return false;
            const digest=disk ? item.manifest?.digest:item.digest;
            return digest ? digest===digestOf(m):!disk;
        };
        if (disk && item.manifest && !await localRepository(item,null,()=>!signal.aborted))
            throw new NoticeError('本机模型清单已变更或文件缺失，请刷新模型列表。');
        signal.throwIfAborted();
        if (!disk) {
            const current=await this.services(kind,[],[],signal,port);
            signal.throwIfAborted();
            const meta=current.models.find(matches);
            if (meta) return {port,meta};
        }
        // A name shared by distinct services is not sufficient to retarget a client.
        if (!item.scoped && (!disk || item.manifest)) {
            const found=await portsAPI.listeners();
            signal.throwIfAborted();
            const listing=await this.services(kind,found,portsAPI.configs(this.home,this.env),signal,null,disk?null:port);
            signal.throwIfAborted();
            const options=listing.models.filter(matches);
            if (options.length===1) return {port:options[0].servicePort,meta:options[0]};
        }
        const repo=disk ? item.path:await localRepository(item,null,()=>!signal.aborted);
        if (!repo || !(await fsp.stat(repo).catch(()=>null))?.isDirectory())
            throw new NoticeError('找不到此模型的本机服务或文件，请刷新模型列表。');
        return {repo,exe:findEngine(OL,this.resources,this.env)};
    }
    // Watching a running engine never falls back to starting a file or loading idle weights.
    async observeRunning(only) {
        if (this.closed || this.s.phase!=='off' || this.s.scanning || !this.initialized) return;
        // Ignore a prior check even if the user explicitly chose the already-selected item.
        const revision=++this.revision,selected=this.s.selected;
        const current=()=>!this.closed && !this.activating && revision===this.revision && this.s.phase==='off' && this.s.selected===selected;
        const targets=only ? [only]:this.s.models;
        const gguf=targets.some(m=>m.backend===GG);
        const mistral=targets.some(m=>m.backend==='mistral.rs');
        if (only && !gguf && !mistral && only.backend!==API && ![...authVariables.keys()].some(k=>apiLabels.get(k)===only.backend)) return;
        const found=await portsAPI.listeners();
        if (!current()) return;
        const ports=portsAPI.candidates('compatible',{},this.ports,found,[],Infinity)
            .filter(port=>{
                const engine=portsAPI.apiEngine(found,port);
                return authVariables.has(engine) || (!this.apiPorts.has(port) && (gguf && llamaAPI(engine) || mistral && engine==='mistralrs'));
            });
        if (!ports.length || ports.length>12) return;
        const lists=await Promise.all(ports.map(p=>this.services('compatible',found,[],undefined,p)));
        if (!current()) return;
        const live=lists.flatMap(r=>r.models);
        const services=combine([],null,null,{models:live},this.s.models);
        const candidates=[];
        for (const {models} of lists) {
            if (llamaAPI(models[0]?.apiEngine) || models[0]?.apiEngine==='mistralrs') {
                // Only attach a verified disk file, never a guessed alias or a router's idle model.
                if (models.length!==1 || !loadedService(models[0])) continue;
                const plan=await this.fileService(models,undefined,found);
                if (!plan || !current()) continue;
                const backend=models[0].apiEngine==='mistralrs' ? 'mistral.rs':GG;
                const files=this.s.models.filter(m=>m.backend===backend && key(path.normalize(m.path))===plan.file);
                if (files.length===1 && (!only || only===files[0])) candidates.push({item:files[0],plan});
                continue;
            }
            for (const meta of models.filter(loadedService)) {
                if (!serviceStatus(meta) && !meta.is_loaded && !meta.is_ready && models.length!==1) continue;
                const port=meta.servicePort,kind=apiLabels.get(meta.apiEngine);
                const service=services.find(m=>m.servicePort===port && m.name===meta.id);
                if (!service) continue;
                let item=this.s.models.find(m=>m.id===service.id && m.servicePort===port);
                let plan={port,meta};
                const files=this.s.models.filter(m=>m.backend===kind);
                if (fileEngines.has(kind) && files.length) {
                    const active=await this.fileService(models,undefined,found);
                    const matching=active && files.filter(m=>key(path.normalize(m.path))===active.file);
                    if (matching?.length===1 && (!item || only===matching[0])) {
                        item=matching[0];
                        plan=active;
                    }
                } else if (profileAPI(meta.apiEngine) && live.filter(m=>m.id===meta.id && m.apiEngine===meta.apiEngine).length===1) {
                    const matching=files.filter(m=>m.name===meta.id);
                    if (matching.length===1) item=matching[0];
                }
                item ??= service;
                if (!only || only.id===item.id) candidates.push({item,plan});
            }
        }
        if (!current()) return;
        // Restored catalogs may predate these listeners. Keep all choices when several are running.
        if (!only && candidates.length>1) {
            const additions=candidates.filter(({item})=>item.backend===API && !this.s.models.some(m=>m.id===item.id));
            if (additions.length) {
                this.s.models.push(...additions.map(c=>c.item));
                this.save();
                this.push();
            }
        }
        if (candidates.length!==1) return;
        const {item,plan}=candidates[0];
        if (!this.s.models.includes(item)) this.s.models=[...this.s.models.filter(m=>m.id!==item.id),item];
        if (selected!==item) this.apply(item,false);
        if (plan.meta.apiEngine===undefined) plan.meta={...plan.meta,apiEngine:portsAPI.apiEngine(found,plan.port)};
        return this.start({...plan,observed:true},true);
    }
    async load(track,prepared) {
        const {item,signal}=track;
        const waking=!!track.closeLocal;
        if (!waking && item.backend!==GG) this.push({phase:'loading'});
        const plan=prepared || await this.resolveEngine(item,signal);
        signal.throwIfAborted();
        if (plan.fresh || profileEngines.has(item.backend) && plan.exe) {
            if (plan.fresh) {
                const {modelName,quant,ggufQuant,capabilities,badges,size,maxContext,format}=plan.fresh;
                Object.assign(item,{modelName,quant,ggufQuant,capabilities,badges,size,maxContext,format});
                if (images.enabled(item)) item.imageLimit=plan.fresh.imageLimit;
            } else {
                Object.assign(item,{quant:plan.quant,size:plan.size,maxContext:plan.maxContext});
                readMetadata(item,{type:'llm',vision_config:plan.vision});
            }
            this.restoreContext(item);
            track.ctx=this.s.context*1024;
        }
        if (plan.exe) {
            track.exe=plan.exe;
            track.repo=plan.repo;
            await this.launch(track,plan);
        } else {
            track.port=plan.port;
            if (item.backend!==OL && item.backend!==LIVE && item.backend!==LM) {
                const found=await portsAPI.listeners();
                const engine=portsAPI.apiEngine(found,track.port);
                if (plan.meta?.apiEngine && plan.meta.apiEngine!==engine)
                    throw new NoticeError('本机引擎已变化 请刷新模型列表');
                track.upstreamKey=await this.serviceKey(track.port,found);
                if (engine==='mistralrs' && item.backend==='mistral.rs') track.control=await mistralControl(track,plan);
                else if (authVariables.has(engine)) {
                    const id=plan.instance || item.name;
                    const listing=await request(track.port,'/v1/models',null,{signal,timeout:2000,upstreamKey:track.upstreamKey});
                    const rows=listing.data?.filter(m=>m.alias_of!==id);
                    if (plan.observed && !rows?.some(m=>m.id===id && loadedService(m))) throw new NoticeError('模型已停止运行');
                    if (rows?.filter(row=>row.id===id).length===1)
                        track.control=await portsAPI.acquireControl(track.port,engine);
                }
            }
            if (!waking && !this.local && this.s.unifiedPort) await freePort(this.ports.ollama,track.clientPort,true,track.port);
            if (item.backend===GG || fileEngines.has(item.backend)) track.instance=plan.instance;
            else if (item.backend!==OL && !profileEngines.has(item.backend)) item.servicePort=track.port;
        }
        signal.throwIfAborted();
        if (!waking && this.s.phase!=='loading') this.push({phase:'loading'});
        const query=(route,body)=>request(track.port,route,body,{signal,upstreamKey:track.upstreamKey});
        const updateLimit=limit=>{
            if (!limit || item.maxContext===limit) return;
            item.maxContext=limit;
            this.restoreContext(item);
            track.ctx=this.s.context*1024;
        };
        const loadModel=(route,body)=>{
            signal.throwIfAborted();
            // An external service can finish loading after stop. Keep its reply so release() can unload our instance.
            return track.child?query(route,body):request(track.port,route,body);
        };
        const name=item.name;
        const warmProfile=profileEngines.has(item.backend) && (item.backend!==ST || !track.child || track.lazy);
        if (item.backend===API || managed.has(item.backend) || item.backend===GG || warmProfile) {
            track.borrowed=!track.child && !track.control;
            if (item.backend===GG && track.child) {
                const meta=await request(track.port,'/props',null,{signal,timeout:1500}).catch(()=>null);
                signal.throwIfAborted();
                const actual=meta?.default_generation_settings?.n_ctx;
                track.actual=validLimit(actual) ? actual:track.ctx;
            } else if (plan.meta) {
                track.actual=[plan.context,plan.meta.context_length,plan.meta.meta?.n_ctx,plan.meta.max_model_len].find(validLimit) ||
                    (profileEngines.has(item.backend) ? contextLimit(plan.meta):null);
                if (item.backend!==GG) readMetadata(item,plan.meta);
            }
            const result=await query('/v1/chat/completions',{model:track.instance || name,messages:[{role:'user',content:'Hi'}],max_tokens:1,stream:false});
            if (!Array.isArray(result.choices) || !result.choices[0] || ReplyUsage.failed(result))
                throw new NoticeError('模型未能通过聊天测试 请检查引擎');
        } else if (item.backend===LM) {
            const {meta}=plan;
            readMetadata(item,meta);
            updateLimit(contextLimit(meta));
            const existing=meta.loaded_instances?.[0];
            if (existing?.id) {
                track.borrowed=true;
                track.instance=existing.id;
                track.actual=existing.config?.context_length || null;
            } else {
                const result=await loadModel('/api/v1/models/load',{model:name,context_length:track.ctx});
                if (!result.instance_id) throw new NoticeError('未能加载 LM Studio 模型。');
                track.instance=result.instance_id;
                track.loaded=true;
                track.actual=result.load_config?.context_length || track.ctx;
            }
        } else if (item.backend===OL || item.backend===LIVE) {
            const show=await query('/api/show',{model:name});
            if (show.remote_host || show.remote_model) throw new NoticeError('仅支持本机模型。');
            if (Array.isArray(show.capabilities) && !show.capabilities.includes('completion'))
                throw new NoticeError('该模型不支持文字对话。');
            readMetadata(item,show);
            updateLimit(contextLimit(show.model_info));
            const running=async()=>{
                const data=await query('/api/ps');
                return data.models?.find(m=>m.name===name || m.model===name);
            };
            let model=!track.child && await running();
            if (model) track.borrowed=true;
            else {
                await loadModel('/api/generate',{model:name,stream:false,keep_alive:track.child?-1:300,options:{num_ctx:track.ctx}});
                track.loaded=true;
                signal.throwIfAborted();
                model=await running();
                if (!model) throw new NoticeError('模型未驻留，请检查本机 Ollama。');
            }
            track.actual=model.context_length || null;
        }
        signal.throwIfAborted();
        if (waking) return;
        track.closeLocal=await this.ensureLocal(track.clientPort,track.client,track.port);
        signal.throwIfAborted();
        track.clientPort=track.closeLocal.port;
        if (this.s.unifiedAccess) this.s.unifiedPort=track.clientPort;
        else if (!this.restoreOne) this.enginePort=track.clientPort;
        if (this.lan?.item===item && !this.s.unifiedAccess && item.backend===LM)
            this.lan.legacyID=track.instance;
        // A switch during model loading invalidates the previously chosen provider.
        if (track.one!==this.s.unifiedAccess) delete track.client;
        if (!portsAPI.sync(track.client,track.clientPort)) this.s.error='模型已启动，但未能同步 OpenCode 地址。';
        else if (!this.s.unifiedAccess && track.client && track.client.port!==track.clientPort &&
            ((item.backend===API && !item.apiEngine && !this.apiPorts.has(track.port)) || track.control) && (track.client.port===track.port ||
                portsAPI.originalAPI(this.apiRoutes,track.client)?.upstream===track.port)) {
            const provider=portsAPI.providerID(track.client);
            this.apiRoutes=this.apiRoutes.filter(r=>r.provider!==provider).slice(-11);
            this.apiRoutes.push({provider,name:item.name,owner:item.owner || '',upstream:track.port,proxy:track.clientPort,engine:track.control?.engine});
        }
        delete track.client;
        if (this.recent[0]!==item.id) this.recent=[item.id,...this.recent.filter(id=>id!==item.id).slice(0,11)];
        this.save();
        this.push({phase:'ready',endpoint:'http://'+HOST+':'+track.clientPort,borrowed:track.borrowed,actualContext:track.actual,
            readySince:track.borrowed ? null : this.s.readySince ?? Date.now()});
        this.armIdle(track);
        if (track.control) this.watchControl(track);
        await this.openShare();
    }
    // The public listener belongs to the app, not to any particular engine.
    // This lets the first request wait on its original socket through a switch.
    async ensureLocal(preferred,client,upstream) {
        if (this.local) return this.local;
        if (this.openingLocal) return this.openingLocal;
        this.openingLocal=(async()=>{
            const reserved=new Set([upstream,...this.apiPorts,...this.s.models.map(m=>m.servicePort)]);
            const pinned=!!this.s.unifiedPort || client?.models.length>1 && client.port===preferred;
            const port=await freePort(this.ports.ollama,preferred,pinned,reserved);
            if (this.closed) throw new NoticeError('软件正在退出');
            const local=await openLocal({port,
                snapshot:()=>this.routingSnapshot(),
                activate:(item,signal,generation,one)=>this.activateRequest(item,signal,generation,false,one),
                imageSize:item=>images.savedOptions(this.imageSettings.get(item.id)).size,
                onUsage:(item,count)=>this.usage.record(item,'chat',count),
                onActivity:active=>{
                    if (!this.track || this.track.signal.aborted) return;
                    this.track.localActive=active;
                    this.syncDevices(true);
                }
            });
            if (this.closed) {local();throw new NoticeError('软件正在退出');}
            return this.local=local;
        })();
        try {return await this.openingLocal;}
        finally {this.openingLocal=null;}
    }
    async listenWhileIdle() {
        if (this.closed || this.s.phase!=='off') return;
        const item=this.s.selected;
        if (!item) {
            this.local?.();
            this.local=null;
            if (this.lan) this.closeShare(this.s.unifiedAccess);
            return;
        }
        const client=this.clientFor(item);
        try {
            const local=await this.ensureLocal(this.portFor(item,client),client);
            if (this.closed || this.s.phase!=='off' || this.s.selected!==item) return;
            const endpoint='http://'+HOST+':'+local.port;
            if (this.s.endpoint!==endpoint) this.push({endpoint});
        } catch (error) {
            if (!this.closed) this.push({error:errorText(error)});
        }
        await this.openShare();
    }
    routingSnapshot() {
        return {models:this.s.models,selected:this.s.selected,one:this.s.unifiedAccess,recent:this.recent,
            instance:this.track?.instance,ready:this.s.phase==='ready' && !this.s.sleeping};
    }
    async activateRequest(item,signal,generation,remote,one=this.s.unifiedAccess) {
        const busy=()=>{throw new RequestError(409,'模型正在使用 请稍后重试');};
        const available=()=>!this.closed && this.track?.item===item && this.s.phase==='ready' && !this.track.signal.aborted;
        signal.throwIfAborted();
        if (this.closed || !item || !this.s.models.includes(item) ||
            (remote && (remote!==this.lan || one!==this.s.unifiedAccess ||
                (item!==this.s.selected && !(one && remote.snapshot && this.s.oneShareEnabled)))))
            throw new RequestError(503,'当前模型不可用');
        if (!generation) {
            if (!available() || this.s.sleeping) throw new RequestError(503,'模型尚未就绪');
            return this.gateway(this.track);
        }
        const change=one!==this.s.unifiedAccess;
        if (this.activating) {
            if (this.activating.item!==item || this.activating.one!==one) busy();
            await this.activating.join(signal);
        } else if (!available() || change) {
            if (this.s.scanning || this.preflight || this.s.phase==='stopping') busy();
            const request=this.activating=new Activation(item,one);
            // The LAN queue is serialized. Do not count its own waiting jobs as competing generation.
            request.remote=remote;
            const first=request.join(signal);
            void request.run(async()=>{
                if (item===this.s.selected && !change)
                    return this.s.phase==='off' ? this.start(null,false,true):this.track.loading;
                if (!['off','ready'].includes(this.s.phase) || this.s.generating || this.s.waking ||
                    (this.lan!==remote && this.lan?.jobs.size) || this.local?.busy()) busy();
                if (!available()) return this.select(item.id,request);
                if (this.s.sleeping) await this.wake(this.track);
                if (!available() || !request.wanted()) return;
                if (!this.setMode(one,true)) throw new RequestError(503,saveError);
                await this.openShare();
            },()=>{if (this.activating===request) this.activating=null;});
            await first;
        }
        signal.throwIfAborted();
        if (!available() || one!==this.s.unifiedAccess) throw new RequestError(503,'模型启动失败 请检查本机引擎');
        return this.gateway(this.track);
    }
    start(prepared,automatic=false,request=false) {
        const item=this.s.selected;
        if (this.closed || this.s.phase!=='off' || !item) return;
        if (!automatic && !request && this.s.autoConnect && item.id!==this.lastId) this.remember(item);
        ++this.revision;
        this.pendingScan=null;
        const abort=new AbortController();
        // A client using this address already knows where to reach us. Do not
        // rewrite other applications' providers or the user's startup target.
        const client=request ? undefined:this.clientFor(item);
        const track={item,abort,client,automatic,signal:abort.signal,ctx:this.s.context*1024,borrowed:false,loaded:false,
            one:this.s.unifiedAccess,clientPort:this.portFor(item,client)};
        this.track=track;
        this.push({phase:'starting',error:'',scanning:false,endpoint:'http://'+HOST+':'+track.clientPort});
        track.loading=this.load(track,prepared);
        return track.loading.catch(async error=>{
            if (track.signal.aborted || this.track!==track) return track.closing;
            this.s.error=errorText(error);
            await this.stop(null,true);
        });
    }
    // The listeners outlive each engine instance. Read credentials only after the
    // shared wake has finished, since the port, key and Studio ID can all change.
    gateway(track) {
        return {
            upstream:async signal=>{
                if (track.control && this.s.phase!=='ready') throw new NoticeError('正在停止模型');
                await this.wake(track,signal);
                track.signal.throwIfAborted();
                return {port:track.port,model:track.instance || track.item.name,key:track.upstreamKey};
            },
            activity:delta=>{
                if (track.signal.aborted || this.track!==track) return;
                track.apiCalls=(track.apiCalls || 0)+delta;
                const active=track.apiCalls>0;
                if (this.s.apiGenerating===active) return;
                this.s.apiGenerating=active;
                this.notify('apiGenerating',active);
            },
            idle:()=>this.armIdle(track)
        };
    }
    armIdle(track,retry=false) {
        if (!track) return;
        clearTimeout(track.idle);
        track.idle=null;
        if (this.closed || this.track!==track || !this.s.idleEnabled || this.s.phase!=='ready' ||
            this.s.sleeping || track.borrowed || !(track.child || track.loaded)) return;
        track.idle=setTimeout(()=>this.sleep(track),retry ? 1000:this.s.idleMinutes*60000).unref();
    }
    sleep(track) {
        if (this.track!==track || this.closed || !this.s.idleEnabled || this.s.phase!=='ready' ||
            this.s.sleeping || track.borrowed || !(track.child || track.loaded)) return;
        if (this.preflight || this.updateBusy()) return this.armIdle(track,true);
        clearTimeout(track.idle);
        const readySince=this.s.readySince;
        track.parking=this.unload(track).then(released=>{
            if (!released && !track.signal.aborted) {
                this.push({sleeping:false,readySince});
                this.armIdle(track);
            }
        }).finally(()=>{track.parking=null;});
        this.push({sleeping:true,readySince:null});
        return track.parking;
    }
    wake(track,signal=track.signal) {
        track.signal.throwIfAborted();
        signal.throwIfAborted();
        if (!this.s.sleeping) return;
        if (track.wakeClients) return track.wakeClients.join(signal);
        const clients=track.wakeClients=new Activation(track.item,track.one);
        const first=clients.join(signal);
        // Shutdown waits for the engine itself, even if every caller has disconnected.
        track.wake=clients.run(()=>this.resume(track),()=>{track.wakeClients=track.wake=null;});
        this.push({waking:true,error:''});
        return first;
    }
    async resume(track) {
        try {
            await track.parking;
            track.signal.throwIfAborted();
            if (!this.s.sleeping) return this.push({waking:false});
            await this.load(track);
            track.signal.throwIfAborted();
            this.push({sleeping:false,waking:false,borrowed:track.borrowed,actualContext:track.actual,
                readySince:track.borrowed ? null:Date.now()});
            this.armIdle(track);
        } catch (error) {
            if (!track.signal.aborted) {
                await this.unload(track);
                if (!track.signal.aborted) this.push({waking:false,error:errorText(error)});
            }
            throw error;
        }
    }
    watchControl(track) {
        track.watch=setTimeout(async()=>{
            const current=()=>this.track===track && this.s.phase==='ready' && !track.signal.aborted;
            if (!current()) return;
            // A zero signal tests process liveness without periodically launching PowerShell.
            let alive=true;
            try {process.kill(track.control.pid,0);}
            catch {alive=await portsAPI.verifyControl(track.control);}
            if (!current()) return;
            if (!alive) return this.stop();
            this.watchControl(track);
        },10000).unref();
    }
    async stopControlled(track) {
        const {control,port,upstreamKey}=track,model=track.instance || track.item.name;
        const options={timeout:4000,upstreamKey};
        if (!await portsAPI.verifyControl(control)) {
            this.s.error='服务进程已变化 已断开连接';
            return;
        }
        const listing=await request(port,'/v1/models',null,options);
        const mistral=control.engine==='mistralrs';
        const rows=mistral ? mistralModels(listing.data):listing.data?.filter(row=>row.alias_of!==model);
        const matches=rows?.filter(row=>row.id===model);
        if (matches?.length!==1 || (mistral && rows.length!==1)) {
            this.s.error='运行模型已变化 已断开连接';
            return;
        }
        if (serviceStatus(matches[0])==='unloaded' || matches[0].is_loaded===false) return;
        try {
            if (mistral) {
                // Only unload the exact verified file. Never terminate an external mistral.rs server.
                if (serviceStatus(matches[0])!=='loaded' ||
                    await mistralOperation(port,model,track.signal).catch(()=>null)!=='loaded' ||
                    !await portsAPI.verifyControl(control)) {
                    this.s.error='运行模型已变化 已断开连接';
                    return;
                }
                if (await mistralOperation(port,model,track.signal,'unload')!=='unloaded' ||
                    await mistralOperation(port,model,track.signal)!=='unloaded') throw new NoticeError('未确认引擎卸载模型');
                return;
            }
            const route=control.engine==='polystrata'?'/v1/unload':'/models/unload';
            const result=await request(port,route,{model},{...options,timeout:15000});
            if (result.error || result.model && result.model!==model || !(result.success===true || result.unloaded===true ||
                ['unloaded','not loaded'].includes(serviceStatus(result)))) throw new NoticeError('未确认引擎卸载模型');
        } catch (error) {
            if (error.statusCode===409) throw new NoticeError('模型正在使用 请稍后停止');
            if (mistral && [401,403,404,405,501].includes(error.statusCode)) {
                this.s.error='引擎不允许卸载 已断开连接';
                return;
            }
            if (control.engine!=='inferssd' || rows.length!==1 || ![404,405,501].includes(error.statusCode)) throw error;
            // The single-model InferSSD worker has no router unload endpoint.
            if (!await portsAPI.releaseControl(control)) throw new NoticeError('未确认引擎停止');
            return;
        }
        const after=await request(port,'/v1/models',null,options);
        if (!Array.isArray(after.data) || after.data.some(r=>r.id===model && (r.is_loaded===true ||
            ['ready','loaded','running','active','serving'].includes(serviceStatus(r)))))
            throw new NoticeError('未确认引擎卸载模型');
    }
    async stopModel(next=null) {
        const track=this.track;
        if (!track?.control || this.s.phase!=='ready') return this.stop(next);
        if (this.s.generating || this.lan?.jobs.size || track.closeLocal?.busy?.()) {
            this.push({error:'模型正在使用 请稍后停止'});
            return;
        }
        this.s.error='';
        clearTimeout(track.watch);
        this.push({phase:'stopping'});
        try {
            await this.stopControlled(track);
        } catch (error) {
            if (this.track===track && !track.signal.aborted) {
                this.push({phase:'ready',error:errorText(error)});
                this.watchControl(track);
            }
            return;
        }
        if (this.track===track && !track.signal.aborted) return this.stop(next);
    }
    stop(next=null,failed=false) {
        const track=this.track;
        if (!track) return;
        clearTimeout(track.watch);
        // A separate stop during unloading cancels the queued switch.
        track.next=next;
        if (track.closing) return track.closing;
        const keepOne=next?.request?.one && this.s.unifiedAccess && this.lan?.snapshot;
        if (this.closed || (next && !keepOne)) {
            if (this.lan || this.s.shareError || this.s.oneShareError) this.closeShare(this.s.unifiedAccess);
        } else if (!failed && !keepOne) this.lan?.disconnectClients();
        if (!failed && !next?.request) this.local?.disconnect();
        clearTimeout(track.idle);
        track.abort.abort();
        track.chat?.abort();
        this.push({phase:'stopping',sleeping:false,waking:false,apiGenerating:false});
        track.closing=this.release(track);
        return track.closing;
    }
    async release(track) {
        await Promise.allSettled([track.loading,track.reply,track.parking,track.wake]);
        await this.unload(track);
        this.track=null;
        if (track.next && !this.closed && !this.s.error && this.s.selected===track.item &&
            (!track.next.request || track.next.request.wanted())) {
            // Change engines without publishing an idle frame or resetting the running clock.
            this.s.phase='off';
            this.s.borrowed=false;
            const {item,plan,request}=track.next;
            this.apply(item,!request,!!request);
            return this.start(plan,false,!!request);
        }
        if (this.restoreOne && !this.closed) {
            this.setMode(true,true);
            track.one=true;
        }
        // A mode changed while ready keeps the live port until the user stops.
        // Then restore the ordinary provider without touching a dedicated One address.
        if (this.local && !this.closed && track.one!==this.s.unifiedAccess && !this.s.error) {
            this.local();
            this.local=null;
        }
        this.push({phase:'off',readySince:null,generating:false,borrowed:false,actualContext:null,
            endpoint:'http://'+HOST+':'+this.portFor(track.item,this.clientFor(track.item))});
        await this.listenWhileIdle();
    }
    async unload(track) {
        track.unloading=true;
        if (track.loaded && !track.borrowed) {
            try {
                const opts={timeout:track.child ? 3000:15000};
                if (track.item.backend===LM) {
                    await request(track.port,'/api/v1/models/unload',{instance_id:track.instance},opts);
                } else if (!track.child || (track.child.exitCode===null && track.child.signalCode===null)) {
                    await request(track.port,'/api/generate',{model:track.item.name,keep_alive:0},opts);
                }
            } catch {
                if (!track.child) {
                    this.s.error='未确认卸载，请检查本机服务。';
                    track.unloading=false;
                    return false;
                }
            }
        }
        const running=()=>track.child?.pid && track.child.exitCode===null && track.child.signalCode===null;
        if (running() && track.child.stdin?.writable) {
            // Let the owner release its inference children and temporary files on EOF.
            track.child.stdin.end();
            await waitForExit(track.closed,8000);
        }
        // Basalt can delegate inference to Python. End only the tree we started.
        if (process.platform==='win32' && (images.enabled(track.item) || managed.has(track.item.backend) || profileEngines.has(track.item.backend)) && running()) {
            const kill=path.join(process.env.SystemRoot || 'C:\\Windows','System32','taskkill.exe');
            await new Promise(resolve=>execFile(kill,['/PID',String(track.child.pid),'/T','/F'],
                {windowsHide:true,timeout:4000},()=>resolve()));
        }
        if (running()) {
            track.child.kill();
            if (!await waitForExit(track.closed,3000)) {
                track.child.kill('SIGKILL');
                await track.closed;
            }
        }
        if (track.sessionDir) await fsp.rm(track.sessionDir,{recursive:true,force:true,maxRetries:3}).catch(()=>{
            this.s.error='未能清理引擎临时配置';
        });
        if (images.enabled(track.item) && this.s.selected===track.item) {
            try {this.album.cleanWork();}
            catch {this.s.error='图片临时文件未能清理 请检查文件权限';}
        }
        for (const field of ['child','closed','port','instance','upstreamKey','sessionDir','actual','exe','repo','lazy'])
            delete track[field];
        track.unloading=track.loaded=track.borrowed=false;
        return true;
    }
    async select(id,request=null) {
        if (this.s.generating || !['off','ready'].includes(this.s.phase)) return;
        const item=this.s.models.find(m=>m.id===id);
        this.preflight?.abort();
        if (!item) return;
        if (item===this.s.selected && !request) {
            if (this.s.autoConnect && id!==this.lastId) this.remember(item);
            return;
        }
        const prior=this.track,{phase,selected}=this.s;
        if (phase==='ready' || request) {
            const checkRequests=()=>{
                if (this.s.waking || this.local?.busy() ||
                    (request || this.s.unifiedAccess || images.enabled(selected)) && this.lan?.jobs.size && this.lan!==request?.remote) {
                    if (request) throw new RequestError(409,'模型正在使用 请稍后重试');
                    throw new NoticeError('请求处理中 请稍后切换模型');
                }
            };
            checkRequests();
            const probe=this.preflight=new AbortController();
            const current=()=>!this.closed && !probe.signal.aborted && !this.s.generating &&
                this.s.phase===phase && this.track===prior && this.s.selected===selected &&
                (!request || request.wanted() && this.s.models.includes(item));
            let plan;
            try {plan=await this.resolveEngine(item,prior ? AbortSignal.any([probe.signal,prior.signal]):probe.signal);}
            catch (error) {if (current()) throw error;return;}
            finally {if (this.preflight===probe) this.preflight=null;}
            if (!current()) return;
            checkRequests();
            if (request && request.one!==this.s.unifiedAccess && !this.setMode(request.one,true,item))
                throw new RequestError(503,saveError);
            this.s.error='';
            if (phase==='off') {
                if (item!==selected) this.apply(item,false,true);
                return this.start(plan,false,true);
            }
            // An API request may detach from a third-party service, never stop its process.
            return request ? this.stop({item,plan,request}):this.stopModel({item,plan});
        }
        this.apply(item);
        this.push();
        await this.listenWhileIdle();
        if (item.backend!==LIVE) return;
        await this.serviceDetails(item);
        if (this.s.selected===item && this.s.phase==='off' && !this.closed) {
            this.restoreContext(item);
            this.save();
            this.push();
        }
    }
    generate(input) {
        if (this.s.phase!=='ready' || this.s.generating || !this.album) return;
        const track=this.track,album=this.album;
        if (input?.images?.length>1 && !(track.item.imageLimit>1)) {
            this.push({error:'当前模型只支持一张参考图'});
            return;
        }
        let data;
        try {
            data=images.chatPayload(track.item,this.s.imageSettings,input);
        } catch {
            this.push({error:track.item.imageMode==='edit' && !input?.image && !input?.images?'请先添加参考图片':'请检查图片和提示词长度'});
            return;
        }
        const chat=track.chat=new AbortController();
        const refs=data.images || (data.image ? [data.image]:[]);
        const route=images.routes[refs.length ? 1:0];
        const turns=album.begin(data.prompt,refs);
        this.push({turns:turns.slice(-images.messageLimit),generating:true,error:'',replyId:this.s.replyId+1});
        track.reply=this.gateway(track).upstream(chat.signal).then(async ({port,key})=>{
            const started=performance.now();
            const raw=await request(port,route,data,{signal:chat.signal,timeout:generationIdleMs,upstreamKey:key});
            chat.signal.throwIfAborted();
            const {body,counts}=images.result(raw,(performance.now()-started)/1000);
            this.usage.record(track.item,'chat',counts);
            try {await album.append(turns,body.data[0].b64_json,chat.signal);}
            catch {throw new NoticeError('图片保存失败 请检查磁盘空间');}
            return true;
        }).catch(error=>{
            if (!chat.signal.aborted) this.s.error=error instanceof NoticeError && !error.statusCode ? error.message:
                error.statusCode===429?'图片引擎忙 请稍后重试':'未能生成图片 请检查引擎和可用内存';
        }).finally(()=>{
            album.pending.clear();
            track.chat=null;
            this.push({turns:album.turns(),generating:false});
            this.armIdle(track);
        });
        return track.reply;
    }
    send(input) {
        if (this.s.phase!=='ready' || this.s.generating || typeof input!=='string' || !input.trim()) return;
        const track=this.track;
        const chat=new AbortController();
        track.chat=chat;
        const previous=this.s.turns;
        const messages=previous.slice(2-images.messageLimit).concat({role:'user',content:input.trim()});
        const payload={messages,stream:true};
        const ollama=[OL,LIVE].includes(track.item.backend);
        const answer={role:'assistant',content:''};
        const replyId=this.s.replyId+1;
        this.push({turns:messages.concat(answer),error:'',generating:true,replyId});
        // Full snapshots bookend the stream. In between, only send new text.
        const usage=new ReplyUsage();
        let offset=0,pending='',timer,limit=false;
        const publish=()=>{
            timer=undefined;
            if (chat.signal.aborted) return;
            this.notify('reply',{replyId,offset,text:pending});
            pending='';
            offset=answer.content.length;
        };
        const stream=line=>{
            const raw=line.replace(/^data:\s*/, '').trim();
            if (raw==='[DONE]') return true;
            if (!raw || raw.startsWith(':') || /^(event|id|retry)(:|$)/.test(raw)) return false;
            const obj=JSON.parse(raw);
            if (ReplyUsage.failed(obj)) throw new NoticeError('模型回复失败，请检查本机服务后重试。');
            usage.update(obj);
            const choice=obj.choices?.[0];
            if ((choice?.finish_reason ?? obj.done_reason)==='length') limit=true;
            const text=ollama ? obj.message?.content :
                choice?.delta?.content ?? (!answer.content ? choice?.message?.content : undefined);
            if (typeof text==='string' && text && !chat.signal.aborted) {
                answer.content+=text;
                pending+=text;
                if (!offset) publish();
                else timer??=setTimeout(publish,50);
            }
            if (!ollama && (choice?.finish_reason || (choice?.message && !line.startsWith('data:')))) stream.finished=true;
            return obj.done===true;
        };
        const route=ollama?'/api/chat':'/v1/chat/completions';
        track.reply=this.gateway(track).upstream(chat.signal).then(({port,model,key})=>{
            chat.signal.throwIfAborted();
            payload.model=model;
            if (ollama) {
                if (!track.borrowed) {
                    payload.options={num_ctx:track.ctx};
                    payload.keep_alive=track.child?-1:300;
                }
                if (/qwen4/i.test(model)) payload.think='high';
            } else payload.stream_options={include_usage:true};
            return request(port,route,payload,{signal:chat.signal,stream,timeout:generationIdleMs,upstreamKey:key});
        }).then(()=>{
            const counts=usage.result();
            // A reasoning-only response can consume the entire output budget without visible text.
            if (!chat.signal.aborted && (answer.content || (limit && counts?.output>0)))
                this.usage.record(track.item,'chat',counts);
        }).catch(e=>{
            if (chat.signal.aborted) return;
            this.s.error=e instanceof SyntaxError || e.code==='ECONNRESET' ? interruptedReply : errorText(e);
        }).finally(()=>{
            clearTimeout(timer);
            if (!answer.content) {
                this.s.turns=previous;
                if (!chat.signal.aborted && !this.s.error) this.s.error='未收到文本回复，请重试。';
            }
            track.chat=null;
            this.push({generating:false});
            this.armIdle(track);
        });
        return track.reply.then(()=>!!answer.content);
    }
    async invoke(action,arg) {
        if (this.closed && action!=='quit') return this.snapshot();
        try {
            if (['select','start','stop'].includes(action)) this.connectOnInit=null;
            switch (action) {
                case 'state':this.syncLoginItem();break;
                case 'initialize':
                    if (this.initialized) break;
                    this.initialized=true;
                    if (this.pendingScan) await this.pendingScan.result;
                    if (!this.s.catalogReady) await this.scan();
                    else {
                        if (!this.s.selected && this.s.models.length) {
                            this.apply(this.s.models.find(m=>m.id===this.lastId) || this.s.models[0],false);
                            this.push();
                        }
                        await this.listenWhileIdle();
                    }
                    // Do not hold the renderer's initialization IPC open during model loading.
                    if (this.connectOnInit && !this.closed && this.s.phase==='off' && !this.s.scanning) {
                        if (this.s.selected?.id===this.connectOnInit) {
                            this.connectOnInit=null;
                            void this.start(null,true);
                        }
                        else if (!this.s.error) this.push({error:'上次选择的模型不可用 请重新选择'});
                    } else if (!this.closed) {
                        void this.observeRunning().catch(()=>{});
                    }
                    break;
                case 'launchAtLogin':
                    if (typeof arg==='boolean') this.syncLoginItem(arg);
                    break;
                case 'idleEnabled':
                case 'idleMinutes':{
                    const previous=this.s[action];
                    if (arg===previous || (action==='idleEnabled' ? typeof arg!=='boolean' : !idleOptions.includes(arg))) break;
                    this.s[action]=arg;
                    if (!this.save()) {
                        this.push({[action]:previous});
                        break;
                    }
                    this.push();
                    this.armIdle(this.track);
                    if (action==='idleEnabled' && !arg && this.s.sleeping) await this.wake(this.track);
                    break;
                }
                case 'unifiedAccess':{
                    if (typeof arg!=='boolean') break;
                    if (arg===this.s.unifiedAccess) {
                        if (!arg && this.restoreOne) {
                            this.restoreOne=undefined;
                            this.save();
                        }
                        break;
                    }
                    if (!this.setMode(arg)) break;
                    if (this.s.phase==='off') {
                        this.local?.();
                        this.local=null;
                        this.s.endpoint='http://'+HOST+':'+this.portFor(this.s.selected,this.clientFor(this.s.selected));
                        await this.listenWhileIdle();
                    } else await this.openShare();
                    break;
                }
                case 'hideTrayIcon':
                case 'hideTaskbarIcon':{
                    if (typeof arg!=='boolean' || arg===this.s[action]) break;
                    const {hideTrayIcon,hideTaskbarIcon}=this.s;
                    this.s.hideTrayIcon=arg && action==='hideTrayIcon';
                    this.s.hideTaskbarIcon=arg && action==='hideTaskbarIcon';
                    if (!this.save()) Object.assign(this.s,{hideTrayIcon,hideTaskbarIcon});
                    this.push();
                    break;
                }
                case 'resetUsage':
                    try {this.usage.reset();}
                    catch {return {...this.snapshot(),usageReset:false};}
                    return {...this.snapshot(),usageReset:true};
                case 'autoCheckUpdates':
                    if (typeof arg!=='boolean' || arg===this.s[action]) break;
                    this.s[action]=arg;
                    if (!this.save()) this.s[action]=!arg;
                    this.push();
                    break;
                case 'autoConnect':{
                    if (typeof arg!=='boolean' || arg===this.s.autoConnect) break;
                    const {lastId,lastName}=this;
                    this.connectOnInit=null;
                    this.s.autoConnect=arg;
                    if (arg || this.s.selected) this.remember(this.s.selected,false);
                    if (!this.save()) {
                        this.lastId=lastId;this.lastName=lastName;
                        this.s.autoConnect=!arg;
                    } else if (!arg && this.track?.automatic && ['starting','loading'].includes(this.s.phase)) {
                        await this.stop();
                    }
                    this.push();
                    break;
                }
                case 'scan':await this.scan();await this.observeRunning();break;
                case 'addService':{
                    const added=!this.s.scanning && portsAPI.valid(arg) && await this.scan(null,false,arg);
                    return {...this.snapshot(),addedService:!!added};
                }
                case 'resetOneShareKey':await this.resetShareKey(true);break;
                case 'oneShare':await this.share(arg,true);break;
                case 'share':await this.share(arg);break;
                case 'resetShareKey':this.resetShareKey();break;
                case 'addFolder':
                case 'removeFolder':{
                    if (!localPath(arg)) break;
                    const folder=path.resolve(arg);
                    if (action==='addFolder') {
                        if (folder===path.parse(folder).root || key(folder)===key(this.home) || !fs.statSync(folder).isDirectory())
                            throw new NoticeError('请选择具体的本机模型目录。');
                    }
                    await this.scan(folder,action==='removeFolder');
                    break;
                }
                case 'imageSettings':
                    if (this.album && arg?.id===this.s.selected.id && ['off','ready'].includes(this.s.phase)) {
                        const settings=images.options({...this.s.imageSettings,...arg});
                        const prior=this.imageSettings.get(arg.id);
                        if (!this.savePending && prior && prior.size===settings.size &&
                            prior.steps===settings.steps && prior.strength===settings.strength) break;
                        this.imageSettings.set(arg.id,settings);
                        this.save();
                        this.push({imageSettings:settings});
                    }
                    break;
                case 'context':
                    if (this.s.phase==='off' && this.s.selected && !this.album && ![API,'OpenVINO'].includes(this.s.selected.backend) &&
                        this.s.contextOptions.includes(arg)) {
                        const id=this.s.selected.usageID || this.s.selected.id;
                        if (!this.savePending && this.contexts.get(id)===arg) break;
                        this.contexts.set(id,arg);
                        this.save();
                        this.push({context:arg});
                    }
                    break;
                case 'select':{
                    const wasIdle=this.s.phase==='off';
                    await this.select(arg);
                    if (wasIdle && this.s.selected?.id===arg) await this.observeRunning(this.s.selected);
                    break;
                }
                case 'start':await this.start();break;
                case 'stop':this.preflight?.abort();await this.stopModel();break;
                case 'send':{
                    // The renderer may have already moved on to another model by the time this resolves.
                    const success=await (this.album ? this.generate(arg):this.send(arg));
                    if (!success) return {...this.snapshot(),chatRolledBack:true};
                    break;
                }
                case 'clear':
                    if (!this.s.generating) {
                        try {this.album?.clear(!!this.track?.child);}
                        catch {throw new NoticeError('图片记录未能清空 请检查文件权限');}
                        this.histories.delete(this.s.conversationId);
                        this.push({turns:[],imageHistory:false,replyId:this.s.replyId+1,error:''});
                        return {...this.snapshot(),chatCleared:true};
                    }
                    break;
                case 'cancel':this.track?.chat?.abort();break;
                case 'quit':
                    this.closed=true;
                    this.preflight?.abort();
                    this.local?.();
                    this.local=null;
                    if (this.lan) this.closeShare(this.s.unifiedAccess);
                    this.usage.cancelQueries(true);
                    ++this.revision;
                    if (this.savePending) this.save();
                    try {await this.stop();} finally {
                        for (const album of this.albums.values()) {
                            try {album.dispose();} catch {this.s.error='图片临时文件将在下次启动时重试清理';}
                        }
                        this.albums.clear();
                        this.histories.clear();
                        this.s.turns=[];
                        this.usage.close();
                    }
                    break;
                default:throw new NoticeError('未知操作。');
            }
        } catch (error) {
            this.push({error:errorText(error)});
        }
        return this.snapshot();
    }
}
module.exports={Backend};
