'use strict';

// The LAN listener and loopback engine have separate lifetimes. Never derive an
// upstream URL, route, transport header or model identifier from a remote request.
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const {timingSafeEqual} = require('node:crypto');
const {pipeline} = require('node:stream/promises');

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

function textMessage(m) {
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

function payload(raw,model,legacyID) {
    requireValid(object(raw) && (raw.model===model || (legacyID && raw.model===legacyID)) && Array.isArray(raw.messages) &&
        raw.messages.length>0 && raw.messages.length<=4096);
    requireValid(!['image_url','images','audio','files','attachments','web_search_options','input_audio','video_url'].some(k=>k in raw));
    if (raw.modalities!=null) requireValid(Array.isArray(raw.modalities) && raw.modalities.every(m=>m==='text'));
    const out={model,messages:raw.messages.map(textMessage)};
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

// Forward ordinary data immediately. Only the final usage-only SSE event is
// private when the client did not request it. Bound buffered JSON and SSE lines.
async function* meter(source,stream,include,onUsage,native=false) {
    const usage=new ReplyUsage();
    let complete=false,failed=false,overflow=false;
    // Clients may disconnect at [DONE] before the upstream HTTP stream closes.
    function record() {
        if (!failed) onUsage?.(usage.result());
        onUsage=null;
    }
    function keep(line) {
        if (!native && !line.startsWith('data:')) return true;
        const data=(native ? line:line.slice(5)).trim();
        if (!native && data==='[DONE]') {record();return true;}
        let obj;
        try {obj=JSON.parse(data);} catch {return true;}
        return consume(obj);
    }
    function consume(obj) {
        if (!object(obj)) return true;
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
                if (overflow || keep(line)) send+=line+'\n';
                overflow=false;
            }
            if (overflow || pending.length>262144) {send+=pending;pending='';overflow=true;}
            if (send) yield send;
        }
        if (pending && (overflow || keep(pending))) yield pending;
    } else {
        const parts=[];
        let size=0;
        for await (const chunk of source) {
            if ((size+=chunk.length)<=4194304) parts.push(chunk);
            yield chunk;
        }
        if (size>4194304) complete=true;
        else {
            let obj;
            try {obj=JSON.parse(Buffer.concat(parts).toString('utf8'));} catch {return;}
            consume(obj);
        }
    }
    if (complete) record();
}

async function forward(gateway,body,res,signal,onUsage,localRoute) {
    const {port,model,key}=await gateway.upstream();
    signal.throwIfAborted();
    if (body) {
        body.model=model;
        if (localRoute==='/api/show') body.name=model;
    }
    try {await proxy(port,body,res,signal,onUsage,localRoute,key);}
    finally {if (body && localRoute!=='/api/show') gateway.idle();}
}
async function proxy(port,body,res,signal,onUsage,localRoute,upstreamKey) {
    const route=localRoute || '/v1/chat/completions';
    const generating=body && route!=='/api/show';
    const include=body?.stream_options?.include_usage===true;
    if (body?.stream && route.endsWith('/completions')) body.stream_options={...body.stream_options,include_usage:true};
    const upstream=await new Promise((resolve,reject)=>{
        const headers={'Content-Type':'application/json'};
        if (upstreamKey) headers.Authorization='Bearer '+upstreamKey;
        const req=http.request({host:'127.0.0.1',family:4,port,agent:false,signal,
            method:body?'POST':'GET',path:route,headers},resolve);
        req.once('error',reject);
        req.setTimeout(generating ? generationIdleMs : 240000,()=>req.destroy(new Error('upstream timeout')));
        req.end(JSON.stringify(body));
    });
    if (!localRoute && upstream.statusCode!==200) {
        upstream.destroy();
        // Native error bodies may contain model paths. Never relay them.
        return fail(res,502,'本地模型未完成请求。');
    }
    const mime=upstream.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const native=localRoute && mime==='application/x-ndjson';
    const stream=native || mime==='text/event-stream' || (!localRoute && !mime && body.stream);
    res.writeHead(upstream.statusCode,{
        'Content-Type':native ? 'application/x-ndjson' : stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'Connection':'close','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'
    });
    if (stream) res.flushHeaders();
    if (!generating || upstream.statusCode!==200) return pipeline(upstream,res,{signal});
    await pipeline(upstream,source=>meter(source,stream,include,onUsage,native),res,{signal});
}

