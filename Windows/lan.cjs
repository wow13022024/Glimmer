'use strict';

// The LAN listener and loopback engine have separate lifetimes. Never derive an
// upstream URL, route, transport header or model identifier from a remote request.
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const {timingSafeEqual} = require('node:crypto');
const {pipeline} = require('node:stream/promises');

const images=require('./images.cjs');
const {OL,LIVE}=require('./model-metadata.cjs');
const {ReplyUsage}=require('./usage.cjs');
const generationIdleMs = 20*60*1000;
const maxBody = 1024*1024;
const maxJobs = 4; // one generation and at most three waiting
const privateIP = ip => net.isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const bits = ip => ip.split('.').reduce((n,next)=>(n<<8)|Number(next),0);

function network() {
    const usable=[];
    for (const [name,addrs] of Object.entries(os.networkInterfaces())) {
        if (/virtual|vEthernet|WSL|VMware|VirtualBox|docker|loopback|vpn|zerotier|tailscale|wireguard|\b(tun|tap)\d*\b|虚拟|隧道|蓝牙|Bluetooth/i.test(name)) continue;
        for (const a of addrs || []) {
            if (a.internal || !privateIP(a.address) || !net.isIPv4(a.netmask)) continue;
            const inverse=~bits(a.netmask);
            if (inverse<3 || inverse>0xffffff || (inverse & (inverse+1))!==0) continue;
            const priority=/wi-?fi|wireless|ethernet|以太网|无线|WLAN/i.test(name) ? 1:0;
            usable.push({name,address:a.address,netmask:a.netmask,mac:a.mac,priority});
        }
    }
    return usable.sort((a,b)=>b.priority-a.priority)[0];
}

function onSubnet({address,netmask}, peer) {
    if (!privateIP(peer)) return false;
    const mask=bits(netmask), ip=bits(peer);
    return (ip&mask)===(bits(address)&mask) && (ip&~mask)!==0 && (ip&~mask)!==~mask;
}

function json(res,status,body) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close',
        ...(status===401 ? {'WWW-Authenticate':'Bearer'}:{})});
    res.end(JSON.stringify(body));
}
function fail(res,status,message) {
    json(res,status,{error:{message,type:status>=500?'server_error':'invalid_request_error',code:status}});
}

class Invalid extends Error {}
function requireValid(ok) {if (!ok) throw new Invalid();}
const object = x => !!x && typeof x==='object' && !Array.isArray(x);
const identifier = x => typeof x==='string' && x.length>0 && x.length<=256 && !/[\u0000-\u001f]/.test(x);
const safeNumber = (n,min,max) => Number.isFinite(n) && n>=min && n<=max;

function validateSchema(root) {
    // Keep inline function JSON schemas, including local references. External
    // references and deep recursion do not belong in this text-only endpoint.
    const walk=(v,depth)=>{
        requireValid(depth<=64);
        if (!v || typeof v!=='object') return;
        for (const [k,child] of Object.entries(v)) {
            if (k==='$ref' || k==='$dynamicRef' || k==='$recursiveRef')
                requireValid(typeof child==='string' && child.startsWith('#'));
            walk(child,depth+1);
        }
    };
    requireValid(object(root));
    walk(root,0);
    return root;
}

function toolFunction(raw,kind) {
    requireValid(raw?.type==='function' && identifier(raw.function?.name));
    const fn=raw.function;
    const allowed={type:'function',function:{name:fn.name}};
    if (kind==='declaration') {
        if (typeof fn.description==='string') allowed.function.description=fn.description;
        if (fn.parameters!==undefined) allowed.function.parameters=validateSchema(fn.parameters);
        if (typeof fn.strict==='boolean') allowed.function.strict=fn.strict;
    }
    if (kind==='call') {
        requireValid(identifier(raw.id) && typeof fn.arguments==='string');
        allowed.id=raw.id;
        allowed.function.arguments=fn.arguments;
    }
    return allowed;
}

