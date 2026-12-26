'use strict';

const fs=require('node:fs');
const fsp=fs.promises;
const path=require('node:path');
const {execFile}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const {cleanName,entry,readMetadata,rules}=require('./model-metadata.cjs');
const {localPath}=require('./discovery.cjs');
const {imageSizeChoices,createModelDisplay}=require('./model-display.js');
const {displayTitle}=createModelDisplay(rules);
const {responseCounts}=require('./usage.cjs');
const {tensorHeader,json,local,store}=require('./engines.cjs');

const backends=['Diffusers','SD.cpp'];
const enabled=item=>backends.includes(item?.backend);
const script=fs.existsSync(path.join(__dirname,'ImageEngine.py')) ? path.join(__dirname,'ImageEngine.py'):
    path.resolve(__dirname,'../Resources/ImageEngine.py');
const routes=['/v1/images/generations','/v1/images/edits'];
const maxBody=16*1024**2,maxEditBody=86*1024**2; // 64 MiB of embedded images plus base64 and JSON.
const messageLimit=100;
const multiImage=new Set(['QwenImageEditPlusPipeline','QwenImage21Pipeline','Flux2KleinPipeline']);
const multiLimit=32;
const imageKey=name=>name.toLowerCase().replace(/[-_ ]/g,'');
// Only compare aliases derived from catalog metadata. Never resolve a client
// string as a file path, guess a repository owner or pick between variants.
function aliasTarget(models,id) {
    if (Buffer.byteLength(id)>1024 || id.startsWith('/') || /[|\\]/.test(id) || !cleanName(id)) return;
    const key=imageKey(id);
    if (!key) return;
    let target;
    for (const m of models) {
        if (!enabled(m)) continue;
        const names=[m.name,displayTitle(m)];
        const file=path.win32.basename(m.path || '');
        if (m.backend==='SD.cpp' && file.toLowerCase()===m.name.toLowerCase()+'.safetensors') names.push(file);
        if (m.backend==='Diffusers') {
            const repo=m.path?.replaceAll('\\','/').match(/(?:^|\/)models--([\w.-]+?)--([^/]+)\/snapshots\/[^/]+\/?$/);
            if (repo && repo[2]===m.name) names.push(repo[1]+'/'+m.name);
        }
        if (!names.some(name=>imageKey(name)===key)) continue;
        if (target) return;
        target=m;
    }
    return target;
}
const modes={
    StableDiffusionPipeline:'strength',StableDiffusionXLPipeline:'strength',StableDiffusion3Pipeline:'strength',
    FluxPipeline:'strength',QwenImagePipeline:'strength',ZImagePipeline:'strength',
    QwenImageEditPipeline:'edit',QwenImageEditPlusPipeline:'edit',FluxKontextPipeline:'edit',
    QwenImage21Pipeline:'both',Flux2KleinPipeline:'both'
};
const candidate=file=>/^model_index\.json$/i.test(file) ||
    (/\.safetensors$/i.test(file) && !/^(?:model|diffusion_pytorch_model)(?:\.\w+)?(?:-\d+-of-\d+)?\.safetensors$/i.test(file));
const exists=async file=>(await fsp.stat(file).catch(()=>null))?.isFile();

