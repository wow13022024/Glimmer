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
const strata=require('./strata.cjs');
const {OL,LIVE,LM,GG,API,ST,apiLabels,managed,readMetadata,entry,cleanName,key,validLimit,contextLimit,rules:{ggufTypes}}=require('./model-metadata.cjs');
const {ggufHeader,readGGUF,inspectGGUF,ggufTitle,nonChatName,auxiliary}=require('./gguf.cjs');
const direct=require('./engines.cjs');
const {locations,localPath}=require('./discovery.cjs');
const {LANShare,openLocal,NoticeError,generationIdleMs,alias,network,sharePort}=require('./lan.cjs');
const {UsageBook,ReplyUsage}=require('./usage.cjs');
const HOST = '127.0.0.1';
const catalogVersion=4;
const idleOptions=[5,15,30,60];
const llamaAPI=engine=>engine==='llama.cpp' || engine==='llamafile';
const saveError = '未能保存模型偏好，请检查应用数据目录权限。';
const interruptedReply = '模型回复中断，请重试。';
const memory = os.totalmem();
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
    const plans=await strata.catalog(home,env,ggufHeader,active,indexed ? undefined :
        file=>folder && file.startsWith(key(folder)+path.sep));
    let remaining=100000;
    const headers={weights:2048,Basalt:256,Seppia:256,OpenVINO:256};
    function candidate(name) {
        if (/\.(?:gguf|strata)$/i.test(name)) return 'weights';
        if (installed.Basalt && /\.basalt$/i.test(name)) return 'Basalt';
        if (installed.Seppia && /(?:\.seppia$|^config\.json$)/i.test(name)) return 'Seppia';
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
        if (!plan && /-((?!00001)\d{5})-of-\d{5}\.gguf$/i.test(file)) return;
        headers[kind]--;
        let m;
        if (plan) {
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
            if (!m || installed.Seppia) {
                const target=await direct.inspect(file,installed,m,active);
                if (target && cleanName(target.name)) {
                    if (m) entries.set(m.id,m);
                    m=directModel(target,m);
                }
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
                if (installed.Seppia && /^model\.safetensors(?:\.index\.json)?$/i.test(child.name))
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
    if ((item?.apiEngine==='strata' || item?.owned_by==='strata') && item.alias_of) return false;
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
    const installed=files.filter(m=>m.backend===ST);
    const strataPorts=Map.groupBy(apis.filter(item=>item.apiEngine==='strata'),m=>m.id);
    const bySource=Map.groupBy(apis,item=>[item.apiEngine,apiOwner(item),item.id].join('|'));
    for (const records of bySource.values()) for (const item of records) {
        if (item.apiEngine==='strata' && strataPorts.get(item.id)?.length===1 &&
            installed.filter(m=>m.name===item.id).length===1) continue;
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
                // Some engines ignore stream:true and return one (possibly pretty-printed) object.
                const document=/^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] || '');
                let buffer = '';
                res.setEncoding('utf8');
                for await (const part of res) {
                    buffer += part;
                    if (buffer.length > 16*1024*1024) throw new NoticeError('本机服务返回内容过大。');
                    if (ok && stream && !document) {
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
                if (!ok || !parsed) throw Object.assign(new NoticeError('本机服务未正常响应，请检查模型与引擎。'),{statusCode:res.statusCode});
                resolve(parsed);
            } catch (e) {reject(e);}
        });
        req.setTimeout(timeout,()=>req.destroy(new NoticeError('本机模型响应超时。')));
        req.on('error',reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}

async function freePort(start,preferred,locked,excluding) {
    if (locked && preferred===excluding) throw new NoticeError('本地端口 '+preferred+' 被占用 请释放后重试');
    const candidates=new Set([preferred,...Array.from({length:91},(_,i)=>start+i)]);
    for (const port of candidates) {
        if (port===excluding || !portsAPI.valid(port)) continue;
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
        this.connectOnInit=saved?.autoConnect===true && this.lastId;
        this.histories=new Map();
        this.revision=0;
        const catalog=Array.isArray(saved?.catalog) && saved.catalog.every(m=>m && cleanName(m.name) &&
            (m.modelName===undefined || ([GG,API,'Seppia','OpenVINO'].includes(m.backend) && cleanName(m.modelName) && m.modelName.length<=512)) &&
            (m.ggufQuant===undefined || ggufTypes.includes(m.ggufQuant)) &&
            [LIVE,OL,GG,ST,LM,API,...managed].includes(m.backend) && (m.backend!==API || portsAPI.valid(m.servicePort)) &&
            ([GG,OL,ST,...managed].includes(m.backend) ? localPath(m.path):m.path==='') &&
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
            catalogReady:catalog!==null && saved?.catalogVersion===catalogVersion,models:catalog || [], selected:null, context:32, actualContext:null, phase:'off', readySince:null, scanning:false, generating:false,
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
            hardware:processorModel(), memoryGB:Math.round(memory/2**30), memoryHint:''
        };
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
        return structuredClone(this.s.catalogReady ? this.s:{...this.s,models:[]});
    }
    updateBusy() {
        return this.s.generating || this.s.shareBusy || this.s.oneShareBusy || this.s.waking || !!this.track?.parking || !['off','ready'].includes(this.s.phase) ||
            !!(this.lan?.jobs.size || this.track?.closeLocal?.busy?.());
    }
    updateNeedsConfirmation(hasDraft) {
        return hasDraft!==false || this.chatDraft===true || this.s.phase!=='off' || this.s.sharing || this.s.oneSharing || this.s.turns.length>0 ||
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
    share(enabled,one=false) {
        const id=this.s.selected?.id;
        if (one!==this.s.unifiedAccess || (!one && !id) || typeof enabled!=='boolean' || this.closed) return;
        const pref=one ? 'oneShareEnabled':'shareEnabled';
        if (enabled && this.s[pref]) return this.openShare();
        if (!one) this.rememberSharing(id,enabled);
        this.s[pref]=enabled;
        if (!this.save()) {
            if (!one) this.sharedModels.delete(id);
            this.s[pref]=false;
            return this.closeShare(one,enabled ? saveError :'共享已停止但设置未保存，下次启动可能恢复共享。');
        }
        if (!enabled) return this.closeShare(one);
        if (one) this.oneNetworkError='';
        else this.networkError='';
        if (this.s.phase!=='ready') return this.pushShare(one,{shareError:'',shareKeyError:''});
        return this.openShare();
    }
    async openShare() {
        const one=this.s.unifiedAccess,track=this.track;
        const enabled=one ? this.s.oneShareEnabled:this.s.shareEnabled;
        if (!enabled || this.lan || this.closed || !track || this.s.phase!=='ready') return;
        if (one) this.oneNetworkError='';
        else this.networkError='';
        let secret;
        try {secret=this.#storedKey(one);}
        catch (e) {return this.pushShare(one,{shareError:e.message,shareKeyError:e.message});}
        const model=one ? alias:track.item.name;
        // Older clients copied the LM Studio instance ID. Never expose a file's engine alias.
        const legacyID=!one && track.item.backend===LM ? track.instance:undefined;
        const share=this.lan=new LANShare({model,legacyID,secret,gateway:this.gateway(track),
            onUsage:count=>this.usage.record(track.item,'lan',count),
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
    push(patch={}) {
        Object.assign(this.s, patch);
        this.syncDevices();
        this.notify('state',this.snapshot());
    }
    save() {
        const prefs={catalogVersion,catalog:this.s.catalogReady ? this.s.models:undefined,lastId:this.lastId,lastName:this.lastName,
            autoCheckUpdates:this.s.autoCheckUpdates,
            idleEnabled:this.s.idleEnabled,idleMinutes:this.s.idleMinutes,
            glimmerOneEnabled:this.s.unifiedAccess,unifiedPort:this.s.unifiedPort,pendingOnePort:this.pendingOnePort,
            oneShareEnabled:this.s.oneShareEnabled,oneSharePort:this.oneSharePort,hasOneShareKey:this.hasOneShareKey,
            hideTrayIcon:this.s.hideTrayIcon,hideTaskbarIcon:this.s.hideTaskbarIcon,
            autoConnect:this.s.autoConnect,contexts:[...this.contexts],folders:this.s.folders,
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
        // A provider for the original model must never be redirected to an alias-only service.
        const clients=entries.filter(e=>e.models.length===1 && e.models[0]===alias);
        if (clients.length===1) return clients[0];
    }
    portFor(item,client) {
        if (this.s.unifiedPort) return this.s.unifiedPort;
        if (item?.scoped && !this.s.unifiedAccess) return this.enginePort || this.ports.ollama;
        if (client && client.port===item?.servicePort) return this.enginePort || this.ports.ollama;
        return client?.port || this.enginePort || (item?.backend===OL && portsAPI.localPort(this.env.OLLAMA_HOST)) || this.ports.ollama;
    }
    servicePort(item) {
        return portsAPI.valid(item.servicePort)?item.servicePort:(item.backend===LM?this.ports.studio:this.ports.ollama);
    }
    async services(kind,found,entries,signal,singlePort,...skipPorts) {
        const studio=kind==='studio', compatible=kind==='compatible';
        const configured=entries.filter(e=>compatible ? !e.kind && e.models.length && e.base && !/\/api\/?$/i.test(e.base) :
            e.kind===kind).map(e=>e.port);
        const candidates=singlePort ? [singlePort]:portsAPI.candidates(kind,this.env,this.ports,found,configured);
        // Both local listeners disappear when switching away from the current managed process.
        const ports=candidates.filter(port=>!skipPorts.includes(port) &&
            !(this.track?.child && port===this.track.port) &&
            !(this.track?.closeLocal && port===this.track.clientPort));
        const fallback=[],native=[];
        const groups=await Promise.all(ports.map(async port=>{
            const listing=await request(port,compatible?'/v1/models':studio?'/api/v1/models':'/api/tags',null,{timeout:1500,signal}).catch(error=>{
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
        return {models:[...byName.values()],fallback,native};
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
        s.memoryHint=item?.size>memory*0.7 ? '模型文件较大，建议先用较短的上下文。' : '';
        const options=s.contextOptions=contextOptions(item?.maxContext);
        const saved=this.contexts.get(item?.usageID || item?.id) ?? this.contexts.get(item?.id);
        const fallback=s.memoryHint || memory < 32*2**30 ? 8 : 32;
        const target=options.includes(saved) ? saved : (saved>0 ? Math.min(saved,fallback):fallback);
        s.context=options.findLast(k=>k<=target) ?? options[0];
    }
    remember(item,persist=true) {
        this.lastId=item?.id;
        this.lastName=item?.name;
        if (persist) this.save();
    }
    apply(item,persist=true) {
        const s=this.s;
        this.usage.cancelQueries();
        if (s.selected) this.histories.set(s.conversationId,s.turns);
        s.selected=item || null;
        s.conversationId=conversationId(item);
        s.shareEnabled=this.sharedModels.has(item?.id);
        this.networkError=this.oneNetworkError='';
        s.shareError=s.oneShareError='';
        s.shareKeyError=s.oneShareKeyError='';
        s.turns=this.histories.get(s.conversationId) || [];
        s.actualContext=null;
        s.error='';
        this.restoreContext(item);
        s.endpoint='http://'+HOST+':'+this.portFor(item,this.clientFor(item));
        // A scan can select a fallback for display. Never promote it to an
        // automatic launch target until the user chooses or starts it.
        if (item && (persist || !s.autoConnect)) this.remember(item,persist);
    }
    async scan(folder,remove=false,apiPort) {
        const full=!folder && !apiPort;
        while (this.pendingScan) {
            if (full && this.pendingScan.full) return this.pendingScan.result;
            await this.pendingScan.result;
        }
        if (this.s.phase!=='off' || this.closed) return;
        const pending=this.pendingScan={full,result:this.scanCatalog(folder,remove,apiPort)};
        try {return await pending.result;}
        finally {if (this.pendingScan===pending) this.pendingScan=null;}
    }
    async scanCatalog(folder,remove,apiPort) {
        const ticket=++this.revision;
        const active=()=>ticket===this.revision;
        this.push({scanning:true,error:''});
        try {
            let models,notice='',folders=this.s.folders;
            let missingStrata=false;
            const installed=apiPort || remove ? {}:await direct.discover(this.home,this.env);
            if (!active()) return;
            const disk=(roots,files)=>diskModels(roots,active,this.home,this.env,files,()=>{missingStrata=true;},installed);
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
                const listing=await this.services('compatible',[],[],undefined,apiPort);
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
                if (!remove && !added.length && !missingStrata) notice='目录中未找到可加载的模型。';
                models=combine([...retained,...added]);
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
                models=combine(...await Promise.all([
                    locations(this.home,this.env,active,undefined,installed).then(({roots,files})=>disk([...this.s.folders,...roots],files)),
                    found.then(list=>this.services('ollama',[...list,...native],entries)),
                    studio,
                    Promise.all([found,studio]).then(([list,result])=>active() &&
                        this.services('compatible',[...cached,...list,...result.fallback],sources,undefined,undefined,...result.native))
                ]),this.s.models);
                if (routes.length) models=models.filter(m=>m.backend!==API || m.apiEngine || this.apiPorts.has(m.servicePort) ||
                    !routes.some(r=>r.upstream===m.servicePort) ||
                    routes.some(r=>r.upstream===m.servicePort && r.name===m.name && r.owner===m.owner));
            }
            if (!active()) return;
            // Service models can still run without a separately installed local executable.
            const engines=new Map();
            const seppiaFiles=new Set(models.filter(m=>m.backend==='Seppia').map(m=>key(m.path)));
            models=models.filter(m=>{
                if (m.backend!==GG && m.backend!==OL) return true;
                if (!engines.has(m.backend)) {
                    try {engines.set(m.backend,findEngine(m.backend,this.resources,this.env));}
                    catch (error) {engines.set(m.backend,error);}
                }
                const engine=engines.get(m.backend);
                if (!(engine instanceof Error)) return !!engine;
                if (m.backend!==GG || !seppiaFiles.has(key(m.path))) notice=errorText(engine);
                return false;
            });
            if (missingStrata && !models.some(m=>m.backend===ST || m.apiEngine==='strata'))
                notice='请检查 Strata 运行环境和模型配套文件';
            let next,prior;
            do {
                prior=this.s.selected;
                const linked=prior && models.find(m=>prior.id===m.usageID || prior.usageID===m.id ||
                    (prior.servicePort && prior.servicePort===m.servicePort && prior.name===m.name && prior.backend===m.backend));
                const last=prior || this.s.models.find(m=>m.id===this.lastId);
                const replaced=last?.backend===GG && models.find(m=>m.backend===ST && key(m.path)===key(last.path));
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
        if (!track.closeLocal) {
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
        let args;
        if (item.backend===ST || managed.has(item.backend)) {
            const engine=item.backend===ST ? strata:direct;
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
            stdio:item.backend===ST ? ['pipe','ignore','ignore']:'ignore',shell:false});
        child.stdin?.on('error',()=>{}); // An early process exit may close the ownership pipe first.
        track.child=child;
        track.closed=new Promise(resolve=>{
            const ended=(code)=>{
                resolve();
                if (this.track===track && track.child===child && !track.unloading && !signal.aborted) {
                    this.s.error=(code>>>0)===0xc0000135 ?
                        '缺少运行依赖，请检查 Visual C++ x64 运行库。' : item.backend===ST ?
                        'Strata 启动失败 请检查组件和可用内存' :
                        '推理引擎已退出，请检查模型格式和可用内存。';
                    void this.stop();
                }
            };
            child.once('exit',ended);
            child.once('error',ended);
        });
        this.push({endpoint:'http://'+HOST+':'+track.clientPort});
        const until=Date.now()+240000;
        while (Date.now()<until) {
            await delay(300,null,{signal});
            const ok=await request(track.port,[OL,LIVE].includes(item.backend)?'/api/version':'/v1/models',null,
                {signal,timeout:1600,upstreamKey:track.upstreamKey}).catch(error=>{
                    if (managed.has(item.backend) && [401,403].includes(error.statusCode))
                        throw new NoticeError('引擎身份验证失败 请检查运行组件');
                    return null;
                });
            if (!ok || child.exitCode!==null || !child.pid) continue;
            if (managed.has(item.backend)) {
                if (!Array.isArray(ok.data) || !ok.data.length) continue;
                const model=ok.data.find(m=>m?.id===(track.instance || item.name) && !m.alias_of);
                if (!model) throw new NoticeError('引擎返回的模型与所选模型不符');
                if (!localChat(model)) throw new NoticeError('模型加载失败 请检查模型格式和可用内存');
                if (/^(loading|starting|initializing)$/i.test(model.status?.value ?? model.status ?? model.state)) continue;
                readMetadata(item,model);
                track.actual=[model.context_length,model.meta?.n_ctx,model.max_model_len].find(validLimit) ||
                    (item.backend==='OpenVINO' ? null:ctx);
            } else if (item.backend===ST) {
                const model=Array.isArray(ok.data) && ok.data.find(m=>m?.id===item.name && !m.alias_of && localChat(m));
                if (!model) continue;
                const status=model.status?.value ?? model.status;
                if (status==='loading') continue;
                // A lazy server lists the model before its weights have been loaded.
                track.lazy=status==='unloaded';
                readMetadata(item,model);
                track.actual=contextLimit(model) || Math.min(ctx,plan.maxContext);
            }
            return;
        }
        throw new NoticeError('本机推理引擎启动超时。');
    }
    // Resolve once, without launching or unloading. A switch can validate its target
    // while the previous model is still serving requests.
    async runningGGUF(file,signal) {
        // Recheck only an engine seen during discovery. A filename or display alias
        // alone cannot distinguish identical names in two different model libraries.
        if (!this.s.models.some(m=>llamaAPI(m.apiEngine))) return;
        const found=await portsAPI.listeners();
        signal.throwIfAborted();
        const ports=portsAPI.candidates('compatible',{},this.ports,found,[],Infinity)
            .filter(p=>llamaAPI(portsAPI.apiEngine(found,p)) && !this.apiPorts.has(p));
        if (ports.length>12) throw new NoticeError('本机服务较多 请按端口选择模型');
        const hits=await Promise.all(ports.map(async port=>{
            const {models}=await this.services('compatible',found,[],signal,port);
            if (models.length!==1 || !localChat(models[0]) || models[0].alias_of) return;
            const props=await request(port,'/props',null,{signal,timeout:1500}).catch(()=>null);
            const source=props?.model_path || models[0].id;
            if (typeof source!=='string' || !path.isAbsolute(source) || key(path.normalize(source))!==key(path.normalize(file))) return;
            return {port,instance:models[0].id,meta:models[0],context:props?.default_generation_settings?.n_ctx};
        }));
        signal.throwIfAborted();
        const matches=hits.filter(Boolean);
        if (matches.length>1) throw new NoticeError('多个服务正在使用同一模型 请选择对应端口');
        return matches[0];
    }
    async resolveEngine(item,signal) {
        if (managed.has(item.backend)) {
            // Resolve afresh before switching. The catalog never provides a command or executable.
            const installed=await direct.discover(this.home,this.env);
            signal.throwIfAborted();
            if (!installed[item.backend]) throw new NoticeError('未找到 '+item.backend+' 引擎 请检查安装位置');
            const active=()=>!signal.aborted;
            const gguf=/\.gguf$/i.test(item.path) ? await inspectGGUF(item.path,active).catch(()=>null):null;
            const plan=await direct.inspect(item.path,installed,gguf,active);
            signal.throwIfAborted();
            if (plan?.backend!==item.backend || plan.name!==item.name || plan.size!==item.size)
                throw new NoticeError('模型文件已变更 请刷新模型列表');
            return {...plan,fresh:directModel(plan,gguf)};
        }
        if (item.backend===ST) {
            const plan=await strata.profile(item.path,this.home,this.env,ggufHeader,item.name).catch(()=>null);
            if (!plan || plan.name!==item.name) throw new NoticeError('Strata 配置或配套文件已变更 请刷新模型列表');
            // Reuse only an unambiguous Strata listener serving the same model.
            const found=await portsAPI.listeners();
            signal.throwIfAborted();
            const ports=portsAPI.candidates('compatible',{},this.ports,found,[])
                .filter(p=>portsAPI.apiEngine(found,p)==='strata' && p!==this.track?.port);
            const lists=await Promise.all(ports.map(p=>this.services('compatible',found,[],signal,p)));
            const matches=lists.flatMap(list=>list.models.filter(m=>m.id===item.name && localChat(m)));
            if (matches.length>1 || (matches.length && this.s.models.filter(m=>m.backend===ST && m.name===item.name).length>1))
                throw new NoticeError('多个同名 Strata 模型 请选择对应端口');
            if (matches.length===1) return {port:matches[0].servicePort,meta:matches[0]};
            if (ports.includes(plan.port) && !lists[ports.indexOf(plan.port)].models.length)
                throw new NoticeError('无法确认 Strata 服务 请检查访问权限');
            return plan;
        }
        if (item.backend===GG) {
            const fresh=await inspectGGUF(item.path,()=>!signal.aborted).catch(()=>null);
            if (!fresh) throw new NoticeError('找不到完整的 GGUF 文件，请刷新模型列表。');
            const existing=await this.runningGGUF(item.path,signal);
            if (existing) return {...existing,fresh};
            return {exe:findEngine(GG,this.resources,this.env),fresh};
        }
        const port=this.servicePort(item);
        if (item.backend===API) {
            const found=item.apiEngine ? await portsAPI.listeners():[];
            signal.throwIfAborted();
            const matches=m=>m.id===item.name && localChat(m) && (item.owner===undefined || apiOwner(m)===item.owner);
            const service=async (meta,listing)=>{
                const port=meta.servicePort;
                if (llamaAPI(item.apiEngine) && listing.models.length===1 &&
                    ![meta.context_length,meta.meta?.n_ctx,meta.max_model_len].some(validLimit)) {
                    const props=await request(port,'/props',null,{signal,timeout:1500}).catch(()=>null);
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
    async load(track,prepared) {
        const {item,signal}=track;
        const waking=!!track.closeLocal;
        if (!waking && item.backend!==GG) this.push({phase:'loading'});
        const plan=prepared || await this.resolveEngine(item,signal);
        signal.throwIfAborted();
        if (plan.fresh || item.backend===ST && plan.exe) {
            if (plan.fresh) {
                const {modelName,quant,ggufQuant,capabilities,badges,size,maxContext,format}=plan.fresh;
                Object.assign(item,{modelName,quant,ggufQuant,capabilities,badges,size,maxContext,format});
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
            if (!waking && this.s.unifiedPort) await freePort(this.ports.ollama,track.clientPort,true,track.port);
            if (item.backend===GG) track.instance=plan.instance;
            else if (item.backend!==OL && item.backend!==ST) item.servicePort=track.port;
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
        if (item.backend===API || managed.has(item.backend) || item.backend===GG || (item.backend===ST && (!track.child || track.lazy))) {
            track.borrowed=!track.child;
            if (item.backend===GG && track.child) {
                const meta=await request(track.port,'/props',null,{signal,timeout:1500}).catch(()=>null);
                signal.throwIfAborted();
                const actual=meta?.default_generation_settings?.n_ctx;
                track.actual=validLimit(actual) ? actual:track.ctx;
            } else if (plan.meta) {
                track.actual=[plan.context,plan.meta.context_length,plan.meta.meta?.n_ctx,plan.meta.max_model_len].find(validLimit) ||
                    (item.backend===ST ? contextLimit(plan.meta):null);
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
        if (!track.exe && !this.s.unifiedPort) track.clientPort=await freePort(this.ports.ollama,track.clientPort,false,track.port);
        signal.throwIfAborted();
        track.closeLocal=await openLocal({port:track.clientPort,name,gateway:this.gateway(track),unified:()=>this.s.unifiedAccess,
            onActivity:active=>{
                if (this.track!==track || track.signal.aborted) return;
                track.localActive=active;
                this.syncDevices(true);
            },
            ollama:item.backend===LIVE || item.backend===OL,onUsage:count=>this.usage.record(item,'chat',count)});
        signal.throwIfAborted();
        if (this.s.unifiedAccess) this.s.unifiedPort=track.clientPort;
        else this.enginePort=track.clientPort;
        // A switch during model loading invalidates the previously chosen provider.
        if (track.one!==this.s.unifiedAccess) delete track.client;
        if (!portsAPI.sync(track.client,track.clientPort)) this.s.error='模型已启动，但未能同步 OpenCode 地址。';
        else if (!this.s.unifiedAccess && track.client && track.client.port!==track.clientPort && item.backend===API && !item.apiEngine &&
            !this.apiPorts.has(track.port) && (track.client.port===track.port ||
                portsAPI.originalAPI(this.apiRoutes,track.client)?.upstream===track.port)) {
            const provider=portsAPI.providerID(track.client);
            this.apiRoutes=this.apiRoutes.filter(r=>r.provider!==provider).slice(-11);
            this.apiRoutes.push({provider,name:item.name,owner:item.owner || '',upstream:track.port,proxy:track.clientPort});
        }
        delete track.client;
        this.save();
        this.push({phase:'ready',endpoint:'http://'+HOST+':'+track.clientPort,borrowed:track.borrowed,actualContext:track.actual,
            readySince:track.borrowed ? null : this.s.readySince ?? Date.now()});
        this.armIdle(track);
        await this.openShare();
    }
    start(prepared,automatic=false) {
        const item=this.s.selected;
        if (this.closed || this.s.phase!=='off' || !item) return;
        if (this.s.autoConnect && item.id!==this.lastId) this.remember(item);
        ++this.revision;
        this.pendingScan=null;
        const abort=new AbortController();
        const client=this.clientFor(item);
        const track={item,abort,client,automatic,signal:abort.signal,ctx:this.s.context*1024,borrowed:false,loaded:false,
            one:this.s.unifiedAccess,clientPort:this.portFor(item,client)};
        this.track=track;
        this.push({phase:'starting',error:'',scanning:false,endpoint:'http://'+HOST+':'+track.clientPort});
        track.loading=this.load(track,prepared);
        return track.loading.catch(async error=>{
            if (track.signal.aborted || this.track!==track) return track.closing;
            this.s.error=errorText(error);
            await this.stop();
        });
    }
    // The listeners outlive each engine instance. Read credentials only after the
    // shared wake has finished, since the port, key and Studio ID can all change.
    gateway(track) {
        return {
            model:()=>track.instance || track.item.name,
            sleeping:()=>this.s.sleeping,
            upstream:async()=>{
                await this.wake(track);
                track.signal.throwIfAborted();
                return {port:track.port,model:track.instance || track.item.name,key:track.upstreamKey};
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
    wake(track) {
        track.signal.throwIfAborted();
        if (!this.s.sleeping) return;
        if (!track.wake) {
            track.wake=this.resume(track).finally(()=>{track.wake=null;});
            this.push({waking:true,error:''});
        }
        return track.wake;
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
    stop(next=null) {
        const track=this.track;
        if (!track) return;
        // A separate stop during unloading cancels the queued switch.
        track.next=next;
        if (track.closing) return track.closing;
        if (this.lan || this.s.shareError || this.s.oneShareError) this.closeShare(this.s.unifiedAccess);
        clearTimeout(track.idle);
        track.abort.abort();
        track.chat?.abort();
        this.push({phase:'stopping',sleeping:false,waking:false});
        track.closing=this.release(track);
        return track.closing;
    }
    async release(track) {
        await Promise.allSettled([track.loading,track.reply,track.parking,track.wake]);
        track.closeLocal?.();
        await this.unload(track);
        this.track=null;
        if (track.next && !this.closed && !this.s.error && this.s.selected===track.item) {
            // Change engines without publishing an idle frame or resetting the running clock.
            this.s.phase='off';
            this.s.borrowed=false;
            this.apply(track.next.item);
            return this.start(track.next.plan);
        }
        this.push({phase:'off',readySince:null,generating:false,borrowed:false,actualContext:null,
            endpoint:'http://'+HOST+':'+this.portFor(track.item,this.clientFor(track.item))});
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
        if (track.child?.stdin && track.child.exitCode===null) {
            // Strata's owner-fd protocol shuts down its own inference children on EOF.
            track.child.stdin.end();
            await Promise.race([track.closed,delay(8000,null,{ref:false})]);
        }
        const running=()=>track.child?.pid && track.child.exitCode===null && track.child.signalCode===null;
        // Basalt can delegate inference to Python. End only the tree we started.
        if (process.platform==='win32' && managed.has(track.item.backend) && running()) {
            const kill=path.join(process.env.SystemRoot || 'C:\\Windows','System32','taskkill.exe');
            await new Promise(resolve=>execFile(kill,['/PID',String(track.child.pid),'/T','/F'],
                {windowsHide:true,timeout:4000},()=>resolve()));
        }
        if (running()) {
            track.child.kill();
            const exited=await new Promise(resolve=>{
                const timer=setTimeout(()=>resolve(false),3000);
                track.closed.then(()=>{clearTimeout(timer);resolve(true);});
            });
            if (!exited) {
                track.child.kill('SIGKILL');
                await track.closed;
            }
        }
        if (track.sessionDir) await fsp.rm(track.sessionDir,{recursive:true,force:true,maxRetries:3}).catch(()=>{
            this.s.error='未能清理引擎临时配置';
        });
        for (const field of ['child','closed','port','instance','upstreamKey','sessionDir','actual','exe','repo','lazy'])
            delete track[field];
        track.unloading=track.loaded=track.borrowed=false;
        return true;
    }
    async select(id) {
        if (this.s.generating || !['off','ready'].includes(this.s.phase)) return;
        const item=this.s.models.find(m=>m.id===id);
        this.preflight?.abort();
        if (!item) return;
        if (item===this.s.selected) {
            if (this.s.autoConnect && id!==this.lastId) this.remember(item);
            return;
        }
        const prior=this.track;
        if (this.s.phase==='ready') {
            const checkRequests=()=>{
                if (this.s.unifiedAccess && (this.s.waking || this.lan?.jobs.size || prior.closeLocal?.busy?.()))
                    throw new NoticeError('请求处理中 请稍后切换模型');
            };
            checkRequests();
            const probe=this.preflight=new AbortController();
            const current=()=>!this.closed && !probe.signal.aborted && !this.s.generating &&
                this.s.phase==='ready' && this.track===prior && this.s.selected===prior.item;
            let plan;
            try {plan=await this.resolveEngine(item,AbortSignal.any([probe.signal,prior.signal]));}
            catch (error) {if (current()) throw error;return;}
            finally {if (this.preflight===probe) this.preflight=null;}
            if (!current()) return;
            checkRequests();
            this.s.error='';
            return this.stop({item,plan});
        }
        this.apply(item);
        this.push();
        if (item.backend!==LIVE) return;
        await this.serviceDetails(item);
        if (this.s.selected===item && this.s.phase==='off' && !this.closed) {
            this.restoreContext(item);
            this.save();
            this.push();
        }
    }
    send(input) {
        if (this.s.phase!=='ready' || this.s.generating || typeof input!=='string' || !input.trim()) return;
        const track=this.track;
        const chat=new AbortController();
        track.chat=chat;
        const turns=this.s.turns;
        turns.push({role:'user',content:input.trim()});
        const payload={messages:turns.slice(),stream:true};
        const ollama=[OL,LIVE].includes(track.item.backend);
        const answer={role:'assistant',content:''};
        turns.push(answer);
        const replyId=this.s.replyId+1;
        this.push({error:'',generating:true,replyId});
        // Full snapshots bookend the stream. In between, only send new text.
        const usage=new ReplyUsage();
        let offset=0,timer,limit=false;
        const publish=()=>{
            timer=undefined;
            if (chat.signal.aborted) return;
            this.notify('reply',{replyId,offset,text:answer.content.slice(offset)});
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
                if (!offset) publish();
                else timer??=setTimeout(publish,50);
            }
            if (!ollama && (choice?.finish_reason || (choice?.message && !line.startsWith('data:')))) stream.finished=true;
            return obj.done===true;
        };
        const route=ollama?'/api/chat':'/v1/chat/completions';
        track.reply=this.gateway(track).upstream().then(({port,model,key})=>{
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
                turns.splice(-2);
                if (!chat.signal.aborted && !this.s.error) this.s.error='未收到文本回复，请重试。';
            }
            track.chat=null;
            this.push({generating:false});
            this.armIdle(track);
        });
        return track.reply;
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
                    else if (!this.s.selected && this.s.models.length) {
                        this.apply(this.s.models.find(m=>m.id===this.lastId) || this.s.models[0],false);
                        this.push();
                    }
                    // Do not hold the renderer's initialization IPC open during model loading.
                    if (this.connectOnInit && !this.closed && this.s.phase==='off' && !this.s.scanning) {
                        if (this.s.selected?.id===this.connectOnInit) {
                            this.connectOnInit=null;
                            void this.start(null,true);
                        }
                        else if (!this.s.error) this.push({error:'上次选择的模型不可用 请重新选择'});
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
                    if (typeof arg!=='boolean' || arg===this.s.unifiedAccess) break;
                    // Mode chooses the public identity, never whether to share. Only the
                    // current model inherits One's setting when returning to per-model mode.
                    const enabled=arg ? this.s.shareEnabled:this.s.oneShareEnabled;
                    const id=this.s.selected?.id,previousPort=this.s.unifiedPort,pending=this.pendingOnePort;
                    this.pendingOnePort=undefined;
                    this.s.unifiedAccess=arg;
                    this.s.oneShareEnabled=arg && enabled;
                    this.s.unifiedPort=arg ? (this.s.phase==='ready' ? this.track.clientPort:pending ?? null):null;
                    if (!arg) this.rememberSharing(id,enabled);
                    if (!this.save()) {
                        if (!arg) this.rememberSharing(id,this.s.shareEnabled);
                        this.s.unifiedAccess=!arg;
                        this.s.oneShareEnabled=!arg && enabled;
                        this.s.unifiedPort=previousPort;
                        this.pendingOnePort=pending;
                        this.push();
                        break;
                    }
                    if (!arg) this.s.shareEnabled=enabled;
                    if (this.s.phase==='off')
                        this.s.endpoint='http://'+HOST+':'+this.portFor(this.s.selected,this.clientFor(this.s.selected));
                    // Revoke old sockets and credentials before listening with the other identity.
                    if (this.track?.closeLocal) {
                        this.track.closeLocal.disconnect();
                        this.track.localActive=false;
                    }
                    this.closeShare(!arg);
                    await this.openShare();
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
                case 'scan':await this.scan();break;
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
                    if (this.s.phase!=='off' || !localPath(arg)) break;
                    const folder=path.resolve(arg);
                    if (action==='addFolder') {
                        if (folder===path.parse(folder).root || key(folder)===key(this.home) || !fs.statSync(folder).isDirectory())
                            throw new NoticeError('请选择具体的本机模型目录。');
                    }
                    await this.scan(folder,action==='removeFolder');
                    break;
                }
                case 'context':
                    if (this.s.phase==='off' && this.s.selected && ![API,'OpenVINO'].includes(this.s.selected.backend) &&
                        this.s.contextOptions.includes(arg)) {
                        this.contexts.set(this.s.selected.usageID || this.s.selected.id,arg);
                        this.save();
                        this.push({context:arg});
                    }
                    break;
                case 'select':await this.select(arg);break;
                case 'start':await this.start();break;
                case 'stop':await this.stop();break;
                case 'send':{
                    // The renderer may have already moved on to another model by the time this resolves.
                    const turns=this.s.turns,length=turns.length;
                    await this.send(arg);
                    if (turns.length===length) return {...this.snapshot(),chatRolledBack:true};
                    break;
                }
                case 'clear':if (!this.s.generating) this.push({turns:[]});break;
                case 'cancel':this.track?.chat?.abort();break;
                case 'quit':
                    this.closed=true;
                    this.usage.cancelQueries(true);
                    ++this.revision;
                    if (this.savePending) this.save();
                    try {await this.stop();} finally {this.usage.close();}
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