function textMessage(m,vision) {
    requireValid(['user','assistant','system','tool','developer'].includes(m?.role));
    requireValid(!['image_url','video_url','audio','file','images','attachments'].some(k=>k in m));
    let content=m.content;
    const msg={role:m.role};
    if (m.role==='assistant') {
        if (typeof m.reasoning_content==='string') msg.reasoning_content=m.reasoning_content;
        if (m.tool_calls!=null) {
            requireValid(Array.isArray(m.tool_calls) && m.tool_calls.length<=256);
            msg.tool_calls=m.tool_calls.map(c=>toolFunction(c,'call'));
            if (content==null && msg.tool_calls.length) content='';
        }
    }
    if (m.role==='tool') {
        requireValid(identifier(m.tool_call_id));
        msg.tool_call_id=m.tool_call_id;
    }
    if (identifier(m.name)) msg.name=m.name;
    if (Array.isArray(content)) {
        requireValid(content.length>0);
        if (vision && m.role==='user' && content.some(p=>p?.type==='image_url')) {
            msg.content=content.map(p=>{
                if (p?.type==='text' && typeof p.text==='string') return {type:'text',text:p.text};
                const url=p?.image_url?.url;
                requireValid(p?.type==='image_url' && typeof url==='string' && /^data:image\/(png|jpeg);base64,/.test(url));
                images.asImage(url);
                return {type:'image_url',image_url:{url}};
            });
            return msg;
        }
        content=content.map(p=>{
            requireValid(p?.type==='text' && typeof p.text==='string' &&
                Object.keys(p).every(k=>k==='type' || k==='text'));
            return p.text;
        }).join('\n');
    }
    requireValid(typeof content==='string');
    msg.content=content;
    return msg;
}

function payload(raw,model,legacyID,vision=false) {
    requireValid(object(raw) && (raw.model===model || (legacyID && raw.model===legacyID)) && Array.isArray(raw.messages) &&
        raw.messages.length>0 && raw.messages.length<=4096);
    requireValid(!['image_url','images','audio','files','attachments','web_search_options','input_audio','video_url'].some(k=>k in raw));
    if (raw.modalities!=null) requireValid(Array.isArray(raw.modalities) && raw.modalities.every(m=>m==='text'));
    const out={model,messages:raw.messages.map(m=>textMessage(m,vision))};
    for (const field of ['stream','parallel_tool_calls']) {
        if (raw[field]==null) continue;
        requireValid(typeof raw[field]==='boolean');
        out[field]=raw[field];
    }
    if (out.stream && typeof raw.stream_options?.include_usage==='boolean')
        out.stream_options={include_usage:raw.stream_options.include_usage};
    if (typeof raw.reasoning_effort==='string') out.reasoning_effort=raw.reasoning_effort;
    const ranges={temperature:[0,2],top_p:[0,1],frequency_penalty:[-2,2],presence_penalty:[-2,2]};
    for (const [key,[min,max]] of Object.entries(ranges)) {
        if (raw[key]==null) continue;
        requireValid(safeNumber(raw[key],min,max));out[key]=raw[key];
    }
    for (const key of ['max_tokens','max_completion_tokens']) {
        if (raw[key]==null) continue;
        requireValid(Number.isInteger(raw[key]) && safeNumber(raw[key],1,131072));
        out[key]=raw[key];
    }
    if (raw.stop!=null) {
        const parts=Array.isArray(raw.stop)?raw.stop:[raw.stop];
        requireValid(parts.length<=16 && parts.every(x=>typeof x==='string'));
        out.stop=raw.stop;
    }
    if (raw.tools!=null) {
        requireValid(Array.isArray(raw.tools) && raw.tools.length<=256);
        out.tools=raw.tools.map(t=>toolFunction(t,'declaration'));
    }
    if (raw.tool_choice!=null) {
        out.tool_choice=['auto','none','required'].includes(raw.tool_choice) ?
            raw.tool_choice:toolFunction(raw.tool_choice,'choice');
    }
    return out;
}

// Some engines return NDJSON under application/json. An incomplete first
// object instead indicates pretty-printed JSON. Wait for the first nonblank line.
function multilineJSON(buffer) {
    const first=buffer.trimStart(),end=first.indexOf('\n');
    if (end<0) return;
    if (first.startsWith('{')) {
        try {JSON.parse(first.slice(0,end));}
        catch {return true;}
    }
    return false;
}