// Only complete checkpoints, never an isolated UNet, LoRA, tokenizer or LLM tensor file.
async function inspect(file,active=()=>true) {
    try {
        let size=0,name,mode,item;
        if (path.basename(file).toLowerCase()==='model_index.json') {
            const index=await json(file),dir=path.dirname(file);
            if (!Object.hasOwn(modes,index?._class_name) || !await exists(path.join(dir,'scheduler/scheduler_config.json'))) return;
            mode=modes[index._class_name];
            const parts=new Set(['unet' in index?'unet':'transformer','vae','text_encoder']);
            for (const [part,spec] of Object.entries(index)) {
                if (!/^\w+$/.test(part)) return;
                if (!Array.isArray(spec) || (spec.length===2 && spec.every(v=>v===null))) continue;
                if (spec.length!==2 || typeof spec[1]!=='string') return;
                if (!['diffusers','transformers','stable_diffusion'].includes(spec[0]) ||
                    !/^[A-Za-z_]\w*$/.test(spec[1]) || !(await fsp.stat(path.join(dir,part))).isDirectory()) return;
                if (/^tokenizer(?:_[23])?$/.test(part) && !(await fsp.readdir(path.join(dir,part))).some(n=>
                    ['tokenizer.json','vocab.json','spiece.model','tokenizer.model'].includes(n))) return;
                if (/^(text_encoder_[23]|image_encoder|safety_checker)$/.test(part)) parts.add(part);
            }
            if ((await fsp.readdir(dir)).some(n=>n.endsWith('.py'))) return;
            let budget=64*1024**2;
            for (const part of parts) {
                const folder=path.join(dir,part),files=await fsp.readdir(folder);
                const weights=files.filter(n=>n.endsWith('.safetensors'));
                if (!weights.length || weights.length>512 || !files.includes('config.json') || files.some(n=>n.endsWith('.py'))) return;
                // The index may finish downloading after the first numbered shard.
                const groups=new Map(),indexed=new Map();
                for (const n of weights) {
                    const match=n.match(/^(.*)-(\d{5})-of-(\d{5})\.safetensors$/);
                    if (!match) continue;
                    const [,prefix,part,total]=match;
                    const group=groups.get(prefix) ?? {total,count:0};
                    if (group.total!==total || Number(part)<1 || part>total) return;
                    group.count++;
                    groups.set(prefix,group);
                }
                for (const {total,count} of groups.values()) if (Number(total)!==count) return;
                for (const n of files.filter(n=>n.endsWith('.safetensors.index.json'))) {
                    const map=(await json(path.join(folder,n),16*1024**2)).weight_map;
                    if (!map || typeof map!=='object' || Array.isArray(map) || !Object.keys(map).length) return;
                    for (const [key,file] of Object.entries(map)) {
                        if (!indexed.has(file)) {
                            if (!weights.includes(file)) return;
                            indexed.set(file,new Set());
                        }
                        indexed.get(file).add(key);
                    }
                }
                for (const n of weights) {
                    if (!active()) return;
                    const shard=await tensorHeader(path.join(folder,n),budget);
                    if (!shard) return;
                    const expected=indexed.get(n);
                    if (expected) {
                        for (const key of shard.names) expected.delete(key);
                        if (expected.size) return;
                    }
                    budget-=shard.header;
                    size+=shard.size;
                }
            }
            name=path.basename(path.dirname(dir))==='snapshots' ?
                path.basename(path.dirname(path.dirname(dir))).split('--').pop():path.basename(dir);
            item=entry(backends[0],name,dir,size);
            item.imageLimit=multiImage.has(index._class_name) ? multiLimit:1;
        } else if (/\.safetensors$/i.test(file)) {
            const tensors=await tensorHeader(file);
            if (!tensors || tensors.size<100000000 ||
                ![/^model\.diffusion_model\./,/^first_stage_model\./,/^(cond_stage_model|conditioner\.embedders)\./]
                    .every(re=>tensors.names.some(key=>re.test(key)))) return;
            size=tensors.size;
            mode='strength';
            name=path.parse(file).name;
            item=entry(backends[1],name,file,size);
            item.imageLimit=1;
        }
        if (!mode || !cleanName(name) || name.startsWith('-') || name.length>200) return;
        item.imageMode=mode;
        item.format='SAFETENSORS';
        item.capabilities=mode==='edit'?['图像编辑']:mode==='strength'?['文生图','图生图','图像编辑']:['文生图','图像编辑'];
        return readMetadata(item);
    } catch {return undefined;}
}

