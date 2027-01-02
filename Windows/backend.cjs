'use strict';

// All service requests are made from the main process to fixed loopback addresses.
// Model paths and command lines never come directly from the renderer.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const {randomBytes,createHash} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const portsAPI=require('./ports.cjs');
const {Activation,launchChild,stopChild,memoryPressure,waitForRelease,cancelIdle,resetIdle}=require('./lifecycle.cjs');
const {OneQueue}=require('./scheduler.cjs');
const {matchesSource,applyReasoning,effortOptions,preferredStrength}=require('./model-routing.cjs');
const {ViewState}=require('./view-state.cjs');
const strata=require('./strata.cjs');
const {OL,LIVE,LM,GG,API,ST,apiLabels,managed,readMetadata,reasoningLevels,defaultReasoningLevel,detectTags,exactQuant,entry,entryID,cleanName,isEngineName,isNonChatName,validModelTitle,key,validLimit,contextLimit,nameQuant,rules:{ggufTypes}}=require('./model-metadata.cjs');
const {ggufHeader,inspectOllamaWeight,inspectGGUF,auxiliary,pairVision}=require('./gguf.cjs');
const images=require('./images.cjs');
const direct=require('./engines.cjs');
const {locations,localPath}=require('./discovery.cjs');
const {LANShare,openLocal,RequestError,NoticeError,EngineUnavailable,StartupError,generationIdleMs,videoIdleMs,alias,network,sharePort,outputLimitMessage}=require('./lan.cjs');
const {UsageBook,ReplyUsage,routingKey}=require('./usage.cjs');
const {Preferences}=require('./preferences.cjs');
const {request,freePort,findEngine,HOST,interruptedReply}=require('./engine-host.cjs');
// Older service snapshots omitted task and pipeline tags. Recheck anonymous aliases once.
const catalogVersion=13;
const forks=require('./forks.cjs');
const infer=require('./inferssd.cjs');
const {ServiceChats,replacedWeights,selectionAfterScan,profileEngines,profileAPI,digestOf,ollamaCompletion,localChat,catalogChat,apiOwner,apiID,apiWeightSize,combine,listServices,mistralModels,hasPrecision}=require('./service-catalog.cjs');
const idleOptions=[5,15,30,60];
const llamaAPI=engine=>engine==='llama.cpp' || engine==='llamafile';
const fileEngines=new Set(['InferSSD','Basalt-Ada','mistral.rs']);
const saveError = '未能保存模型偏好，请检查应用数据目录权限。';
const authVariables=new Map([['polystrata','STRATA_API_KEY'],['projectmaya','MAYA_API_KEY'],
    ['basalt-ada','BASALT_ADA_API_KEY'],['inferssd','LLAMA_API_KEY']]);
// Only classify failures during engine preparation. Catalog, authorization,
// cancellation, port and busy errors must never trigger another model.
const failedEngine=e=>e instanceof EngineUnavailable || e?.statusCode===500 || e?.statusCode===507 ||
    e?.constructor===Error && !e.statusCode && (!e.code || ['ENOENT','ENOMEM'].includes(e.code));
const validServiceKey=value=>typeof value==='string' && /^[!-~]{1,4096}$/.test(value);
const {serviceStatus,serviceActivity,loadedService,acquireService,unloadControlled}=require('./service-control.cjs');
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

async function readObject(file,manifest=false,limit=32*1024*1024) {
    try {
        const stat = await fsp.stat(file);
        if (!stat.isFile() || stat.size > limit) return null;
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

function copyReasoning(target,source) {
    target.reasoningLevels=source.reasoningLevels;
    target.defaultReasoningLevel=source.defaultReasoningLevel;
}

// Keep GGUF titles, formats and other file metadata independent of a server's alias.
function ggufReasoning(item,info) {
    const levels=info && reasoningLevels(info);
    if (!levels) return;
    item.reasoningLevels=levels;
    item.defaultReasoningLevel=defaultReasoningLevel(info,levels);
    readMetadata(item);
}

function directModel(plan,gguf) {
    const m=entry(plan.backend,plan.name,plan.file,plan.size);
    if (plan.modelName) m.modelName=plan.modelName;
    m.maxContext=plan.maxContext;
    m.quant=plan.quant;
    m.detectedTags=plan.detectedTags;
    m.layerPrecisions=plan.layerPrecisions;
    m.capabilities=plan.capabilities?.length ? plan.capabilities:['文本'];
    copyReasoning(m,plan.reasoningLevels===undefined && gguf ? gguf:plan);
    if (plan.backend==='mistral.rs') m.format='SAFETENSORS';
    if (gguf) {
        m.format='GGUF';
        m.ggufQuant=gguf.ggufQuant;
        m.detectedTags=gguf.detectedTags;
        m.modelName=gguf.modelName;
    }
    return readMetadata(m);
}

const maxFolderDepth=10;
const skipFolder=name=>name.startsWith('.') || ['blobs','venv','node_modules'].includes(key(name));

// A separately added .cache library is not covered by scanning its parent.
function folderCovers(folder,file) {
    const root=key(folder),target=key(file);
    if (target===root) return true;
    if (!target.startsWith(root+path.sep)) return false;
    const dirs=target.slice(root.length+1).split(path.sep).slice(0,-1);
    return dirs.length<=maxFolderDepth && !dirs.some(skipFolder);
}

async function diskModels(roots, active, home, env, indexed, incomplete, installed) {
    const projectorFolders=new Map();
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
        m.detectedTags=plan.detectedTags;
        copyReasoning(m,plan);
        entries.set(m.id,readMetadata(m,{type:'llm',capabilities:{vision:plan.vision}}));
    }
    let remaining=100000;
    const imageRuntimes=new Map(),ollamaHeaders=new Map();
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
        // A standalone SD.cpp checkpoint can share its filename with an LLM or a pipeline component.
        if (/^model\.safetensors$/i.test(leaf)) {
            const dir=path.dirname(file);
            if (/^(?:transformer|unet|text_encoders?(?:_[23])?|vae|loras|diffusion_models|blobs)$/i.test(path.basename(dir)) ||
                await fsp.lstat(path.join(dir,'config.json')).catch(()=>null) ||
                await fsp.lstat(file+'.index.json').catch(()=>null)) return;
        }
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
            const kind=images.runtimeKey(m);
            if (!await images.runtime(home,env,kind,undefined,{path:m.path,scan:imageRuntimes})) return incomplete(kind);
        } else if (plan) {
            m=entry(ST,plan.name,file,plan.size);
            m.maxContext=plan.maxContext;
            m.quant=plan.quant;
            m.detectedTags=plan.detectedTags;
            copyReasoning(m,plan);
            readMetadata(m,{type:'llm',capabilities:{vision:plan.vision}});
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
        if (m?.backend===GG) await pairVision(m,active,projectorFolders);
        if (m) {seenFiles.add(identity);entries.set(m.id,m);}
    }
    async function walk(dir, depth, manifests) {
        if (depth>maxFolderDepth || !active() || visited.size>=4096 || remaining<=0) return;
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
                if (skipFolder(child.name)) continue;
                const base = /^manifests(-v2)?$/i.test(child.name) ? file : manifests;
                await walk(file, depth+1, base).catch(()=>{});
                continue;
            }
            if (!manifests) {
                // Match the indexer: only probe a config next to weights or a shard index.
                if (safetensors && /^model\.safetensors(?:\.index\.json)?$/i.test(child.name))
                    await add(path.join(dir,'config.json'));
                if (!/^config\.json$/i.test(child.name) && candidate(child.name)) await add(file);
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
                !ollamaCompletion(info,true,name)) continue;
            // /api/tags includes the configuration blob in the total size.
            const bytes = manifest.layers.reduce((s,l)=>s+(Number(l?.size)||0), Number(manifest.config?.size)||0);
            const m = entry(OL, name, repo, bytes);
            m.manifest={file,digest:parsed.digest};
            const main=blob(manifest.layers.find(l=>l?.name==='config.json'));
            const primary=main===config ? info:main && await readObject(main);
            if (primary) readMetadata(m,primary);
            const sidecar=blob(manifest.layers.find(l=>l?.name==='hf_quant_config.json'));
            if (sidecar) detectTags(m,await readObject(sidecar,false,4*1024*1024) || {});
            if (info && info!==primary) readMetadata(m,info);
            m.maxContext=contextLimit(primary) ?? contextLimit(info);
            if (/^gguf$/i.test(info?.model_format || manifest.format) && !ollamaWeights(manifest.layers)) continue;
            if (!entries.has(m.id) && await localRepository(m,parsed,()=>active() && --remaining>=0,ollamaHeaders)) entries.set(m.id,readMetadata(m));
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

const technicalFields=['detectedTags','layerPrecisions','format','quant','ggufQuant','dflash'];
function replaceTechnical(target,source) {
    for (const field of technicalFields) {
        if (source[field]==null) delete target[field];
        else target[field]=source[field];
    }
}

async function launchGGUF(item,signal) {
    const message='找不到完整的 GGUF 文件，请刷新模型列表。';
    const fresh=await inspectGGUF(item.path,()=>!signal.aborted).catch(error=>{
        signal.throwIfAborted();
        // Only a missing local file or shard is eligible for One's startup retry.
        if (error.code==='ENOENT' && localPath(item.path)) throw new EngineUnavailable(message);
    });
    signal.throwIfAborted();
    if (!fresh) throw new NoticeError(message);
    if (item.backend===GG) await pairVision(fresh,()=>!signal.aborted);
    signal.throwIfAborted();
    return fresh;
}

function conversationId(item) {
    const digest=item?.digest || item?.manifest?.digest;
    // Usage may also be linked by size. Sharing a private conversation requires the exact manifest.
    const linked=item?.backend===LIVE && item.digest===item.manifest?.digest && item.usageID;
    const service=item?.backend===LIVE;
    if (!service && item?.backend!==OL) return item?.id;
    const revision=/^[0-9a-f]{64}$/.test(digest) ? digest:service && item.size && 'bytes:'+item.size;
    if (!revision) return item.id;
    return createHash('sha256').update((linked && revision===digest ? linked:item.id)+'\0'+revision).digest('hex');
}

// Only the exact manifest can authorize reusing another process or falling back to disk.
async function localRepository(item,manifest,active=()=>true,headers) {
    const {file,digest}=item.manifest || {};
    if (!localPath(file) || !digest) return;
    const pos=file.search(/[\\/]manifests(?:-v2)?[\\/]/i);
    if (pos<0) return;
    const root=path.parse(file).root;
    const repo=pos<root.length ? root:file.slice(0,pos);
    if (entryID(OL,item.name,repo)!==(item.usageID || item.id)) return;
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
        if (part===weights && !await inspectOllamaWeight(blob,stat,manifest ? item:null,headers)) return;
    }
    return repo;
}

