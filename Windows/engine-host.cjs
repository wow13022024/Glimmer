'use strict';

// Local executable discovery and loopback I/O. No model selection or UI state.
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const net=require('node:net');
const portsAPI=require('./ports.cjs');
const images=require('./images.cjs');
const {localPath}=require('./discovery.cjs');
const {GG,OL}=require('./model-metadata.cjs');
const {NoticeError,EngineUnavailable,multilineJSON,sseFields}=require('./lan.cjs');
const HOST='127.0.0.1';
const interruptedReply='模型回复中断，请重试。';
const authError='本机引擎拒绝接入 请选本地模型启动';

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
                let buffer='',document,event='',first=true,afterCR=false;
                function feed(line) {
                    if (line==='data' || line.startsWith('data:') || line==='event' || line.startsWith('event:')) {
                        event+=line+'\n';
                        if (event.length>images.responseLimit(route)) throw new NoticeError('本机服务返回内容过大。');
                        return false;
                    }
                    if (event && !line) {
                        const {data,failed}=sseFields(event.split('\n'));
                        event='';
                        if (failed) throw new NoticeError(interruptedReply);
                        return stream('data: '+data);
                    }
                    return stream(line);
                }
                res.setEncoding('utf8');
                for await (let part of res) {
                    if (ok && stream && !document) {
                        if (first && part.charCodeAt(0)===0xfeff) part=part.slice(1);
                        first=false;
                        if (afterCR && part.startsWith('\n')) part=part.slice(1);
                        afterCR=part.endsWith('\r');
                        if (part.includes('\r')) part=part.replace(/\r\n?/g,'\n');
                    }
                    buffer += part;
                    if (buffer.length > images.responseLimit(route)) throw new NoticeError('本机服务返回内容过大。');
                    // Inspect the first complete line only. Engines can label NDJSON as JSON
                    // or ignore stream:true and send a pretty-printed object without a MIME type.
                    if (ok && stream && !document && part.includes('\n')) {
                        document??=multilineJSON(buffer);
                        if (document!==false) continue;
                        const lines = buffer.split('\n'); buffer = lines.pop();
                        for (const line of lines) if (feed(line)) return resolve();
                    }
                }
                if (ok && stream) {
                    if ((buffer.trim() && feed(buffer)) || (event && feed(''))) return resolve();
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

async function freePort(start,preferred,locked,excluding,claim) {
    const reserved=port=>excluding instanceof Set ? excluding.has(port):port===excluding;
    if (locked && reserved(preferred)) throw new NoticeError('本地端口 '+preferred+' 被占用 请释放后重试');
    const candidates=new Set([preferred,...Array.from({length:91},(_,i)=>start+i)]);
    for (const port of candidates) {
        if (reserved(port) || (!portsAPI.valid(port) && (port!==0 || locked || claim))) continue;
        // Keep a successfully bound relay instead of closing a probe and racing another app.
        if (claim) {
            try {return await claim(port);}
            catch (error) {
                if (!['EADDRINUSE','EACCES'].includes(error.code)) throw error;
                if (locked) throw new NoticeError('本地端口 '+port+' 被占用 请释放后重试');
                continue;
            }
        }
        const available = await new Promise(resolve=>{
            const server=net.createServer();
            server.once('error',()=>resolve(false));
            server.listen(port,HOST,()=>{
                const assigned=server.address().port;
                server.close(()=>resolve(assigned));
            });
        });
        if (available && !reserved(available)) return available;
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
    if (backend===GG) throw new EngineUnavailable('未找到 llama-server.exe，请检查 llama.cpp。');
    throw new EngineUnavailable('未找到 Ollama，请安装或启动后刷新。');
}

module.exports={request,freePort,findEngine,HOST,interruptedReply};