// Never look for executables in a model directory. Only use configured runtimes and known installs.
async function runtime(home,env,backend,signal) {
    async function executable(file) {
        if (!local(file) || store.test(file) || !await exists(file)) return false;
        const real=await fsp.realpath(file).catch(()=>null);
        return local(real) && !store.test(real);
    }
    const sd=backend===backends[1];
    const appData=env.LOCALAPPDATA || path.join(home,'AppData/Local');
    const search=(env.PATH || env.Path || '').split(path.delimiter).map(p=>p.trim().replace(/^"|"$/g,'')).filter(localPath)
        .filter(p=>!/[\\/]WindowsApps[\\/]?$/i.test(p));
    let engine;
    if (sd) {
        const roots=[...search,path.join(home,'.local/bin'),path.join(appData,'Programs/stable-diffusion.cpp')];
        for (const f of [env.GLIMMER_SD_CLI,...roots.map(p=>path.join(p,'sd-cli.exe'))]) {
            if (localPath(f) && /^sd-cli(?:\.exe)?$/i.test(path.basename(f)) && await executable(f)) {engine=f;break;}
        }
        if (!engine) return;
    }
    const python=[env.GLIMMER_IMAGE_PYTHON];
    const add=dir=>{if (localPath(dir)) python.push(path.join(dir,'Scripts/python.exe'));};
    add(env.VIRTUAL_ENV);
    add(env.UV_PROJECT_ENVIRONMENT);
    if (localPath(env.CONDA_PREFIX)) python.push(path.join(env.CONDA_PREFIX,'python.exe'));
    for (const p of search) python.push(path.join(p,'python.exe'));
    for (const p of [path.join(appData,'Programs/Python'),path.join(home,'.venvs'),
        env.UV_TOOL_DIR || path.join(env.APPDATA || path.join(home,'AppData/Roaming'),'uv/tools')]) {
        if (!localPath(p)) continue;
        for (const name of (await fsp.readdir(p).catch(()=>[])).reverse().slice(0,32)) {
            if (/^Python3\d+$/i.test(name)) python.push(path.join(p,name,'python.exe'));
            else if (/diffusers|image|stable.?diffusion|glimmer|comfy/i.test(name)) add(path.join(p,name));
        }
    }
    add(path.join(home,'ComfyUI/.venv'));
    add(path.join(home,'Documents/ComfyUI/.venv'));
    add(path.join(home,'stable-diffusion-webui/venv'));
    python.push(path.join(home,'ComfyUI_windows_portable/python_embeded/python.exe'));
    const probe='import sys,importlib.util;sys.exit(0 if sys.version_info>=(3,9)'+(sd ? '':
        ' and all(importlib.util.find_spec(m) for m in ("torch","diffusers","transformers","PIL","safetensors"))')+' else 1)';
    for (const exe of new Set(python.filter(localPath))) {
        signal?.throwIfAborted();
        if (/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(exe)) && await executable(exe) &&
            await new Promise(resolve=>execFile(exe,['-I','-c',probe],
            {env,signal,windowsHide:true,timeout:2500},err=>resolve(!err))))
            return {exe,engine,kind:sd?'sd':'diffusers'};
    }
}

const defaultSize=imageSizeChoices.reduce((best,size)=>{
    const [w,h]=size.split('x').map(Number),[x,y]=best.split('x').map(Number);
    return w*h>x*y || w*h===x*y && w===h ? size:best;
});
function savedOptions(settings) {
    const size=imageSizeChoices.includes(settings?.size) ? settings.size:defaultSize;
    try {return options({size,steps:settings?.steps,strength:settings?.strength});}
    catch {return options({size});}
}
function options({size=defaultSize,steps=8,strength=0.7}={}) {
    if (typeof size!=='string' || !/^\d{3,4}x\d{3,4}$/.test(size) ||
        !size.split('x').every(n=>n>=512 && n<=1536 && n%64===0) ||
        !Number.isInteger(steps) || steps<1 || steps>80 ||
        !Number.isFinite(strength) || strength<0.1 || strength>1) throw Error();
    return {size,steps,strength};
}

