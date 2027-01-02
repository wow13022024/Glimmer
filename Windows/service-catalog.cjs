'use strict';

// Probe results live for one scan. Never carry a service's ownership or credentials
// across a refresh, even if another process reused the same port.
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {OL,LIVE,LM,API,ST,GG,key,apiLabels,engineRole,supportsChat,modelLeaf,readMetadata,detectTags,entry,cleanName,isEngineName,validModelTitle,validLimit,contextLimit,exactQuant,reasoningLevels,defaultReasoningLevel}=require('./model-metadata.cjs');
const {ggufTitle}=require('./gguf.cjs');
const {request}=require('./engine-host.cjs');
const {ReplyUsage}=require('./usage.cjs');
const strata=require('./strata.cjs');
const forks=require('./forks.cjs');
const profileEngines=new Map([[ST,strata],['PolyStrata',forks],['ProjectMaya',forks]]);
const profileAPI=kind=>profileEngines.has(apiLabels.get(kind));
const modelOrder = new Intl.Collator('zh-CN',{numeric:true});

// Resolve catalog identity without changing selection, context or engine state.
function selectionAfterScan(models,{selected,models:previous,lastId,lastName}) {
    const last=selected || previous.find(m=>m.id===lastId);
    const replacement=last?.backend===GG ?
        models.find(m=>profileEngines.has(m.backend) && key(m.path)===key(last.path)):undefined;
    const linked=m=>selected.id===m.usageID || selected.usageID===m.id ||
        (selected.servicePort && selected.servicePort===m.servicePort && selected.name===m.name && selected.backend===m.backend);
    const next=models.find(m=>m.id===lastId) || replacement || (selected && models.find(linked)) ||
        models.find(m=>m.name===lastName) || models.find(m=>m.name==='qwen4:35b-a3b-dflash2-nvfp4') || models[0];
    return {next,last,replacement};
}
function serviceStatus(item) {
    const field=item?.status ?? item?.state;
    if (field==null) return '';
    const value=field.value ?? field;
    return typeof value==='string' ? value.trim().toLowerCase():'unknown';
}

function mistralModels(items) {
    // /v1/models lists a virtual "default" before the real ID, without an alias_of field.
    if (!Array.isArray(items)) return [];
    const models=items.filter(m=>m && !m.alias_of);
    const named=models.filter(m=>m.id!=='default');
    return named.length ? named:models;
}

function digestOf(item) {
    return typeof item.digest==='string' ? item.digest.toLowerCase().replace(/^sha256:/,''):undefined;
}

function weightDigest(item) {
    const raw=digestOf(item);
    return /^[a-f0-9]{64}$/.test(raw) ? raw:undefined;
}

function replacedWeights(previous,fresh) {
    if (previous.digest && fresh.digest) return previous.digest!==fresh.digest;
    return previous.size>0 && fresh.size>0 && previous.size!==fresh.size;
}

