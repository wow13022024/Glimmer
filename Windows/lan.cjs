'use strict';

// The LAN listener and loopback engine have separate lifetimes. Never derive an
// upstream URL, route, transport header or model identifier from a remote request.
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const {timingSafeEqual,createHash} = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const {once}=require('node:events');

const images=require('./images.cjs');
const pdf=require('./pdf-input.cjs');
function pdfError(res,e) {
    if (!res.destroyed) json(res,e.status,{error:{message:e.message,type:e.status>=500?'server_error':'invalid_request_error',code:e.code}});
}
const {chatInputs,supports,discoveryPath,bootstrapPath,agentConnection,openCodeConfig,openCodeRows,
    reasoningRequest,alias,ollama,modelInfo,localCatalog,localTarget,matchesSource,mayWake,Invalid,requireValid}=require('./model-routing.cjs');
const {ReplyUsage,routingKey}=require('./usage.cjs');
const outputLimitMessage='输出上限不足 请提高上限后重试';
const outputLimitError=JSON.stringify({error:{message:outputLimitMessage,type:'invalid_request_error',code:'empty_output_limit'}});
const generationIdleMs = 20*60*1000;
const controlIdleMs = 4*60*1000;
const maxBody = 1024*1024;
// A final /api/generate row may carry up to 1M Int32 token IDs.
const generateLimit=12*maxBody,deltaLimit=256*1024,jsonLimit=4*maxBody;
function validContext(value) {
    return Array.isArray(value) && value.length>0 && value.length<=1048576 &&
        value.every(n=>Number.isInteger(n) && n>=0 && n<=0x7fffffff);
}
function contextFrame(obj,limit) {
    if (obj?.done!==true || !validContext(obj.context)) return false;
    return Buffer.byteLength(JSON.stringify({...obj,context:[]}))<=limit;
}
const {OneQueue,maxJobs,RequestError,videoIdleMs}=require('./scheduler.cjs');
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

// A client can request a different model after finish, before close arrives.
function onResponseEnd(res,release) {
    const done=()=>{
        res.off('finish',done);
        res.off('close',done);
        release();
    };
    res.once('finish',done);
    res.once('close',done);
}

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