const png=Buffer.from('89504e470d0a1a0a','hex');
// Match ImageEngine.image_size before waking an engine. A JPEG signature
// alone is not a usable reference, and its actual dimensions may be too large.
function jpegSizeOK(bytes) {
    if (bytes[0]!==255 || bytes[1]!==216) return false;
    for (let i=2;i+9<=bytes.length && bytes[i]===255;) {
        const length=bytes.readUInt16BE(i+2);
        if (length<2 || i+2+length>bytes.length) return false;
        if ([192,193,194].includes(bytes[i+1]))
            return length>=8 && [i+5,i+7].every(at=>bytes.readUInt16BE(at)>0 && bytes.readUInt16BE(at)<=4096);
        i+=length+2;
    }
    return false;
}
function asImage(value,output=false) {
    if (typeof value!=='string' || value.length>maxBody) throw Error();
    const prefix=/^data:image\/(png|jpeg);base64,/i.exec(value);
    const raw=prefix ? value.slice(prefix[0].length):value;
    if (raw.length%4!==0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw Error();
    const bytes=Buffer.from(raw,'base64');
    const isPNG=bytes.length>32 && bytes.subarray(0,8).equals(png) && bytes.readUInt32BE(8)===13 && bytes.toString('ascii',12,16)==='IHDR';
    if (bytes.length>10*1024**2 || (!isPNG && (output || !jpegSizeOK(bytes))) ||
        (prefix && prefix[1].toLowerCase()!==(isPNG?'png':'jpeg'))) throw Error();
    if (isPNG && ![16,20].every(offset=>bytes.readUInt32BE(offset)>0 && bytes.readUInt32BE(offset)<=4096)) throw Error();
    return raw;
}
function payload(data,id,route,mode,fallbackSize) {
    const edit=route===routes[1];
    if (!routes.includes(route) || (!edit && mode==='edit') || !data || data.model!==id ||
        (data.strength!==undefined && (!edit || mode!=='strength')) ||
        Object.keys(data).some(key=>!['prompt','model','size','image','steps','n','response_format','strength'].includes(key)) ||
        typeof data.prompt!=='string' || data.prompt.length>8192 || !data.prompt.trim() || data.prompt.includes('\0') || [...data.prompt].length>4096 ||
        (data.response_format!==undefined && data.response_format!=='b64_json') ||
        (data.n!==undefined && data.n!==1) || Object.hasOwn(data,'image')!==edit) throw Error();
    const result={model:id,prompt:data.prompt.trim(),response_format:'b64_json',...options({size:fallbackSize,...data})};
    if (edit) result.image=asImage(data.image);
    return result;
}
// The local edit endpoint accepts ordinary file uploads. Convert to the same
// payload as JSON before selecting, starting or waking any engine.
async function editForm(bytes,contentType) {
    const params=contentType.split(';').slice(1).filter(part=>/^\s*boundary\s*=/i.test(part));
    if (params.length!==1 || !/^\s*boundary\s*=\s*(?:"[^"]{1,70}"|[^"\s]{1,70})\s*$/i.test(params[0])) throw Error();
    const form=await new Response(bytes,{headers:{'Content-Type':contentType}}).formData();
    const data={},files=[];
    let field,total=0;
    for (const [key,value] of form) {
        if (['image','image[]','images','images[]'].includes(key)) {
            if (typeof value==='string' || !value.name || field && field!==key || files.length>=multiLimit ||
                !value.size || value.size>10*1024**2 || (total+=value.size)>64*1024**2) throw Error();
            field=key;
            files.push(value);
        } else {
            if (typeof value!=='string' || Object.hasOwn(data,key) || Buffer.byteLength(value)>16384 || value.includes('\0')) throw Error();
            if (['model','image_model','size','prompt','response_format'].includes(key)) data[key]=value;
            else if (['steps','n','strength'].includes(key)) {
                const number=key==='strength' ? /^(?:0|[1-9]\d*)(?:\.\d+)?$/ : /^(?:0|[1-9]\d*)$/;
                if (value.length>32 || !number.test(value)) throw Error();
                data[key]=Number(value);
            } else throw Error();
        }
    }
    if (!files.length) throw Error();
    const refs=[];
    for (const file of files) {
        const raw=Buffer.from(await file.arrayBuffer());
        const mime=raw.subarray(0,8).equals(png) ? 'image/png':'image/jpeg';
        // Node gives files without an explicit type the text/plain default.
        if (!['','text/plain','application/octet-stream',mime].includes(file.type)) throw Error();
        refs.push(raw.toString('base64'));
    }
    if (refs.length===1) data.image=refs[0];
    else data.images=refs;
    return data;
}
// Multiple inline references are local-only. The LAN listener keeps its single-image contract.
function chatPayload(item,settings,input) {
    const editing=input.image || input.images!==undefined;
    const defaults={...settings};
    if (!editing || item.imageMode!=='strength') delete defaults.strength;
    return localPayload({model:item.name,...defaults,...input},item.name,routes[editing ? 1:0],item);
}
function localPayload(input,id,route,item,fallbackSize) {
    const {images,...data}=input;
    if (images===undefined) return payload(data,id,route,item.imageMode,fallbackSize);
    if (!Array.isArray(images) || images.length<2 || images.length>multiLimit || images.length>item.imageLimit ||
        !Number.isInteger(item.imageLimit) ||
        item.backend!=='Diffusers' || Object.hasOwn(data,'image') || route!==routes[1]) throw Error();
    const edit=payload({...data,image:images[0]},id,route,item.imageMode,fallbackSize);
    const refs=[edit.image];
    let bytes=Buffer.byteLength(edit.image,'base64');
    for (const value of images.slice(1)) {
        const ref=asImage(value);
        if ((bytes+=Buffer.byteLength(ref,'base64'))>64*1024**2) throw Error();
        refs.push(ref);
    }
    delete edit.image;
    return {...edit,images:refs};
}
function result(raw,elapsed) {
    const b64_json=asImage(raw?.data?.[0]?.b64_json,true);
    const counts=responseCounts(raw) || {calls:1,reported:0,input:0,cache:0,output:0,seconds:0,timedTokens:0};
    const duration=raw.usage?.generation_seconds;
    const timed=Number.isFinite(duration) && duration>0 && duration<86400;
    counts.images=1;
    counts.imageSeconds=timed ? duration:Number.isFinite(elapsed) && elapsed>0 && elapsed<86400 ? elapsed:0;
    counts.imageEstimate=!!counts.reported && raw.usage?.estimated===true;
    if (counts.output && counts.imageSeconds && (timed || !counts.seconds)) {
        counts.timedTokens=counts.output;
        counts.seconds=counts.imageSeconds;
        counts.estimated=!timed;
    }
    counts.estimated=!!counts.timedTokens && (counts.imageEstimate || !!counts.estimated);
    const body={created:Math.floor(Date.now()/1000),data:[{b64_json}],
        usage:{generation_seconds:counts.imageSeconds,estimated:counts.imageEstimate}};
    if (counts.reported) {
        if (!counts.missingInput) body.usage.prompt_tokens=counts.input+counts.cache;
        if (!counts.missingOutput) body.usage.completion_tokens=counts.output;
        const total=counts.input+counts.output+counts.cache+(counts.unassigned ?? 0);
        if ((!counts.missingInput && !counts.missingOutput) || counts.unassigned || raw.usage?.total_tokens===total)
            body.usage.total_tokens=total;
    }
    return {body,counts};
}

