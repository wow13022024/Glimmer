'use strict';

// Only the main process reads signed release data, chooses a file or starts NSIS.
const {createHash,createPublicKey,randomBytes,verify}=require('node:crypto');
const {spawn}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');

const releases='https://github.com/wow13022024/Glimmer/releases/';
const manifest=releases+'latest/download/glimmer-windows.json';
const assetHosts=new Set(['release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com']);
const interval=12*60*60*1000;
const maxManifest=128*1024;
class Invalid extends Error {}
function requireValid(ok) {if (!ok) throw new Invalid();}
function decode(s) {
    requireValid(typeof s==='string');
    const data=Buffer.from(s,'base64');
    requireValid(data.toString('base64')===s);
    return data;
}
function versionParts(v) {
    requireValid(typeof v==='string' && /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(v));
    const parts=v.split('.').map(Number);
    requireValid(parts.every(n=>n<=65535));
    return parts;
}
function releaseInfo(raw,key,installed) {
    const envelope=JSON.parse(raw);
    const bytes=decode(envelope?.payload),signature=decode(envelope?.signature),pub=decode(key.trim());
    requireValid(pub.length===32 && signature.length===64);
    const publicKey=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:pub.toString('base64url')}});
    requireValid(verify(null,bytes,publicKey,signature));
    const {version,build,size,sha256,notes}=JSON.parse(bytes) || {};
    const current=versionParts(installed.version),next=versionParts(version);
    requireValid(Number.isSafeInteger(build) && build>0 && build<=65535 &&
        Number.isSafeInteger(size) && size>0 && size<=1024**3 &&
        typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256) &&
        typeof notes==='string' && notes.length<=32768);
    const change=next.findIndex((n,i)=>n!==current[i]);
    if (change<0 || next[change]<current[change] || build<=Number(installed.build)) return null;
    return {version,notes,size,sha256,url:releases+'download/v'+version+'/Glimmer-v'+version+'-Windows-x64.exe'};
}

async function github(url,fetch,signal) {
    for (let n=0;n<6;n++) {
        const target=new URL(url);
        requireValid(target.protocol==='https:' && !target.username && !target.password && !target.port &&
            (target.href.startsWith(releases) || assetHosts.has(target.hostname)));
        const response=await fetch(target.href,{redirect:'manual',credentials:'omit',cache:'no-store',signal});
        if (response.status===200 && response.body) return response.body;
        await response.body?.cancel();
        const location=response.headers.get('location');
        if (!location || ![301,302,303,307,308].includes(response.status)) throw new Error('unavailable');
        url=new URL(location,target).href;
    }
    throw new Invalid();
}

async function* checked(source,info,progress) {
    const hash=createHash('sha256');
    let size=0,percent=0;
    for await (const chunk of source) {
        size+=chunk.length;
        requireValid(size<=info.size);
        hash.update(chunk);
        yield chunk;
        const next=Math.floor(100*size/info.size);
        if (next>percent) progress?.((percent=next)/100);
    }
    requireValid(size===info.size && hash.digest('hex')===info.sha256);
}

function runInstaller(file) {
    // The verified installer waits for this process so backend shutdown can release file locks.
    const child=spawn(file,['/S','/UPDATEPID='+process.pid],{
        cwd:path.dirname(file),detached:true,stdio:'ignore',windowsHide:true
    });
    child.on('error',()=>{}); // spawn failures have no PID and are reported in-app below.
    if (!child.pid) throw new Error('installer');
    child.unref();
}