// Private conversations follow the observed weights, not the usage counter. Keep
// this evidence in memory only: it must never authorize starting a stale service.
class ServiceChats {
    #sources=new Map();
    observe(item,create=true) {
        if (item?.backend!==API && item?.backend!==LM) return;
        const scope=JSON.stringify([item.backend,item.servicePort,item.apiEngine,item.owner,item.name]);
        let state=this.#sources.get(scope);
        if (!state) {
            if (!create) return;
            state={keys:new Map()};
            this.#sources.set(scope,state);
        }
        const replaced=replacedWeights(state,item);
        if (replaced || item.digest) state.digest=item.digest;
        if (replaced || item.size>0) state.size=item.size;
        const revision=state.digest || state.size || 0;
        if (state.revision!==revision) {
            // Bind a provisional chat to its first confirmed revision only.
            const previous=replaced ? undefined:state.keys.get(state.revision);
            if (!replaced) state.keys.delete(state.revision);
            if (!state.keys.has(revision)) state.keys.set(revision,previous ?? randomUUID());
            state.revision=revision;
        }
        return state.keys.get(revision);
    }
    refresh(models) {
        if (this.#sources.size) for (const item of models) this.observe(item,false);
    }
}

function ollamaCompletion(info,listing=true,name=info?.name) {
    const caps=info?.capabilities;
    if (listing) {
        if (!supportsChat(info,name)) return false;
        if (!Array.isArray(caps) || !caps.length) return true;
    }
    return !Array.isArray(caps) || caps.some(c=>typeof c==='string' && c.toLowerCase()==='completion');
}
const modelRecord=m=>m && (m.object==null || m.object==='model') && !engineRole(m.type) && !engineRole(m.task) && !engineRole(m.pipeline_tag) &&
    m.owned_by!=='glimmer' && !['failed','error'].includes(serviceStatus(m));
const weightSize=n=>Number.isSafeInteger(n) && n>0;
function apiWeightSize(item) {
    return weightSize(item.size_bytes) ? item.size_bytes:weightSize(item.size) ? item.size:0;
}
const localOllama=m=>modelRecord(m) && cleanName(m.name) && !m.remote_host && !m.remote_model && weightSize(m.size) && ollamaCompletion(m);
const localStudio=m=>modelRecord(m) && m.type==='llm' && cleanName(m.key) && !m.remote_host && !m.remote_model &&
    (weightSize(m.size_bytes) || !isEngineName(m.key)) && supportsChat(m,m.key);
const unavailableRoot=Symbol('unavailableRoot');
function localChat(item) {
    if (item?.[unavailableRoot] || (profileAPI(item?.apiEngine) || profileAPI(item?.owned_by)) && item.alias_of) return false;
    return modelRecord(item) && cleanName(item.id) && item.id.length<=512 && !item.remote_host && !item.remote_model && supportsChat(item);
}
// A managed worker may echo its own name in a handshake. Advertising a model requires more evidence.
function catalogChat(item) {
    return localChat(item) && (!isEngineName(item.id) || (validModelTitle(item.display_name) &&
        (item.is_loaded===true || item.is_ready===true || weightSize(item.size) || weightSize(item.size_bytes))));
}
function compatibleRows(rows) {
    if (!rows.some(m=>m?.alias_of || m?.root && m.root!==m.id)) return rows;
    const key=(m,id=m.id)=>m.servicePort+'|'+id;
    const ids=new Set(rows.filter(m=>typeof m?.id==='string').map(m=>key(m)));
    const reachable=new Set(),children=new Map(),aliases=new Set(),dependent=new Map();
    for (const m of rows) {
        if (typeof m?.id!=='string') continue;
        const alias=typeof m.alias_of==='string' && m.alias_of && ids.has(key(m,m.alias_of));
        if (alias) aliases.add(m);
        if (!catalogChat(m)) continue;
        const parent=alias ? m.alias_of:m.root;
        if (!alias && (typeof parent!=='string' || !parent || parent===m.id || !ids.has(key(m,parent)) ||
            supportsChat(m,m.id,true))) {
            reachable.add(key(m));
            continue;
        }
        const source=key(m,parent);
        if (!children.has(source)) children.set(source,[]);
        children.get(source).push(key(m));
        dependent.set(m,source);
    }
    // Set iteration visits newly added IDs once. Cycles with no chat source stay unreachable.
    for (const id of reachable) for (const child of children.get(id) || []) reachable.add(child);
    // Keep non-chat roots in ownership counts even when they cannot be selected.
    return rows.filter(m=>!aliases.has(m)).map(m=>dependent.has(m) && !reachable.has(dependent.get(m)) ?
        {...m,[unavailableRoot]:true}:m);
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
const hasPrecision=m=>m.quant || m.ggufQuant || m.layerPrecisions?.length || m.detectedTags?.some(exactQuant);
function combine(files, api, studio, compatible, previous=[], recheck) {
    const models = new Map(files.map(m=>[m.id, m]));
    // Compatibility listings can omit the native endpoint's remote and embedding flags.
    const nativePorts=new Set([...(api?.models || []),...(studio?.models || [])].map(m=>m.servicePort));
    const ollama=(api?.models || []).filter(localOllama);
    const lm=(studio?.models || []).filter(localStudio);
    const scoped=new Set(previous.filter(m=>m.scoped).map(m=>m.id));
    // Only the port that previously held an unscoped counter inherits it when names collide.
    const priorPorts=new Map(previous.filter(m=>m.servicePort).map(m=>[m.usageID || m.id,m.servicePort]));
    const olByName=Map.groupBy(ollama,m=>m.name);
    const lmByName=Map.groupBy(lm,m=>m.key);
    function setService(m,item,multiple) {
        m.servicePort=item.servicePort;
        // Preserve a port-scoped identity if another server with the same name disappears.
        const scopedID=[m.backend,item.servicePort,m.name].join('|');
        if (multiple || scoped.has(scopedID)) {
            if (priorPorts.get(m.id)===m.servicePort) m.usageID=m.id;
            m.scoped=true;
            m.id=scopedID;
        }
    }
    const declarations=new Map();
    for (const item of ollama) {
        const m = entry(LIVE, item.name, '', item.size);
        setService(m,item,olByName.get(m.name).length>1);
        m.digest=digestOf(item);
        m.maxContext=contextLimit(item);
        if (m.digest) declarations.set(m,item);
        models.set(m.id,readMetadata(m,item));
    }
    function inheritTags(m,cached) {
        if (m.manifest || !cached.detectedTags?.length && !cached.dflash) return;
        const partial=m.detectedTags!=null;
        m.detectedTags=cached.dflash ? [...(cached.detectedTags || []),'dflash2']:cached.detectedTags;
        // Replay only the supplied fields so an explicit false affects just its own feature.
        if (partial) detectTags(m,declarations.get(m));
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
            if (!m.reasoningLevels) {
                m.reasoningLevels=copy.reasoningLevels;
                m.defaultReasoningLevel=copy.defaultReasoningLevel;
            }
            m.detectedTags ??= copy.detectedTags;
            m.layerPrecisions ??= copy.layerPrecisions;
            m.format ||= copy.format;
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
        if (!m.manifest && !m.reasoningLevels) {
            m.reasoningLevels=cached.reasoningLevels;
            m.defaultReasoningLevel=cached.defaultReasoningLevel;
        }
        // A new declaration supersedes the old layer map, even when the digest stayed the same.
        if (hasPrecision(m) || (m.format && m.format!==cached.format)) {
            if (m.quant && m.quant===cached.quant && (!m.format || m.format===cached.format)) {
                // /api/tags may repeat the precision but omit the MLX runner and draft.
                if (!m.manifest && !m.detectedTags && cached.detectedTags?.length) recheck?.set(m,{...m});
                m.format ||= cached.format;
                inheritTags(m,cached);
                if (cached.layerPrecisions?.includes(m.quant)) m.layerPrecisions ??= cached.layerPrecisions;
            }
            readMetadata(m);
            continue;
        }
        // Only the selected row needs /api/show. Retain a clean starting point for that probe.
        if (hasPrecision(cached) || cached.detectedTags?.length || cached.dflash) recheck?.set(m,{...m});
        inheritTags(m,cached);
        m.layerPrecisions ??= cached.layerPrecisions;
        m.format ||= cached.format;
        if (!m.quant && cached.quant) m.quant=cached.quant;
        if (!m.ggufQuant && cached.ggufQuant) m.ggufQuant=cached.ggufQuant;
        readMetadata(m);
    }
    for (const item of lm) {
        const m = entry(LM, item.key, '', weightSize(item.size_bytes) ? item.size_bytes:0);
        const digest=weightDigest(item);
        if (digest) m.digest=digest;
        setService(m,item,lmByName.get(m.name).length>1);
        m.maxContext=contextLimit(item);
        models.set(m.id,readMetadata(m,item));
    }
    const apis=compatibleRows(compatible?.models || []).filter(item=>catalogChat(item) && !nativePorts.has(item.servicePort));
    const installed=Map.groupBy(files.filter(m=>profileEngines.has(m.backend)),m=>m.backend+'|'+m.name);
    const profileKey=m=>m.apiEngine+'|'+m.id;
    const strataPorts=Map.groupBy(apis.filter(item=>profileAPI(item.apiEngine)),profileKey);
    const bySource=Map.groupBy(apis,item=>[item.apiEngine,apiOwner(item),item.id].join('|'));
    for (const records of bySource.values()) for (const item of records) {
        const profiles=installed.get(apiLabels.get(item.apiEngine)+'|'+item.id);
        if (profileAPI(item.apiEngine) && strataPorts.get(profileKey(item))?.length===1 && profiles?.length===1) {
            const levels=reasoningLevels(item);
            if (levels) {
                const [profile]=profiles;
                models.set(profile.id,readMetadata({...profile,reasoningLevels:levels,defaultReasoningLevel:defaultReasoningLevel(item,levels)}));
            }
            continue;
        }
        const m=entry(API,item.id,'',apiWeightSize(item));
        const digest=weightDigest(item);
        if (digest) m.digest=digest;
        if (path.win32.isAbsolute(item.id) || /\.gguf$/i.test(item.id)) {
            m.modelName=ggufTitle(modelLeaf(item.id)) || undefined;
        }
        m.servicePort=item.servicePort;
        m.owner=apiOwner(item);
        if (item.apiEngine) {
            m.apiEngine=item.apiEngine;
            m.scoped=records.length>1 || scoped.has(apiID({...m,scoped:true}));
            const original=apiID({...m,scoped:false});
            if (m.scoped && priorPorts.get(original)===m.servicePort) m.usageID=original;
        }
        m.id=apiID(m);
        m.maxContext=contextLimit(item);
        m.serviceContext=[item.context_length,item.meta?.n_ctx,item.max_model_len].find(validLimit);
        models.set(m.id,readMetadata(m,item));
    }
    return [...models.values()].sort((a,b)=>modelOrder.compare(a.modelName || a.name,b.modelName || b.name) || a.backend.localeCompare(b.backend));
}

async function listServices(kind,ports,signal,singlePort,engineFor,keyFor) {
    const studio=kind==='studio', compatible=kind==='compatible';
    const fallback=[],native=[],denied=[];
    const groups=await Promise.all([...new Set(ports)].map(async port=>{
        const upstreamKey=compatible ? await keyFor(port):undefined;
        const listing=await request(port,compatible?'/v1/models':studio?'/api/v1/models':'/api/tags',null,{timeout:1500,signal,upstreamKey}).catch(error=>{
            if (compatible && [401,403].includes(error.statusCode)) denied.push(port);
            if (!compatible && [404,405,501].includes(error.statusCode)) fallback.push('compatible:'+port);
            // A configured OpenAI endpoint can overlap a native port. A server
            // error is not proof that the native protocol is unsupported.
            else if (!compatible && (error.statusCode>=400 || !error.statusCode)) native.push(port);
        });
        if (ReplyUsage.hasError(listing)) {
            if (!compatible) native.push(port);
            return [];
        }
        const items=compatible?listing?.data:listing?.models;
        // Some compatible servers return a generic 200 response on unknown paths.
        // Only an explicit port check may try /v1/models in that case.
        if (!compatible && singlePort && listing && !Object.hasOwn(listing,'models')) fallback.push('compatible:'+port);
        if (!Array.isArray(items)) return [];
        // An empty native catalogue is authoritative, including when the port was also added by hand.
        if (!compatible) native.push(port);
        const apiEngine=compatible ? engineFor(port):undefined;
        // Preserve malformed rows for ownership checks, but never display them as models.
        const rows=compatible ? items.map(m=>m && typeof m==='object' && !Array.isArray(m) ? m:{}):items;
        const listed=apiEngine==='mistralrs' ? mistralModels(rows):rows;
        const models=listed.filter(m=>m && typeof m==='object').map(m=>({...m,servicePort:port,apiEngine}));
        return compatible ? compatibleRows(models):models;
    }));
    const byName=new Map(),ambiguous=new Set();
    const field=compatible?'id':studio?'key':'name';
    const usable=compatible?catalogChat:studio?localStudio:localOllama;
    for (const group of groups) for (const model of group) {
        if (kind==='ollama') model.name ??= model.model;
        if (typeof model[field]!=='string') {
            // Preserve the extra row for single-model ownership checks. Never coerce an API object to an ID.
            delete model[field];
            byName.set(model,model);
            continue;
        }
        const key=model.servicePort+'|'+model[field];
        // An invalid or non-chat record can precede a usable entry with the same ID.
        const previous=byName.get(key);
        if (!previous || (!usable(previous) && usable(model))) byName.set(key,model);
        // Display an ID once, but do not infer exclusive ownership from a deduplicated list.
        if (compatible && previous && !model.alias_of && !previous.alias_of) ambiguous.add(byName.get(key));
    }
    return {models:[...byName.values()],fallback,native,denied,ambiguous};
}

module.exports={ServiceChats,replacedWeights,selectionAfterScan,profileEngines,profileAPI,digestOf,ollamaCompletion,localChat,catalogChat,apiOwner,apiID,apiWeightSize,combine,listServices,mistralModels,serviceStatus,hasPrecision};