// Each model gets an ephemeral session directory. No prompts, index or original paths are written.
const sessionRoot=dataDir=>path.join(dataDir,'image-sessions');
const sessionName=/^glimmer-([1-9]\d*)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const workName=/^glimmer-image-([1-9]\d*)-[a-zA-Z0-9_]+$/;
// Never traverse a moved album or a junction into another model's files.
function privateDirectory(dir) {
    for (const folder of [path.dirname(dir),dir]) {
        const stat=fs.lstatSync(folder,{throwIfNoEntry:false});
        if (!stat) return false;
        if (!stat.isDirectory()) throw Error('Invalid image directory');
    }
    return true;
}
function cleanExpired(root,pattern) {
    if (!privateDirectory(root)) return;
    for (const entry of fs.readdirSync(root,{withFileTypes:true})) {
        const pid=pattern.exec(entry.name)?.[1];
        if (!pid || !entry.isDirectory()) continue;
        // A live worker may still be serving a local or LAN request.
        try {process.kill(Number(pid),0);}
        catch (error) {
            if (error.code==='ESRCH') fs.rmSync(path.join(root,entry.name),{recursive:true,force:true});
        }
    }
}
class History {
    constructor(dataDir,model) {
        const id=createHash('sha256').update(model).digest('hex');
        this.dir=path.join(sessionRoot(dataDir),'glimmer-'+process.pid+'-'+randomUUID());
        this.legacy=path.join(dataDir,'images',id);
        this.work=path.join(dataDir,'image-work',id);
        this.items=[];
        this.pending=new Map();
    }
    static cleanSessions(dataDir) {
        cleanExpired(sessionRoot(dataDir),sessionName);
        const root=path.join(dataDir,'image-work');
        if (!privateDirectory(root)) return;
        for (const entry of fs.readdirSync(root,{withFileTypes:true})) {
            if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
                cleanExpired(path.join(root,entry.name),workName);
        }
    }
    hasFiles() {
        try {return [this.dir,this.work,this.legacy].some(dir=>privateDirectory(dir) && fs.readdirSync(dir).length);}
        catch {return true;} // Allow a retry if an inaccessible directory is restored.
    }
    workRoot() {
        privateDirectory(this.work);
        return this.work;
    }
    cleanWork(active=false) {
        cleanExpired(this.work,workName);
        if (!active && privateDirectory(this.work) && !fs.readdirSync(this.work).length) fs.rmdirSync(this.work);
    }
    file(id) {return path.join(this.dir,id+'.img');}
    turns() {return this.items.slice();}
    // Pending references share the request buffers until the worker succeeds.
    begin(prompt,refs=[]) {
        this.pending=new Map(refs.map(ref=>[randomUUID(),ref]));
        const input=[{role:'user',content:prompt}];
        if (refs.length) input.unshift({role:'user',content:'',imageIDs:[...this.pending.keys()]});
        return this.items.concat(input);
    }
    async read(id) {
        if (typeof id!=='string') throw Error();
        if (this.pending.has(id)) return Buffer.from(this.pending.get(id),'base64');
        if (!this.items.some(t=>t.imageID===id || t.imageIDs?.includes(id)) || !privateDirectory(this.dir)) throw Error();
        const file=this.file(id),stat=await fsp.lstat(file);
        if (!stat.isFile() || stat.size>10*1024**2) throw Error();
        const bytes=await fsp.readFile(file);
        if (!bytes.subarray(0,8).equals(png) && !(bytes[0]===255 && bytes[1]===216)) throw Error();
        return bytes;
    }
    async append(turns,base64,signal) {
        const imageID=randomUUID();
        const items=turns.concat({role:'assistant',content:'',imageID});
        const written=[];
        let created=false;
        try {
            signal?.throwIfAborted();
            privateDirectory(this.dir);
            created=!!await fsp.mkdir(this.dir,{recursive:true,mode:0o700});
            for (const [id,data] of [...this.pending,[imageID,base64]]) {
                signal?.throwIfAborted();
                const file=this.file(id);
                const handle=await fsp.open(file,'wx',0o600);
                written.push(file);
                try {await handle.writeFile(data,'base64');}
                finally {await handle.close();}
            }
            signal?.throwIfAborted();
        } catch (error) {
            this.pending.clear();
            await Promise.allSettled(written.map(file=>fsp.unlink(file)));
            // Only remove a new, empty session. Preserve any pre-existing or unrelated files.
            if (created) await fsp.rmdir(this.dir).catch(()=>{});
            throw error;
        }
        this.items=items.slice(-messageLimit);
        this.pending.clear();
        for (const old of items.slice(0,-messageLimit))
            for (const id of old.imageIDs || (old.imageID ? [old.imageID]:[]))
                await fsp.unlink(this.file(id)).catch(()=>{});
    }
    dispose() {
        if (privateDirectory(this.dir)) fs.rmSync(this.dir,{recursive:true,force:true});
        this.pending.clear();
        this.items=[];
    }
    clear(active=false) {
        this.cleanWork(active);
        if (privateDirectory(this.legacy)) fs.rmSync(this.legacy,{recursive:true,force:true});
        this.dispose();
    }
}
module.exports={asImage,script,backends,enabled,candidate,inspect,runtime,routes,aliasTarget,editForm,maxBody,maxEditBody,payload,localPayload,chatPayload,result,options,savedOptions,History,messageLimit};