// Forward ordinary data immediately. Only the final usage-only SSE event is
// private when the client did not request it. Bound buffered JSON and SSE lines.
async function* meter(source,stream,include,onUsage,native=false,publicID) {
    const usage=new ReplyUsage();
    let complete=false,failed=false,overflow=false;
    // Clients may disconnect at [DONE] before the upstream HTTP stream closes.
    function record() {
        if (!failed) onUsage?.(usage.result());
        onUsage=null;
    }
    // Managed mistral.rs may echo an absolute directory as its model ID.
    // Replace only protocol metadata, never a user's text or tool arguments.
    function serialize(obj) {
        if (!object(obj) || ReplyUsage.failed(obj)) return JSON.stringify({error:{message:'本机模型服务不可用'}});
        for (const row of [obj,obj.response]) if (object(row) && Object.hasOwn(row,'model')) row.model=publicID;
        return JSON.stringify(obj);
    }
    function frame(line) {
        if (!native && !line.startsWith('data:'))
            return !publicID || /^(?:(?:event|id|retry):[\w.\- ]*)?\r?$/.test(line) ? line:null;
        const data=(native ? line:line.slice(5)).trim();
        if (!native && data==='[DONE]') {record();return line;}
        let obj;
        try {obj=JSON.parse(data);} catch {if (publicID) throw new Invalid();return line;}
        if (!consume(obj)) return null;
        return publicID ? (native ? '':'data: ')+serialize(obj):line;
    }
    function consume(obj) {
        if (!object(obj)) return true;
        if (native && typeof obj.done==='boolean') stream=true;
        const status=obj.response?.status ?? obj.status;
        if (ReplyUsage.failed(obj) || (obj.done===true && ['load','unload'].includes(obj.done_reason))) failed=true;
        const counts=usage.update(obj);
        // Responses can stop at the token limit without a separate [DONE] event.
        if (status==='incomplete' || obj.type==='response.incomplete') {
            if (!usage.counts) failed=true;
            record();
        } else if (!stream) complete=status!=='queued' && status!=='in_progress';
        else if (obj.done===true || status==='completed' || obj.type==='response.completed') record();
        else if (obj.choices?.[0]?.finish_reason) complete=true;
        return !counts || include || obj.choices?.length!==0;
    }
    if (stream) {
        let pending='';
        source.setEncoding('utf8');
        for await (const chunk of source) {
            const lines=(pending+chunk).split('\n');
            pending=lines.pop();
            let send='';
            for (const line of lines) {
                const value=overflow ? line:frame(line);
                if (value!==null) send+=value+'\n';
                overflow=false;
            }
            if (publicID && pending.length>262144) throw new Invalid();
            if (overflow || pending.length>262144) {send+=pending;pending='';overflow=true;}
            if (send) yield send;
        }
        if (pending) {
            const value=overflow ? pending:frame(pending);
            if (value!==null) yield value;
        }
    } else if (native) {
        // Forward bytes unchanged. Inspect complete frames before forwarding
        // so clients can close at done:true without waiting for HTTP EOF.
        let pending='',size=0,document;
        const decoder=new TextDecoder();
        for await (const chunk of source) {
            if (!overflow) {
                const text=decoder.decode(chunk,{stream:true});
                pending+=text;
                if ((size+=chunk.length)>4194304) {pending='';overflow=true;}
                else if (document!==true && text.includes('\n')) {
                    document??=multilineJSON(pending);
                    if (document===false) {
                        const lines=pending.split('\n');
                        pending=lines.pop();
                        size=Buffer.byteLength(pending);
                        for (const line of lines) if (line.trim()) frame(line);
                    }
                }
            }
            yield chunk;
        }
        if (overflow) complete=!stream;
        else if (pending.trim()) frame(pending);
    } else {
        const parts=[];
        let size=0;
        for await (const chunk of source) {
            if ((size+=chunk.length)<=4194304) parts.push(chunk);
            else if (publicID) throw new Invalid();
            if (!publicID) yield chunk;
        }
        if (size>4194304) complete=true;
        else {
            let obj;
            try {obj=JSON.parse(Buffer.concat(parts).toString('utf8'));} catch {
                if (publicID) yield serialize(null);
                return;
            }
            consume(obj);
            if (publicID) yield serialize(obj);
        }
    }
    if (complete) record();
}