class Backend {
    oneJobs=new OneQueue();
    get path() {return this.preferences.file;}
    set path(file) {this.preferences=new Preferences(file);}
    constructor({dataDir, safeStorage, loginItem, resourcesDir=process.resourcesPath||__dirname, notify=()=>{},forIPC=false,
        home=os.homedir(), env=process.env, ports={ollama:11434,studio:1234}}) {
        this.path=path.join(dataDir,'local-models.json');
        if (forIPC) this.viewState=new ViewState();
        this.keyPath=path.join(dataDir,'share-key.bin');
        this.oneKeyPath=path.join(dataDir,'one-share-key.bin');
        this.safeStorage=safeStorage;
        this.loginItem=loginItem;
        this.resources=resourcesDir;
        this.notify=notify;
        this.usage=new UsageBook(dataDir,home,env,notify,{background:true});
        this.home=home;
        this.env=env;
        this.ports=ports;
        const saved=this.preferences.read();
        // Older preferences used zero for off and a positive duration for on.
        const hasIdleMinutes=idleOptions.includes(saved?.idleMinutes);
        this.imageSettings=new Map(Array.isArray(saved?.imageSettings) ? saved.imageSettings.filter(Array.isArray):[]);
        this.contexts=new Map(Array.isArray(saved?.contexts) ? saved.contexts.filter(Array.isArray) : []);
        // A legacy global preference cannot be attributed to any particular model.
        this.reasoningEfforts=new Map(Array.isArray(saved?.reasoningEfforts) ? saved.reasoningEfforts.filter(Array.isArray):[]);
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
        this.serviceChats=new ServiceChats();
        this.albums=new Map();
        try {images.History.cleanSessions(dataDir);} catch {} // Retry inaccessible remnants on next launch.
        this.revision=0;
        const cached=Array.isArray(saved?.catalog) && saved.catalog.every(m=>m && cleanName(m.name) &&
            (m.modelName===undefined || ([GG,API,...managed].includes(m.backend) && cleanName(m.modelName) && m.modelName.length<=512)) &&
            (m.layerPrecisions===undefined || (Array.isArray(m.layerPrecisions) && m.layerPrecisions.length<=16 &&
                m.layerPrecisions.every(v=>typeof v==='string' && v.length<=32 && exactQuant(v)))) &&
            (m.detectedTags===undefined || (Array.isArray(m.detectedTags) && m.detectedTags.every(v=>typeof v==='string' && v.length<=32))) &&
            (m.ggufQuant===undefined || ggufTypes.includes(m.ggufQuant)) &&
            (!images.video(m) || (Array.isArray(m.videoSizes) && m.videoSizes.length>0 && m.videoSizes.length<=128 &&
                m.videoSizes.every(size=>typeof size==='string' && /^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(size)))) &&
            [LIVE,OL,GG,...profileEngines.keys(),LM,API,...managed,...images.backends].includes(m.backend) && (m.backend!==API || portsAPI.valid(m.servicePort)) &&
            ([GG,OL,...profileEngines.keys(),...managed,...images.backends].includes(m.backend) ? localPath(m.path):m.path==='') &&
            (!m.scoped || ([LIVE,LM,API].includes(m.backend) && portsAPI.valid(m.servicePort))) &&
            (!m.apiEngine || (m.backend===API && apiLabels.has(m.apiEngine))) &&
            m.id===(m.backend===API ? apiID(m):[m.backend,m.scoped ? m.servicePort:key(m.path),m.name].join('|')) &&
            Array.isArray(m.badges) && Array.isArray(m.capabilities))
            ? saved.catalog:null;
        const excluded=m=>{
            if (m.backend===GG) return [m.name,m.modelName,m.path].some(v=>isNonChatName(v));
            if (m.backend!==API && m.backend!==LM && m.backend!==LIVE && m.backend!==OL) return false;
            const chat=m.capabilities.includes('文本');
            if (isNonChatName(m.name,chat) || isNonChatName(m.modelName,chat)) return true;
            return m.backend!==OL && isEngineName(m.name) && (m.backend===API ? !validModelTitle(m.modelName):!(Number.isSafeInteger(m.size) && m.size>0));
        };
        // Unchanged arrays stay linked to the preferences cache, avoiding a full rewrite on every launch.
        const catalog=cached?.some(excluded) ? cached.filter(m=>!excluded(m)):cached;
        if (catalog && saved.catalogVersion!==catalogVersion) this.upgradeFrom=saved.catalogVersion ?? 0;
        if (catalog) for (const item of catalog) {
            // Older scanners could persist only the first part of a hyphenated label.
            if (item.quant && (item.backend===ST || /\.(?:basalt|seppia)$/i.test(item.path))) {
                const full=nameQuant(item.backend===ST ? item.name:item.path);
                if (full?.startsWith(item.quant+'_')) item.quant=full;
            }
            const title=item.modelName;
            readMetadata(item);
            if (title!==item.modelName) this.preferences.invalidate();
        }
        // Keep explicitly added ports even when a manual refresh finds their service offline.
        const portsSaved=Array.isArray(saved?.apiPorts) ? saved.apiPorts :
            (cached || []).filter(m=>m.backend===API && !m.apiEngine).map(m=>m.servicePort);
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
        const data=this.s.catalogReady ? this.s:{...this.s,models:[]};
        const state=this.viewState ? this.viewState.snapshot(data):structuredClone(data);
        state.reasoningLevels=effortOptions(state.selected);
        state.reasoningEffort=this.preferredReasoning(state.selected,state.reasoningLevels);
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
        const local=!!(this.local?.inUse() || (this.s.phase==='ready' && this.s.generating));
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
        const share=this.lan=new LANShare({model,legacyID,secret,item,oneJobs:this.oneJobs,
            snapshot:one ? ()=>this.routingSnapshot():undefined,
            activate:(signal,target)=>this.activateRequest(target,signal,true,share,one),
            imageSize:target=>this.mediaDefaults(target),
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
    save(fullScan=false) {
        // Settings and partial scans must not discard the old catalog or finish its upgrade.
        if (fullScan) this.upgradeFrom=undefined;
        const prefs={catalogVersion:this.upgradeFrom ?? catalogVersion,lastId:this.lastId,lastName:this.lastName,recentModels:this.recent,
            autoCheckUpdates:this.s.autoCheckUpdates,
            reasoningEfforts:[...this.reasoningEfforts],
            idleEnabled:this.s.idleEnabled,idleMinutes:this.s.idleMinutes,
            glimmerOneEnabled:this.s.unifiedAccess || !!this.restoreOne,unifiedPort:this.restoreOne?.port ?? this.s.unifiedPort,pendingOnePort:this.pendingOnePort,
            oneShareEnabled:this.restoreOne?.shared ?? this.s.oneShareEnabled,oneSharePort:this.oneSharePort,hasOneShareKey:this.hasOneShareKey,
            hideTrayIcon:this.s.hideTrayIcon,hideTaskbarIcon:this.s.hideTaskbarIcon,
            autoConnect:this.s.autoConnect,contexts:[...this.contexts],imageSettings:[...this.imageSettings],folders:this.s.folders,
            apiPorts:[...this.apiPorts],apiRoutes:this.apiRoutes,legacyBefore:this.usage.legacyBefore,enginePort:this.enginePort,sharePort:this.sharePort,sharedModels:[...this.sharedModels],hasShareKey:this.hasShareKey};
        try {
            this.preferences.write(prefs,this.s.catalogReady || this.upgradeFrom!==undefined ? this.s.models:undefined);
            if (this.s.error===saveError) this.s.error='';
            this.savePending=false;
            return true;
        } catch {this.savePending=true;this.s.error=saveError;return false;}
    }
    clientFor(item,entries=portsAPI.configs(this.home,this.env)) {
        if (!this.s.unifiedAccess) return portsAPI.binding(entries,item,this.s.models);
        return portsAPI.oneBinding(entries,alias,this.s.models);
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
    async serviceKey(port,found,entries) {
        found ??= await portsAPI.listeners();
        const engine=portsAPI.apiEngine(found,port);
        const variable=authVariables.get(engine);
        if (!variable) return;
        const other=found.some(row=>row.endsWith(':'+engine) && Number(row.split(':')[1])!==port);
        let raw=other ? undefined:this.env[variable]?.split(',')[0];
        if (!raw && (engine==='polystrata' || engine==='projectmaya'))
            raw=await forks.configuredKey(apiLabels.get(engine),port,this.home,this.env);
        if (!raw) raw=portsAPI.localAPIKey(entries ?? portsAPI.configs(this.home,this.env),port,this.apiRoutes,engine);
        const value=typeof raw==='string' && raw.trim();
        if (validServiceKey(value) && !/^(?:none|null|off)$/i.test(value)) return value;
    }
    async serviceProps(port,signal,found,entries) {
        return request(port,'/props',null,{signal,timeout:1500,upstreamKey:await this.serviceKey(port,found,entries)});
    }
    async services(kind,found,entries,signal,singlePort,...skipPorts) {
        const candidates=singlePort ? [singlePort]:portsAPI.candidates(kind,this.env,this.ports,found,
            portsAPI.configuredPorts(kind,entries,this.apiRoutes));
        // Never rediscover the launcher itself as another model service, even when no model is loaded.
        const ports=candidates.filter(port=>port!==this.local?.port && !skipPorts.includes(port) &&
            !(this.track?.child && port===this.track.port) &&
            !(this.track?.closeLocal && port===this.track.clientPort));
        return listServices(kind,ports,signal,singlePort,
            port=>this.apiPorts.has(port) ? undefined:portsAPI.apiEngine(found,port),
            port=>this.serviceKey(port,found,singlePort ? undefined:entries));
    }
    invalidateCatalog() {
        this.preferences.invalidate();
        this.viewState?.invalidate();
    }
    async serviceDetails(item,fresh) {
        if (item?.backend!==LIVE || (!fresh && item.maxContext && item.capabilities.length)) return;
        const show=await request(this.servicePort(item),'/api/show',{model:item.name},{timeout:1500}).catch(()=>null);
        if (show && !ReplyUsage.hasError(show)) {
            this.invalidateCatalog();
            // Repeated precision is a partial update. Keep omitted tags and mixed layers.
            if (fresh && hasPrecision(readMetadata(fresh,show)) &&
                    (!fresh.quant || fresh.quant!==item.quant || fresh.format && fresh.format!==item.format)) {
                replaceTechnical(item,fresh);
                item.capabilities=fresh.capabilities;
                copyReasoning(item,fresh);
                item.badges=fresh.badges;
            } else readMetadata(item,show);
            item.maxContext=contextLimit(show.model_info) ?? item.maxContext;
        }
    }
    async confirmedServiceRevision(current,fresh,studioRows) {
        // /api/tags can change while the old weights are still resident. Check only
        // the connected server, never a private worker or another same-name service.
        const track=this.track;
        if (track?.item!==current || track.child || this.s.sleeping || track.port!==fresh.servicePort) return;
        if (current.backend===LM) {
            // Studio may list another installed variant while our instance is still running.
            if (!track.instance || !replacedWeights(current,fresh)) return;
            const rows=studioRows.filter(m=>m?.servicePort===track.port && m.key===current.name);
            if (rows.length!==1 || !Array.isArray(rows[0].loaded_instances)) return;
            const matches=rows[0].loaded_instances.filter(m=>m?.id===track.instance);
            if (matches.length===1) return matches[0].config || {};
            return;
        }
        if (current.backend!==LIVE || current.digest===fresh.digest || !/^[a-f0-9]{64}$/.test(fresh.digest)) return;
        const ps=await request(track.port,'/api/ps',null,{timeout:1500,signal:track.signal}).catch(()=>null);
        if (!Array.isArray(ps?.models) || ReplyUsage.hasError(ps)) return;
        const rows=ps.models.filter(m=>m?.name===fresh.name || m?.model===fresh.name);
        if (rows.length!==1 || rows[0].remote_host || rows[0].remote_model || digestOf(rows[0])!==fresh.digest) return;
        await this.serviceDetails(fresh);
        return rows[0];
    }
    mediaDefaults(item) {
        const settings=images.savedOptions(this.imageSettings.get(item.id),item);
        return images.video(item) ? settings:settings.size;
    }
    preferredReasoning(item,options=effortOptions(item)) {
        if (!options.length) return 'auto';
        return preferredStrength(item,options,this.reasoningEfforts.get(item.usageID || item.id));
    }
    setReasoningEffort(item,value) {
        const id=item.usageID || item.id;
        const previous=this.reasoningEfforts.get(id);
        if ((previous ?? 'auto')===value) return;
        const set=level=>level && level!=='auto' ? this.reasoningEfforts.set(id,level):this.reasoningEfforts.delete(id);
        set(value);
        if (!this.save()) set(previous);
        this.push();
    }
    preferredContext(item,options=contextOptions(item?.maxContext)) {
        const saved=this.contexts.get(item?.usageID || item?.id) ?? this.contexts.get(item?.id);
        return options.includes(saved) ? saved:options.at(-1);
    }
    restoreContext(item) {
        const s=this.s;
        s.imageSettings=null;
        if (images.enabled(item)) {
            s.imageSettings=images.savedOptions(this.imageSettings.get(item.id),item);
            return;
        }
        const options=s.contextOptions=contextOptions(item?.maxContext);
        s.context=this.preferredContext(item,options);
    }
    remember(item,persist=true) {
        this.lastId=item?.id;
        this.lastName=item?.name;
        if (persist) this.save();
    }
    chatID(item) {
        return this.serviceChats.observe(item) ?? conversationId(item);
    }
    switchConversation(item) {
        const s=this.s;
        if (s.selected && !this.album && s.turns.length) this.histories.set(s.conversationId,s.turns);
        if (this.album && !this.album.items.length && !this.album.pending.size && !fs.existsSync(this.album.dir))
            this.albums.delete(s.selected.id);
        s.conversationId=this.chatID(item);
        this.album=null;
        if (images.enabled(item)) {
            this.album=this.albums.get(item.id) || new images.History(path.dirname(this.path),item.id);
            this.albums.set(item.id,this.album);
        }
        s.turns=this.album?.turns() || this.histories.get(s.conversationId) || [];
        this.histories.delete(s.conversationId);
        // Old releases saved images on disk. Keep explicit cleanup available without reopening them.
        s.imageHistory=!!this.album && !s.turns.length && this.album.hasFiles();
    }
    apply(item,persist=true,request=false,entries) {
        const s=this.s;
        if (item && s.unifiedAccess && this.lan?.snapshot) this.lan.item=item;
        else if (this.lan && this.lan.item.id!==item?.id) this.closeShare(s.unifiedAccess);
        this.usage.cancelQueries();
        this.switchConversation(item);
        s.selected=item || null;
        // A client switching engines cannot turn on sharing or grant a new model LAN access.
        s.shareEnabled=this.sharedModels.has(item?.id) && (s.unifiedAccess || !request || s.shareEnabled);
        this.networkError=this.oneNetworkError='';
        s.shareError=s.oneShareError='';
        s.shareKeyError=s.oneShareKeyError='';
        s.actualContext=null;
        s.error='';
        this.restoreContext(item);
        s.endpoint='http://'+HOST+':'+this.portFor(item,this.clientFor(item,entries));
        // A scan can select a fallback for display. Never promote it to an
        // automatic launch target until the user chooses or starts it.
        if (!request && item && (persist || !s.autoConnect)) this.remember(item,persist);
    }
    cancelRunningScan() {
        if (!this.s.scanning || this.s.phase!=='ready') return;
        ++this.revision;
        this.pendingScan=null;
        this.push({scanning:false});
    }
    async scan(folder,remove=false,apiPort) {
        const full=!folder && !apiPort;
        while (this.pendingScan) {
            if (full && this.pendingScan.full) return this.pendingScan.result;
            await this.pendingScan.result;
        }
        const adding=folder && !remove && !apiPort && !this.s.generating;
        const running=this.s.phase==='ready' && (full || adding) && !this.s.waking && !this.track?.parking;
        if (this.closed || this.preflight || this.activating || (this.s.phase!=='off' && !running)) return;
        const pending=this.pendingScan={full,result:this.scanCatalog(folder,remove,apiPort).then(async changed=>{
            if (changed) await this.listenWhileIdle();
            return changed;
        })};
        try {return await pending.result;}
        finally {if (this.pendingScan===pending) this.pendingScan=null;}
    }
    async scanCatalog(folder,remove,apiPort) {
        const running=this.s.phase==='ready';
        const recheck=new Map();
        const ticket=++this.revision;
        const active=()=>ticket===this.revision;
        this.push({scanning:true,error:''});
        try {
            let models,entries,notice='',folders=this.s.folders,studioRows=[];
            let missingStrata=false;
            const installed=apiPort || remove ? {}:await direct.discover(this.home,this.env);
            if (!apiPort && !remove) installed.InferSSD=await infer.discover(this.home,this.env);
            if (!active()) return;
            const disk=(roots,files)=>diskModels(roots,active,this.home,this.env,files,backend=>{
                if (!backend) missingStrata=true;
                else if (backend==='ltx-diffusers') notice='视频模型需要 Diffusers 和 PyAV';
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
                const replacing=file=>localPath(file) && folderCovers(folder,file) && (!remove || !folders.some(dir=>folderCovers(dir,file)));
                // Match the file the scan would encounter, not just the model's repository.
                const retained=this.s.models.filter(m=>!m.path || !replacing(m.backend==='Diffusers' ?
                    path.join(m.path,'model_index.json'):m.manifest?.file || m.path));
                for (const m of retained) {
                    if (remove && m.backend===LIVE && replacing(m.manifest?.file)) delete m.manifest;
                }
                const added=remove ? []:await disk([folder]);
                if (!remove && !added.length && !notice && !missingStrata) notice='目录中未找到可加载的模型。';
                // combine may link an Ollama service to a manifest. Keep live identities untouched.
                models=combine([...(running ? retained.map(m=>({...m})):retained),...added]);
            } else {
                entries=portsAPI.configs(this.home,this.env);
                const routes=entries.map(entry=>portsAPI.originalAPI(this.apiRoutes,entry)).filter(Boolean);
                const found=portsAPI.listeners();
                const cached=[...this.apiPorts].reverse().map(port=>'compatible:'+port+':pinned');
                const native=new Set();
                for (const m of this.s.models) {
                    if ((m.backend===LIVE || m.backend===LM) && portsAPI.valid(m.servicePort))
                        native.add((m.backend===LIVE?'ollama:':'studio:')+m.servicePort+':cached');
                }
                const tags=found.then(list=>this.services('ollama',[...list,...native],entries));
                const studio=found.then(list=>this.services('studio',[...list,...native],entries));
                const [files,ollama,studioModels,apis]=await Promise.all([
                    locations(this.home,this.env,active,undefined,installed).then(({roots,files})=>disk([...this.s.folders,...roots,infer.models(this.home,this.env)],files)),
                    tags,studio,
                    Promise.all([found,tags,studio]).then(([list,ol,lm])=>active() &&
                        this.services('compatible',[...cached,...list,...lm.fallback,...ol.fallback],entries,undefined,undefined,...ol.native,...lm.native))
                ]);
                if (!active()) return;
                models=combine(files,ollama,studioModels,apis,this.s.models,recheck);
                studioRows=studioModels.models;
                const aliases=await this.fileAliases(models,apis.models,await found,entries);
                if (!active()) return;
                const replacement=aliases.get(this.lastId);
                if (replacement && !running) {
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
            if (running && folder) {
                const known=new Set(this.s.models.map(m=>m.id));
                this.s.models=this.s.models.concat(models.filter(m=>!known.has(m.id)));
                this.s.folders=folders;
                if (notice) this.s.error=notice;
                this.save();
                return true;
            }
            if (running) {
                const current=this.s.selected;
                const endpoint=m=>m.backend===current.backend && m.name===current.name && m.owner===current.owner &&
                    current.servicePort && m.servicePort===current.servicePort && m.apiEngine===current.apiEngine;
                const same=m=>m.id===current.id || endpoint(m);
                const fresh=models.find(same);
                let item=current;
                const api=fresh && current.backend===API && endpoint(fresh);
                const resident=fresh && endpoint(fresh) && await this.confirmedServiceRevision(current,fresh,studioRows);
                if (!active()) return;
                if (api || resident || (fresh && fresh.size===current.size && fresh.ggufProjector===current.ggufProjector && matchesSource(fresh,current))) {
                    if (recheck.has(fresh)) await this.serviceDetails(fresh,recheck.get(fresh));
                    if (!active()) return;
                    const priorLimit=current.maxContext;
                    let changed=false;
                    if (resident) {
                        changed=true;
                        item={...fresh,id:current.id,scoped:current.scoped};
                    } else if (api) {
                        // The same wire ID can be reloaded with other weights. Sparse listings alone prove nothing.
                        changed=replacedWeights(current,fresh);
                        item=changed ? {...fresh,id:current.id,scoped:current.scoped,usageID:current.usageID} :
                            {...current,digest:current.digest || fresh.digest,size:current.size || fresh.size};
                    }
                    if (fresh.path || fresh.format || hasPrecision(fresh) || fresh.detectedTags) replaceTechnical(item,fresh);
                    if (fresh.modelName) item.modelName=fresh.modelName;
                    else if (fresh.path) delete item.modelName;
                    if (fresh.capabilities.length) item.capabilities=fresh.capabilities;
                    if (fresh.reasoningLevels!==undefined || fresh.path) copyReasoning(item,fresh);
                    if (!item.path && validLimit(fresh.maxContext)) item.maxContext=fresh.maxContext;
                    if (priorLimit!==item.maxContext) this.restoreContext(item);
                    // A training limit alone cannot replace the context reported by the active instance.
                    if (api || resident) {
                        if (fresh.serviceContext) item.serviceContext=fresh.serviceContext;
                        if (routingKey(item)===routingKey(current)) {
                            replaceTechnical(current,item);
                            item=Object.assign(current,item);
                        }
                        // In-flight replies and queued clients must retain the version they started with.
                        if (this.s.conversationId!==this.chatID(item))
                            this.switchConversation(item);
                        this.s.selected=item;
                        if (this.lan?.item===current) this.lan.item=item;
                        if (this.track?.item===current) {
                            this.track.item=item;
                            if (resident) {
                                // An externally loaded replacement is not ours to unload.
                                this.track.loaded=false;
                                this.s.borrowed=this.track.borrowed=true;
                                this.s.readySince=null;
                                this.s.actualContext=this.track.actual=validLimit(resident.context_length) ? resident.context_length:null;
                                this.armIdle(this.track);
                            } else if (!this.s.sleeping && (fresh.serviceContext || changed))
                                this.s.actualContext=this.track.actual=item.serviceContext ?? null;
                        }
                    }
                }
                readMetadata(item);
                const index=fresh ? models.indexOf(fresh):this.s.models.indexOf(item);
                models=models.filter(m=>!same(m) && m.id!==item.usageID && m.usageID!==item.id);
                models.splice(index,0,item);
                this.serviceChats.refresh(models);
                this.s.models=models;
                if (notice) this.s.error=notice;
                this.save(true);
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
                const choice=selectionAfterScan(models,{selected:prior,models:this.s.models,lastId:this.lastId,lastName:this.lastName});
                const {last,replacement}=choice;
                if (replacement && this.contexts.has(last.id) && !this.contexts.has(replacement.id))
                    this.contexts.set(replacement.id,this.contexts.get(last.id));
                next=choice.next;
                if (!folder) await this.serviceDetails(next,recheck.get(next));
                if (!active()) return;
            } while (prior!==this.s.selected);
            this.s.folders=folders;
            this.serviceChats.refresh(models);
            this.s.models=models;
            this.s.catalogReady=true;
            if (this.s.selected?.id!==next?.id || this.s.conversationId!==this.chatID(next)) this.apply(next,false,false,entries);
            else if (next) {
                this.s.selected=next;this.restoreContext(next);
                this.s.endpoint='http://'+HOST+':'+this.portFor(next,this.clientFor(next,entries));
            }
            if (notice) this.s.error=notice;
            this.save(!folder && !apiPort);
            return true;
        } finally {if (active()) this.push({scanning:false});}
    }
    async launch(track,plan) {
        const {item,signal,exe,ctx}=track;
        if (!this.local && !track.closeLocal) {
            const pinned=!!this.s.unifiedPort || track.client && !portsAPI.dedicated(track.client);
            track.clientPort=await freePort(this.ports.ollama,track.clientPort,pinned);
        }
        // The media adapter binds its own port and reports it without a probe/close gap.
        const image=images.enabled(item),internal=this.ports.internal;
        track.port=image ? 0:await freePort(internal || 11525,internal || 0,false,track.clientPort);
        signal.throwIfAborted();
        const env={};
        for (const [name,value] of Object.entries(this.env))
            if (!/^(OLLAMA_|LLAMA_ARG_)|_PROXY$/i.test(name)) env[name]=value;
        Object.assign(env,{NO_PROXY:'*',HF_HUB_OFFLINE:'1',LLAMA_ARG_CORS_ORIGINS:'localhost'});
        let args;
        if (image) {
            env.GLIMMER_IMAGE_OWNER_PIPE='1';
            env.GLIMMER_IMAGE_KEY=track.upstreamKey=randomBytes(32).toString('hex');
            env.GLIMMER_IMAGE_WORK_ROOT=this.album.workRoot();
            args=['-I',images.script,'--port','0','--exclude-port',String(track.clientPort),
                '--model',item.path,'--id',item.name,'--kind',plan.kind];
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
            if (plan.fresh?.ggufProjector) args.push('--mmproj',plan.fresh.ggufProjector);
        }
        const child=launchChild(track,exe,args,{env,cwd:plan.cwd || path.dirname(exe),
            stdio:image ? ['pipe','pipe','ignore']:profileEngines.has(item.backend) ? ['pipe','ignore','ignore']:'ignore'},code=>{
            if (this.track!==track) return;
            track.engineExited=typeof code==='number' || code===null || failedEngine(code);
            this.s.error=(code>>>0)===0xc0000135 ?
                '缺少运行依赖，请检查 Visual C++ x64 运行库。' : profileEngines.has(item.backend) ?
                item.backend+' 启动失败 请检查组件和可用内存' :
                '推理引擎已退出，请检查模型格式和可用内存。';
            void this.stop(null,true);
        });
        this.push({endpoint:'http://'+HOST+':'+track.clientPort});
        const portDeadline=Date.now()+30000;
        const until=Date.now()+(['InferSSD','mistral.rs'].includes(item.backend)?420000:240000);
        while (Date.now()<until) {
            await delay(image ? 100:300,null,{signal});
            if (image && !track.port) {
                const line=child.stdout.read('GLIMMER_PORT=00000\n'.length);
                if (!line && !child.stdout.destroyed && Date.now()<portDeadline) continue;
                const port=Number(/^GLIMMER_PORT=(\d{5})\n$/.exec(line?.toString('latin1'))?.[1]);
                if (!portsAPI.valid(port) || port===track.clientPort) throw new EngineUnavailable('未收到有效的引擎端口');
                track.port=port;
                child.stdout.resume();
            }
            const ok=await request(track.port,[OL,LIVE].includes(item.backend)?'/api/version':'/v1/models',null,
                {signal,timeout:1600,upstreamKey:track.upstreamKey}).catch(error=>{
                    if ((managed.has(item.backend) || profileEngines.has(item.backend)) && [401,403].includes(error.statusCode))
                        throw new NoticeError('引擎身份验证失败 请检查运行组件');
                    return null;
                });
            if (!ok || child.exitCode!==null || !child.pid) continue;
            if (image) {
                if (!Array.isArray(ok.data) || !ok.data.some(model=>model?.id===item.name))
                    throw new NoticeError('引擎返回的模型与所选模型不符');
            } else if (item.backend===GG) {
                if (Array.isArray(ok.data) && ok.data.length===1) ggufReasoning(item,ok.data[0]);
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
                if (!localChat(model)) throw new EngineUnavailable('模型加载失败 请检查模型格式和可用内存');
                const activity=serviceActivity(model);
                if (activity==='pending') continue;
                if (activity==='unloaded' && item.backend==='mistral.rs') throw new EngineUnavailable('引擎未加载所选模型');
                if (activity==='invalid') throw new NoticeError('未确认引擎模型状态');
                readMetadata(item,model);
                track.actual=[model.context_length,model.meta?.n_ctx,model.max_model_len].find(validLimit) ||
                    (item.backend==='OpenVINO' ? null:ctx);
            } else if (profileEngines.has(item.backend)) {
                if (!Array.isArray(ok.data) || !ok.data.length) continue;
                const model=ok.data.find(m=>m?.id===item.name && !m.alias_of);
                if (!model) throw new NoticeError('引擎返回的模型与所选模型不符');
                if (!localChat(model)) throw new EngineUnavailable('模型加载失败 请检查模型配套文件');
                const activity=serviceActivity(model);
                if (activity==='pending') continue;
                if (activity==='invalid') throw new NoticeError('未确认引擎模型状态');
                // A lazy server lists the model before its weights have been loaded.
                track.lazy=activity==='unloaded';
                readMetadata(item,model);
                track.actual=[model.context_length,model.meta?.n_ctx].find(validLimit) || Math.min(ctx,plan.maxContext);
            }
            return;
        }
        throw new EngineUnavailable('本机推理引擎启动超时。');
    }
    // Both the catalogue and a subsequent launch must be able to prove the file identity.
    async fileService(models,signal,found,entries) {
        if (models.length!==1 || !localChat(models[0]) || models[0].alias_of) return;
        const [meta]=models,port=meta.servicePort;
        if (meta.apiEngine==='mistralrs') {
            if (!localPath(meta.id)) return;
            return {port,instance:meta.id,meta,file:key(path.join(meta.id,'config.json'))};
        }
        const props=await this.serviceProps(port,signal,found,entries).catch(()=>null);
        if (meta.apiEngine==='basalt-ada' && props?.model_alias && props.model_alias!==meta.id) return;
        const source=props?.model_path ?? meta.id;
        if (!localPath(source)) return;
        return {port,instance:meta.id,meta,file:key(path.normalize(source)),context:props?.default_generation_settings?.n_ctx};
    }
    async fileAliases(models,listing,found,entries) {
        const disk=models.filter(m=>fileEngines.has(m.backend));
        if (!disk.length) return new Map();
        const byPort=Map.groupBy(listing,m=>m.servicePort);
        const matches=new Map();
        await Promise.all(models.filter(m=>m.apiEngine && disk.some(d=>d.backend===apiLabels.get(m.apiEngine))).map(async m=>{
            const service=await this.fileService(byPort.get(m.servicePort),undefined,found,entries);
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
            if (!fresh || fresh.id!==item.id || fresh.size!==item.size || fresh.imageMode!==item.imageMode ||
                (item.videoSizes && JSON.stringify(item.videoSizes)!==JSON.stringify(fresh.videoSizes)))
                throw new NoticeError(images.video(item)?'视频模型文件已变更 请刷新模型列表':'图片模型文件已变更 请刷新模型列表');
            const plan=await images.runtime(this.home,this.env,images.runtimeKey(item),signal,fresh);
            if (!plan && images.video(item)) throw new EngineUnavailable('视频模型需要 Diffusers 和 PyAV');
            if (!plan) throw new EngineUnavailable(item.backend==='Diffusers'?'未找到可用的 Diffusers 环境':'未找到 Python 或 sd-cli');
            return {...plan,fresh};
        }
        if (managed.has(item.backend)) {
            // Resolve afresh before switching. The catalog never provides a command or executable.
            const installed=item.backend==='InferSSD' ? {InferSSD:await infer.discover(this.home,this.env)}:
                await direct.discover(this.home,this.env);
            signal.throwIfAborted();
            if (!installed[item.backend]) throw new EngineUnavailable('未找到 '+item.backend+' 引擎 请检查安装位置');
            const active=()=>!signal.aborted;
            const gguf=/\.gguf$/i.test(item.path) ? await launchGGUF(item,signal):null;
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
                throw new EngineUnavailable('请更新 mistral.rs 命令行引擎');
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
            const pinned=this.activating?.item===item;
            const fresh=await launchGGUF(item,signal);
            // Manual launches can refresh a replaced file. A queued API request must keep its scanned source.
            if (pinned && item.size && fresh.size!==item.size)
                throw new NoticeError('模型文件已变更 请刷新模型列表');
            const existing=await this.runningFile(item,signal);
            if (existing) return {...existing,fresh};
            return {exe:findEngine(GG,this.resources,this.env),fresh};
        }
        const port=this.servicePort(item);
        if (item.backend===API) {
            const found=await portsAPI.listeners();
            signal.throwIfAborted();
            const matches=m=>m.id===item.name && catalogChat(m) && (item.owner===undefined || apiOwner(m)===item.owner) &&
                (!item.digest || item.digest===digestOf(m)) && (!item.size || item.size===apiWeightSize(m));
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
            if (studio) return m.key===item.name && m.type==='llm' && (!item.size || item.size===m.size_bytes) &&
                (!item.digest || item.digest===digestOf(m));
            if (m.name!==item.name || m.size!==item.size || !ollamaCompletion(m)) return false;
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
        const byEndpoint=new Map(services.map(m=>[m.servicePort+'|'+m.name,m]));
        const byID=new Map(this.s.models.map(m=>[m.id,m]));
        const byKind=Map.groupBy(this.s.models,m=>m.backend);
        const sources=Map.groupBy(live,m=>m.apiEngine+'|'+m.id);
        for (const {models,ambiguous} of lists) {
            if (llamaAPI(models[0]?.apiEngine) || models[0]?.apiEngine==='mistralrs') {
                // Only attach a verified disk file, never a guessed alias or a router's idle model.
                if (models.length!==1 || ambiguous.has(models[0]) || !loadedService(models[0])) continue;
                const plan=await this.fileService(models,undefined,found);
                if (!plan || !current()) continue;
                const backend=models[0].apiEngine==='mistralrs' ? 'mistral.rs':GG;
                const files=(byKind.get(backend) || []).filter(m=>key(path.normalize(m.path))===plan.file);
                if (files.length===1 && (!only || only===files[0])) candidates.push({item:files[0],plan});
                continue;
            }
            for (const meta of models) {
                if (ambiguous.has(meta) || !loadedService(meta)) continue;
                if (!serviceStatus(meta) && !meta.is_loaded && !meta.is_ready && models.length!==1) continue;
                const port=meta.servicePort,kind=apiLabels.get(meta.apiEngine);
                const service=byEndpoint.get(port+'|'+meta.id);
                if (!service) continue;
                let item=byID.get(service.id);
                if (item?.servicePort!==port) item=undefined;
                let plan={port,meta};
                const files=byKind.get(kind) || [];
                if (fileEngines.has(kind) && files.length) {
                    const active=await this.fileService(models,undefined,found);
                    const matching=active && files.filter(m=>key(path.normalize(m.path))===active.file);
                    if (matching?.length===1 && (!item || only===matching[0])) {
                        item=matching[0];
                        plan=active;
                    }
                } else if (profileAPI(meta.apiEngine) && sources.get(meta.apiEngine+'|'+meta.id)?.length===1) {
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
            const additions=candidates.filter(({item})=>item.backend===API && !byID.has(item.id));
            if (additions.length) {
                this.s.models=this.s.models.concat(additions.map(c=>c.item));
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
    async prepareEngine(track,prepared) {
        const {item,signal}=track;
        const waking=!!track.closeLocal;
        if (!waking && item.backend!==GG) this.push({phase:'loading'});
        const plan=prepared || await this.resolveEngine(item,signal);
        // A failed wake keeps this track for retries. Commit ownership only after validation.
        let control;
        signal.throwIfAborted();
        if (plan.fresh || profileEngines.has(item.backend) && plan.exe) {
            copyReasoning(item,plan.fresh || plan);
            if (plan.fresh) {
                if (item.backend===GG) item.ggufProjector=plan.fresh.ggufProjector;
                const {modelName,quant,ggufQuant,detectedTags,layerPrecisions,capabilities,badges,size,maxContext,format}=plan.fresh;
                Object.assign(item,{modelName,quant,ggufQuant,detectedTags,layerPrecisions,capabilities,badges,size,maxContext,format});
                if (images.enabled(item)) item.imageLimit=plan.fresh.imageLimit;
            } else {
                Object.assign(item,{quant:plan.quant,detectedTags:plan.detectedTags,size:plan.size,maxContext:plan.maxContext});
                readMetadata(item,{type:'llm',capabilities:{vision:plan.vision}});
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
                if (authVariables.has(engine) || (engine==='mistralrs' && item.backend==='mistral.rs'))
                    control=await acquireService(track,plan,engine);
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
            track.borrowed=!track.child && !control;
            if (item.backend===GG && track.child) {
                const meta=await request(track.port,'/props',null,{signal,timeout:1500}).catch(()=>null);
                signal.throwIfAborted();
                ggufReasoning(item,meta);
                const actual=meta?.default_generation_settings?.n_ctx;
                track.actual=validLimit(actual) ? actual:track.ctx;
            } else if (plan.meta) {
                track.actual=[plan.context,plan.meta.context_length,plan.meta.meta?.n_ctx,plan.meta.max_model_len].find(validLimit) ||
                    (profileEngines.has(item.backend) ? contextLimit(plan.meta):null);
                if (item.backend===GG) ggufReasoning(item,plan.meta);
                else readMetadata(item,plan.meta);
            }
            const result=await query('/v1/chat/completions',{model:track.instance || name,messages:[{role:'user',content:'Hi'}],max_tokens:1,stream:false});
            if (!Array.isArray(result.choices) || !result.choices[0] || ReplyUsage.failed(result))
                throw new EngineUnavailable('模型未能通过聊天测试 请检查引擎');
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
                if (!result.instance_id) throw new EngineUnavailable('未能加载 LM Studio 模型。');
                track.instance=result.instance_id;
                track.loaded=true;
                track.actual=result.load_config?.context_length || track.ctx;
            }
        } else if (item.backend===OL || item.backend===LIVE) {
            const show=await query('/api/show',{model:name});
            if (show.remote_host || show.remote_model) throw new NoticeError('仅支持本机模型。');
            if (!ollamaCompletion(show,false))
                throw new EngineUnavailable('该模型不支持文字对话。');
            readMetadata(item,show);
            updateLimit(contextLimit(show.model_info));
            const running=async()=>{
                const data=await query('/api/ps');
                const rows=data.models?.filter(m=>m?.name===name || m?.model===name) || [];
                const expected=item.digest || item.manifest?.digest,actual=rows[0] && digestOf(rows[0]);
                if (rows.length>1 || (actual && expected && actual!==expected)) {
                    track.loaded=false;
                    throw new NoticeError('Ollama 驻留模型与所选版本不符 请刷新列表');
                }
                return rows[0];
            };
            let model=!track.child && await running();
            if (model) track.borrowed=true;
            else {
                await loadModel('/api/generate',{model:name,stream:false,keep_alive:track.child?-1:300,options:{num_ctx:track.ctx}});
                track.loaded=true;
                signal.throwIfAborted();
                model=await running();
                if (!model) throw new EngineUnavailable('模型未驻留，请检查本机 Ollama。');
            }
            track.actual=model.context_length || null;
        }
        signal.throwIfAborted();
        track.control=control;
    }
    async load(track,prepared) {
        const {item,signal}=track;
        const before=JSON.stringify(item);
        try {
            await this.prepareEngine(track,prepared);
        } finally {
            // A wake or failed load can still have learned new engine metadata.
            if (JSON.stringify(item)!==before) this.invalidateCatalog();
        }
        signal.throwIfAborted();
        if (track.closeLocal) return;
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
            const pinned=!!this.s.unifiedPort || client && !portsAPI.dedicated(client) &&
                client.port===preferred && preferred!==this.s.selected?.servicePort;
            const local=await freePort(this.ports.ollama,preferred,pinned,reserved,port=>openLocal({port,oneJobs:this.oneJobs,
                snapshot:()=>this.routingSnapshot(),
                activate:(item,signal,generation,one)=>this.activateRequest(item,signal,generation,false,one),
                imageSize:item=>this.mediaDefaults(item),
                onUsage:(item,count)=>this.usage.record(item,'chat',count),
                onActivity:()=>this.syncDevices(true)
            }));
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
        const {selected,models,unifiedAccess,actualContext,phase,sleeping}=this.s;
        const ready=phase==='ready' && !sleeping;
        return {models,selected,one:unifiedAccess,recent:this.recent,instance:this.track?.instance,ready,
            lowMemory:()=>memoryPressure()==='low',speed:m=>this.usage.speed(m),
            reasoningChoice:m=>this.preferredReasoning(m),mediaDefaults:m=>this.mediaDefaults(m),
            contextLimit:m=>{
                if (m===selected && ready && validLimit(actualContext)) return actualContext;
                if (m.backend===API && validLimit(m.serviceContext)) return m.serviceContext;
                if (m.backend===API || m.backend==='OpenVINO') return m.maxContext;
                return this.preferredContext(m)*1024;
            }};
    }
    // A queued One client is not using the engine. Explicit switches and
    // single-model sharing retain their independent authorization boundaries.
    switchingBlocked(request) {
        if (this.s.waking || this.local?.busy()) return true;
        if (!this.lan?.jobs.size || this.lan===request?.remote) return false;
        if (request) return !(request.one && this.s.unifiedAccess && this.lan.queue===this.oneJobs);
        return this.s.unifiedAccess || images.enabled(this.s.selected);
    }
    async activateRequest(item,signal,generation,remote,one=this.s.unifiedAccess) {
        const busy=()=>{throw new RequestError(409,'模型正在使用 请稍后重试');};
        const available=()=>!this.closed && this.track?.item===item && this.s.phase==='ready' && !this.track.signal.aborted;
        signal.throwIfAborted();
        // A full scan can replace a queued row. Keep its source and usage attribution pinned.
        if (item && !this.s.models.includes(item)) {
            const fresh=this.s.models.find(m=>m.id===item.id);
            item=fresh && matchesSource(fresh,item) && fresh.usageID===item.usageID ? fresh:undefined;
        }
        if (this.closed || !item ||
            (remote && (remote!==this.lan || one!==this.s.unifiedAccess ||
                (item!==this.s.selected && !(one && remote.snapshot && this.s.oneShareEnabled)))))
            throw new RequestError(503,'当前模型不可用');
        if (!generation) {
            if (!available() || this.s.sleeping) throw new RequestError(503,'模型尚未就绪');
            return this.gateway(this.track);
        }
        const mode=this.s.unifiedAccess,change=one!==mode;
        if (this.activating) {
            if (this.activating.item!==item || this.activating.one!==one) busy();
            await this.activating.join(signal);
        } else if (!available() || change) {
            if ((this.s.scanning && this.s.phase!=='ready') || this.preflight || this.s.phase==='stopping') busy();
            this.cancelRunningScan();
            const request=this.activating=new Activation(item,one);
            // Queued LAN clients do not hold an engine slot. OneQueue serializes engine changes.
            request.remote=remote;
            const first=request.join(signal);
            const preparing=request.run(async()=>{
                if (item===this.s.selected && !change)
                    return this.s.phase==='off' ? this.start(null,false,true):this.track.loading;
                // A manual launch or auto-connect may already own the loader. Wait for that
                // session only and recheck the client before switching the engine or mode.
                const track=this.track;
                if (track && (this.s.phase==='starting' || this.s.phase==='loading' || this.s.waking)) {
                    await (track.wake || track.loading);
                    if (!request.wanted() || this.closed || this.track!==track || track.signal.aborted ||
                        this.s.phase!=='ready' || this.s.sleeping || this.s.unifiedAccess!==mode ||
                        !this.s.models.includes(item) || (remote && remote!==this.lan)) return;
                }
                if (!['off','ready'].includes(this.s.phase) || this.s.generating || this.switchingBlocked(request)) busy();
                if (!available()) return this.select(item.id,request);
                if (this.s.sleeping) await this.wakeRequest(this.track);
                if (!available() || !request.wanted()) return;
                if (!this.setMode(one,true)) throw new RequestError(503,saveError);
                await this.openShare();
            },()=>{if (this.activating===request) this.activating=null;});
            this.oneJobs.untilReady(preparing);
            await first;
        }
        signal.throwIfAborted();
        if (!available() || one!==this.s.unifiedAccess) throw new RequestError(503,'模型启动失败 请检查本机引擎');
        return this.gateway(this.track,one);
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
            if (track.signal.aborted || this.track!==track) {
                if (!track.engineExited) return track.closing;
                await track.closing;
            } else {
                this.s.error=errorText(error);
                await this.stop(null,true);
            }
            if (request && track.one && !this.closed && track.released && this.s.phase==='off' && this.s.selected===item &&
                (track.engineExited || failedEngine(error))) throw new StartupError(503,'模型启动失败 请检查本机引擎');
        });
    }
    async wakeRequest(track,signal) {
        try {await this.wake(track,signal);}
        catch (error) {
            if (track.engineExited) await track.closing;
            if (!signal?.aborted && !this.closed && track.released && this.s.selected===track.item &&
                (track.engineExited || !track.signal.aborted && failedEngine(error)))
                throw new StartupError(502,'本机请求失败。');
            throw error;
        }
    }
    // The listeners outlive each engine instance. Read credentials only after the
    // shared wake has finished, since the port, key and Studio ID can all change.
    gateway(track,one=false) {
        return {
            // The model can change on retry and a wake can refresh its capabilities.
            applyReasoning:(body,route,active)=>{
                const item=track.item;
                const level=applyReasoning(body,item,route,this.preferredReasoning(item),one);
                if (!active || !level) return;
                // Simultaneous requests may finish in reverse order.
                const order=track.effortOrder=(track.effortOrder ?? 0)+1;
                return ()=>{
                    if (this.track!==track || track.signal.aborted || this.s.selected!==item ||
                        order<=(track.effortApplied ?? 0) || !effortOptions(item).includes(level)) return;
                    track.effortApplied=order;
                    this.setReasoningEffort(item,level);
                };
            },
            upstream:async signal=>{
                if (track.control && this.s.phase!=='ready') throw new NoticeError('正在停止模型');
                if (one && this.s.sleeping) await this.wakeRequest(track,signal);
                else await this.wake(track,signal);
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
    canSleep(track) {
        return !!track && this.track===track && !this.closed && this.s.idleEnabled && this.s.phase==='ready' &&
            !this.s.sleeping && !track.borrowed && !!(track.child || track.loaded);
    }
    armIdle(track,retry=false) {
        if (!track) return;
        if (!this.canSleep(track)) return cancelIdle(track);
        resetIdle(track,retry ? 1000:this.s.idleMinutes*60000,()=>this.sleep(track));
    }
    sleep(track) {
        if (!this.canSleep(track)) return;
        if (this.s.scanning || this.preflight || this.updateBusy()) return this.armIdle(track,true);
        cancelIdle(track);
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
        this.cancelRunningScan();
        const clients=track.wakeClients=new Activation(track.item,track.one);
        const first=clients.join(signal);
        // Shutdown waits for the engine itself, even if every caller has disconnected.
        track.wake=clients.run(()=>this.resume(track),()=>{track.wakeClients=track.wake=null;});
        this.oneJobs.untilReady(track.wake);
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
            if (track.control) this.watchControl(track);
        } catch (error) {
            if (!track.signal.aborted) {
                track.released=await this.unload(track);
                if (!track.signal.aborted) this.push({waking:false,error:errorText(error)});
            }
            throw error;
        }
    }
    watchControl(track) {
        const watch=track.watch=setTimeout(async()=>{
            // A failed stop may have restarted monitoring while the old owner check was pending.
            const current=()=>track.watch===watch && this.track===track && this.s.phase==='ready' && !track.signal.aborted;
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
        const notice=await unloadControlled(track);
        if (notice && this.track===track) this.s.error=notice;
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
        this.cancelRunningScan();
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
        this.cancelRunningScan();
        clearTimeout(track.watch);
        // A separate stop during unloading cancels the queued switch.
        track.next=next;
        if (track.closing) return track.closing;
        const keepOne=next?.request?.one && this.s.unifiedAccess && this.lan?.snapshot;
        if (this.closed || (next && !keepOne)) {
            if (this.lan || this.s.shareError || this.s.oneShareError) this.closeShare(this.s.unifiedAccess);
        } else if (!failed && !keepOne) this.lan?.disconnectClients();
        if (!failed && !next?.request) this.local?.disconnect();
        cancelIdle(track);
        track.abort.abort();
        track.chat?.abort();
        this.push({phase:'stopping',sleeping:false,waking:false,apiGenerating:false});
        track.closing=this.release(track);
        return track.closing;
    }
    async release(track) {
        await Promise.allSettled([track.loading,track.reply,track.parking,track.wake]);
        const owned=track.child || (track.loaded && !track.borrowed);
        const switching=()=>track.next && !this.closed && !this.s.error && this.s.selected===track.item &&
            (!track.next.request || track.next.request.wanted());
        const released=track.released=await this.unload(track);
        if (released && owned && switching()) await waitForRelease(switching);
        this.track=null;
        if (released && switching()) {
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
        await stopChild(track,images.enabled(track.item) || managed.has(track.item.backend) || profileEngines.has(track.item.backend));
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
                if (this.switchingBlocked(request)) {
                    if (request) throw new RequestError(409,'模型正在使用 请稍后重试');
                    throw new NoticeError('请求处理中 请稍后切换模型');
                }
            };
            checkRequests();
            this.cancelRunningScan();
            const probe=this.preflight=new AbortController();
            const current=()=>!this.closed && !probe.signal.aborted && !this.s.generating &&
                this.s.phase===phase && this.track===prior && this.s.selected===selected &&
                (!request || request.wanted() && this.s.models.includes(item));
            let plan;
            try {plan=await this.resolveEngine(item,prior ? AbortSignal.any([probe.signal,prior.signal]):probe.signal);}
            catch (error) {
                if (!current()) return;
                if (request?.one && failedEngine(error)) throw new StartupError(502,'本机请求失败。');
                throw error;
            }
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
    async chatUpstream(track) {
        const {signal}=track.chat;
        track.leaveChat=await this.oneJobs.enter(track.item,signal,undefined,this.s.unifiedAccess);
        // Aborting leaves the slot immediately. A model switch must also wait
        // for the old conversation and its pending files to be rolled back.
        this.oneJobs.untilReady(track.reply);
        return this.gateway(track).upstream(signal);
    }
    finishChat(track,patch) {
        track.chat=null;
        this.push({generating:false,...patch});
        this.armIdle(track);
        track.leaveChat?.();
        track.leaveChat=null;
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
        const video=images.video(track.item);
        const route=video ? images.videoRoute:images.routes[refs.length ? 1:0];
        const turns=album.begin(data.prompt,refs);
        this.push({turns:turns.slice(-images.messageLimit),generating:true,error:'',replyId:this.s.replyId+1});
        track.reply=this.chatUpstream(track).then(async ({port,key})=>{
            const started=performance.now();
            const raw=await request(port,route,data,{signal:chat.signal,timeout:video?videoIdleMs:generationIdleMs,upstreamKey:key});
            chat.signal.throwIfAborted();
            const {body,counts}=images.result(raw,(performance.now()-started)/1000,route);
            await this.usage.record(track.item,'chat',counts);
            try {await album.append(turns,body.data[0].b64_json,chat.signal,video);}
            catch {throw new NoticeError((video?'视频':'图片')+'保存失败 请检查磁盘空间');}
            return true;
        }).catch(error=>{
            if (!chat.signal.aborted) this.s.error=error instanceof RequestError || error instanceof NoticeError && !error.statusCode ? error.message:
                error.statusCode===429?'引擎忙 请稍后重试':'未能生成'+(video?'视频':'图片')+' 请检查引擎和可用内存';
        }).finally(()=>{
            album.pending.clear();
            this.finishChat(track,{turns:album.turns()});
        });
        return track.reply;
    }
    send(input) {
        if (this.s.phase!=='ready' || this.s.generating || typeof input!=='string' || !input.trim()) return;
        const track=this.track,item=track.item;
        const conversation=this.s.conversationId;
        const current=()=>this.s.conversationId===conversation;
        const chat=new AbortController();
        track.chat=chat;
        const previous=this.s.turns;
        const messages=previous.slice(2-images.messageLimit).concat({role:'user',content:input.trim()});
        const payload={messages,stream:true};
        const ollama=[OL,LIVE].includes(item.backend);
        const answer={role:'assistant',content:''};
        const replyId=this.s.replyId+1;
        this.push({turns:messages.concat(answer),error:'',generating:true,replyId});
        // Full snapshots bookend the stream. In between, only send new text.
        const usage=new ReplyUsage();
        let offset=0,pending='',leading='',timer,limit=false;
        const publish=()=>{
            timer=undefined;
            if (chat.signal.aborted) return;
            // The archived transcript still owns the answer object after a live refresh.
            if (current()) this.notify('reply',{replyId,offset,text:pending});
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
            let text=ReplyUsage.messageText(ollama ? obj.message : choice?.delta);
            // Preserve indentation until the first real delta or a complete replacement message.
            if (!answer.content && !text.trim()) {
                leading+=text;
                const full=ReplyUsage.messageText(choice?.message);
                text=full.trim() ? full : '';
            } else if (!answer.content && leading) text=leading+text;
            if (text && !chat.signal.aborted) {
                leading='';
                answer.content+=text;
                pending+=text;
                if (!offset) publish();
                else timer??=setTimeout(publish,50);
            }
            if (!ollama && (choice?.finish_reason || (choice?.message && !line.startsWith('data:')))) stream.finished=true;
            return obj.done===true;
        };
        const route=ollama?'/api/chat':'/v1/chat/completions';
        track.reply=this.chatUpstream(track).then(({port,model,key})=>{
            chat.signal.throwIfAborted();
            if (!current()) return;
            payload.model=model;
            applyReasoning(payload,track.item,route,this.preferredReasoning(track.item));
            if (ollama) {
                if (!track.borrowed) {
                    payload.options={num_ctx:track.ctx};
                    payload.keep_alive=track.child?-1:300;
                }
            } else payload.stream_options={include_usage:true};
            return request(port,route,payload,{signal:chat.signal,stream,timeout:generationIdleMs,upstreamKey:key});
        }).then(()=>{
            const counts=usage.result();
            // A reasoning-only response can consume the entire output budget without visible text.
            if (!chat.signal.aborted && (answer.content.trim() || (limit && counts?.output>0)))
                return this.usage.record(item,'chat',counts);
        }).catch(e=>{
            if (chat.signal.aborted || !current()) return;
            this.s.error=e instanceof SyntaxError || e.code==='ECONNRESET' ? interruptedReply : errorText(e);
        }).finally(()=>{
            clearTimeout(timer);
            if (!answer.content.trim()) {
                answer.content='';
                if (current()) {
                    this.s.turns=previous;
                    if (!chat.signal.aborted && !this.s.error) this.s.error=limit ? outputLimitMessage:'未收到文本回复，请重试。';
                } else if (previous.length) this.histories.set(conversation,previous);
                else this.histories.delete(conversation);
            }
            this.finishChat(track);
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
                case 'reasoningEffort':{
                    const item=this.s.selected;
                    if (!item || arg?.id!==item.id || !['off','ready'].includes(this.s.phase)) break;
                    const levels=effortOptions(item);
                    if (!levels.length || arg.value!=='auto' && !levels.includes(arg.value)) break;
                    // A manual choice supersedes every still-pending request, even at the same level.
                    if (this.track) this.track.effortApplied=this.track.effortOrder;
                    this.setReasoningEffort(item,arg.value);
                    break;
                }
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
                    try {await this.usage.reset();}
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
                case 'scan':if (await this.scan()) await this.observeRunning();break;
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
                        const options=images.video(this.s.selected) ? images.videoOptions:images.options;
                        const settings=options({...this.s.imageSettings,...arg},this.s.selected.videoSizes);
                        const prior=this.imageSettings.get(arg.id);
                        if (!this.savePending && prior && prior.size===settings.size &&
                            prior.seconds===settings.seconds && prior.steps===settings.steps && prior.strength===settings.strength) break;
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
                    if (this.s.selected && (this.preflight || !this.oneJobs.acceptsChat(this.s.selected,this.s.unifiedAccess))) {
                        this.push({error:'模型正在切换 请稍后重试'});
                        return {...this.snapshot(),chatRolledBack:true};
                    }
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
                        await this.usage.close();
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
