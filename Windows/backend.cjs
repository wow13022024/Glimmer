'use strict';

// All service requests are made from the main process to fixed loopback addresses.
// Model paths and command lines never come directly from the renderer.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const {randomBytes} = require('node:crypto');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {LANShare}=require('./lan.cjs');
const {UsageBook,responseCounts}=require('./usage.cjs');
const HOST = '127.0.0.1';
const OL = 'Ollama', LIVE = 'Ollama 服务', LM = 'LM Studio', GG = 'GGUF';
const saveError = '未能保存模型偏好，请检查应用数据目录权限。';
const interruptedReply = '模型回复中断，请重试。';
const memory = os.totalmem();
const localPath = value => typeof value === 'string' && path.isAbsolute(value) &&
    !/^[\\/]{2}/.test(value) && !value.includes('\0');
const cleanName = name => typeof name === 'string' && !!name.trim() &&
    !/([:-]cloud|:cloud-.+)$/i.test(name) && !/[\r\n\0]/.test(name);
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
const errorText = e => {
    if (e?.code === 'ECONNREFUSED') return '无法连接本机服务，请检查引擎是否运行并刷新模型列表。';
    if (e?.code === 'ENOENT') return '找不到本机引擎或模型，请检查路径后刷新。';
    return String(e?.message || '本机服务出错').slice(0, 300);
};

function features(info) {
    const caps=info.capabilities;
    const flags=new Set();
    if (Array.isArray(caps)) {
        for (const f of caps) if (typeof f==='string') flags.add(f.toLowerCase());
    } else {
        if (info.type==='llm' || info.model_type) flags.add('completion');
        if (info.vision_config && !info.language_model_only) flags.add('vision');
        if (info.audio_config) flags.add('audio');
        const template=info.chat_template;
        if (typeof template==='string' && template) {
            flags.add('completion');
            if (template.includes('tools') && template.includes('tool_calls')) flags.add('tools');
            if (template.includes('enable_thinking')) flags.add('thinking');
        }
        if (caps?.trained_for_tool_use) flags.add('tools');
        if (caps?.reasoning) flags.add('thinking');
        for (const [key,value] of Object.entries(caps || {}))
            if (value===true && key!=='trained_for_tool_use') flags.add(key);
    }
    const labels=new Set();
    for (const [flag,label] of Object.entries({completion:'文本',vision:'视觉',tools:'工具',thinking:'思考',
        reasoning:'思考',audio:'音频',video:'视频',insert:'补全',embedding:'嵌入'})) {
        if (flags.delete(flag)) labels.add(label);
    }
    for (const flag of [...flags].sort()) if (/^[a-z][a-z0-9_-]{0,31}$/.test(flag)) labels.add(flag);
    return [...labels];
}
function readMetadata(m, info={}) {
    const caps=features(info);
    if (caps.length) m.capabilities=caps;
    const quant=info.details?.quantization_level || info.file_type || info.quantization?.name;
    if (typeof quant==='string' && quant.length<=24 && !/^unknown$/i.test(quant)) m.quant=quant.toUpperCase();
    if (info.draft?.architecture==='DFlash2DraftModel') m.dflash=true;
    const labels=new Set([m.backend]);
    const format=m.name.match(/\b(?:i?q[2-8](?:_[a-z0-9]+)*|[2-8]bit|mxfp[48]|bf16|fp16)\b/i)?.[0];
    if (/nvfp4/i.test(m.name)) labels.add('NVFP4');
    else if (m.quant || format) labels.add(m.quant || format.toUpperCase().replace('BIT','bit'));
    if (m.dflash || /dflash2/i.test(m.name)) labels.add('DFlash2');
    m.badges=[...labels];
    return m;
}
function entry(backend, name, file = '', size = 0) {
    const id = [backend, key(file), name].join('|');
    const title = name === 'qwen4:35b-a3b-dflash2-nvfp4' ? 'Qwen4  35B-A3B' : name.replace(/:latest$/, '');
    return readMetadata({id,backend,name,path:file,title,size:Number(size)||0,capabilities:[]});
}