async function forward(gateway,body,res,signal,onUsage,localRoute,publicID) {
    const {port,model,key}=await gateway.upstream(signal);
    signal.throwIfAborted();
    if (body) {
        body.model=model;
        if (localRoute==='/api/show') body.name=model;
    }
    // Only actual generation reaches the indicator. Queries, preloads, queued
    // requests and engine warm-ups never pulse the running light.
    const active=body && localRoute!=='/api/show' &&
        (images.routes.includes(localRoute) || mayWake(localRoute || '/v1/chat/completions',body));
    if (active) gateway.activity(1);
    try {await proxy(port,body,res,signal,onUsage,localRoute,key,publicID);}
    finally {
        if (active) gateway.activity(-1);
        if (body && localRoute!=='/api/show') gateway.idle();
    }
}
async function proxy(port,body,res,signal,onUsage,localRoute,upstreamKey,publicID) {
    const route=localRoute || '/v1/chat/completions';
    const generating=body && route!=='/api/show';
    const include=body?.stream_options?.include_usage===true;
    if (body?.stream && route.endsWith('/completions')) body.stream_options={...body.stream_options,include_usage:true};
    const started=performance.now();
    const upstream=await new Promise((resolve,reject)=>{
        const headers={'Content-Type':'application/json'};
        if (upstreamKey) headers.Authorization='Bearer '+upstreamKey;
        const req=http.request({host:'127.0.0.1',family:4,port,agent:false,signal,
            method:body?'POST':'GET',path:route,headers},resolve);
        req.once('error',reject);
        req.setTimeout(generating ? generationIdleMs : 240000,()=>req.destroy(new Error('upstream timeout')));
        req.end(JSON.stringify(body));
    });
    if (images.routes.includes(route)) {
        if (upstream.statusCode!==200) {
            upstream.destroy();
            return fail(res,[400,413,429].includes(upstream.statusCode)?upstream.statusCode:502,'本机图片引擎未完成请求');
        }
        const parts=[];
        let size=0;
        for await (const part of upstream) {
            if ((size+=part.length)>images.maxBody) throw Error();
            parts.push(part);
        }
        signal.throwIfAborted();
        const result=images.result(JSON.parse(Buffer.concat(parts)),(performance.now()-started)/1000);
        onUsage(result.counts);
        return json(res,200,result.body);
    }
    if ((!localRoute || publicID) && upstream.statusCode!==200) {
        upstream.destroy();
        // Native error bodies may contain model paths. Never relay them.
        return fail(res,localRoute && upstream.statusCode>=400 ? upstream.statusCode:502,'本地模型未完成请求。');
    }
    const mime=upstream.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const native=localRoute && mime==='application/x-ndjson';
    const stream=native || mime==='text/event-stream' || ((!localRoute || publicID) && !mime && body.stream);
    res.writeHead(upstream.statusCode,{
        'Content-Type':native ? 'application/x-ndjson' : stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'Connection':'close','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'
    });
    if (stream) res.flushHeaders();
    if (!generating || upstream.statusCode!==200) return pipeline(upstream,res,{signal});
    const ollamaJSON=!stream && (route==='/api/chat' || route==='/api/generate') && body.stream!==false;
    await pipeline(upstream,source=>meter(source,stream,include,onUsage,native || ollamaJSON,publicID),res,{signal});
}