function responseFormat(raw) {
    requireValid(object(raw));
    const {type,json_schema:spec}=raw;
    if (type==='text' || type==='json_object') {
        requireValid(spec==null);
        return {type};
    }
    requireValid(type==='json_schema' && object(spec) && typeof spec.name==='string' &&
        /^[a-zA-Z0-9_-]{1,64}$/.test(spec.name));
    const clean={name:spec.name,schema:validateSchema(spec.schema)};
    if (spec.description!=null) {
        requireValid(typeof spec.description==='string');
        clean.description=spec.description;
    }
    if (spec.strict!=null) {
        requireValid(typeof spec.strict==='boolean');
        clean.strict=spec.strict;
    }
    return {type,json_schema:clean};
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

function textMessage(m) {
    requireValid(['user','assistant','system','tool','developer'].includes(m?.role));
    requireValid(!['image_url','video_url','audio','file','images','attachments'].some(k=>k in m));
    let content=m.content;
    const msg={role:m.role};
    if (m.role==='assistant') {
        if (typeof m.reasoning_content==='string') msg.reasoning_content=m.reasoning_content;
        if (typeof m.refusal==='string' && m.refusal.trim()) {
            msg.refusal=m.refusal;
            content??='';
        }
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
        if (m.role==='user' && content.some(p=>p?.type!=='text')) {
            msg.content=content.map(p=>{
                if (p?.type==='text' && typeof p.text==='string') return {type:'text',text:p.text};
                if (p?.type==='input_audio') {
                    const audio=p.input_audio;
                    requireValid(audio?.format==='wav' && typeof audio.data==='string');
                    const bytes=Buffer.from(audio.data,'base64');
                    requireValid(bytes.length>44 && bytes.toString('base64')===audio.data &&
                        bytes.toString('latin1',0,4)==='RIFF' && bytes.toString('latin1',8,12)==='WAVE' &&
                        bytes.readUInt32LE(4)===bytes.length-8);
                    return {type:'input_audio',input_audio:{format:'wav',data:audio.data}};
                }
                if (p?.type==='video_url') {
                    const url=p.video_url?.url,prefix='data:video/mp4;base64,';
                    requireValid(typeof url==='string' && url.startsWith(prefix));
                    images.asVideo(url.slice(prefix.length));
                    return {type:'video_url',video_url:{url}};
                }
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

// Validate the wire content once, before selection. The two optional routing hints
// are consumed by One and never forwarded to the engine.
function sharedChat(raw,model,legacyID,one) {
    requireValid(object(raw) && (raw.model===model || (legacyID && raw.model===legacyID)) && Array.isArray(raw.messages) &&
        raw.messages.length>0 && raw.messages.length<=4096);
    requireValid(!['image_url','images','audio','files','attachments','web_search_options','input_audio','video_url','image_model','video_model'].some(k=>k in raw));
    if (raw.modalities!=null) requireValid(Array.isArray(raw.modalities) && raw.modalities.every(m=>m==='text'));
    const out={model,messages:raw.messages.map(textMessage)};
    if (Object.hasOwn(raw,'text_model')) {
        requireValid(one);
        out.text_model=raw.text_model;
    }
    const intent=reasoningRequest(raw);
    // Preserve the routing preference when a validated budget is parsed again after queuing.
    if (one && (intent.enabled || intent.budget>0)) out.think=intent.enabled;
    if (raw.response_format!=null) out.response_format=responseFormat(raw.response_format);
    for (const field of ['stream','parallel_tool_calls']) {
        if (raw[field]==null) continue;
        requireValid(typeof raw[field]==='boolean');
        out[field]=raw[field];
    }
    if (out.stream && typeof raw.stream_options?.include_usage==='boolean')
        out.stream_options={include_usage:raw.stream_options.include_usage};
    const effort=intent.effort ?? raw.reasoning_effort ?? raw.reasoning?.effort;
    if (typeof effort==='string') out.reasoning_effort=effort;
    Object.assign(out,intent.budgetFields);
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
    requireValid(mayWake('/v1/chat/completions',out));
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

// Each SSE event may contain several data fields. Join them only within that
// event; comments and event metadata are not part of its JSON document.
function sseFields(lines) {
    const fields=lines.filter(line=>line==='data' || line.startsWith('data:'));
    const event=lines.findLast(line=>line==='event' || line.startsWith('event:'))?.slice(6).trim();
    // An empty data field dispatches an event. A metadata-only block does not.
    return {event,data:fields.map(line=>line.slice(5)).join('\n').trim(),
        failed:fields.length>0 && ReplyUsage.failureEvent(event)};
}

const outputText=value=>typeof value==='string' && value.trim()!=='';
function toolOutput(call) {
    const detail=call?.function ?? call?.custom ?? call;
    return outputText(call?.id) || outputText(call?.call_id) || outputText(detail?.name) ||
        outputText(detail?.arguments) || outputText(detail?.input);
}
// Check for a payload without fetching URLs or decoding a second copy of inline media.
function mediaPayload(value) {
    if (typeof value!=='string') return false;
    const data=value.trim();
    if (!/^data:/i.test(data)) return data.length>0;
    const comma=data.indexOf(',');
    return comma>=0 && comma<data.length-1;
}
function mediaOutput(part) {
    const kind=typeof part.type==='string' && /^(?:output_)?(image|audio|video)(?:_url|_base64)?$/.exec(part.type)?.[1];
    const audio=kind==='audio' ? part:part.audio;
    if (mediaPayload(audio?.data) || outputText(audio?.transcript) || outputText(audio?.id)) return true;
    if (!kind) return false;
    const link=part[kind+'_url'];
    return mediaPayload(link?.url ?? link) || mediaPayload(part.url) || mediaPayload(part[kind+'_base64']) ||
        mediaPayload(part.data) || mediaPayload(part.b64_json) || mediaPayload(part.source?.data) || mediaPayload(part.source?.url);
}
// An array of empty blocks or a tool index alone is not a usable answer.
function outputPart(part,reasoning) {
    if (!object(part)) return outputText(part);
    if (!reasoning && ['reasoning','reasoning_text','thinking'].includes(part.type)) return false;
    return outputText(part.text) || outputText(part.refusal) || mediaOutput(part) || toolOutput(part.function_call) ||
        Array.isArray(part.tool_calls) && part.tool_calls.some(toolOutput) ||
        ['function_call','custom_tool_call','tool_call','tool_use'].includes(part.type) && toolOutput(part) ||
        reasoning && (outputText(part.reasoning_content) || outputText(part.reasoning) || outputText(part.thinking));
}
function messageOutput(msg,reasoning) {
    const content=msg?.content;
    return outputText(content) || outputPart(msg,reasoning) ||
        Array.isArray(content) && content.some(part=>outputPart(part,reasoning));
}
// Reasoning alone can be metered, but is not a visible answer at the output limit.
function chatOutput(choice,reasoning=false) {
    return outputText(choice?.text) || messageOutput(choice?.delta,reasoning) || messageOutput(choice?.message,reasoning);
}

// Validate before accounting. A JSON scalar or array is not a reply, even if
// a previous delta had text and a later event would otherwise confirm usage.
function replyObject(data) {
    let value;
    try {value=JSON.parse(data);} catch {return;}
    return object(value) ? value:null;
}

// Empty choices may be omitted or null. Preserve mixed events and unknown provider metadata.
const metricFields=new Set(['id','created','object','model','system_fingerprint','service_tier','usage','timings','stats',
    'eval_duration','prompt_eval_count','eval_count','prompt_eval_cached_count']);
function metricsOnly(obj,event) {
    if (event && event!=='message' && event!=='usage' && event!=='timings') return false;
    if (obj.choices!=null && (!Array.isArray(obj.choices) || obj.choices.length)) return false;
    if ('response' in obj && (!object(obj.response) || !Object.keys(obj.response).every(k=>metricFields.has(k)))) return false;
    return Object.keys(obj).every(k=>k==='choices' || k==='response' || metricFields.has(k));
}

// Buffer at most one bounded SSE event or NDJSON row, never the whole stream.
async function* meter(source,{stream,include,onUsage,onAccepted,native,publicID,response,checkLimit,route,shared}) {
    const responses=route==='/v1/responses',chat=route==='/v1/chat/completions';
    const usage=new ReplyUsage(),protectErrors=shared || !!publicID;
    const generate=route==='/api/generate',documentLimit=generate ? generateLimit:jsonLimit;
    let complete=false,failed=false,overflow=false,done=false,sawOutput=false,saving,reply;
    let normalStop=false,limited=false,visible=false;
    let firstEvent=!native,reference;
    const items=responses ? new Set():null;
    function rememberItem(item) {
        if (items.size>=256) return;
        const key=referenceKey(route,item?.id);
        if (key) items.add(key);
    }
    // Clients may disconnect at [DONE] before the upstream HTTP stream closes.
    function record() {
        // An empty HTTP 200, role-only delta or stop marker alone is not a generation.
        if (failed || !onUsage) return;
        const count=usage.result();
        if (!sawOutput && !count) return;
        // An engine can emit only EOS. A token count by itself is not a successful reply.
        if (!limited && ((chat ? visible:sawOutput) || (normalStop && count?.output>0))) onAccepted?.();
        saving=onUsage(count,reference,items);
        onUsage=null;
    }
    // Keep the requested One ID and hide managed mistral.rs paths without
    // rewriting generated text, tool arguments or other user data.
    const backendError=JSON.stringify({error:{message:'本机模型服务不可用'}});
    function serialize(obj) {
        for (const row of [obj,obj.response]) if (object(row) && Object.hasOwn(row,'model')) row.model=publicID;
        return JSON.stringify(obj);
    }
    function frame(raw,large=false) {
        // SSE ignores one initial UTF-8 BOM, including before an error event.
        if (firstEvent) {
            firstEvent=false;
            if (raw.charCodeAt(0)===0xfeff) raw=raw.slice(1);
        }
        const lines=native ? null:raw.split(/[\r\n]/);
        const {data,event,failed:errorEvent}=native ? {data:raw.trim()}:sseFields(lines);
        const meta=publicID && lines ? lines.filter(s=>s==='event' || /^(?:event|id|retry):[\w.\- ]*$/.test(s)).map(s=>s+'\n').join(''):'';
        if (errorEvent) {
            failed=done=true;
            return protectErrors ? 'event: '+event+'\ndata: '+backendError+'\n\n':raw;
        }
        if (!data) {
            // A JSON error body can be mislabeled as an event stream after headers were sent.
            if (!native && /^\s*(?:\{|\[)/.test(raw)) {
                failed=done=true;
                return 'data: '+backendError+'\n\n';
            }
            return native ? null:publicID ? meta+'\n':raw;
        }
        if (!native && data==='[DONE]') {
            done=true;
            // A bare marker is not a generation. Responses has its own terminal events.
            if (!responses && (sawOutput || usage.counts)) record();
            return publicID ? meta+'data: [DONE]\n\n':raw;
        }
        const obj=replyObject(data);
        if (large && !contextFrame(obj,stream ? deltaLimit:jsonLimit)) {
            failed=done=true;
            return backendError;
        }
        if (!obj) {
            // Keep valid non-object metadata from local SSE producers.
            if (!protectErrors && obj===null) return raw;
            failed=done=true;
            return native ? backendError:'data: '+backendError+'\n\n';
        }
        const error=ReplyUsage.failed(obj);
        if (!consume(obj,event,error)) return null;
        if (error && (shared || ReplyUsage.errorEnvelope(obj) || ReplyUsage.errorEnvelope(obj.response)))
            return native ? backendError:'data: '+backendError+'\n\n';
        if (emptyLimit(obj)) return meta+'data: '+outputLimitError+'\n\n';
        if (!publicID) return raw;
        const payload=error ? backendError:serialize(obj);
        return native ? payload:meta+'data: '+payload+'\n\n';
    }
    // A tool call or any earlier visible delta is a usable response even at length.
    function emptyLimit(obj) {
        if (!checkLimit || failed || !Array.isArray(obj?.choices) || !obj.choices.length) return false;
        const choice=obj.choices[0];
        if (obj.choices.length!==1 || choice?.index>0 || visible) {
            checkLimit=false;
            return false;
        }
        if (choice?.finish_reason!=='length') return false;
        limited=true;
        return true;
    }
    function consume(obj,event,error=false) {
        if (native && (typeof obj.done==='boolean' || error)) stream=true;
        const status=obj.response?.status ?? obj.status;
        if (obj.choices?.[0]?.finish_reason==='stop') normalStop=true;
        if (error || (obj.done===true && ['load','unload'].includes(obj.done_reason))) failed=true;
        const hasMetrics=usage.update(obj);
        const incomplete=status==='incomplete' || obj.type==='response.incomplete' || event==='response.incomplete';
        const completed=status==='completed' || obj.type==='response.completed' || event==='response.completed';
        if (responses && !incomplete && (completed || !stream || obj.type==='response.created' || event==='response.created'))
            reference=(obj.response ?? obj).id ?? reference;
        if (responses && !failed) {
            if (['response.output_item.added','response.output_item.done'].some(t=>t===obj.type || t===event))
                rememberItem(obj.item);
            const output=(obj.response ?? obj).output;
            if (Array.isArray(output)) for (const item of output) {
                rememberItem(item);
                if (items.size>=256) break;
            }
        }
        if (incomplete) {limited=true;reference=undefined;items?.clear();}
        if (route==='/api/generate' && obj.done===true) reference=obj.context;
        if (Array.isArray(obj.choices)) {
            if (obj.choices.some(choice=>choice?.finish_reason==='content_filter')) limited=true;
            if (!visible) visible=obj.choices.some(choice=>chatOutput(choice));
            if (!sawOutput) sawOutput=visible || obj.choices.some(choice=>chatOutput(choice,true));
        }
        if (!sawOutput && responses) {
            const response=obj.response ?? obj;
            sawOutput=completed || outputText(response.output_text) || outputText(response.output) ||
                Array.isArray(response.output) && response.output.some(item=>messageOutput(item,true));
        }
        if (!sawOutput && !chat && !responses)
            sawOutput=obj.done===true || outputText(obj.response) || messageOutput(obj.message,true);
        // Release the engine on a protocol terminator, not finish_reason (usage may follow).
        if (stream && (failed || native && obj.done===true || responses && (completed || incomplete))) done=true;
        const chatStream=stream && !native && !responses;
        if (chatStream) {
            if (outputText(obj.choices?.[0]?.finish_reason)) complete=true;
        } else if (incomplete) {
            complete=!!usage.counts;
            if (done && complete) record();
        } else if (!stream) complete=status!=='queued' && status!=='in_progress';
        else if ((native && obj.done===true) || (responses && completed)) record();
        return !chatStream || !hasMetrics || failed || include || !metricsOnly(obj,event);
    }
    if (stream) {
        // Responses terminal events can repeat the full output. Count wire bytes
        // once per fragment, including CRLF, even if a UTF-8 character was split.
        const longContext=native && generate;
        const eventLimit=longContext ? generateLimit:responses ? maxBody:deltaLimit;
        let event='',size=0,lineHasContent=false,pendingCR=false;
        const breaks=native ? /\n/g:/\r\n?|\n/g;
        source.setEncoding('utf8');
        for await (const chunk of source) {
            let send='';
            for (let start=0;start<chunk.length;) {
                // A CR at a read boundary may be half a CRLF. If the next byte
                // is not LF, finish the previous line before consuming it.
                const loneCR=pendingCR && chunk[start]!=='\n';
                breaks.lastIndex=start;
                const match=!loneCR && breaks.test(chunk);
                const part=loneCR ? '':chunk.slice(start,match ? breaks.lastIndex:chunk.length);
                start+=part.length;
                if (!native && !lineHasContent) lineHasContent=/[^\r\n]/.test(part);
                // Two consecutive CRs already form a complete SSE event.
                pendingCR=!native && start===chunk.length && part.endsWith('\r') && (part!=='\r' || !event.endsWith('\r'));
                const lineEnd=loneCR || (match && !pendingCR);
                const end=lineEnd && (native || !lineHasContent);
                if (lineEnd) lineHasContent=false;
                size+=Buffer.byteLength(part);
                if (overflow || size>eventLimit) {
                    if (protectErrors) {
                        yield send+(native ? backendError+'\n':'data: '+backendError+'\n\n');
                        return;
                    }
                    send+=event+part;
                    overflow=!end;
                } else {
                    event+=part;
                    if (!end) continue;
                    const value=frame(native ? event.slice(0,-1):event,longContext && size>deltaLimit);
                    if (value!==null) send+=native ? value+'\n':value;
                }
                event='';
                size=0;
                if (done) {
                    if (saving) await saving;
                    yield send;
                    return;
                }
            }
            if (saving) {await saving;saving=null;}
            if (send) yield send;
        }
        if (event) {
            const value=frame(event,longContext && size>deltaLimit);
            if (saving) {await saving;saving=null;}
            if (value!==null) yield value;
        }
        if (!native && !complete && !done && !failed) {
            // EOF without a terminator is a failed generation even if some deltas arrived.
            yield (event ? '\n\n':'')+'data: '+backendError+'\n\n';
        }
    } else if (native) {
        // Some Ollama streams have a JSON header. Relabel complete rows as
        // they arrive, but keep a pretty-printed single document until EOF.
        let pending='',size=0,document;
        const decoder=new TextDecoder();
        for await (const chunk of source) {
            let send='';
            if (!overflow) {
                const text=decoder.decode(chunk,{stream:true});
                pending+=text;
                if ((size+=chunk.length)>documentLimit) {
                    if (protectErrors) throw new Invalid();
                    pending='';overflow=true;
                }
                else if (document!==true && text.includes('\n')) {
                    document??=multilineJSON(pending);
                    if (document===false) {
                        const lines=pending.split('\n');
                        pending=lines.pop();
                        size=Buffer.byteLength(pending);
                        for (const line of lines) {
                            const value=frame(line,generate && Buffer.byteLength(line)>jsonLimit);
                            if (publicID && value!==null) send+=value+'\n';
                            if (done) break;
                        }
                    }
                }
            }
            if (saving) {await saving;saving=null;}
            if (publicID) {
                if (send) yield send;
            } else {
                if (reply) {yield reply;reply=null;}
                // Some native services use a single JSON document without a newline.
                if (!overflow && document===undefined && size===chunk.length) reply=chunk;
                else yield chunk;
            }
            if (done) return;
        }
        if (overflow) complete=!stream;
        else if (pending.trim()) {
            const last=frame(pending,generate && size>jsonLimit);
            if (publicID) reply=last;
        }
    } else {
        // Validate the complete bounded document before committing headers or preferences.
        const parts=[];
        let size=0;
        for await (const chunk of source) {
            if ((size+=chunk.length)>documentLimit) throw new Error('upstream reply too large');
            parts.push(chunk);
        }
        reply=takeBytes(parts,size);
        const obj=replyObject(new TextDecoder().decode(reply));
        if (!obj || ReplyUsage.failed(obj) || (size>jsonLimit && !contextFrame(obj,jsonLimit))) {
            response.statusCode=502;
            yield backendError;
            return;
        }
        consume(obj);
        if (emptyLimit(obj)) {
            response.statusCode=422;
            reply=outputLimitError;
        } else if (publicID) reply=serialize(obj);
    }
    if (complete) record();
    if (saving) await saving;
    if (reply) yield reply;
}

async function forward({gateway,port,model,key},body,res,signal,onUsage,localRoute,publicID,active=true) {
    signal.throwIfAborted();
    if (body) {
        body.model=model;
        if (localRoute==='/api/show') body.name=model;
    }
    // Only actual generation reaches the indicator. Queries, preloads, queued
    // requests and engine warm-ups never pulse the running light.
    if (active) gateway.activity(1);
    try {await proxy(port,body,res,signal,onUsage,localRoute,key,publicID,gateway,active);}
    finally {
        if (active) {
            gateway.activity(-1);
            gateway.idle();
        }
    }
}
// Some local OpenAI-compatible endpoints omit or mislabel the stream type.
// Inspect only the first non-whitespace byte, then return all bytes to the parser.
async function looksLikeSSE(upstream) {
    const parts=[];
    const decoder=new TextDecoder();
    let bytes=0,prefix='';
    for await (const chunk of upstream.iterator({destroyOnReturn:false})) {
        parts.push(chunk);
        prefix+=decoder.decode(chunk.subarray(0,512-bytes),{stream:true});
        bytes+=chunk.length;
        const field=prefix.trimStart();
        const match=/^(?::|(?:data|event|id|retry)[:\r\n])/.test(field);
        if (match || bytes>=512 || !['data','event','id','retry'].some(name=>name.startsWith(field))) {
            // Put bytes back before the iterator can observe EOF.
            upstream.unshift(parts.length===1 ? parts[0]:Buffer.concat(parts));
            return match;
        }
    }
    return false;
}

// Drop references to upload/response fragments before parsing or waiting on a worker.
function takeBytes(parts,size) {
    const data=parts.length===1 ? parts[0]:Buffer.concat(parts,size);
    parts.length=0;
    return data;
}

async function proxy(port,body,res,signal,onUsage,localRoute,upstreamKey,publicID,gateway,active) {
    const route=localRoute || '/v1/chat/completions';
    const generating=body && route!=='/api/show';
    const include=body?.stream_options?.include_usage===true;
    if (body?.stream && route.endsWith('/completions')) body.stream_options={...body.stream_options,include_usage:true};
    const started=performance.now();
    const accepted=generating && !images.routes.includes(route) ? gateway.applyReasoning?.(body,route,active):undefined;
    const upstream=await new Promise((resolve,reject)=>{
        const headers={'Content-Type':'application/json'};
        if (upstreamKey) headers.Authorization='Bearer '+upstreamKey;
        const req=http.request({host:'127.0.0.1',family:4,port,agent:false,signal,
            method:body?'POST':'GET',path:route,headers},resolve);
        req.once('error',reject);
        req.setTimeout(route===images.videoRoute ? videoIdleMs:generating ? generationIdleMs : controlIdleMs,()=>req.destroy(new Error('upstream timeout')));
        req.end(JSON.stringify(body));
    });
    if (images.routes.includes(route)) {
        if (upstream.statusCode!==200) {
            upstream.destroy();
            return fail(res,[400,413,429].includes(upstream.statusCode)?upstream.statusCode:502,
                route===images.videoRoute?'本机视频引擎未完成请求':'本机图片引擎未完成请求');
        }
        const parts=[];
        let size=0;
        for await (const part of upstream) {
            if ((size+=part.length)>images.responseLimit(route)) throw Error();
            parts.push(part);
        }
        signal.throwIfAborted();
        const result=images.result(JSON.parse(takeBytes(parts,size)),(performance.now()-started)/1000,route);
        await onUsage(result.counts);
        // Keep the slot through the final write so a mode switch cannot cut
        // off a download. A peer that stops reading must eventually let it go.
        res.setTimeout(controlIdleMs,()=>res.destroy());
        // result() guarantees a single validated base64 value. Write it directly
        // so serializing a video doesn't allocate a second 43 MiB string.
        if (res.destroyed || res.writableEnded) return;
        const {created,data,usage}=result.body;
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close'});
        res.write('{"created":'+created+',"data":[{"b64_json":"');
        res.write(data[0].b64_json,'ascii');
        return res.end('"}],"usage":'+JSON.stringify(usage)+'}');
    }
    if ((!localRoute || publicID) && upstream.statusCode!==200) {
        upstream.destroy();
        // Native error bodies may contain model paths. Never relay them.
        return fail(res,localRoute && upstream.statusCode>=400 ? upstream.statusCode:502,'本地模型未完成请求。');
    }
    const mime=upstream.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const native=localRoute && mime==='application/x-ndjson';
    const stream=native || mime==='text/event-stream' || (upstream.statusCode===200 && body?.stream===true &&
        route.startsWith('/v1/') && await looksLikeSSE(upstream));
    // Keep the HTTP status mutable until a bounded JSON reply has been checked.
    res.statusCode=upstream.statusCode;
    res.setHeader('Content-Type',native ? 'application/x-ndjson' : stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8');
    res.setHeader('Connection','close');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    // A paused consumer can outlive the upstream socket. Do not time out a
    // healthy model that is still thinking with no output waiting to be sent.
    res.setTimeout(controlIdleMs,()=>{
        if (res.writableNeedDrain || res.writableLength || res.writableEnded) res.destroy();
    });
    if (stream) res.flushHeaders();
    if (!generating || upstream.statusCode!==200) return pipeline(upstream,res,{signal});
    const ollamaJSON=!stream && (route==='/api/chat' || route==='/api/generate') && body.stream!==false;
    const measured=source=>meter(source,{stream,include,onUsage,route,publicID,shared:!localRoute,
        onAccepted:accepted && (()=>{if (!signal.aborted) accepted();}),response:res,
        native:native || ollamaJSON,checkLimit:route==='/v1/chat/completions' && !(body.n>1)});
    if (stream || ollamaJSON) return pipeline(upstream,measured,res,{signal});
    // pipeline destroys the client before the caller can report a truncated JSON reply as 502.
    for await (const bytes of measured(upstream)) {
        signal.throwIfAborted();
        if (!res.write(bytes)) await once(res,'drain',{signal});
    }
    res.end();
}

const localRoutes=['/v1/chat/completions','/v1/completions','/v1/responses','/api/chat','/api/generate','/api/show',...images.routes];
// Only return IDs from the caller's public catalog. Never forward probes to the engine.
function sendModels(res,route,list,localPort) {
    if (route==='/v1/models') {
        const data=list();
        return json(res,200,{object:'list',data,...(localPort && {glimmer:agentConnection(data,localPort)})});
    }
    let id;
    try {id=decodeURIComponent(route.slice('/v1/models/'.length));} catch {return fail(res,404,'未找到模型');}
    const found=list(id).find(row=>row.id===id);
    return found ? json(res,200,found):fail(res,404,'未找到模型');
}
// A refresh can remove capabilities without changing the source. Reapply the
// original options and validation before activation, never replay a generation.
function queuedRoute(initial,target,route,raw,prepare,snapshot,owner) {
    if (raw.model!==alias) return;
    const automatic=!owner && !['text_model','image_model','video_model'].some(k=>Object.hasOwn(raw,k));
    const input={...raw};
    const capacity=(state,item)=>images.enabled(item) ? undefined:state.contextLimit?.(item) ?? item.maxContext;
    let failedID,models=initial.models,limit=capacity(initial,target);
    return (original,{retry=false,loaded=false,queue,signal})=>{
        if (retry && (!automatic || failedID!==undefined)) return;
        let state=snapshot();
        // Actual context can shrink on wake without the catalog changing.
        const current=loaded ? state.selected:original;
        if (loaded && (!state.ready || current?.id!==original.id)) return;
        let effective=capacity(state,current);
        if (loaded) {
            if (effective>0) queue.rememberContext(current,effective);
            if (failedID!==undefined || (!automatic && !owner)) return;
        } else if (!retry && !(state.ready && state.selected?.id===original.id)) {
            const observed=queue.queuedContext(signal);
            if (observed>0 && (!effective || observed<effective)) {
                const resolve=state.contextLimit;
                state={...state,contextLimit:m=>m.id===original.id ? observed:resolve?.(m)};
                effective=observed;
            }
        }
        if (!retry && (loaded || models===state.models) && !(effective>0 && (!limit || effective<limit))) return;
        models=state.models;
        let queued;
        if (retry) failedID=original.id;
        else if (loaded) queued=current;
        else {
            queued=models.find(m=>m.id===original.id);
            if (!queued || !matchesSource(queued,original) || queued.usageID!==original.usageID)
                throw new RequestError(503,'当前模型不可用');
        }
        const item=localTarget(state,route,input,failedID,owner,queued);
        if (!item || (!automatic && item!==queued)) {
            if (owner) throw new RequestError(409,'原模型无法继续 请重新发送完整对话');
            throw new RequestError(404,'未找到匹配此接口的模型');
        }
        if (loaded && item.id===original.id) return;
        if (loaded) failedID=original.id;
        limit=capacity(state,item);
        return {item,body:prepare(item,{...input})};
    };
}
// Never retry forward(): once a generation has been sent it may have side effects.
async function launchRoute({item,body,recheck,leave,queue,signal,activate,remote,busy}) {
    for (;;) {
        try {
            signal.throwIfAborted();
            if (remote && (remote.closed || !remote.validNetwork())) throw new Error();
            const fresh=recheck?.(item,{queue,signal});
            if (fresh && fresh.item.id!==item.id && !queue.retarget(signal,fresh.item)) {
                // Other clients were admitted for the same old target. Rejoin under the new ID.
                leave();
                ({item,body}=fresh);
                leave=await queue.enter(item,signal,remote,true);
                continue;
            }
            if (fresh) ({item,body}=fresh);
            const gateway=await activate(item);
            signal.throwIfAborted();
            busy?.(true);
            const upstream=await gateway.upstream(signal);
            signal.throwIfAborted();
            const replacement=recheck?.(item,{loaded:true,queue});
            if (replacement) {
                busy?.(false);
                leave();
                ({item,body}=replacement);
                leave=await queue.enter(item,signal,remote,true);
                continue;
            }
            return {item,body,leave,target:{gateway,...upstream}};
        } catch (error) {
            busy?.(false);
            leave?.();
            if (!(error instanceof StartupError) || !recheck) throw error;
            signal.throwIfAborted();
            let next;
            try {next=recheck(item,{retry:true});} catch {throw error;}
            if (!next) throw error;
            ({item,body}=next);
            // Other streams may still own the first engine. Rejoin under the new ID.
            leave=await queue.enter(item,signal,remote,true);
        }
    }
}
// Keep only fingerprints on this listener. Two engines can issue the same
// response ID (or token list), in which case guessing an owner is unsafe.
function referenceKey(route,value) {
    if (route==='/v1/responses' && outputText(value) && Buffer.byteLength(value)<=1024)
        return 'r'+createHash('sha256').update(value).digest('base64');
    if (route==='/api/generate' && validContext(value))
        return 't'+createHash('sha256').update(new Uint32Array(value)).digest('base64');
}
async function openLocal({port,snapshot,activate,imageSize,onUsage,onActivity,oneJobs=new OneQueue()}) {
    const active=new Set(),generating=new Set(),users=new Set();
    // Item IDs and response IDs occupy separate namespaces and eviction windows.
    const references=new Map(),itemOwners=new Map();
    const sameOwner=(a,b)=>a.id===b.id && a.port===b.port && a.version===b.version;
    function remember(table,key,owner) {
        const old=table.get(key);
        const conflict=old===null || old && !sameOwner(old,owner);
        table.delete(key);
        table.set(key,conflict ? null:owner);
        if (table.size>256) table.delete(table.keys().next().value);
    }
    let mediaJobs=0;
    const server=http.createServer(async (req,res)=>{
        const abort=new AbortController();
        active.add(abort);
        let leave,reserved=false;
        onResponseEnd(res,()=>{
            if (reserved) mediaJobs--;
            if (res.writableFinished) leave?.();
            else abort.abort();
            generating.delete(abort);
            if (users.delete(abort) && !users.size) onActivity?.(false);
        });
        try {
            if (req.socket.remoteAddress!=='127.0.0.1' || req.headers.origin!==undefined ||
                !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return fail(res,403,'仅限本机访问。');
            const route=['/models','/chat/completions','/completions','/responses','/images/generations','/images/edits','/videos/generations'].includes(req.url) ||
                req.url.startsWith('/models/') ? '/v1'+req.url:req.url;
            const image=images.routes.includes(route),native=route.startsWith('/api/');
            let body,item,one,recheck,validInput=false;
            if (req.method==='GET') {
                const state=snapshot();
                item=state.selected;
                if (route==='/health') return json(res,200,{status:'ok'});
                if (route===bootstrapPath) return json(res,200,openCodeConfig(req.socket.localPort,state));
                if (route===discoveryPath)
                    return json(res,200,{object:'list',data:openCodeRows(localCatalog(state,false,undefined,{agent:true}))});
                if (route==='/v1/models' || route.startsWith('/v1/models/'))
                    return sendModels(res,route,id=>localCatalog(state,false,id,{agent:true}),req.socket.localPort);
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
                // Count large media uploads before buffering, including incomplete requests.
                if (image) {
                    if (mediaJobs>=maxJobs) return fail(res,429,'等待请求过多 请稍后重试');
                    mediaJobs++;
                    reserved=true;
                }
                const parts=[];
                let size=0;
                for await (const part of req.iterator({destroyOnReturn:false})) {
                    if ((size+=part.length)>limit) return fail(res,413,'请求过大。');
                    parts.push(part);
                }
                abort.signal.throwIfAborted();
                if (upload) {
                    try {body=await images.editForm(takeBytes(parts,size),type);}
                    catch {return fail(res,400,'图片参数无效');}
                    abort.signal.throwIfAborted();
                } else body=JSON.parse(takeBytes(parts,size));
                requireValid(object(body));
                if (pdf.contains(body,route)) {
                    body=await pdf.expand(body,route,abort.signal);
                    abort.signal.throwIfAborted();
                }
                const state=snapshot();
                const ref=route==='/v1/responses' ? body.previous_response_id:route==='/api/generate' ? body.context:null;
                let owner;
                if (body.model===alias) {
                    let original;
                    const bind=(table,value)=>{
                        const key=referenceKey(route,value);
                        requireValid(key);
                        const saved=table.get(key);
                        if (!saved || original && !sameOwner(original,saved))
                            throw new RequestError(409,'无法确认原模型 请指定模型或重新发送完整对话');
                        original=saved;
                    };
                    if (ref!=null && !(Array.isArray(ref) && !ref.length && route==='/api/generate')) bind(references,ref);
                    if (route==='/v1/responses' && Array.isArray(body.input)) {
                        for (const part of body.input) if (part?.type==='item_reference') bind(itemOwners,part.id);
                    }
                    if (original) owner=m=>m.id===original.id && m.servicePort===original.port && routingKey(m)===original.version;
                }
                item=localTarget(state,route,body,undefined,owner);
                if (owner && !item) return fail(res,409,'原模型无法继续 请重新发送完整对话');
                if (!item || native && !ollama(item) || image!==images.enabled(item))
                    return fail(res,404,'未找到匹配此接口的模型');
                one=body.model===undefined ? state.one:body.model===alias;
                const prepare=(target,input)=>{
                    delete input.text_model;
                    if (image) {
                        if (size>images.maxBody && !(target.imageLimit>1)) throw new RequestError(413,'请求过大。');
                        input.model=one ? alias:target.name;
                        delete input[route===images.videoRoute?'video_model':'image_model'];
                        try {return images.localPayload(input,input.model,route,target,imageSize?.(target));}
                        catch {throw new RequestError(400,route===images.videoRoute?'视频参数无效':'图片参数无效');}
                    }
                    if (native) delete input.keep_alive;
                    return input;
                };
                validInput=image || mayWake(route,body);
                if (route!=='/api/show' && (!state.ready || item!==state.selected || one!==state.one)) requireValid(validInput);
                if (validInput) recheck=queuedRoute(state,item,route,body,prepare,snapshot,owner);
                body=prepare(item,body);
            }
            // Model lists, health checks and model details never start an engine.
            const generation=!!body && route!=='/api/show';
            if (generation) {
                // A validated caller is using this device while queued, without owning the engine.
                if (validInput) {
                    users.add(abort);
                    if (users.size===1) onActivity?.(true);
                }
                leave=await oneJobs.enter(item,abort.signal,undefined,one,validInput);
                // A queued preload must not switch back to a previous engine.
                if (!validInput) {
                    const current=snapshot();
                    requireValid(current.ready && current.one===one && current.selected===item);
                }
            }
            let target;
            ({item,body,leave,target}=await launchRoute({item,body,leave,recheck,queue:oneJobs,signal:abort.signal,
                activate:m=>activate(m,abort.signal,validInput,one),
                busy:generation ? value=>value?generating.add(abort):generating.delete(abort):undefined}));
            recheck=undefined;
            const publicID=one && generation ? alias:item.backend==='mistral.rs' ? item.name:undefined;
            await forward(target,body,res,abort.signal,(count,reference,items)=>{
                const key=referenceKey(route,reference);
                if (key || items?.size) {
                    const owner={id:item.id,port:item.servicePort,version:routingKey(item)};
                    if (key) remember(references,key,owner);
                    if (items) for (const id of items) remember(itemOwners,id,owner);
                }
                return onUsage(item,count);
            },route,publicID,validInput);
        } catch(e) {
            if (res.headersSent) res.destroy();
            else if (e instanceof pdf.Failure) pdfError(res,e);
            else if (e instanceof RequestError) fail(res,e.statusCode,e.message);
            else if (!res.destroyed) fail(res,e instanceof SyntaxError || e instanceof Invalid ? 400:502,'本机请求失败。');
        } finally {active.delete(abort);}
    });
    server.maxConnections=16;
    // Responses close the connection. Do not launch additional generations
    // for pipelined requests whose replies could never reach that client.
    server.maxRequestsPerSocket=1;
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
        if (users.size) {users.clear();onActivity?.(false);}
        server.closeAllConnections();
    };
    close.busy=()=>generating.size>0;
    close.inUse=()=>users.size>0;
    close.pending=()=>active.size>0;
    return close;
}

class NoticeError extends Error {}
class EngineUnavailable extends NoticeError {}
class StartupError extends RequestError {}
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
    constructor({model,legacyID,onLost,secret,onUsage,onDevices,item,activate,imageSize,snapshot,oneJobs}) {
        this.snapshot=model===alias ? snapshot:undefined;
        // Submit validated jobs directly. A second LAN queue would restart the
        // wait limit, and let remote and local callers reorder each other twice.
        this.queue=oneJobs ?? new OneQueue();
        this.item=item;
        this.activate=activate;
        this.imageSize=imageSize;
        this.onUsage=onUsage;
        this.onDevices=onDevices;
        this.model=model;
        this.legacyID=legacyID;
        this.onLost=onLost;
        this.jobs=new Set();
        // One request per socket. Only validated requests contribute a peer address.
        this.sockets=new Map();
        this.closed=false;
        this.#secret=secret;
    }
    get waiting() {return this.queue.waiting.filter(job=>job.remote===this);}
    get busy() {return Array.from(this.queue.running).some(job=>job.remote===this);}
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
            onResponseEnd(res,()=>this.setPeer(socket,null));
        };
        const one=!!this.snapshot;
        const image=images.routes.includes(req.url);
        const chat=req.url==='/v1/chat/completions';
        if (req.method==='GET' && req.url===discoveryPath) {
            active();
            const rows=one ? localCatalog(this.snapshot(),false,alias,{agent:true})
                :[modelInfo(this.model,[this.item],!images.enabled(this.item),true,true)];
            return json(res,200,{object:'list',data:openCodeRows(rows)});
        }
        if (req.method==='GET' && (req.url==='/v1/models' || req.url.startsWith('/v1/models/'))) {
            active();
            return sendModels(res,req.url,id=>{
                if (id!==undefined && id!==this.model) return [];
                return one ? localCatalog(this.snapshot(),false,alias)
                    :[modelInfo(this.model,[this.item],!images.enabled(this.item),true)];
            });
        }
        const limit=image ? images.maxBody:maxBody;
        const video=req.url===images.videoRoute;
        if (req.method!=='POST' || !(one ? image || chat:images.enabled(this.item) ? image && video===images.video(this.item):chat))
            return fail(res,404,'不支持该接口。');
        const type=req.headers['content-type'] || '';
        const upload=one && req.url===images.routes[1] && /^multipart\/form-data\s*;/i.test(type);
        if ((!upload && !/^application\/json(?:\s*;|$)/i.test(type)) || req.headers['content-encoding'])
            return fail(res,415,'请使用 JSON 请求。');
        if (Number(req.headers['content-length'])>limit) return fail(res,413,image?'请求超过 16 MiB':'请求超过 1 MiB。');
        if (this.jobs.size>=maxJobs) return fail(res,429,'排队已满，请稍后再试。');
        const job=new AbortController();
        let leave;
        this.jobs.add(job);
        onResponseEnd(res,()=>{
            this.jobs.delete(job);
            if (res.writableFinished) leave?.();
            else job.abort();
        });
        const chunks=[];
        let size=0;
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
            if ((size+=chunk.length)>limit) return fail(res,413,image?'请求超过 16 MiB':'请求超过 1 MiB。');
            chunks.push(chunk);
        }
        if (job.signal.aborted || this.closed) return;
        let body,recheck,item=this.item;
        try {
            const bytes=takeBytes(chunks,size);
            let raw=upload ? await images.editForm(bytes,type):JSON.parse(bytes.toString('utf8'));
            if (job.signal.aborted || this.closed) return;
            if (one) requireValid(raw?.model===alias);
            if (pdf.contains(raw,req.url)) {
                raw=await pdf.expand(raw,req.url,job.signal);
                if (job.signal.aborted || this.closed) return;
            }
            const request=image ? raw:sharedChat(raw,this.model,this.legacyID,one);
            const prepare=(target,input)=>{
                if (one) delete input[video?'video_model':image?'image_model':'text_model'];
                if (image) return images.payload(input,this.model,req.url,target.imageMode,this.imageSize?.(target),target.videoSizes);
                // Never send media to a replacement engine without the matching capability.
                requireValid(chatInputs(req.url,input).every(label=>supports(target,label)));
                delete input.think;
                return input;
            };
            if (one) {
                const state=this.snapshot();
                item=localTarget(state,req.url,request);
                if (!item) return fail(res,404,'未找到匹配此接口的模型');
                requireValid(image===images.enabled(item));
                recheck=queuedRoute(state,item,req.url,request,prepare,this.snapshot);
            }
            body=prepare(item,request);
        } catch (e) {
            if (e instanceof pdf.Failure) return pdfError(res,e);
            if (e instanceof RequestError) return fail(res,e.statusCode,e.message);
            return fail(res,400,video?'视频参数无效':image?'图片参数无效':'请检查模型和对话内容');
        }
        active();
        try {
            leave=await this.queue.enter(item,job.signal,this,one);
            let target;
            ({item,body,leave,target}=await launchRoute({item,body,leave,recheck,queue:this.queue,remote:this,
                signal:job.signal,activate:m=>this.activate(job.signal,m)}));
            recheck=undefined;
            await forward(target,body,res,job.signal,count=>this.onUsage?.(count,item),image ? req.url:undefined,
                this.model===alias || item.backend==='mistral.rs' ? this.model:undefined);
        } catch (e) {
            // Admission errors come from our scheduler. Never expose upstream details.
            if (!job.signal.aborted) fail(res,e instanceof RequestError ? e.statusCode:502,
                e instanceof RequestError && (!leave || e.statusCode===422) ? e.message:'本机模型服务不可用。');
        }
    }
}
module.exports={LANShare,openLocal,network,onSubnet,RequestError,NoticeError,EngineUnavailable,StartupError,generationIdleMs,videoIdleMs,alias,sharePort,multilineJSON,sseFields,outputLimitMessage};