async function readObject(file) {
    try {
        const stat = await fsp.stat(file);
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return null;
        return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {return null;}
}

const validLimit = n => Number.isInteger(n) && n>0 && n<=0x7fffffff;
function contextLimit(info) {
    if (!info) return null;
    const text=info.text_config;
    const arch=info['general.architecture'];
    const key=arch ? arch+'.context_length' : Object.keys(info).find(k=>/^[^.]+\.context_length$/.test(k));
    return [info[key], text?.max_position_embeddings, text?.max_seq_len,
        info.max_position_embeddings, info.max_seq_len, info.max_context_length, info.context_length].find(validLimit) ?? null;
}
function contextOptions(limit) {
    // Preferences are in K, including a fractional K for an exact non-round maximum.
    const max=(limit ?? 65536)/1024, sizes=[];
    for (let k=8; k<max; k*=2) sizes.push(k);
    return [...sizes,max];
}

// Only inspect a bounded GGUF header. Skip strings and arrays, including tokenizer data.
async function ggufHeader(file) {
    const fd=await fsp.open(file,'r');
    try {
        const buf=Buffer.allocUnsafe(1024*1024);
        const {bytesRead}=await fd.read(buf,0,buf.length,0);
        if (bytesRead>=4 && buf.toString('utf8',0,4)==='GGUF') return buf.subarray(0,bytesRead);
    } finally {await fd.close();}
}
function readGGUF(buf,m) {
    let offset=4, arch;
    const u32=()=>{const n=buf.readUInt32LE(offset);offset+=4;return n;};
    const u64=()=>{const n=Number(buf.readBigUInt64LE(offset));offset+=8;return n;};
    const str=()=>{const n=u64();if(n>buf.length-offset)throw new RangeError();offset+=n;return buf.toString('utf8',offset-n,offset);};
    const widths=[1,1,2,2,4,4,4,1,0,0,8,8,8];
    try {
        if (![2,3].includes(u32())) return null;
        u64(); // tensor count
        const count=u64();
        for (let i=0;i<count;i++) {
            const key=str();
            let type=u32(), length=1;
            if (key==='general.architecture' && type===8) {arch=str();continue;}
            if (/^[^.]+\.context_length$/.test(key) && (!arch || key===arch+'.context_length') && [4,5,10,11].includes(type)) {
                const n=type<10 ? u32():u64();
                if (validLimit(n)) m.maxContext=n;
                if (m.capabilities.length) return;
                continue;
            }
            if (key==='tokenizer.chat_template' && type===8) {
                const template=str();
                if (!m.capabilities.length) readMetadata(m,{chat_template:template});
                if (m.maxContext) return;
                continue;
            }
            if (type===9) {type=u32();length=u64();}
            if (type===8) {
                for (let j=0;j<length;j++) {const n=u64();offset+=n;}
            } else if (widths[type]) offset+=widths[type]*length;
            else return null;
        }
    } catch (e) {if (!(e instanceof RangeError)) throw e;}
    return null;
}

async function diskModels(roots, active) {
    const entries = new Map(), visited = new Set();
    async function walk(dir, depth, manifests) {
        if (depth > 10 || !active()) return;
        const visitKey = key(dir);
        if (visited.has(visitKey)) return;
        visited.add(visitKey);
        let children;
        try {children = await fsp.readdir(dir, {withFileTypes:true});} catch {return;}
        for (const child of children) {
            if (!active()) return;
            const file = path.join(dir, child.name);
            if (child.isDirectory()) {
                if (child.name.startsWith('.') || ['blobs','venv','node_modules'].includes(child.name)) continue;
                const base = /^manifests(-v2)?$/i.test(child.name) ? file : manifests;
                await walk(file, depth+1, base);
                continue;
            }
            if (!manifests && /\.gguf$/i.test(child.name)) {
                if (/mmproj|dflash2-draft|-(?!00001)\d{5}-of-\d{5}\.gguf$/i.test(child.name)) continue;
                try {
                    const real = await fsp.realpath(file);
                    if (!localPath(real)) continue;
                    const header=await ggufHeader(real);
                    if (!header) continue;
                    const size = /-00001-of-/i.test(file) ? 0 : (await fsp.stat(real)).size;
                    const m = entry(GG, child.name.slice(0,-5), file, size);
                    readGGUF(header,m);
                    entries.set(m.id,m);
                } catch { /* Removed or locked while scanning. */ }
                continue;
            }
            if (!manifests || !child.isFile()) continue;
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
            const manifest = await readObject(file);
            if (!Array.isArray(manifest?.layers) || !manifest.layers.length) continue;
            const blob=layer=>typeof layer?.digest==='string' && /^sha256:[0-9a-f]{64}$/i.test(layer.digest) ?
                path.join(repo, 'blobs', layer.digest.replace(':','-')) : null;
            const config=blob(manifest.config);
            const info=config ? await readObject(config):null;
            if (info?.remote_host || info?.remote_model ||
                (Array.isArray(info?.capabilities) && info.capabilities.length && !info.capabilities.includes('completion'))) continue;
            // /api/tags includes the configuration blob in the total size.
            const bytes = manifest.layers.reduce((s,l)=>s+(Number(l?.size)||0), Number(manifest.config?.size)||0);
            const m = entry(OL, name, repo, bytes);
            const main=blob(manifest.layers.find(l=>l?.name==='config.json'));
            const primary=main && await readObject(main);
            if (primary) readMetadata(m,primary);
            if (info) readMetadata(m,info);
            m.maxContext=contextLimit(primary) ?? contextLimit(info);
            if (!m.maxContext) {
                const model=blob(manifest.layers.find(l=>l?.mediaType==='application/vnd.ollama.image.model'));
                const header=model && await ggufHeader(model).catch(()=>null);
                if (header) readGGUF(header,m);
            }
            if (!entries.has(m.id)) entries.set(m.id, m);
        }
    }
    for (const p of roots) {
        if (!localPath(p)) continue;
        const root = path.resolve(p);
        if (root !== path.parse(root).root) await walk(root, 0, null);
    }
    return [...entries.values()];
}

function combine(files, api, studio) {
    const models = new Map(files.map(m=>[m.id, m]));
    for (const item of Array.isArray(api?.models) ? api.models : []) {
        if (!cleanName(item.name) || item.remote_host || item.remote_model || !(item.size > 0)) continue;
        if (Array.isArray(item.capabilities) && item.capabilities.length && !item.capabilities.includes('completion')) continue;
        const m = entry(LIVE, item.name, '', item.size);
        const matches = files.filter(d=>d.backend===OL && d.name === m.name);
        m.maxContext=contextLimit(item);
        if (matches.length === 1 && matches[0].size === item.size) {
            models.delete(matches[0].id);
            m.usageID=matches[0].id;
            m.capabilities=matches[0].capabilities;
            m.quant=matches[0].quant;
            m.dflash=matches[0].dflash;
            m.maxContext=matches[0].maxContext ?? m.maxContext;
        }
        models.set(m.id,readMetadata(m,item));
    }
    for (const item of Array.isArray(studio?.models) ? studio.models : []) {
        if (item.type !== 'llm' || !cleanName(item.key) || item.remote_host) continue;
        const m = entry(LM, item.key, '', item.size_bytes);
        m.maxContext=contextLimit(item);
        models.set(m.id,readMetadata(m,item));
    }
    return [...models.values()].sort((a,b)=>a.name.localeCompare(b.name, 'zh-CN', {numeric:true}) || a.backend.localeCompare(b.backend));
}

// Each request owns a fresh socket. Never follow redirects, proxy, or trust model-provided hosts.
function request(port, route, body, {signal, timeout=240000, stream}={}) {
    return new Promise((resolve,reject)=>{
        const req = http.request({host:HOST, family:4, port, path:route, agent:false, signal,
            method: body ? 'POST':'GET', headers:body ? {'Content-Type':'application/json'} : {}
        }, async res=>{
            try {
                const ok = res.statusCode === 200;
                let buffer = '';
                res.setEncoding('utf8');
                for await (const part of res) {
                    buffer += part;
                    if (buffer.length > 16*1024*1024) throw new Error('本机服务返回内容过大。');
                    if (ok && stream) {
                        const lines = buffer.split('\n'); buffer = lines.pop();
                        for (const line of lines) if (stream(line)) return resolve();
                    }
                }
                if (ok && stream) {
                    if (buffer.trim() && stream(buffer)) return resolve();
                    if (stream.finished) return resolve();
                    throw new Error(interruptedReply);
                }
                let parsed;
                try {parsed = JSON.parse(buffer);} catch {}
                if (!ok || !parsed) {
                    const msg = parsed?.error?.message || parsed?.error;
                    throw new Error(typeof msg === 'string' ? msg : '本机服务未响应，请检查模型与引擎。');
                }
                resolve(parsed);
            } catch (e) {reject(e);}
        });
        req.setTimeout(timeout,()=>req.destroy(new Error('本机模型响应超时。')));
        req.on('error',reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}

async function freePort(start) {
    for (let port=start; port<=Math.min(65535,start+90); port++) {
        const available = await new Promise(resolve=>{
            const server=net.createServer();
            server.once('error',()=>resolve(false));
            server.listen(port,HOST,()=>server.close(()=>resolve(true)));
        });
        if (available) return port;
    }
    throw new Error('没有可用的本机端口。');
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
    if (backend===OL) {
        if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA,'Programs','Ollama'));
        if (env.ProgramFiles) dirs.push(path.join(env.ProgramFiles,'Ollama'));
    }
    for (const folder of (env.PATH || env.Path || '').split(path.delimiter)) {
        dirs.push(folder.replace(/^"|"$/g,''));
    }
    if (backend===OL) dirs.push(...packaged);
    for (const dir of dirs) {
        if (!localPath(dir)) continue;
        const full=path.join(dir,exe);
        try {if(fs.statSync(full).isFile()) return full;} catch {}
    }
    if (backend===GG) throw new Error('未找到 llama-server.exe。请使用已安装的 llama.cpp，或开启 LM Studio 本地服务后刷新。');
    throw new Error('未找到 Ollama。请安装 Windows 版 Ollama，或开启本地服务后刷新。');
}

class Backend {
    constructor({dataDir, safeStorage, resourcesDir=process.resourcesPath||__dirname, notify=()=>{},
        home=os.homedir(), env=process.env, ports={ollama:11434,studio:1234}}) {
        this.path=path.join(dataDir,'local-models.json');
        this.keyPath=path.join(dataDir,'share-key.bin');
        this.safeStorage=safeStorage;
        this.logfile=path.join(dataDir,'Glimmer.log');
        this.resources=resourcesDir;
        this.notify=notify;
        this.usage=new UsageBook(dataDir,home,env,notify);
        this.home=home;
        this.env=env;
        this.ports=ports;
        let saved;
        try {saved=JSON.parse(fs.readFileSync(this.path,'utf8'));} catch {}
        this.contexts=new Map(Array.isArray(saved?.contexts) ? saved.contexts.filter(Array.isArray) : []);
        this.sharedModels=new Set(Array.isArray(saved?.sharedModels) ? saved.sharedModels.filter(id=>typeof id==='string') : []);
        this.hasShareKey=saved?.hasShareKey===true;
        this.networkError='';
        this.lastId=saved?.lastId;
        this.lastName=saved?.lastName;
        this.histories=new Map();
        this.revision=0;
        const catalog=Array.isArray(saved?.catalog) && saved.catalog.every(m=>m && cleanName(m.name) &&
            [LIVE,OL,GG,LM].includes(m.backend) && (m.backend===GG || m.backend===OL ? localPath(m.path):m.path==='') &&
            m.id===[m.backend,key(m.path),m.name].join('|') && Array.isArray(m.badges) && Array.isArray(m.capabilities))
            ? saved.catalog.map(m=>readMetadata(m)):null;
        this.s={
            catalogReady:catalog!==null,models:catalog || [], selected:null, context:32, actualContext:null, phase:'off', readySince:null, scanning:false, generating:false,
            borrowed:false, folders:Array.isArray(saved?.folders) ? saved.folders.filter(localPath):[],
            endpoint:'http://'+HOST+':'+ports.ollama, error:'', turns:[],
            shareEnabled:false, sharing:false, shareBusy:false, shareURL:'', shareModel:'', shareError:'', shareKeyError:'',
            hardware:(os.cpus()[0]?.model || 'Windows')+' · '+Math.round(memory/2**30)+' GB', memoryHint:''
        };
    }
    snapshot() {return structuredClone(this.s);}
    async usageReport(refresh) {
        const {selected,models}=this.s;
        const matches=models.filter(m=>m.name===selected?.name);
        const ollama=matches.filter(m=>m.backend===OL || m.backend===LIVE);
        const external=selected?.backend===LIVE || (selected?.backend===OL && ollama.length===1);
        const data=external && !this.closed ? await this.usage.readExternal(selected.name,refresh):null;
        return this.usage.snapshot(selected,matches.length===1,data);
    }
    shareKey() {return this.s.sharing && this.lan ? this.lan.key() : '';}
    #storedKey(reset=false) {
        // Electron protects this separate blob with the Windows user's DPAPI.
        // No storage exception (which may include secrets) is exposed to IPC or logs.
        const storage=this.safeStorage;
        let available=false;
        try {available=storage?.isEncryptionAvailable();} catch {}
        if (!available) throw new Error('Windows 安全存储不可用，请稍后重试。');
        let token;
        if (!reset) {
            let encrypted;
            try {encrypted=fs.readFileSync(this.keyPath);}
            catch (e) {
                if (e.code!=='ENOENT' || this.hasShareKey)
                    throw new Error('无法读取已保存的密钥，请检查权限或手动重置密钥。');
            }
            if (encrypted) {
                try {token=storage.decryptString(encrypted);} catch {}
                if (typeof token!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || encrypted.includes(token) ||
                    Buffer.from(token,'base64url').toString('base64url')!==token)
                    throw new Error('无法解密已保存的密钥，请使用原 Windows 账户或手动重置密钥。');
            }
        }
        if (!token) {
            let tmp;
            try {
                token=randomBytes(32).toString('base64url');
                const encrypted=storage.encryptString(token);
                if (!Buffer.isBuffer(encrypted) || encrypted.includes(token) || storage.decryptString(encrypted)!==token)
                    throw new Error();
                fs.mkdirSync(path.dirname(this.keyPath),{recursive:true});
                tmp=this.keyPath+'.'+randomBytes(8).toString('hex')+'.tmp';
                fs.writeFileSync(tmp,encrypted,{flag:'wx',mode:0o600,flush:true});
                fs.renameSync(tmp,this.keyPath);
            } catch (e) {
                if (tmp && e?.code!=='EEXIST') try {fs.unlinkSync(tmp);} catch {}
                throw new Error('无法安全保存密钥，请检查 Windows 安全存储和应用数据目录权限。');
            }
        }
        // A missing blob after first use must not silently replace a known key.
        if (!this.hasShareKey) {this.hasShareKey=true;this.save();}
        return token;
    }
    resetShareKey() {
        let token;
        try {token=this.#storedKey(true);}
        catch (e) {return this.push({shareKeyError:e.message,shareError:e.message});}
        this.lan?.rotateKey(token);
        this.push({shareKeyError:'',shareError:this.networkError});
    }
    closeShare(shareError='') {
        const share=this.lan;
        this.lan=null;
        share?.close();
        this.networkError=shareError;
        this.push({sharing:false,shareBusy:false,shareURL:'',shareModel:'',shareError,shareKeyError:''});
    }
    share(enabled) {
        const id=this.s.selected?.id;
        if (!id || typeof enabled!=='boolean' || this.closed) return;
        if (enabled && this.s.shareEnabled) return this.openShare();
        if (enabled) this.sharedModels.add(id);
        else this.sharedModels.delete(id);
        const saved=this.save();
        if (!saved) this.sharedModels.delete(id);
        this.s.shareEnabled=enabled && saved;
        if (!saved) return this.closeShare(enabled ? saveError :
            '共享已停止，但未能保存关闭设置。下次启动可能恢复共享，请检查应用数据目录权限。');
        if (!enabled) return this.closeShare();
        this.networkError='';
        if (this.s.phase!=='ready') return this.push({shareError:'',shareKeyError:''});
        return this.openShare();
    }
    async openShare() {
        const track=this.track;
        if (!this.s.shareEnabled || this.lan || this.closed || !track || this.s.phase!=='ready') return;
        this.networkError='';
        let secret;
        try {secret=this.#storedKey();}
        catch (e) {return this.push({shareError:e.message,shareKeyError:e.message});}
        const model=track.instance || track.item.name;
        const share=this.lan=new LANShare({model,secret,port:track.port,
            onUsage:count=>this.usage.record(track.item,'lan',count),onLost:()=>{
            if (this.lan===share) this.closeShare('网络已变化或连接中断，共享已暂停。请确认网络后重新开启。');
        }});
        this.push({shareBusy:true,shareError:'',shareKeyError:''});
        try {
            const shareURL=await share.open();
            if (this.lan!==share) return;
            this.push({sharing:true,shareBusy:false,shareURL,shareModel:model});
        } catch (e) {
            if (this.lan===share) this.closeShare(e.message || '无法开启局域网共享。');
        }
    }
    log(line) {
        try {
            fs.mkdirSync(path.dirname(this.logfile),{recursive:true});
            if (fs.statSync(this.logfile,{throwIfNoEntry:false})?.size>1024*1024)
                fs.truncateSync(this.logfile);
            fs.appendFileSync(this.logfile,new Date().toISOString()+' '+line+'\n',{mode:0o600});
        } catch {}
    }
    push(patch={}) {
        if (patch.phase && patch.phase!==this.s.phase)
            this.log([patch.phase, this.s.selected?.backend, this.s.selected?.name, this.s.endpoint].join(' '));
        Object.assign(this.s, patch);
        this.notify('state',this.snapshot());
    }
    save() {
        const prefs={catalog:this.s.catalogReady ? this.s.models:undefined,lastId:this.lastId,lastName:this.lastName,contexts:[...this.contexts],folders:this.s.folders,
            sharedModels:[...this.sharedModels],hasShareKey:this.hasShareKey};
        try {
            fs.mkdirSync(path.dirname(this.path),{recursive:true});
            fs.writeFileSync(this.path+'.tmp',JSON.stringify(prefs),{mode:0o600});
            fs.renameSync(this.path+'.tmp',this.path);
            if (this.s.error===saveError) this.s.error='';
            this.savePending=false;
            return true;
        } catch {this.savePending=true;this.s.error=saveError;return false;}
    }
    async serviceDetails(item) {
        if (item?.backend!==LIVE || (item.maxContext && item.capabilities.length)) return;
        const show=await request(this.ports.ollama,'/api/show',{model:item.name},{timeout:1500}).catch(()=>null);
        if (show) {
            readMetadata(item,show);
            item.maxContext=contextLimit(show.model_info) ?? item.maxContext;
        }
    }
    restoreContext(item) {
        const s=this.s;
        s.memoryHint=item?.size>memory*0.7 ? '模型文件较大，建议先用较短的上下文。' : '';
        const options=s.contextOptions=contextOptions(item?.maxContext);
        const saved=this.contexts.get(item?.id);
        const fallback=s.memoryHint || memory < 32*2**30 ? 8 : 32;
        const target=options.includes(saved) ? saved : (saved>0 ? Math.min(saved,fallback):fallback);
        s.context=options.findLast(k=>k<=target) ?? options[0];
    }
    apply(item,persist=true) {
        const s=this.s;
        this.usage.cancelQueries();
        if (s.selected) this.histories.set(s.selected.id,s.turns);
        s.selected=item || null;
        s.shareEnabled=this.sharedModels.has(item?.id);
        this.networkError='';
        s.shareError='';
        s.shareKeyError='';
        s.turns=this.histories.get(item?.id) || [];
        s.actualContext=null;
        s.error='';
        this.restoreContext(item);
        s.endpoint='http://'+HOST+':'+(item?.backend===LM ? this.ports.studio:this.ports.ollama);
        if (item) {
            this.lastId=item.id;this.lastName=item.name;
            if (persist) this.save();
        }
    }
    async scan(folder,remove=false) {
        if (this.s.phase!=='off' || this.closed) return;
        const ticket=++this.revision;
        const active=()=>ticket===this.revision;
        const roots=[...this.s.folders, ...['.ollama/models','.lmstudio/models','.cache/lm-studio/models',
            '.cache/huggingface/hub','.cache/modelscope/hub','.cache/llama.cpp','Models','模型'].map(folder=>path.join(this.home,folder)),
            this.env.LLAMA_CACHE,this.env.MODELSCOPE_CACHE,this.env.OLLAMA_MODELS,this.env.HF_HUB_CACHE,this.env.HUGGINGFACE_HUB_CACHE];
        if (this.env.HF_HOME) roots.push(path.join(this.env.HF_HOME,'hub'));
        if (this.env.XDG_CACHE_HOME) roots.push(path.join(this.env.XDG_CACHE_HOME,'huggingface/hub'),path.join(this.env.XDG_CACHE_HOME,'llama.cpp'));
        if (this.env.APPDATA) roots.push(path.join(this.env.APPDATA,'LM Studio/models'),path.join(this.env.APPDATA,'Jan/data/models'));
        if (this.env.LOCALAPPDATA) roots.push(path.join(this.env.LOCALAPPDATA,'llama.cpp'),path.join(this.env.LOCALAPPDATA,'nomic.ai/GPT4All'));
        this.push({scanning:true});
        try {
            let models;
            if (folder) {
                const within=(file,dir)=>key(file)===key(dir) || key(file).startsWith(key(dir)+path.sep);
                const retained=this.s.models.filter(m=>!remove || !within(m.path,folder) || this.s.folders.some(dir=>within(m.path,dir)));
                const added=remove ? []:await diskModels([folder],active);
                models=combine([...retained,...added]);
            } else models=combine(...await Promise.all([
                diskModels(roots,active),
                request(this.ports.ollama,'/api/tags',null,{timeout:1500}).catch(()=>null),
                request(this.ports.studio,'/api/v1/models',null,{timeout:1500}).catch(()=>null)
            ]));
            if (!active()) return;
            let next=models.find(m=>m.id===this.lastId) || models.find(m=>m.name===this.lastName) ||
                models.find(m=>m.name==='qwen4:35b-a3b-dflash2-nvfp4') || models[0];
            const last=this.lastId;
            if (!folder) await this.serviceDetails(next);
            if (!active()) return;
            if (last!==this.lastId) next=models.find(m=>m.id===this.lastId) || next;
            this.s.models=models;
            this.s.catalogReady=true;
            if (this.s.selected?.id!==next?.id) this.apply(next,false);
            else if (next) {this.s.selected=next;this.restoreContext(next);}
            this.save();
        } finally {if (active()) this.push({scanning:false});}
    }
    async launch(track) {
        const {item,signal,exe,ctx}=track;
        track.port=await freePort(this.ports.ollama);
        signal.throwIfAborted();
        const env={};
        for (const [name,value] of Object.entries(this.env))
            if (!/^(OLLAMA_|LLAMA_ARG_)|_PROXY$/i.test(name)) env[name]=value;
        Object.assign(env,{NO_PROXY:'*',HF_HUB_OFFLINE:'1',LLAMA_ARG_CORS_ORIGINS:'localhost'});
        let args;
        if (item.backend===OL) {
            Object.assign(env,{OLLAMA_MODELS:item.path,OLLAMA_HOST:HOST+':'+track.port,OLLAMA_NO_CLOUD:'1',
                OLLAMA_NOPRUNE:'1',OLLAMA_KEEP_ALIVE:'-1',OLLAMA_CONTEXT_LENGTH:String(ctx),
                OLLAMA_NUM_PARALLEL:'1',OLLAMA_MAX_LOADED_MODELS:'1'});
            args=['serve'];
        } else {
            args=['--host',HOST,'--port',String(track.port),'--offline','-m',item.path,'--alias',item.name,
                '-c',String(ctx),'-np','1'];
        }
        const child=spawn(exe,args,{env,cwd:path.dirname(exe),windowsHide:true,stdio:'ignore',shell:false});
        track.child=child;
        track.closed=new Promise(resolve=>{
            const ended=(code)=>{
                this.log('engine exit '+(code?.code || code));
                resolve();
                if (this.track === track && !signal.aborted) {
                    this.s.error=(code>>>0)===0xc0000135 ?
                        '运行依赖缺失，请检查 Microsoft Visual C++ 运行库 x64。' :
                        '推理引擎已退出，请检查模型格式、运行环境和可用内存。';
                    void this.stop();
                }
            };
            child.once('exit',ended);
            child.once('error',ended);
        });
        this.push({endpoint:'http://'+HOST+':'+track.port});
        const until=Date.now()+240000;
        while (Date.now()<until) {
            await delay(300,null,{signal});
            const ok=await request(track.port,item.backend===OL?'/api/version':'/v1/models',null,
                {signal,timeout:1600}).catch(()=>null);
            if (ok && child.exitCode===null && child.pid) return;
        }
        throw new Error('本机推理引擎启动超时。');
    }
    async load(track) {
        const {item,signal}=track;
        if (track.exe) await this.launch(track);
        signal.throwIfAborted();
        this.push({phase:'loading'});
        const query=(route,body)=>request(track.port,route,body,{signal});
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
        if (item.backend===LM) {
            const listing=await query('/api/v1/models');
            const meta=listing.models?.find(m=>m.key===name && m.type==='llm');
            if (!meta) throw new Error('LM Studio 模型已变更，请刷新列表。');
            readMetadata(item,meta);
            updateLimit(contextLimit(meta));
            const existing=meta.loaded_instances?.[0];
            if (existing?.id) {
                track.borrowed=true;
                track.instance=existing.id;
                track.actual=existing.config?.context_length || null;
            } else {
                const result=await loadModel('/api/v1/models/load',{model:name,context_length:track.ctx});
                if (!result.instance_id) throw new Error('未能加载 LM Studio 模型。');
                track.instance=result.instance_id;
                track.loaded=true;
                track.actual=result.load_config?.context_length || track.ctx;
            }
        } else if (item.backend===GG) {
            const meta=await query('/props').catch(()=>null);
            track.actual=meta?.default_generation_settings?.n_ctx || track.ctx;
        } else {
            const show=await query('/api/show',{model:name});
            if (show.remote_host || show.remote_model) throw new Error('仅支持本机模型。');
            if (Array.isArray(show.capabilities) && !show.capabilities.includes('completion'))
                throw new Error('该模型不支持文字对话。');
            readMetadata(item,show);
            updateLimit(contextLimit(show.model_info));
            const running=async()=>{
                const data=await query('/api/ps');
                return data.models?.find(m=>m.name===name || m.model===name);
            };
            let model=item.backend===LIVE && await running();
            if (model) track.borrowed=true;
            else {
                await loadModel('/api/generate',{model:name,stream:false,keep_alive:track.child?-1:300,options:{num_ctx:track.ctx}});
                track.loaded=true;
                signal.throwIfAborted();
                model=await running();
                if (!model) throw new Error('模型未驻留，请检查本机 Ollama。');
            }
            track.actual=model.context_length || null;
        }
        signal.throwIfAborted();
        if (item.backend!==GG) this.save();
        this.push({phase:'ready',borrowed:track.borrowed,actualContext:track.actual,
            readySince:track.borrowed ? null : Date.now()});
        await this.openShare();
    }
    start(exe) {
        const item=this.s.selected;
        if (this.closed || this.s.phase!=='off' || !item) return;
        if (item.backend===OL || item.backend===GG) exe ||= findEngine(item.backend,this.resources,this.env);
        ++this.revision;
        const abort=new AbortController();
        const track={item,exe,abort,signal:abort.signal,ctx:this.s.context*1024,borrowed:false,loaded:false,
            port:item.backend===LM?this.ports.studio:this.ports.ollama};
        this.track=track;
        this.push({phase:'starting',error:'',scanning:false});
        track.loading=this.load(track);
        return track.loading.catch(async error=>{
            if (track.signal.aborted || this.track!==track) return track.closing;
            this.log('load failed '+errorText(error).replace(/[\r\n]+/g,' '));
            this.s.error=errorText(error);
            await this.stop();
        });
    }
    stop() {
        const track=this.track;
        if (!track) return;
        if (track.closing) return track.closing;
        if (this.lan || this.s.shareError) this.closeShare();
        track.abort.abort();
        track.chat?.abort();
        this.push({phase:'stopping'});
        track.closing=this.release(track);
        return track.closing;
    }
    async release(track) {
        await Promise.allSettled([track.loading,track.reply]);
        if (track.loaded && !track.borrowed) {
            try {
                const opts={timeout:track.child ? 3000:15000};
                if (track.item.backend===LM) {
                    await request(track.port,'/api/v1/models/unload',{instance_id:track.instance},opts);
                } else if (!track.child || (track.child.exitCode===null && track.child.signalCode===null)) {
                    await request(track.port,'/api/generate',{model:track.item.name,keep_alive:0},opts);
                }
            } catch {
                if (!track.child) this.s.error='未确认卸载，请检查本机服务。';
            }
        }
        if (track.child && track.child.exitCode===null && track.child.signalCode===null && track.child.pid) {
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
        this.track=null;
        this.push({phase:'off',readySince:null,generating:false,borrowed:false,actualContext:null,
            endpoint:'http://'+HOST+':'+(track.item.backend===LM?this.ports.studio:this.ports.ollama)});
    }
    async select(id) {
        if (this.s.generating || !['off','ready'].includes(this.s.phase)) return;
        const item=this.s.models.find(m=>m.id===id);
        if (!item || item===this.s.selected) return;
        let exe;
        const running=this.s.phase==='ready';
        if (running) {
            if (item.backend===GG || item.backend===OL) exe=findEngine(item.backend,this.resources,this.env);
            this.s.error='';
            await this.stop();
            if (this.closed || this.s.error) return;
        }
        this.apply(item);
        if (running) return this.start(exe);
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
        const payload={model:track.instance || track.item.name, messages:turns.slice(),stream:true};
        const ollama=[OL,LIVE].includes(track.item.backend);
        if (ollama) {
            if (!track.borrowed) {
                payload.options={num_ctx:track.ctx};
                payload.keep_alive=track.child?-1:300;
            }
            if (/qwen4/i.test(payload.model)) payload.think='high';
        } else payload.stream_options={include_usage:true};
        const answer={role:'assistant',content:''};
        turns.push(answer);
        this.push({error:'',generating:true});
        let lastUpdate=0,measured=null;
        const stream=line=>{
            const raw=line.replace(/^data:\s*/, '').trim();
            if (raw==='[DONE]') return true;
            if (!raw || raw.startsWith(':') || /^(event|id|retry)(:|$)/.test(raw)) return false;
            const obj=JSON.parse(raw);
            if (obj.error) throw new Error(obj.error.message || obj.error);
            measured=responseCounts(obj) ?? measured;
            const text=ollama ? obj.message?.content : obj.choices?.[0]?.delta?.content;
            if (typeof text==='string' && text && !chat.signal.aborted) {
                answer.content+=text;
                if (Date.now()-lastUpdate>=30) {lastUpdate=Date.now();this.push();}
            }
            if (!ollama && obj.choices?.[0]?.finish_reason) stream.finished=true;
            return obj.done===true;
        };
        const route=ollama?'/api/chat':'/v1/chat/completions';
        track.reply=request(track.port,route,payload,{signal:chat.signal,stream}).then(()=>{
            if (!chat.signal.aborted && answer.content) this.usage.record(track.item,'chat',measured);
        }).catch(e=>{
            if (chat.signal.aborted) return;
            this.s.error=e instanceof SyntaxError || e.code==='ECONNRESET' ? interruptedReply : errorText(e);
        }).finally(()=>{
            if (!answer.content) {
                turns.splice(-2);
                if (!chat.signal.aborted && !this.s.error) this.s.error='未收到文本回复，请重试。';
            }
            track.chat=null;
            this.push({generating:false});
        });
        return track.reply;
    }
    async invoke(action,arg) {
        if (this.closed && action!=='quit') return this.snapshot();
        try {
            switch (action) {
                case 'state':break;
                case 'initialize':
                    if (!this.s.catalogReady && !this.s.scanning) await this.scan();
                    else if (!this.s.selected && this.s.models.length) {
                        this.apply(this.s.models.find(m=>m.id===this.lastId) || this.s.models[0],false);
                        this.push();
                    }
                    break;
                case 'scan':await this.scan();break;
                case 'share':await this.share(arg);break;
                case 'resetShareKey':this.resetShareKey();break;
                case 'addFolder':
                case 'removeFolder':{
                    if (this.s.phase!=='off' || !localPath(arg)) break;
                    const folder=path.resolve(arg);
                    if (action==='addFolder') {
                        if (folder===path.parse(folder).root || key(folder)===key(this.home) || !fs.statSync(folder).isDirectory())
                            throw new Error('请选择具体的本机模型目录。');
                        if (!this.s.folders.some(p=>key(p)===key(folder))) this.s.folders.push(folder);
                    } else {
                        this.s.folders=this.s.folders.filter(p=>key(p)!==key(folder));
                    }
                    await this.scan(folder,action==='removeFolder');
                    break;
                }
                case 'context':
                    if (this.s.phase==='off' && this.s.selected && this.s.contextOptions.includes(arg)) {
                        this.contexts.set(this.s.selected.id,arg);
                        this.save();
                        this.push({context:arg});
                    }
                    break;
                case 'select':await this.select(arg);break;
                case 'start':await this.start();break;
                case 'stop':await this.stop();break;
                case 'send':await this.send(arg);break;
                case 'clear':if (!this.s.generating) this.push({turns:[]});break;
                case 'cancel':this.track?.chat?.abort();break;
                case 'quit':
                    this.closed=true;
                    this.usage.cancelQueries(true);
                    ++this.revision;
                    if (this.savePending) this.save();
                    await this.stop();break;
                default:throw new Error('未知操作。');
            }
        } catch (error) {
            this.log('request failed '+errorText(error).replace(/[\r\n]+/g,' '));
            this.push({error:errorText(error)});
        }
        return this.snapshot();
    }
}
module.exports={Backend};