// Only a verified One listener can route across the catalog. Single-model
// sharing stays pinned to its selected engine.
const alias='Glimmer One';
const ollama=item=>item?.backend===OL || item?.backend===LIVE;
const localRoutes=['/v1/chat/completions','/v1/completions','/v1/responses','/api/chat','/api/generate','/api/show',...images.routes];
function mayWake(route,body) {
    const text=v=>typeof v==='string' && !!v.trim();
    const input=v=>text(v) || (Array.isArray(v) && v.length>0);
    if (body.stream!=null && typeof body.stream!=='boolean') return false;
    if (route==='/api/chat' || route==='/v1/chat/completions')
        return Array.isArray(body.messages) && body.messages.length>0 && body.messages.every(m=>
            object(m) && text(m.role) && (input(m.content) || m.role==='assistant' && m.tool_calls?.length>0));
    if (route==='/v1/responses') return input(body.input) || object(body.prompt) && text(body.prompt.id);
    return input(body.prompt);
}
function localChoices({selected,models}) {
    if (!selected) return [];
    const unique=new Map();
    // The route distinguishes a text model and an image model with the same name.
    const key=m=>(images.enabled(m) ? 'image:':'text:')+m.name;
    for (const m of models) {
        const id=key(m);
        unique.set(id,unique.has(id) ? null:m);
    }
    // An already selected entry disambiguates duplicate file/service IDs.
    unique.delete(key(selected));
    return [selected,...Array.from(unique.values()).filter(m=>m && m.name!==alias)];
}
function preferred(state,choices) {
    if (choices.length<2) return choices[0];
    if (choices[0]===state.selected) return state.selected;
    for (const recent of state.recent) {
        const match=choices.find(m=>m.id===recent);
        if (match) return match;
    }
    return choices[0];
}
const vision=m=>!images.enabled(m) && m.capabilities?.includes('视觉');
function visualInput(route,body) {
    const nonempty=v=>typeof v==='string' && !!v.trim();
    const references=v=>Array.isArray(v) && v.some(nonempty);
    if (route==='/api/generate') return references(body.images);
    if (route==='/api/chat') return Array.isArray(body.messages) && body.messages.some(m=>references(m?.images));
    const parts=route==='/v1/responses' ? body.input:route==='/v1/chat/completions' ? body.messages:null;
    const picture=p=>['input_image','image_url'].includes(p?.type) &&
        (nonempty(p.image_url?.url ?? p.image_url) || nonempty(p.file_id));
    return Array.isArray(parts) && parts.some(m=>picture(m) || Array.isArray(m?.content) && m.content.some(picture));
}
function modelInfo(id,choices,chat,remote=false) {
    const pictures=choices.filter(m=>images.enabled(m) && m.imageMode);
    const image_edit=pictures.length>0,image_generation=pictures.some(m=>m.imageMode!=='edit');
    const tools=chat?.capabilities?.includes('工具')===true;
    const input=['text'],output=chat ? ['text']:[];
    if (image_edit || !remote && choices.some(vision)) input.push('image');
    if (image_edit) output.push('image');
    const architecture={input_modalities:input,output_modalities:output};
    return {id,object:'model',created:0,owned_by:remote ? 'local':'glimmer',...architecture,
        architecture,supported_parameters:tools ? ['tools']:[],capabilities:{input,output,tools,image_generation,image_edit}};
}
function localCatalog(state,native=false) {
    const choices=localChoices(state).filter(m=>!native || ollama(m));
    if (!choices.length) return [];
    const groups=Map.groupBy(choices,m=>m.name);
    groups.delete(alias);
    const names=state.one ? [alias,...groups.keys()]:[...groups.keys(),alias];
    return names.map(id=>{
        if (native) return {name:id,model:id};
        const items=id===alias ? choices:groups.get(id);
        return modelInfo(id,items,preferred(state,items.filter(m=>!images.enabled(m))));
    });
}
function namedImage(models,id) {
    if (typeof id!=='string' || !id.trim() || id===alias) throw new Invalid();
    const matches=models.filter(m=>images.enabled(m) && m.name===id);
    if (matches.length) return matches.length===1 ? matches[0]:undefined;
    return images.aliasTarget(models,id);
}
function localTarget(state,route,body) {
    const {selected,one,instance,ready}=state;
    const native=route.startsWith('/api/'),image=images.routes.includes(route);
    const id=Object.hasOwn(body,'model') ? body.model:body.name;
    // OpenCode converts aspect ratios to multiples of 16. Align
    // One requests without expanding the supported range.
    if (image && body.model===alias && typeof body.size==='string') {
        if (body.size==='auto') delete body.size;
        else if (/^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(body.size)) {
            const dims=body.size.split('x').map(Number);
            if (dims.every(n=>n>=512 && n<=1536 && n%16===0))
                body.size=dims.map(n=>Math.round(n/64)*64).join('x');
        }
    }
    if (native && body.name!==undefined && body.name!==id) return;
    if (Object.hasOwn(body,'image_model')) {
        requireValid(image);
        // A hint names one public catalog entry. Never fall back to another
        // model or pass a routing field through to the engine.
        const target=namedImage(state.models,body.image_model);
        if (!target || !localChoices(state).includes(target)) return;
        if (id!==undefined && id!==alias) requireValid(namedImage(state.models,id)===target);
        return target;
    }
    if (id===alias || (image && id===undefined)) {
        if (id===alias && route!=='/api/show' && body.model!==alias) return;
        const choices=localChoices(state).filter(m=>{
            if (!image) return !images.enabled(m) && (!native || ollama(m));
            if (!images.enabled(m)) return false;
            if (route===images.routes[0]) return m.imageMode!=='edit';
            return (body.strength===undefined || m.imageMode==='strength') &&
                (!Array.isArray(body.images) || body.images.length<=m.imageLimit);
        });
        if (!image && visualInput(route,body)) return preferred(state,choices.filter(vision)) ?? preferred(state,choices);
        return preferred(state,choices);
    }
    if (id===undefined) {
        if (one) return;
        if (!ready) throw new Invalid();
        return selected;
    }
    if (body.model===undefined && route!=='/api/show' && (!ready || id!==selected?.name)) throw new Invalid();
    if (typeof id!=='string' || !id) return;
    if (id===selected?.name && image===images.enabled(selected)) return selected;
    const choices=localChoices(state).filter(m=>image===images.enabled(m));
    const direct=choices.find(m=>m.name===id);
    if (direct) return direct;
    if (state.models.some(m=>m.name===id && image===images.enabled(m))) return;
    if (image) {
        const target=images.aliasTarget(state.models,id);
        return choices.includes(target) ? target:undefined;
    }
    if (ready && id===instance && selected?.backend!=='mistral.rs') return selected;
    const matches=choices.filter(m=>ollama(m) && (id+':latest'===m.name || m.name+':latest'===id));
    if (matches.length===1) return matches[0];
}
async function openLocal({port,snapshot,activate,imageSize,onUsage,onActivity}) {
    const active=new Set(),generating=new Set();
    const server=http.createServer(async (req,res)=>{
        const abort=new AbortController();
        active.add(abort);
        res.once('close',()=>{
            abort.abort();
            if (generating.delete(abort) && !generating.size) onActivity(false);
        });
        try {
            if (req.socket.remoteAddress!=='127.0.0.1' || req.headers.origin!==undefined ||
                !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return fail(res,403,'仅限本机访问。');
            const route=['/chat/completions','/completions','/responses','/images/generations','/images/edits'].includes(req.url)?'/v1'+req.url:req.url;
            const image=images.routes.includes(route),native=route.startsWith('/api/');
            let body,item,one;
            if (req.method==='GET') {
                const state=snapshot();
                item=state.selected;
                if (route==='/health') return json(res,200,{status:'ok'});
                if (route==='/v1/models') return json(res,200,{object:'list',data:localCatalog(state)});
                if (route==='/api/tags') return json(res,200,{models:localCatalog(state,true)});
                if (route==='/api/ps' && (!state.ready || state.one))
                    return json(res,200,{models:state.ready && ollama(item)?[{name:alias,model:alias}]:[]});
                if (!ollama(item) || !['/api/ps','/api/version'].includes(route)) return fail(res,404,'接口不可用。');
            } else {
                if (req.method!=='POST' || !localRoutes.includes(route)) return fail(res,404,'接口不可用。');
                const type=req.headers['content-type'] || '';
                const upload=route===images.routes[1] && /^multipart\/form-data\s*;/i.test(type);
                if ((!upload && !/^application\/json(?:\s*;|$)/i.test(type)) || req.headers['content-encoding'])
                    return fail(res,415,'需要 JSON。');
                const multi=route===images.routes[1] && snapshot().models.some(m=>images.enabled(m) && m.imageLimit>1);
                const limit=multi ? images.maxEditBody:image ? images.maxBody:32*maxBody;
                if (Number(req.headers['content-length'])>limit) return fail(res,413,'请求过大。');
                const parts=[];
                let size=0;
                for await (const part of req.iterator({destroyOnReturn:false})) {
                    if ((size+=part.length)>limit) return fail(res,413,'请求过大。');
                    parts.push(part);
                }
                abort.signal.throwIfAborted();
                if (upload) {
                    try {body=await images.editForm(Buffer.concat(parts),type);}
                    catch {return fail(res,400,'图片参数无效');}
                    abort.signal.throwIfAborted();
                } else body=JSON.parse(Buffer.concat(parts));
                requireValid(object(body));
                const state=snapshot();
                item=localTarget(state,route,body);
                if (!item || native && !ollama(item) || image!==images.enabled(item))
                    return fail(res,404,'未找到匹配此接口的模型');
                one=body.model===undefined ? state.one:body.model===alias;
                if (image) {
                    if (size>images.maxBody && !(item.imageLimit>1)) return fail(res,413,'请求过大。');
                    const id=one ? alias:item.name;
                    body.model=id;
                    delete body.image_model;
                    try {body=images.localPayload(body,id,route,item,imageSize(item));}
                    catch {return fail(res,400,'图片参数无效');}
                } else if (route!=='/api/show' && (!state.ready || item!==state.selected || one!==state.one)) requireValid(mayWake(route,body));
                if (native) delete body.keep_alive;
            }
            // Model lists, health checks and model details never start an engine.
            const generation=!!body && route!=='/api/show';
            const gateway=await activate(item,abort.signal,generation,one);
            abort.signal.throwIfAborted();
            if (generation) {
                generating.add(abort);
                if (generating.size===1) onActivity(true);
            }
            const publicID=item.backend==='mistral.rs' ? (one ? alias:item.name):undefined;
            await forward(gateway,body,res,abort.signal,count=>onUsage(item,count),route,publicID);
        } catch(e) {
            if (res.headersSent) res.destroy();
            else if (e instanceof RequestError) fail(res,e.statusCode,e.message);
            else if (!res.destroyed) fail(res,e instanceof SyntaxError || e instanceof Invalid ? 400:502,'本机请求失败。');
        } finally {active.delete(abort);}
    });
    server.maxConnections=16;
    server.requestTimeout=15000;
    await new Promise((resolve,reject)=>{
        server.once('error',reject);
        server.once('listening',resolve);
        server.listen({port,host:'127.0.0.1',exclusive:true});
    });
    server.unref();
    // Keep the port through cold starts, sleep and engine switches.
    const close=()=>{server.close();close.disconnect();};
    close.port=server.address().port;
    close.disconnect=()=>{
        for (const abort of active) abort.abort();
        generating.clear();
        server.closeAllConnections();
    };
    close.busy=()=>generating.size>0;
    close.pending=()=>active.size>0;
    return close;
}

class RequestError extends Error {
    constructor(statusCode,message) {super(message);this.statusCode=statusCode;}
}
class NoticeError extends Error {}
const firstPort=11434,lastPort=11524;
const fixedPort=(port,reserved)=>Number.isInteger(port) && port>=firstPort && port<=lastPort && port!==reserved;
// Displaying a stopped endpoint must not bind it. Use the same candidate when it starts.
function sharePort(saved,reserved,one) {
    if (fixedPort(saved,reserved)) return saved;
    const first=one ? firstPort+1:firstPort;
    return reserved===first ? first+1:first;
}

class LANShare {
    #secret='';
    constructor({model,legacyID,onLost,secret,onUsage,onDevices,item,activate,imageSize,snapshot}) {
        this.snapshot=model===alias ? snapshot:undefined;
        this.item=item;
        this.activate=activate;
        this.imageSize=imageSize;
        this.onUsage=onUsage;
        this.onDevices=onDevices;
        this.model=model;
        this.legacyID=legacyID;
        this.onLost=onLost;
        this.waiting=[];
        this.jobs=new Set();
        // One request per socket. Only validated requests contribute a peer address.
        this.sockets=new Map();
        this.closed=false;
        this.#secret=secret;
    }
    key() {return this.#secret;}
    validNetwork() {
        try {
            const now=network(), was=this.nic;
            if (now && was && now.address===was.address && now.name===was.name &&
                now.netmask===was.netmask && now.mac===was.mac) return true;
        } catch {}
        this.lost();
        return false;
    }
    lost(){
        if (this.closed) return;
        this.close();
        this.onLost();
    }
    async open(preferredPort,reservedPort,one) {
        this.nic=network();
        if (!this.nic) throw new NoticeError('未找到 IPv4 地址，请连接可信的局域网。');
        const server=this.server=http.createServer({headersTimeout:8000,requestTimeout:20000,
            connectionsCheckingInterval:2000,maxHeaderSize:8192},(req,res)=>{
            this.receive(req,res).catch(()=>fail(res,400,'请求无效。'));
        });
        server.maxConnections=24;
        server.maxRequestsPerSocket=1;
        server.on('connection',socket=>{
            if (this.closed || !onSubnet(this.nic,socket.remoteAddress)) return socket.destroy();
            this.sockets.set(socket,null);
            socket.once('close',()=>{
                this.setPeer(socket,null);
                this.sockets.delete(socket);
            });
        });
        const fixed=fixedPort(preferredPort,reservedPort);
        const first=sharePort(preferredPort,reservedPort,one),count=lastPort-firstPort+1;
        for (let offset=0;offset<(fixed ? 1:count) && !this.closed;offset++) {
            const port=firstPort+(first-firstPort+offset)%count;
            // The other endpoint may already be configured on a client before first use.
            if (port===reservedPort) continue;
            try {
                await new Promise((resolve,reject)=>{
                    const failed=e=>{server.off('listening',started);reject(e);};
                    const started=()=>{server.off('error',failed);resolve();};
                    server.once('error',failed);
                    server.once('listening',started);
                    server.listen({host:this.nic.address,port,exclusive:true});
                });
            } catch(e) {
                if (fixed && e.code==='EADDRINUSE') throw new NoticeError('共享端口 '+preferredPort+' 被占用，请释放后重新开启共享。');
                if (e.code==='EADDRINUSE' || e.code==='EACCES') continue;
                throw new NoticeError('无法使用当前局域网地址。');
            }
            if (this.closed) {server.close();return;}
            server.on('error',()=>this.lost());
            this.watch=setInterval(()=>this.validNetwork(),2000);
            this.watch.unref();
            return 'http://'+this.nic.address+':'+port+'/v1';
        }
        if (!this.closed) throw new NoticeError('未找到可用的局域网端口。');
    }
    close() {
        this.closed=true;
        this.#secret='';
        clearInterval(this.watch);
        if (this.server?.listening) this.server.close();
        this.disconnectClients();
    }
    rotateKey(secret) {
        if (this.closed) return;
        this.#secret=secret;
        // Keep the listener and port. Revoke even partial uploads and idle sockets
        // authenticated before this replacement, along with in-flight generations.
        this.disconnectClients();
    }
    disconnectClients() {
        for (const job of this.jobs) job.abort();
        for (const socket of this.sockets.keys()) socket.destroy();
        this.jobs.clear();
        this.sockets.clear();
        this.waiting.length=0;
        this.onDevices?.();
    }
    setPeer(socket,address) {
        if (!this.sockets.has(socket) || this.sockets.get(socket)===address) return;
        // Calling our own LAN address from this machine is still a single local device.
        if (address) {
            if (address===this.nic.address) address='local';
            else try {
                if (Object.values(os.networkInterfaces()).some(rows=>rows?.some(row=>row.address===address))) address='local';
            } catch {} // A disappearing secondary interface cannot invalidate another peer's request.
        }
        this.sockets.set(socket,address);
        this.onDevices?.();
    }
    deviceCount(local) {
        const peers=new Set(this.sockets.values());
        peers.delete(null);
        if (local) peers.add('local');
        return peers.size;
    }
    async receive(req,res) {
        if (this.closed || !this.#secret || !this.validNetwork() || !onSubnet(this.nic,req.socket.remoteAddress))
            return res.destroy();
        const supplied=Buffer.from((req.headers.authorization || '').replace(/^Bearer /i,''));
        const expected=Buffer.from(this.#secret);
        if (!/^Bearer /i.test(req.headers.authorization || '') || req.headersDistinct.authorization?.length!==1 ||
            supplied.length!==expected.length || !timingSafeEqual(supplied,expected))
            return fail(res,401,'请提供有效的访问密钥。');
        const active=()=>{
            const socket=req.socket;
            if (socket.destroyed || res.destroyed) return;
            this.setPeer(socket,socket.remoteAddress);
            res.once('close',()=>this.setPeer(socket,null));
        };
        const one=!!this.snapshot;
        const image=images.routes.includes(req.url);
        const chat=req.url==='/v1/chat/completions';
        if (req.method==='GET' && req.url==='/v1/models') {
            active();
            const row=one ? localCatalog(this.snapshot()).find(m=>m.id===alias)
                :modelInfo(this.model,[this.item],images.enabled(this.item) ? null:this.item,true);
            return json(res,200,{object:'list',data:row ? [row]:[]});
        }
        const limit=image ? images.maxBody:maxBody;
        if (req.method!=='POST' || !(one ? image || chat:images.enabled(this.item) ? image:chat))
            return fail(res,404,'不支持该接口。');
        const type=req.headers['content-type'] || '';
        const upload=one && req.url===images.routes[1] && /^multipart\/form-data\s*;/i.test(type);
        if ((!upload && !/^application\/json(?:\s*;|$)/i.test(type)) || req.headers['content-encoding'])
            return fail(res,415,'请使用 JSON 请求。');
        if (Number(req.headers['content-length'])>limit) return fail(res,413,image?'请求超过 16 MiB':'请求超过 1 MiB。');
        if (this.jobs.size>=maxJobs) return fail(res,429,'排队已满，请稍后再试。');
        const job=new AbortController();
        this.jobs.add(job);
        res.once('close',()=>{
            job.abort();
            this.jobs.delete(job);
            this.waiting=this.waiting.filter(task=>task.job!==job);
        });
        const chunks=[];
        let size=0;
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
            if ((size+=chunk.length)>limit) return fail(res,413,image?'请求超过 16 MiB':'请求超过 1 MiB。');
            chunks.push(chunk);
        }
        if (job.signal.aborted || this.closed) return;
        let body,item=this.item;
        try {
            const bytes=Buffer.concat(chunks);
            const raw=upload ? await images.editForm(bytes,type):JSON.parse(bytes.toString('utf8'));
            if (job.signal.aborted || this.closed) return;
            if (one) {
                requireValid(raw?.model===alias);
                item=localTarget(this.snapshot(),req.url,raw);
                requireValid(item && image===images.enabled(item));
                delete raw.image_model;
            }
            body=image ? images.payload(raw,this.model,req.url,item.imageMode,this.imageSize?.(item))
                :payload(raw,this.model,this.legacyID,one && vision(item));
        } catch {return fail(res,400,image?'图片参数无效':'请检查模型和对话内容');}
        active();
        this.waiting.push({item,body,res,job,route:image ? req.url:undefined});
        void this.pump();
    }
    async pump() {
        if (this.busy || this.closed) return;
        this.busy=true;
        try {
            while (!this.closed && this.waiting.length && this.validNetwork()) {
                const {item,body,res,job,route}=this.waiting.shift();
                if (job.signal.aborted) continue;
                try {
                    const gateway=await this.activate(job.signal,item);
                    job.signal.throwIfAborted();
                    await forward(gateway,body,res,job.signal,count=>this.onUsage?.(count,item),route,
                        this.snapshot || item.backend==='mistral.rs' ? this.model:undefined);
                }
                catch (e) {
                    if (!job.signal.aborted) fail(res,e instanceof RequestError ? e.statusCode:502,'本机模型服务不可用。');
                }
            }
        } finally {this.busy=false;}
    }
}
module.exports={LANShare,openLocal,network,onSubnet,RequestError,NoticeError,generationIdleMs,alias,sharePort,multilineJSON};