class Updater {
    constructor({backend,dir,installed,key,notify,confirm,quit,fetch=globalThis.fetch,run=runInstaller}) {
        Object.assign(this,{backend,dir,installed,key,notify,confirm,quit,fetch,run});
        this.state={phase:'idle'};
    }
    async start(recovered=false) {
        // Remove only our own random staging files. A finishing installer can still be locked.
        const files=await fs.promises.readdir(this.dir).catch(()=>[]);
        for (const f of files) if (/^Glimmer-[a-f0-9]{32}\.exe$/.test(f))
            await fs.promises.unlink(path.join(this.dir,f)).catch(()=>{});
        this.schedule(recovered);
    }
    schedule(afterCheck=false) {
        clearTimeout(this.timer);
        if (this.closed || !this.backend.s.autoCheckUpdates) {
            if (this.automatic) this.dismiss();
            return;
        }
        this.timer=setTimeout(()=>void this.check(true),afterCheck ? interval:4000).unref();
    }
    publish(phase,data={}) {
        this.state={phase,...data};
        this.notify(this.state);
    }
    replay() {
        if (['checking','available','downloading','installing'].includes(this.state.phase)) this.notify(this.state);
    }
    dismiss() {
        if (this.state.phase==='installing') return;
        this.pending?.abort();
        this.pending=this.available=null;
        this.automatic=false;
        this.publish('idle');
        this.schedule(true);
    }
    close() {
        this.closed=true;
        clearTimeout(this.timer);
        this.pending?.abort();
    }
    async check(automatic=false) {
        if (this.closed || (automatic && !this.backend.s.autoCheckUpdates)) return;
        if (automatic && this.available) return this.schedule(true);
        if (this.pending || this.state.phase==='installing') {
            if (!automatic && this.automatic) {
                this.automatic=false;
                this.publish('checking');
            }
            return;
        }
        this.available=null;
        this.automatic=automatic;
        const op=this.pending=new AbortController();
        if (!automatic) this.publish('checking');
        try {
            requireValid(this.key.length>0);
            const body=await github(manifest,this.fetch,AbortSignal.any([op.signal,AbortSignal.timeout(20000)]));
            const chunks=[];
            let size=0;
            for await (const chunk of body) {
                requireValid((size+=chunk.length)<=maxManifest);
                chunks.push(chunk);
            }
            op.signal.throwIfAborted();
            const info=releaseInfo(Buffer.concat(chunks),this.key,this.installed);
            this.available=info;
            if (info) this.publish('available',{version:info.version,automatic:this.automatic});
            else if (!this.automatic) this.publish('current');
        } catch(error) {
            if (!op.signal.aborted && !this.automatic) this.publish('error',{message:
                error instanceof Invalid || error instanceof SyntaxError ? '更新信息校验失败':'暂时无法检查更新 请稍后重试'});
        } finally {
            if (this.pending===op) {
                this.pending=null;
                this.automatic=false;
                this.schedule(true);
            }
        }
    }
    async install(hasDraft) {
        const info=this.available;
        if (this.closed || this.pending || !info) return;
        this.available=null;
        clearTimeout(this.timer);
        const op=this.pending=new AbortController(),signal=op.signal;
        const file=path.join(this.dir,'Glimmer-'+randomBytes(16).toString('hex')+'.exe');
        const report=(progress,message)=>{
            if (!signal.aborted) this.publish('downloading',{version:info.version,progress,message});
        };
        const idle=async()=>{
            if (this.backend.updateBusy()) report(1,'正在等待模型请求完成');
            while (this.backend.updateBusy()) await delay(500,null,{signal});
            signal.throwIfAborted();
        };
        report(0);
        let started=false,staged=false;
        try {
            await fs.promises.mkdir(this.dir,{recursive:true});
            const timeout=AbortSignal.any([signal,AbortSignal.timeout(30*60*1000)]);
            const stream=await github(info.url,this.fetch,timeout);
            const target=await fs.promises.open(file,'wx',0o600);
            staged=true;
            try {await target.writeFile(checked(stream,info,report),{signal:timeout});}
            finally {await target.close();}
            // Recheck both the file and active sessions after waiting for requests or approval.
            let approved=false;
            const needsPrompt=()=>!approved && this.backend.updateNeedsConfirmation(hasDraft);
            do {
                await idle();
                if (needsPrompt()) {
                    approved=await this.confirm(info.version);
                    if (!approved) {
                        if (!signal.aborted) this.dismiss();
                        return;
                    }
                    await idle();
                }
                for await (const _ of checked(fs.createReadStream(file,{signal}),info)) {}
            } while (this.backend.updateBusy() || needsPrompt());
            signal.throwIfAborted();
            this.run(file);
            started=true;
            this.publish('installing',{version:info.version});
            this.quit();
        } catch(error) {
            if (!signal.aborted) this.publish('error',{message:error instanceof Invalid ?
                '安装包校验失败 已取消更新':'更新失败 请检查网络和可用空间'});
        } finally {
            if (staged && !started) await fs.promises.unlink(file).catch(()=>{});
            if (this.pending===op) this.pending=null;
            if (!started) this.schedule(true);
        }
    }
}
module.exports={Updater,releaseInfo};
