'use strict';

// The LAN listener and loopback engine have separate lifetimes. Never derive an
// upstream URL, route, transport header or model identifier from a remote request.
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const {timingSafeEqual} = require('node:crypto');
const {pipeline} = require('node:stream/promises');

const {responseCounts}=require('./usage.cjs');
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

function payload(raw,model) {
    requireValid(object(raw) && raw.model===model && Array.isArray(raw.messages) &&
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
async function* meter(source,stream,include,onUsage) {
    let measured=null,complete=false,failed=false,overflow=false;
    function keep(line) {
        if (!line.startsWith('data:')) return true;
        const data=line.slice(5).trim();
        if (data==='[DONE]') {complete=true;return true;}
        let obj;
        try {obj=JSON.parse(data);} catch {return true;}
        if (obj?.error) failed=true;
        if (obj?.choices?.[0]?.finish_reason) complete=true;
        const counts=responseCounts(obj);
        if (!counts) return true;
        measured=counts;
        return include || obj.choices?.length!==0;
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
            if (obj && !obj.error) {complete=true;measured=responseCounts(obj);}
        }
    }
    if (complete && !failed) onUsage?.(measured);
}

async function forward(port,body,res,signal,onUsage) {
    const include=body.stream_options?.include_usage===true;
    if (body.stream) body.stream_options={include_usage:true};
    const upstream=await new Promise((resolve,reject)=>{
        const req=http.request({host:'127.0.0.1',family:4,port,agent:false,signal,
            method:'POST',path:'/v1/chat/completions',headers:{'Content-Type':'application/json'}},resolve);
        req.once('error',reject);
        req.setTimeout(240000,()=>req.destroy(new Error('upstream timeout')));
        req.end(JSON.stringify(body));
    });
    if (upstream.statusCode!==200) {
        upstream.destroy();
        // Native error bodies may contain model paths. Never relay them.
        return fail(res,502,'本地模型未完成请求。');
    }
    res.writeHead(200,{
        'Content-Type':body.stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'Connection':'close','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'
    });
    if (body.stream) res.flushHeaders();
    await pipeline(upstream,source=>meter(source,body.stream,include,onUsage),res,{signal});
}

class LANShare {
    #secret='';
    constructor({model,port,onLost,secret,onUsage}) {
        this.onUsage=onUsage;
        this.model=model;
        this.port=port;
        this.onLost=onLost;
        this.waiting=[];
        this.jobs=new Set();
        this.sockets=new Set();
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
    async open() {
        this.nic=network();
        if (!this.nic) throw new Error('未找到局域网 IPv4 地址，请先连接可信的 Wi-Fi 或有线网络。');
        const server=this.server=http.createServer({headersTimeout:8000,requestTimeout:20000,
            connectionsCheckingInterval:2000,maxHeaderSize:8192},(req,res)=>{
            this.receive(req,res).catch(()=>fail(res,400,'请求无效。'));
        });
        server.maxConnections=24;
        server.maxRequestsPerSocket=1;
        server.on('connection',socket=>{
            if (this.closed || !onSubnet(this.nic,socket.remoteAddress)) return socket.destroy();
            this.sockets.add(socket);
            socket.once('close',()=>this.sockets.delete(socket));
        });
        for (let port=11434;port<=11524 && !this.closed;port++) {
            try {
                await new Promise((resolve,reject)=>{
                    const failed=e=>{server.off('listening',started);reject(e);};
                    const started=()=>{server.off('error',failed);resolve();};
                    server.once('error',failed);
                    server.once('listening',started);
                    server.listen({host:this.nic.address,port,exclusive:true});
                });
            } catch(e) {
                if (e.code==='EADDRINUSE' || e.code==='EACCES') continue;
                throw new Error('无法使用当前局域网地址。');
            }
            if (this.closed) {server.close();return;}
            server.on('error',()=>this.lost());
            this.watch=setInterval(()=>this.validNetwork(),2000);
            this.watch.unref();
            return 'http://'+this.nic.address+':'+port+'/v1';
        }
        if (!this.closed) throw new Error('未找到可用的局域网端口。');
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
        for (const socket of this.sockets) socket.destroy();
        this.jobs.clear();
        this.sockets.clear();
        this.waiting.length=0;
    }
    async receive(req,res) {
        if (this.closed || !this.#secret || !this.validNetwork() || !onSubnet(this.nic,req.socket.remoteAddress))
            return res.destroy();
        const supplied=Buffer.from((req.headers.authorization || '').replace(/^Bearer /i,''));
        const expected=Buffer.from(this.#secret);
        if (!/^Bearer /i.test(req.headers.authorization || '') || req.headersDistinct.authorization?.length!==1 ||
            supplied.length!==expected.length || !timingSafeEqual(supplied,expected))
            return fail(res,401,'请提供有效的访问密钥。');
        if (req.method==='GET' && req.url==='/v1/models')
            return json(res,200,{object:'list',data:[{id:this.model,object:'model',created:0,owned_by:'local'}]});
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
            body=payload(JSON.parse(Buffer.concat(chunks).toString('utf8')),this.model);
        } catch {return fail(res,400,'仅支持当前模型的文本对话及函数工具。');}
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
                try {await forward(this.port,body,res,job.signal,this.onUsage);}
                catch {if (!job.signal.aborted) fail(res,502,'本机模型服务不可用。');}
            }
        } finally {this.busy=false;}
    }
}
module.exports={LANShare,network,onSubnet};