// Only the launcher-selected model is reachable. The LAN listener below remains authenticated.
const alias='Glimmer One';
function mayWake(route,body) {
    if (route==='/api/chat' || route==='/v1/chat/completions')
        return Array.isArray(body.messages) && body.messages.length>0 && body.messages.every(object);
    if (route==='/v1/responses') return typeof body.input==='string' || Array.isArray(body.input) || object(body.prompt);
    return typeof body.prompt==='string' || Array.isArray(body.prompt);
}
async function openLocal({port,name,ollama,onUsage,gateway,unified,onActivity}) {
    const active=new Set(),generating=new Set();
    const publicID=()=>unified() ? alias:name;
    const calls=['/v1/chat/completions','/v1/completions','/v1/responses'];
    if (ollama) calls.push('/api/chat','/api/generate','/api/show');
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
            const route=['/chat/completions','/completions'].includes(req.url)?'/v1'+req.url:req.url;
            let body;
            if (req.method==='GET') {
                if (route==='/health') return json(res,200,{status:'ok'});
                if (route==='/v1/models') return json(res,200,{object:'list',data:[{id:publicID(),object:'model',created:0,owned_by:'glimmer'}]});
                if (ollama && (route==='/api/tags' || (route==='/api/ps' && unified()))) {
                    const id=publicID();
                    return json(res,200,{models:route==='/api/ps' && gateway.sleeping() ? []:[{name:id,model:id}]});
                }
                if (!ollama || !['/api/ps','/api/version'].includes(route)) return fail(res,404,'接口不可用。');
            } else {
                if (req.method!=='POST' || !calls.includes(route)) return fail(res,404,'接口不可用。');
                if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || req.headers['content-encoding'])
                    return fail(res,415,'需要 JSON。');
                const parts=[];
                let size=0;
                for await (const part of req) {
                    if ((size+=part.length)>32*maxBody) return fail(res,413,'请求过大。');
                    parts.push(part);
                }
                abort.signal.throwIfAborted();
                body=JSON.parse(Buffer.concat(parts));
                requireValid(object(body));
                if (unified()) {
                    const id=route==='/api/show' && !Object.hasOwn(body,'model') ? body.name:body.model;
                    if (id!==alias || (route.startsWith('/api/') && body.name!==undefined && body.name!==alias))
                        return fail(res,404,'请使用 Glimmer One。');
                } else {
                    const id=body.model ?? body.name ?? name;
                    if (id!==name && id!==gateway.model() && !(ollama && (id+':latest'===name || name+':latest'===id)))
                        return fail(res,404,'请使用当前模型。');
                }
                if (route.startsWith('/api/')) delete body.keep_alive;
            }
            if (gateway.sleeping()) {
                if (route==='/api/ps') return json(res,200,{models:[]});
                if (!body || route==='/api/show') return fail(res,503,'模型休眠中。');
                requireValid(mayWake(route,body));
            }
            // Model lists, health checks and denied requests are not active clients.
            if (body && route!=='/api/show' && !res.destroyed) {
                generating.add(abort);
                if (generating.size===1) onActivity(true);
            }
            await forward(gateway,body,res,abort.signal,onUsage,route);
        } catch(e) {
            if (res.headersSent) res.destroy();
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
    // Changing the public ID revokes accepted requests, including uploads and
    // requests awaiting wake-up, without releasing the listening port.
    const close=()=>{server.close();close.disconnect();};
    close.disconnect=()=>{
        for (const abort of active) abort.abort();
        generating.clear();
        server.closeAllConnections();
    };
    close.busy=()=>active.size>0;
    return close;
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
    #gateway;
    constructor({model,legacyID,onLost,secret,onUsage,onDevices,gateway}) {
        this.#gateway=gateway;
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
        if (req.method==='GET' && req.url==='/v1/models') {
            active();
            return json(res,200,{object:'list',data:[{id:this.model,object:'model',created:0,owned_by:'local'}]});
        }
        if (req.method!=='POST' || req.url!=='/v1/chat/completions')
            return fail(res,404,'不支持该接口。');
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || req.headers['content-encoding'])
            return fail(res,415,'请使用 JSON 请求。');
        if (Number(req.headers['content-length'])>maxBody) return fail(res,413,'请求超过 1 MiB。');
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
            if ((size+=chunk.length)>maxBody) return fail(res,413,'请求超过 1 MiB。');
            chunks.push(chunk);
        }
        if (job.signal.aborted || this.closed) return;
        let body;
        try {
            body=payload(JSON.parse(Buffer.concat(chunks).toString('utf8')),this.model,this.legacyID);
        } catch {return fail(res,400,'仅支持当前模型的文本对话及函数工具。');}
        active();
        this.waiting.push({body,res,job});
        void this.pump();
    }
    async pump() {
        if (this.busy || this.closed) return;
        this.busy=true;
        try {
            while (!this.closed && this.waiting.length && this.validNetwork()) {
                const {body,res,job}=this.waiting.shift();
                if (job.signal.aborted) continue;
                try {await forward(this.#gateway,body,res,job.signal,this.onUsage);}
                catch {if (!job.signal.aborted) fail(res,502,'本机模型服务不可用。');}
            }
        } finally {this.busy=false;}
    }
}
module.exports={LANShare,openLocal,network,onSubnet,NoticeError,generationIdleMs,alias,sharePort};
